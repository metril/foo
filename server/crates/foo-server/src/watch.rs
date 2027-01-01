//! When a pane's program is looked up and its status sent: at once, or by a
//! one-shot deadline. A pane with nothing owed holds no timer.

use std::cell::Cell;
use std::rc::Rc;
use std::time::Duration;

use foo_proto::pb;
use tokio::task::spawn_local;
use tokio::time::{Instant, sleep_until};

use crate::arrange::{self, Refusal};
use crate::front::{Front, front};
use crate::pane::Pane;
use crate::server::{Server, event, now_ms};
use crate::status::{Fact, apply, running};

/// The least time between two statuses of a pane.
const BETWEEN: Duration = Duration::from_secs(1);
/// A command that starts is looked up this long after, as the shell has yet to
/// start the program.
const SETTLE: Duration = Duration::from_millis(50);
/// What the replaceable status event of a pane is keyed by.
const STATUS_KEY: u8 = 8;

#[derive(Default)]
pub struct Watch {
    sent: Cell<Option<Instant>>,
    /// A change waits for its deadline.
    owed: Cell<bool>,
    /// When to look the program up, if that is due.
    look_at: Cell<Option<Instant>>,
}

impl Pane {
    /// Take in `fact`, and tell the clients of any change.
    pub fn fact(self: &Rc<Self>, fact: Fact) {
        let changed = {
            let mut info = self.info.borrow_mut();
            let had = info.status.is_some();
            let mut status = info.status.take().unwrap_or_default();
            let changed = apply(&mut status, fact, now_ms());
            info.status = (had || changed).then_some(status);
            changed
        };
        if !changed || self.watch.owed.get() {
            return;
        }
        match self.watch.sent.get().map(|at| at + BETWEEN) {
            Some(due) if Instant::now() < due => {
                self.watch.owed.set(true);
                let pane = Rc::clone(self);
                spawn_local(async move {
                    sleep_until(due).await;
                    pane.watch.owed.set(false);
                    pane.send_status();
                });
            }
            _ => self.send_status(),
        }
    }

    /// Save the status, then send it whole.
    fn send_status(&self) {
        let Some(status) = self.info.borrow().status.clone() else {
            return;
        };
        // One that has ended has nothing more to say.
        if self.server.pane(self.id).is_none() {
            return;
        }
        self.watch.sent.set(Some(Instant::now()));
        self.save();
        let message = event(self.id, pb::event::Kind::Status(status));
        self.server
            .broadcast_since(arrange::SINCE, message, Some((self.id, STATUS_KEY)));
    }

    pub fn command_open(&self) -> bool {
        self.info.borrow().status.as_ref().is_some_and(running)
    }

    /// Look up the program in front now.
    pub fn look(self: &Rc<Self>) -> Option<Front> {
        self.server.pane(self.id)?;
        let found = front(self.program_pid)?;
        self.fact(Fact::Front(found.clone()));
        Some(found)
    }

    /// Look it up once it has had time to start.
    pub fn look_soon(self: &Rc<Self>) {
        let mut at = Instant::now() + SETTLE;
        if self.watch.look_at.replace(Some(at)).is_some() {
            return;
        }
        let pane = Rc::clone(self);
        spawn_local(async move {
            loop {
                sleep_until(at).await;
                // Asked again meanwhile: wait for the later one.
                match pane.watch.look_at.get() {
                    Some(later) if later > at => at = later,
                    _ => break,
                }
            }
            pane.watch.look_at.set(None);
            pane.look();
        });
    }
}

impl Server {
    /// Take an agent's report, or a name for it.
    pub fn report(&self, report: pb::Report) -> Result<(), Refusal> {
        use pb::report::What;
        let bad = || ("bad_request", "nothing to report".into());
        let fact = match report.what.ok_or_else(bad)? {
            What::Agent(agent) if agent.state() == pb::agent::State::Unspecified => {
                return Err(bad());
            }
            What::Agent(agent) => Fact::Agent(agent),
            What::Name(name) => Fact::Name(name),
        };
        let pane = report.pane;
        let found = self
            .pane(pane)
            .ok_or_else(|| ("no_such_pane", format!("pane {pane}")))?;
        let reported = matches!(fact, Fact::Agent(_));
        found.fact(fact);
        if reported {
            found.look();
        }
        Ok(())
    }
}
