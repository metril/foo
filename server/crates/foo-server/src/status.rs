//! What a pane is doing, from facts about it. Pure: the clock is passed in.

use foo_proto::pb;
use foo_screen::vt::PromptKind;
use pb::attention::Kind;

use crate::front::Front;
use crate::text;

/// Longest text of a notification or a report, in bytes.
pub const MAX_TEXT: usize = 1024;
/// A bell does not replace a notification younger than this.
const NOTIFICATION_STANDS_MS: u64 = 5_000;

/// Something learnt about a pane.
pub enum Fact {
    Prompt(PromptKind, Option<i32>),
    /// The program set the title.
    Title,
    AlternateScreen(bool),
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
        Fact::Prompt(PromptKind::OutputStart, _) => {
            status.command = Some(pb::Command {
                started_ms: now_ms,
                ended_ms: None,
                exit: None,
            });
            true
        }
        Fact::Prompt(PromptKind::CommandEnd, exit) => end(status, exit, now_ms),
        // Its end was lost, or the shell sends none.
        Fact::Prompt(PromptKind::PromptStart, _) => end(status, None, now_ms),
        Fact::Prompt(PromptKind::InputStart, _) => false,
        Fact::Title => {
            let by_program = running(status) && !status.title_by_program;
            status.title_by_program |= by_program;
            by_program
        }
        Fact::AlternateScreen(on) => std::mem::replace(&mut status.full_screen, on) != on,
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

/// End the open command, if there is one.
fn end(status: &mut pb::PaneStatus, exit: Option<i32>, now_ms: u64) -> bool {
    let Some(command) = status.command.as_mut().filter(|c| c.ended_ms.is_none()) else {
        return false;
    };
    (command.ended_ms, command.exit) = (Some(now_ms), exit);
    forget(status);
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
    use PromptKind::{CommandEnd, InputStart, OutputStart, PromptStart};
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

    fn command(started: u64, ended: Option<u64>, exit: Option<i32>) -> Option<pb::Command> {
        Some(pb::Command {
            started_ms: NOW + started,
            ended_ms: ended.map(|e| NOW + e),
            exit,
        })
    }

    #[test]
    fn marks_open_and_end_a_command() {
        let start = || Fact::Prompt(OutputStart, None);
        assert_eq!(after([start()]).command, command(0, None, None));
        let ended = after([start(), Fact::Prompt(CommandEnd, Some(3))]);
        assert_eq!(ended.command, command(0, Some(1000), Some(3)));
        // A lost end: the next prompt ends it.
        let prompt = after([start(), Fact::Prompt(PromptStart, None)]);
        assert_eq!(prompt.command, command(0, Some(1000), None));
        assert_eq!(after([start(), start()]).command, command(1000, None, None));
        // Nothing is open to end.
        let mut status = pb::PaneStatus::default();
        for kind in [PromptStart, InputStart, CommandEnd] {
            assert!(!apply(&mut status, Fact::Prompt(kind, Some(0)), NOW));
        }
        assert_eq!(status, Default::default());
    }

    /// An agent, its name and a title set by a program, in an open command.
    fn busy() -> Vec<Fact> {
        vec![
            Fact::Prompt(OutputStart, None),
            Fact::Title,
            agent("x"),
            Fact::Name("n".into()),
        ]
    }

    #[test]
    fn the_end_of_a_command_clears_what_was_its() {
        let status = after(busy());
        assert!(status.title_by_program && status.agent.is_some());
        assert_eq!(status.agent_name, "n");
        for end in [CommandEnd, PromptStart] {
            let mut status = after(busy());
            assert!(apply(&mut status, Fact::Prompt(end, None), NOW));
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
        let mut status = after([front("vim", false), Fact::AlternateScreen(true)]);
        assert_eq!((&*status.program, status.full_screen), ("vim", true));
        // A name that could not be read changes nothing.
        assert!(!apply(&mut status, front("", false), NOW));
        assert!(!apply(&mut status, front("vim", false), NOW));
        assert!(!apply(&mut status, Fact::AlternateScreen(true), NOW));
        assert!(apply(&mut status, Fact::AlternateScreen(false), NOW));
        // A title counts only while a command runs.
        assert!(!apply(&mut status, Fact::Title, NOW));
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
