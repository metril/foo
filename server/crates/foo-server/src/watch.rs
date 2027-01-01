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
pub const SETTLE: Duration = Duration::from_millis(50);
/// The least time between two lookups that events ask for.
const GAP: Duration = Duration::from_millis(250);
/// What the replaceable status event of a pane is keyed by.
const STATUS_KEY: u8 = 8;

#[derive(Default)]
pub struct Watch {
    sent: Cell<Option<Instant>>,
    /// A change waits for its deadline.
    owed: Cell<bool>,
    lookups: Cell<Lookups>,
}

/// When the program is next to be looked up: at most one deadline, which later
/// requests cannot push back.
#[derive(Clone, Copy, Default)]
struct Lookups {
    last: Option<Instant>,
    due: Option<Instant>,
    /// The latest asked for that `due` is too early to serve.
    again: Option<Instant>,
}

impl Lookups {
    /// Ask for one `settle` from now or later. The deadline to keep, if none
    /// was being kept.
    fn ask(&mut self, now: Instant, settle: Duration) -> Option<Instant> {
        let want = (now + settle).max(self.last.map_or(now, |last| last + GAP));
        match self.due {
            Some(due) => {
                if want > due {
                    self.again = self.again.max(Some(want));
                }
                None
            }
            None => {
                self.due = Some(want);
                self.due
            }
        }
    }

    /// One ran at `now`. The next deadline, if one is owed.
    fn ran(&mut self, now: Instant) -> Option<Instant> {
        self.last = Some(now);
        self.due = self.again.take().map(|at| at.max(now + GAP));
        self.due
    }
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

    /// Look it up as an event asks: `settle` from now, and not too often.
    pub fn look_later(self: &Rc<Self>, settle: Duration) {
        let now = Instant::now();
        let mut lookups = self.watch.lookups.get();
        let asked = lookups.ask(now, settle);
        self.watch.lookups.set(lookups);
        let Some(mut due) = asked else { return };
        let pane = Rc::clone(self);
        let look = move |pane: &Rc<Pane>| {
            let mut lookups = pane.watch.lookups.get();
            let next = lookups.ran(Instant::now());
            pane.watch.lookups.set(lookups);
            pane.look();
            next
        };
        if due <= now {
            look(&pane);
            return;
        }
        spawn_local(async move {
            loop {
                sleep_until(due).await;
                match look(&pane) {
                    Some(next) => due = next,
                    None => break,
                }
            }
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

#[cfg(test)]
mod tests {
    use super::*;

    /// Ask at each of `asks`, run what falls due, and say when lookups ran.
    fn lookups(asks: impl IntoIterator<Item = (u64, Duration)>) -> Vec<u64> {
        let start = Instant::now();
        let at = |ms: u64| start + Duration::from_micros(ms);
        let since = |t: Instant| t.duration_since(start).as_micros() as u64;
        let (mut state, mut due, mut ran) = (Lookups::default(), None, Vec::new());
        let mut run = |state: &mut Lookups, due: &mut Option<Instant>, until| {
            while let Some(t) = due.filter(|&t| t <= until) {
                ran.push(since(t) / 1000);
                *due = state.ran(t);
            }
        };
        for (us, settle) in asks {
            run(&mut state, &mut due, at(us));
            if let Some(t) = state.ask(at(us), settle) {
                due = Some(t);
            }
            run(&mut state, &mut due, at(us));
        }
        run(&mut state, &mut due, at(3_600_000_000));
        ran
    }

    #[test]
    fn the_first_lookup_is_at_once_and_a_start_is_given_time() {
        assert_eq!(lookups([(0, Duration::ZERO)]), [0]);
        assert_eq!(lookups([(0, SETTLE)]), [50]);
        // Quiet for a while: at once again.
        assert_eq!(
            lookups([(0, Duration::ZERO), (900_000, Duration::ZERO)]),
            [0, 900]
        );
    }

    #[test]
    fn a_flood_is_looked_up_four_times_a_second() {
        let asks = (0..10_000).map(|n| (n * 100, Duration::ZERO));
        assert_eq!(lookups(asks), [0, 250, 500, 750, 1000]);
    }

    #[test]
    fn starts_close_together_still_get_their_lookup() {
        // The second is too late for the first one's lookup.
        assert_eq!(lookups([(0, SETTLE), (30_000, SETTLE)]), [50, 300]);
        // Starts that never pause push nothing back. The last, at 990 ms, is
        // served by the lookup at 1050.
        let asks = (0..34).map(|n| (n * 30_000, SETTLE));
        assert_eq!(lookups(asks), [50, 300, 550, 800, 1050]);
    }
}
