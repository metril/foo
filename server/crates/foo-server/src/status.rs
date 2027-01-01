//! What a pane is doing, from facts about it. Pure: the clock is passed in.

use foo_proto::pb;
use foo_screen::State as Screen;
use pb::attention::Kind;

use crate::front::Front;
use crate::text;

/// Longest text of a notification or a report, in bytes.
pub const MAX_TEXT: usize = 1024;
/// A bell does not replace a notification younger than this.
const NOTIFICATION_STANDS_MS: u64 = 5_000;

/// Something learnt about a pane.
pub enum Fact {
    /// The shell's marks and the screen, as they now are.
    /// With whether a title of the same write was set while a command was open.
    Screen(Screen, bool),
    /// The program set the title; whether a command was then open, if the
    /// same write said.
    Title(Option<bool>),
    Bell,
    Notification(String),
    Front(Front),
    Agent(pb::Agent),
    Name(String),
}

/// Whether a command mark is open.
pub fn running(status: &pb::PaneStatus) -> bool {
    status
        .command
        .as_ref()
        .is_some_and(|c| c.ended_ms.is_none())
}

/// Take `fact` into `status`; whether anything changed.
pub fn apply(status: &mut pb::PaneStatus, fact: Fact, now_ms: u64) -> bool {
    match fact {
        Fact::Screen(screen, titled) => {
            let alternate = screen.alternate;
            let switched = std::mem::replace(&mut status.full_screen, alternate) != alternate;
            command(status, screen, titled, now_ms) | switched
        }
        Fact::Title(ran) => {
            let by_program = ran.unwrap_or_else(|| running(status)) && !status.title_by_program;
            status.title_by_program |= by_program;
            by_program
        }
        Fact::Bell => {
            let stands = status.attention.as_ref().is_some_and(|a| {
                a.kind() == Kind::Notification
                    && now_ms.saturating_sub(a.at_ms) < NOTIFICATION_STANDS_MS
            });
            !stands && attend(status, Kind::Bell, String::new(), now_ms)
        }
        Fact::Notification(text) => {
            let text = text::clean(&text, MAX_TEXT);
            attend(status, Kind::Notification, text, now_ms)
        }
        Fact::Front(front) => {
            let mut changed = !front.program.is_empty() && status.program != front.program;
            if changed {
                status.program = front.program;
            }
            // An agent killed without shell integration.
            if front.shell && !running(status) {
                changed |= forget(status);
            }
            changed
        }
        Fact::Agent(mut agent) => {
            agent.text = text::clean(&agent.text, MAX_TEXT);
            agent.at_ms = now_ms;
            let agent = Some(agent);
            let changed = status.agent != agent;
            status.agent = agent;
            changed
        }
        Fact::Name(name) => {
            let name = text::clean(&name, text::MAX_NAME);
            let changed = status.agent_name != name;
            status.agent_name = name;
            changed
        }
    }
}

/// Clear what belonged to the program that ran; whether there was anything.
fn forget(status: &mut pb::PaneStatus) -> bool {
    let had = status.agent.is_some() || !status.agent_name.is_empty() || status.title_by_program;
    status.agent = None;
    status.agent_name.clear();
    status.title_by_program = false;
    had
}

/// Bring the command up to what the screen knows; whether it changed.
fn command(status: &mut pb::PaneStatus, screen: Screen, titled: bool, now_ms: u64) -> bool {
    // The shell has sent no mark.
    if screen.number == 0 {
        return false;
    }
    let was_open = running(status);
    let number = status.command.as_ref().map(|c| c.number);
    let new = number != Some(screen.number);
    let ended = (!screen.open).then_some(now_ms);
    match &mut status.command {
        Some(c) if c.number == screen.number && c.ended_ms.is_none() => {
            if screen.open {
                return false;
            }
            (c.ended_ms, c.exit) = (ended, screen.exit);
        }
        Some(c) if c.number == screen.number && !screen.open => return false,
        command => {
            *command = Some(pb::Command {
                started_ms: now_ms,
                ended_ms: ended,
                exit: screen.exit,
                number: screen.number,
            });
        }
    }
    // One that ended takes what was its with it.
    if was_open || ended.is_some() {
        forget(status);
        // The title may be the new command's, told before it was.
        status.title_by_program = titled && new && screen.open;
    }
    true
}

fn attend(status: &mut pb::PaneStatus, kind: Kind, text: String, at_ms: u64) -> bool {
    let attention = Some(pb::Attention {
        kind: kind.into(),
        text,
        at_ms,
    });
    let changed = status.attention != attention;
    status.attention = attention;
    changed
}

#[cfg(test)]
mod tests {
    use super::*;
    use pb::agent::State;

    const NOW: u64 = 1_000_000;

    fn front(program: &str, shell: bool) -> Fact {
        Fact::Front(Front {
            shell,
            program: program.into(),
        })
    }

    fn agent(text: &str) -> Fact {
        Fact::Agent(pb::Agent {
            state: State::Working.into(),
            text: text.into(),
            at_ms: 7,
        })
    }

    /// The status after `facts`, the nth at `NOW + n` seconds.
    fn after(facts: impl IntoIterator<Item = Fact>) -> pb::PaneStatus {
        let mut status = pb::PaneStatus::default();
        for (n, fact) in facts.into_iter().enumerate() {
            apply(&mut status, fact, NOW + n as u64 * 1000);
        }
        status
    }

    fn command(n: u32, started: u64, ended: Option<u64>, exit: Option<i32>) -> Option<pb::Command> {
        Some(pb::Command {
            number: n,
            started_ms: NOW + started,
            ended_ms: ended.map(|e| NOW + e),
            exit,
        })
    }

    fn screen(number: u32, open: bool, exit: Option<i32>) -> Fact {
        Fact::Screen(
            Screen {
                number,
                open,
                exit,
                alternate: false,
            },
            false,
        )
    }

    #[test]
    fn a_command_follows_what_the_screen_knows() {
        let start = || screen(1, true, None);
        assert_eq!(after([start()]).command, command(1, 0, None, None));
        let ended = after([start(), screen(1, false, Some(3))]);
        assert_eq!(ended.command, command(1, 0, Some(1000), Some(3)));
        // One that started and ended unseen.
        let unseen = after([
            start(),
            screen(1, false, Some(0)),
            screen(2, false, Some(0)),
        ]);
        assert_eq!(unseen.command, command(2, 2000, Some(2000), Some(0)));
        let next = after([start(), screen(2, true, None)]);
        assert_eq!(next.command, command(2, 1000, None, None));
        // The same again changes nothing, and no mark at all is no command.
        for (mut status, same) in [
            (after([start()]), start()),
            (ended, screen(1, false, Some(3))),
            (Default::default(), screen(0, false, None)),
        ] {
            assert!(!apply(&mut status, same, NOW + 9000));
        }
    }

    /// An agent, its name and a title set by a program, in an open command.
    fn busy() -> Vec<Fact> {
        vec![
            screen(1, true, None),
            Fact::Title(None),
            agent("x"),
            Fact::Name("n".into()),
        ]
    }

    #[test]
    fn the_end_of_a_command_clears_what_was_its() {
        let status = after(busy());
        assert!(status.title_by_program && status.agent.is_some());
        assert_eq!(status.agent_name, "n");
        for end in [screen(1, false, None), screen(2, true, None)] {
            let mut status = after(busy());
            assert!(apply(&mut status, end, NOW));
            assert!(!status.title_by_program && status.agent.is_none());
            assert_eq!(status.agent_name, "");
        }
    }

    #[test]
    fn the_shell_in_front_clears_an_agent_only_without_an_open_command() {
        let open = after(busy().into_iter().chain([front("bash", true)]));
        assert!(open.agent.is_some());
        let idle = [agent("x"), Fact::Name("n".into())];
        let killed = after(idle.into_iter().chain([front("bash", true)]));
        assert!(killed.agent.is_none());
        assert_eq!((killed.agent_name.as_str(), &*killed.program), ("", "bash"));
        let other = after([agent("x"), front("claude", false)]);
        assert!(other.agent.is_some());
    }

    #[test]
    fn the_program_in_front_and_the_screen_are_kept() {
        let full = |alternate| {
            let screen = Screen {
                alternate,
                ..Default::default()
            };
            Fact::Screen(screen, false)
        };
        let mut status = after([front("vim", false), full(true)]);
        assert_eq!((&*status.program, status.full_screen), ("vim", true));
        // A name that could not be read changes nothing.
        assert!(!apply(&mut status, front("", false), NOW));
        assert!(!apply(&mut status, front("vim", false), NOW));
        assert!(!apply(&mut status, full(true), NOW));
        assert!(apply(&mut status, full(false), NOW));
        // A title counts only while a command runs, or ran as it was set.
        assert!(!apply(&mut status, Fact::Title(None), NOW));
        assert!(!apply(&mut status, Fact::Title(Some(false)), NOW));
        assert!(apply(&mut status, Fact::Title(Some(true)), NOW));
    }

    #[test]
    fn a_new_bell_does_not_replace_a_young_notification() {
        let bell = |at| {
            let kind = Kind::Bell.into();
            Some(pb::Attention {
                kind,
                text: String::new(),
                at_ms: at,
            })
        };
        assert_eq!(after([Fact::Bell]).attention, bell(NOW));
        assert_eq!(after([Fact::Bell, Fact::Bell]).attention, bell(NOW + 1000));
        let mut status = after([Fact::Bell, Fact::Notification("a: b".into())]);
        let note = status.attention.clone().unwrap();
        assert_eq!((note.kind(), &*note.text), (Kind::Notification, "a: b"));
        assert_eq!(note.at_ms, NOW + 1000);
        assert!(!apply(&mut status, Fact::Bell, note.at_ms + 4999));
        assert!(apply(&mut status, Fact::Bell, note.at_ms + 5000));
        assert_eq!(status.attention, bell(note.at_ms + 5000));
    }

    #[test]
    fn reports_are_stamped_and_cleaned() {
        let long = format!("a\x1b\u{202e}\n{}", "é".repeat(2000));
        let status = after([
            agent(&long),
            Fact::Name(long.clone()),
            Fact::Notification(long.clone()),
        ]);
        let agent = status.agent.unwrap();
        assert_eq!(agent.at_ms, NOW);
        for (text, max) in [
            (&agent.text, MAX_TEXT),
            (&status.agent_name, text::MAX_NAME),
            (&status.attention.unwrap().text, MAX_TEXT),
        ] {
            assert!(text.starts_with("aé") && text.len() <= max && text.len() > max - 2);
        }
    }
}
