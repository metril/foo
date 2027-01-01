//! What each pane is doing, as clients that are not attached hear it.

mod common;

use std::time::{Duration, Instant};

use common::*;
use foo_proto::pb;
use pb::agent::State;
use pb::attention::Kind;

const OUTPUT: &str = r"printf '\033]133;C\007'";
const END: &str = r"printf '\033]133;D;3\007'";
const QUIET: Duration = Duration::from_millis(1500);

/// The statuses heard of `pane`, oldest first.
fn statuses(c: &Client, pane: u32) -> impl Iterator<Item = &pb::PaneStatus> {
    c.events()
        .filter(move |e| e.pane == pane)
        .filter_map(|e| match &e.kind {
            Some(Event::Status(s)) => Some(s),
            _ => None,
        })
}

/// Wait for the latest status of `pane` to satisfy `f`.
fn status(c: &mut Client, pane: u32, f: impl Fn(&pb::PaneStatus) -> bool) -> pb::PaneStatus {
    c.until("a status", |c| {
        statuses(c, pane).last().filter(|s| f(s)).cloned()
    })
}

fn listed(c: &mut Client, pane: u32) -> Option<pb::PaneStatus> {
    let info = c.list().into_iter().find(|p| p.pane == pane);
    info.expect("the pane").status
}

fn report(c: &mut Client, pane: u32, what: pb::report::What) -> Reply {
    c.request(Request::Report(pb::Report {
        pane,
        what: Some(what),
    }))
}

fn agent(text: &str) -> pb::report::What {
    pb::report::What::Agent(pb::Agent {
        state: State::Waiting.into(),
        text: text.into(),
        at_ms: 1,
    })
}

fn open(s: &pb::PaneStatus) -> bool {
    s.command.as_ref().is_some_and(|c| c.ended_ms.is_none())
}

fn close(c: &mut Client, pane: u32) -> pb::close_reply::Result {
    match c.request(Request::Close(pb::Close { pane })) {
        Reply::CloseReply(r) => r.result(),
        other => panic!("{other:?}"),
    }
}

/// The server's screen processes. Their environment is empty, so they are
/// found as its children.
fn screens(fx: &Fixture) -> Vec<i32> {
    let tasks = format!("/proc/{0}/task/{0}/children", fx.pid());
    let children = std::fs::read_to_string(tasks).unwrap();
    (children.split_whitespace())
        .map(|pid| pid.parse().unwrap())
        .filter(|pid| {
            let line = std::fs::read(format!("/proc/{pid}/cmdline")).unwrap_or_default();
            line.ends_with(b"\0screen\0")
        })
        .collect()
}

#[test]
fn a_command_is_seen_to_run_and_end_with_its_status() {
    let fx = Fixture::new();
    let mut c = fx.connect();
    let mut old = Client::speaking(&fx.socket(), COMMIT, true, (1, 2));
    let pane = c.create(&format!("{OUTPUT}; read x; {END}; read y"));
    let started = status(&mut c, pane, open).command.unwrap();
    assert!(started.started_ms > 1_700_000_000_000);
    // The program is looked up a moment after.
    status(&mut c, pane, |s| s.program == "sh");
    c.attach_with(pb::Attach {
        read_only: false,
        ..attach(pane)
    });
    c.input(pane, b"\n");
    let ended = status(&mut c, pane, |s| !open(s)).command.unwrap();
    assert_eq!(ended.exit, Some(3));
    assert!(ended.ended_ms.unwrap() >= started.started_ms);
    assert_eq!(listed(&mut c, pane).unwrap().command, Some(ended));
    // An older client hears and lists nothing of it.
    assert_eq!(listed(&mut old, pane), None);
    assert_eq!(statuses(&old, pane).count(), 0);
}

#[test]
fn an_open_command_keeps_a_shell_that_is_closed() {
    let fx = Fixture::new();
    let mut c = fx.connect();
    let pane = c.create_argv("p", &["/bin/sh"]);
    c.attach(pane);
    // The shell itself stays in front, as in a loop of builtins.
    c.input(pane, format!("{OUTPUT}; read x; {END}\n").as_bytes());
    status(&mut c, pane, open);
    assert_eq!(close(&mut c, pane), pb::close_reply::Result::Kept);
    c.input(pane, b"\n");
    status(&mut c, pane, |s| !open(s));
    assert_eq!(close(&mut c, pane), pb::close_reply::Result::Ended);
    c.exit(pane);
}

#[test]
fn a_full_screen_program_is_named() {
    let fx = Fixture::new();
    let mut c = fx.connect();
    let pane = c.create("stty -echo; exec cat");
    c.attach(pane);
    c.input(pane, b"\x1b[?1049h\n");
    status(&mut c, pane, |s| s.full_screen && s.program == "cat");
    c.input(pane, b"\x1b[?1049l\n");
    status(&mut c, pane, |s| !s.full_screen);
}

#[test]
fn a_bell_reaches_a_client_that_is_not_attached() {
    let fx = Fixture::new();
    let mut c = fx.connect();
    let pane = c.create(r"printf '\a'; exec cat");
    let s = status(&mut c, pane, |s| s.attention.is_some());
    assert_eq!(s.attention.unwrap().kind(), Kind::Bell);
    assert_eq!(s.command, None);
    assert!(!c.panes[&pane].in_snapshot && c.panes[&pane].attached.is_none());
}

#[test]
fn a_notification_keeps_its_text() {
    let fx = Fixture::new();
    let mut c = fx.connect();
    let pane = c.create(r"printf '\033]777;notify;build;it passed\007\a'; exec cat");
    let note = status(&mut c, pane, |s| s.attention.is_some())
        .attention
        .unwrap();
    assert_eq!(
        (note.kind(), &*note.text),
        (Kind::Notification, "build: it passed")
    );
}

#[test]
fn a_bell_flood_sends_one_status_a_second() {
    let fx = Fixture::new();
    let mut c = fx.connect();
    // 100,020 bells over 3 s or more.
    let pane = c.create(
        "read x; i=0; while [ $i -lt 30 ]; do i=$((i+1)); \
         head -c 3334 /dev/zero | tr '\\0' '\\007'; sleep 0.1; done; echo done; read y",
    );
    c.attach(pane);
    c.input(pane, b"\n");
    let start = Instant::now();
    c.see(pane, "done");
    let took = start.elapsed();
    c.listen(QUIET);
    let heard: Vec<_> = statuses(&c, pane).cloned().collect();
    let most = took.as_secs().max(3) as usize + 2;
    assert!(
        (3..=most).contains(&heard.len()),
        "{} in {took:?}",
        heard.len()
    );
    // The last one arrived.
    assert_eq!(heard.last(), listed(&mut c, pane).as_ref());
}

#[test]
fn an_idle_pane_sends_nothing() {
    let fx = Fixture::new();
    let mut c = fx.connect();
    let pane = c.create(r"printf '\a'; printf '\033]133;C\007'; printf '\a'; exec cat");
    status(&mut c, pane, open);
    c.listen(QUIET);
    // The one thread that runs everything.
    let switches = || {
        let status =
            std::fs::read_to_string(format!("/proc/{0}/task/{0}/status", fx.pid())).unwrap();
        let line = status.lines().find(|l| l.starts_with("voluntary_ctxt"));
        line.expect("a count").to_owned()
    };
    let (bytes, woken) = (c.received, switches());
    c.listen(Duration::from_secs(2));
    assert_eq!((c.received, switches()), (bytes, woken));
}

#[test]
fn an_agent_report_is_cleared_when_it_ends() {
    let fx = Fixture::new();
    let mut c = fx.connect();
    let pane = c.create(&format!("{OUTPUT}; read x; {END}; exec cat"));
    status(&mut c, pane, open);
    let done = Reply::Done(pb::Done {});
    assert_eq!(report(&mut c, pane, agent("allow?")), done);
    assert_eq!(
        report(&mut c, pane, pb::report::What::Name("review".into())),
        done
    );
    let s = status(&mut c, pane, |s| s.agent_name == "review");
    let heard = s.agent.unwrap();
    assert_eq!((heard.state(), &*heard.text), (State::Waiting, "allow?"));
    assert!(heard.at_ms > 1_700_000_000_000);
    c.attach(pane);
    c.input(pane, b"\n");
    let s = status(&mut c, pane, |s| !open(s));
    assert_eq!((s.agent, &*s.agent_name), (None, ""));

    assert_eq!(
        c.refused(Request::Report(pb::Report { pane, what: None })),
        "bad_request"
    );
    let unknown = pb::report::What::Agent(pb::Agent::default());
    let refused = |c: &mut Client, pane, what| {
        c.refused(Request::Report(pb::Report {
            pane,
            what: Some(what),
        }))
    };
    assert_eq!(refused(&mut c, pane, unknown), "bad_request");
    assert_eq!(refused(&mut c, 999, agent("")), "no_such_pane");
}

#[test]
fn nothing_is_repeated_after_a_restart() {
    let mut fx = Fixture::new();
    let mut c = fx.connect();
    let pane = c.create(r"stty -echo; printf '\033]777;notify;a;b\007'; exec cat");
    let bell = c.create(r"printf '\a'; exec cat");
    let before = status(&mut c, pane, |s| s.attention.is_some()).attention;
    // Killed as soon as the bell is heard.
    let rung = status(&mut c, bell, |s| s.attention.is_some()).attention;
    fx.kill_server();
    fx.start();
    let mut c = fx.connect();
    let check = |c: &mut Client, say: &str| {
        // New output is parsed only after the old.
        c.input(pane, format!("{say}\n").as_bytes());
        c.see(pane, say);
        c.listen(QUIET);
        assert_eq!(listed(c, pane).unwrap().attention, before);
        assert_eq!(listed(c, bell).unwrap().attention, rung);
        for s in statuses(c, pane).chain(statuses(c, bell)) {
            assert!(s.attention == before || s.attention == rung, "{s:?}");
        }
    };
    c.attach(pane);
    check(&mut c, "after the server");
    // The same when a screen process is replaced.
    let screens = screens(&fx);
    assert_eq!(screens.len(), 2);
    for pid in screens {
        unsafe { libc::kill(pid, libc::SIGKILL) };
    }
    check(&mut c, "after the screen");
}

#[test]
fn a_status_not_yet_sent_is_saved_when_the_server_stops() {
    let mut fx = Fixture::new();
    let mut c = fx.connect();
    let pane = c.create("exec cat");
    let done = Reply::Done(pb::Done {});
    // The first is sent at once, and the second is owed for a second.
    assert_eq!(report(&mut c, pane, agent("first")), done);
    assert_eq!(report(&mut c, pane, agent("second")), done);
    unsafe { libc::kill(fx.pid() as i32, libc::SIGTERM) };
    fx.wait_exit();
    fx.start();
    let status = listed(&mut fx.connect(), pane).unwrap();
    assert_eq!(status.agent.unwrap().text, "second");
}

#[test]
fn hostile_text_is_cleaned() {
    let fx = Fixture::new();
    let mut c = fx.connect();
    let pane = c.create(&format!("{OUTPUT}; exec cat"));
    status(&mut c, pane, open);
    let long = format!("a\u{1b}]0;\u{202e}\n{}", "x".repeat(100_000));
    report(&mut c, pane, agent(&long));
    report(&mut c, pane, pb::report::What::Name(long));
    let s = status(&mut c, pane, |s| !s.agent_name.is_empty());
    let text = s.agent.unwrap().text;
    assert_eq!((text.len(), &text[..5]), (1024, "a]0;x"));
    assert_eq!((s.agent_name.len(), &s.agent_name[..5]), (256, "a]0;x"));
}

#[test]
fn a_title_of_a_command_that_starts_as_another_ends_is_the_programs() {
    let fx = Fixture::new();
    let mut c = fx.connect();
    // One write ends a command, starts the next and sets its title.
    let pane = c.create(
        "printf '\\033]133;C\\007'; read x; \
         printf '\\033]133;D\\007\\033]133;A\\007\\033]133;C\\007\\033]2;program\\007'; exec cat",
    );
    status(&mut c, pane, open);
    c.attach(pane);
    c.input(pane, b"\n");
    let s = status(&mut c, pane, |s| {
        s.command.as_ref().is_some_and(|c| c.number == 2)
    });
    assert!(s.title_by_program, "{s:?}");
}

/// A server killed, with its screens or not, just after a short command ended.
fn crash_after_a_command(screens_too: bool) {
    let mut fx = Fixture::new();
    let mut c = fx.connect();
    let pane = c.create_argv("p", &["/bin/sh"]);
    c.attach(pane);
    c.input(
        pane,
        format!("{OUTPUT}; sleep 0.2; {END}; echo E\"\"ND\n").as_bytes(),
    );
    status(&mut c, pane, open);
    c.see(pane, "END");
    // Handled by the screen, and still owed to the clients.
    c.listen(Duration::from_millis(200));
    let screens = screens(&fx);
    fx.kill_server();
    if screens_too {
        for pid in screens {
            // It may have gone with the server.
            unsafe { libc::kill(pid, libc::SIGKILL) };
        }
    }
    fx.start();
    let mut c = fx.connect();
    wait_for("the command to have ended", || {
        let command = listed(&mut c, pane)?.command?;
        (command.ended_ms.is_some() && command.exit == Some(3)).then_some(())
    });
    assert_eq!(close(&mut c, pane), pb::close_reply::Result::Ended);
}

#[test]
fn a_command_that_ended_is_ended_after_the_server_is_killed() {
    crash_after_a_command(false);
}

#[test]
fn a_command_that_ended_is_ended_after_all_is_killed() {
    crash_after_a_command(true);
}

#[test]
fn marks_are_not_lost_among_notifications() {
    let fx = Fixture::new();
    let mut c = fx.connect();
    // One write.
    let pane = c.create(
        "n=$(printf '\\033]9;n\\007'); s=; i=0; while [ $i -lt 300 ]; do i=$((i+1)); s=$s$n; done; \
         printf '\\033]133;C\\007%s\\033]133;D;3\\007\\033]133;A\\007' \"$s\"; exec cat",
    );
    let s = status(&mut c, pane, |s| s.command.is_some() && !open(s));
    assert_eq!(s.command.unwrap().exit, Some(3));
}

#[test]
fn a_title_set_before_a_command_is_the_shells() {
    let fx = Fixture::new();
    let mut c = fx.connect();
    let pane = c.create(
        "printf '\\033]2;prompt\\007\\033]133;C\\007'; read x; printf '\\033]2;program\\007'; exec cat",
    );
    status(&mut c, pane, open);
    // All of that write is taken in.
    c.listen(QUIET);
    assert!(!listed(&mut c, pane).unwrap().title_by_program);
    c.attach(pane);
    c.input(pane, b"\n");
    status(&mut c, pane, |s| s.title_by_program);
}
