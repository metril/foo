//! The server's sessions, tabs and splits: applying requests to them, saving
//! them and telling clients of version 3 what changed.

use std::io::{self, Read};
use std::path::Path;

use foo_proto::pb;
use pb::target::To;
use prost::Message;

use crate::front::has_stopped;
use crate::layout::{Bad, Change, Layout};
use crate::pane::Pane;
use crate::server::{Server, event, write_private};

/// The first protocol version that knows of sessions.
pub const SINCE: u32 = 3;
const LAYOUT: &str = "layout";
/// Far more than 256 panes with the longest names take.
const MAX_SAVED_BYTES: u64 = 1 << 20;
/// What the replaceable events of a session and of the order are keyed by.
const SESSION_KEY: u8 = 6;
const ORDER_KEY: u8 = 7;

/// An error code and what it is about.
pub type Refusal = (&'static str, String);

/// What is still to be said about an applied change.
pub struct Update {
    changes: Vec<Change>,
    /// The sessions there were before it.
    known: Vec<u32>,
}

/// The refusal for `bad`, where something that was not found is `missing`.
fn refusal(bad: Bad, (missing, what): (&'static str, String)) -> Refusal {
    match bad {
        Bad::NoSuch => (missing, what),
        Bad::Invalid => ("bad_layout", "the layout cannot be made so".into()),
    }
}

/// What a target that was not found is called.
fn target_missing(target: Option<&pb::Target>) -> (&'static str, String) {
    match target.and_then(|t| t.to.as_ref()) {
        Some(To::Beside(b)) => ("no_such_pane", format!("pane {}", b.pane)),
        Some(&To::Session(id)) => ("no_such_session", format!("session {id}")),
        Some(To::TabAt(at)) => ("no_such_session", format!("session {}", at.session)),
        _ => ("bad_layout", "no target".into()),
    }
}

/// The saved layout's bytes. None if there is none that can be read.
pub fn saved(runtime_dir: &Path) -> Vec<u8> {
    let read = || -> io::Result<Vec<u8>> {
        let mut data = Vec::new();
        std::fs::File::open(runtime_dir.join(LAYOUT))?
            .take(MAX_SAVED_BYTES + 1)
            .read_to_end(&mut data)?;
        if data.len() as u64 > MAX_SAVED_BYTES {
            return Err(io::Error::other("it is too large"));
        }
        pb::ListReply::decode(&data[..]).map_err(io::Error::other)?;
        Ok(data)
    };
    read().unwrap_or_else(|e| {
        if e.kind() != io::ErrorKind::NotFound {
            eprintln!("cannot read the layout: {e}");
        }
        Vec::new()
    })
}

/// The host's identity, made the first time: 32 hex digits.
pub fn instance(runtime_dir: &Path) -> io::Result<String> {
    let path = runtime_dir.join("instance");
    if let Ok(id) = std::fs::read_to_string(&path)
        && id.len() == 32
        && id.bytes().all(|b| b.is_ascii_hexdigit())
    {
        return Ok(id);
    }
    let mut random = [0; 16];
    std::fs::File::open("/dev/urandom")?.read_exact(&mut random)?;
    let id = format!("{:032x}", u128::from_be_bytes(random));
    save_instance(runtime_dir, &id)?;
    Ok(id)
}

pub fn save_instance(runtime_dir: &Path, id: &str) -> io::Result<()> {
    let new = runtime_dir.join("instance.new");
    write_private(&new, id.as_bytes())?;
    std::fs::rename(new, runtime_dir.join("instance"))
}

impl Server {
    /// Apply `op` to the layout and save the result, which `publish` then
    /// tells the clients.
    pub fn update(
        &self,
        op: impl FnOnce(&mut Layout, &mut dyn FnMut() -> u32) -> Result<Vec<Change>, Bad>,
    ) -> Result<Update, Bad> {
        let (changes, known) = {
            let mut layout = self.layout.borrow_mut();
            let known: Vec<u32> = layout.sessions().iter().map(|s| s.session).collect();
            let changes = op(&mut layout, &mut || self.next_number())?;
            (changes, known)
        };
        if !changes.is_empty() {
            if let Err(e) = self.persist_numbers(0) {
                eprintln!("cannot save the next number: {e}");
            }
            self.number_panes();
            self.save_layout();
        }
        Ok(Update { changes, known })
    }

    pub fn publish(&self, update: Update) {
        let layout = self.layout.borrow();
        for change in update.changes {
            let (message, key) = match change {
                Change::Session(id) => {
                    let Some(session) = layout.session(id) else {
                        continue;
                    };
                    // A new session's first event stays where it is: clients
                    // add sessions in the order they hear of them.
                    let key = update.known.contains(&id).then_some((id, SESSION_KEY));
                    (event(0, pb::event::Kind::Session(session.clone())), key)
                }
                Change::Closed(id) => (
                    event(0, pb::event::Kind::SessionClosed(id)),
                    Some((id, SESSION_KEY)),
                ),
                Change::Order => {
                    let sessions = layout.sessions().iter().map(|s| s.session).collect();
                    let order = pb::SessionOrder { sessions };
                    (
                        event(0, pb::event::Kind::Order(order)),
                        Some((0, ORDER_KEY)),
                    )
                }
            };
            self.broadcast_since(SINCE, message, key);
        }
    }

    pub fn arrange(
        &self,
        op: impl FnOnce(&mut Layout, &mut dyn FnMut() -> u32) -> Result<Vec<Change>, Bad>,
    ) -> Result<(), Bad> {
        let update = self.update(op)?;
        self.publish(update);
        Ok(())
    }

    /// Each pane's session and tab, as the layout has them.
    fn number_panes(&self) {
        let layout = self.layout.borrow();
        for pane in self.panes.borrow().values() {
            if let Some((session, tab)) = layout.find(pane.id) {
                let mut info = pane.info.borrow_mut();
                (info.session, info.tab) = (session, tab);
            }
        }
    }

    pub fn save_layout(&self) {
        let dir = &self.config.runtime_dir;
        let new = dir.join("layout.new");
        if let Err(e) = write_private(&new, &self.layout.borrow().encode())
            .and_then(|()| std::fs::rename(&new, dir.join(LAYOUT)))
        {
            eprintln!("cannot save the layout: {e}");
        }
    }

    /// Refuse a `Create` whose target cannot be used, before anything starts.
    pub fn check_target(&self, target: Option<&pb::Target>) -> Result<(), Refusal> {
        let mut trial: Layout = self.layout.borrow().clone();
        // No pane has this number, and none of those taken here is kept.
        match trial.add(u32::MAX, String::new(), target, &mut || 0) {
            Ok(_) => Ok(()),
            Err(bad) => Err(refusal(bad, target_missing(target))),
        }
    }

    /// The folder of the pane that a new one goes beside, or of the first pane
    /// of the session it joins: where its program is, else the one it last
    /// reported, if that is still a folder.
    pub fn folder_of(&self, target: Option<&pb::Target>) -> Option<String> {
        let pane = match target?.to.as_ref()? {
            To::Beside(beside) => beside.pane,
            &To::Session(id) => first_pane(self.layout.borrow().session(id)?)?,
            _ => return None,
        };
        let pane = self.pane(pane)?;
        // The link to a deleted folder names no folder.
        let now = std::fs::read_link(format!("/proc/{}/cwd", pane.program_pid))
            .ok()
            .and_then(|path| path.into_os_string().into_string().ok());
        let reported = pane.info.borrow().cwd.clone();
        now.into_iter()
            .chain([reported])
            .find(|cwd| Path::new(cwd).is_dir())
    }

    pub fn place(&self, place: &pb::Place) -> Result<(), Refusal> {
        use pb::place::What;
        self.arrange(|layout, ids| layout.place(place, ids))
            .map_err(|bad| {
                let layout = self.layout.borrow();
                let missing = match place.what {
                    Some(What::Pane(p)) if layout.find(p).is_none() => {
                        ("no_such_pane", format!("pane {p}"))
                    }
                    Some(What::Tab(id))
                        if !layout
                            .sessions()
                            .iter()
                            .any(|s| s.tabs.iter().any(|t| t.tab == id)) =>
                    {
                        ("no_such_tab", format!("tab {id}"))
                    }
                    _ => target_missing(place.target.as_ref()),
                };
                refusal(bad, missing)
            })
    }

    pub fn swap(&self, swap: &pb::Swap) -> Result<(), Refusal> {
        self.arrange(|layout, _| layout.swap(swap.pane, swap.with))
            .map_err(|bad| {
                let layout = self.layout.borrow();
                let gone = [swap.pane, swap.with]
                    .into_iter()
                    .find(|&p| layout.find(p).is_none());
                let missing = gone.map_or_else(
                    || {
                        (
                            "bad_layout",
                            "a pane cannot change places with itself".into(),
                        )
                    },
                    |p| ("no_such_pane", format!("pane {p}")),
                );
                refusal(bad, missing)
            })
    }

    pub fn set_weights(&self, weights: &pb::SetWeights) -> Result<(), Refusal> {
        self.arrange(|layout, _| layout.set_weights(weights))
            .map_err(|bad| refusal(bad, ("no_such_split", format!("split {}", weights.split))))
    }

    pub fn rename(&self, rename: &pb::Rename) -> Result<(), Refusal> {
        use pb::rename::What;
        self.arrange(|layout, _| layout.rename(rename))
            .map_err(|bad| {
                let missing = match rename.what {
                    Some(What::Tab(id)) => ("no_such_tab", format!("tab {id}")),
                    Some(What::Session(id)) => ("no_such_session", format!("session {id}")),
                    None => ("bad_layout", "nothing to rename".into()),
                };
                refusal(bad, missing)
            })
    }

    pub fn move_session(&self, to: &pb::MoveSession) -> Result<(), Refusal> {
        self.arrange(|layout, _| layout.move_session(to))
            .map_err(|bad| refusal(bad, ("no_such_session", format!("session {}", to.session))))
    }

    /// End every pane of a session, or none and name the busy ones.
    pub fn end_session(&self, end: &pb::EndSession) -> Result<pb::EndSessionReply, Refusal> {
        let panes: Vec<u32> = (self.layout.borrow().panes_of(end.session))
            .ok_or_else(|| ("no_such_session", format!("session {}", end.session)))?;
        // One that has just gone has nothing left to lose.
        let panes = panes.into_iter().filter_map(|pane| self.pane(pane));
        let panes: Vec<_> = panes.collect();
        let busy: Vec<u32> = match end.force {
            true => Vec::new(),
            false => panes.iter().filter(|p| !idle(p)).map(|p| p.id).collect(),
        };
        if busy.is_empty() {
            panes.iter().for_each(|pane| pane.terminate());
        }
        Ok(pb::EndSessionReply { busy })
    }

    /// End an idle shell. Anything else is kept, in a session of its own.
    pub fn close(&self, pane: u32) -> Result<pb::CloseReply, Refusal> {
        use pb::close_reply::Result as Closed;
        let missing = || ("no_such_pane", format!("pane {pane}"));
        let found = self.pane(pane).ok_or_else(missing)?;
        if idle(&found) {
            found.terminate();
            return Ok(pb::CloseReply {
                result: Closed::Ended.into(),
                session: 0,
            });
        }
        if !self.layout.borrow().alone(pane) {
            let place = pb::Place {
                what: Some(pb::place::What::Pane(pane)),
                target: Some(pb::Target {
                    to: Some(To::NewSession(true)),
                }),
            };
            self.arrange(|layout, ids| layout.place(&place, ids))
                .map_err(|bad| refusal(bad, missing()))?;
        }
        let (session, _) = self.layout.borrow().find(pane).ok_or_else(missing)?;
        Ok(pb::CloseReply {
            result: Closed::Kept.into(),
            session,
        })
    }
}

/// An idle shell, which loses nothing by ending.
fn idle(pane: &std::rc::Rc<Pane>) -> bool {
    pane.look().is_some_and(|f| f.shell)
        && !pane.command_open()
        && !pane.just_entered()
        // Ending the shell would end a suspended editor with it.
        && !has_stopped(pane.program_pid)
}

fn first_pane(session: &pb::Session) -> Option<u32> {
    let mut node = session.tabs.first()?.root.as_ref()?;
    loop {
        match node.kind.as_ref()? {
            pb::node::Kind::Pane(p) => return Some(*p),
            pb::node::Kind::Split(s) => node = s.children.first()?,
        }
    }
}
