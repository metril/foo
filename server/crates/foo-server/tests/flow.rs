//! Replay, flow control, slow and stuck peers, and idle behaviour.

mod common;

use std::time::Duration;

use common::*;
use foo_proto::pb;

/// Lines `a` to `b`, as a terminal in its usual mode prints them.
fn lines(a: u32, b: u32) -> Vec<u8> {
    (a..=b)
        .flat_map(|i| format!("{i}\r\n").into_bytes())
        .collect()
}

#[test]
fn reconnecting_resumes_without_lost_or_repeated_output() {
    let fx = Fixture::new();
    let mut c = fx.connect();
    let go = fx.dir.join("go");
    let pane = c.create(&format!(
        "stty -echo; seq 1 100; read x; seq 101 2000; : > {}; exec cat",
        go.display()
    ));
    c.attach_with(pb::Attach {
        have_seq: Some(0),
        ..attach(pane)
    });
    c.see(pane, "\n100\r\n");
    let (mut seen, seq) = (c.panes[&pane].output.clone(), c.panes[&pane].seq);
    assert_eq!(
        c.panes[&pane].attached.as_ref().unwrap().mode(),
        Mode::Replay
    );
    // The link drops; the program carries on.
    c.input(pane, b"\n");
    drop(c);
    wait_for("output with nobody attached", || go.exists().then_some(()));
    let mut c = fx.connect();
    let attached = c.attach_with(pb::Attach {
        have_seq: Some(seq),
        ..attach(pane)
    });
    assert_eq!((attached.mode(), attached.start_seq), (Mode::Replay, seq));
    c.see(pane, "\n2000\r\n");
    seen.extend_from_slice(&c.panes[&pane].output);
    assert_eq!(seen, lines(1, 2000));
}

#[test]
fn a_gap_too_large_to_replay_is_a_snapshot() {
    let fx = Fixture::new();
    let mut c = fx.connect();
    let pane = c.create("seq 1 400000; echo end; exec cat");
    let mut watch = fx.connect();
    watch.attach(pane);
    watch.see(pane, "end");
    let attached = c.attach_with(pb::Attach {
        have_seq: Some(10),
        ..attach(pane)
    });
    assert_eq!(attached.mode(), Mode::Snapshot);
    assert!(attached.start_seq > 2_000_000);
    let text = screen_text(&c.panes[&pane]).unwrap();
    assert!(text.contains("end"));
    // 2,000 lines of history by default.
    assert!(text.contains("\n399000\n") && !text.contains("\n391000\n"));
    // More can be asked for.
    let mut more = fx.connect();
    more.attach_with(pb::Attach {
        history_lines: 100_000,
        ..attach(pane)
    });
    assert!(
        screen_text(&more.panes[&pane])
            .unwrap()
            .contains("\n305000\n")
    );
}

#[test]
fn a_client_that_stops_reading_stalls_nothing_and_restarts_from_a_snapshot() {
    let fx = Fixture::new();
    let mut slow = fx.connect();
    let done = fx.dir.join("done");
    let pane = slow.create(&format!(
        "stty -echo; read x; seq 1 1000000; : > {}; echo end; exec cat",
        done.display()
    ));
    slow.attach(pane);
    let mut fast = fx.connect();
    fast.attach(pane);
    fast.input(pane, b"\n");
    // `slow` reads nothing at all, yet the program finishes and `fast` sees it.
    wait_for("the program", || done.exists().then_some(()));
    fast.see(pane, "end");
    let rss = vm(fx.pid(), "VmRSS:");
    assert!(rss < 80 << 10, "server holds {rss} KiB");
    slow.until("a restart", |c| {
        let p = &c.panes[&pane];
        (p.attaches > 1 && !p.in_snapshot && screen_text(p).is_some_and(|t| t.contains("end")))
            .then_some(())
    });
    let restarted = slow
        .messages
        .iter()
        .any(|m| m.id == 0 && matches!(&m.body, Some(Reply::Attached(_))));
    assert!(restarted);
    // Still live afterwards.
    slow.input(pane, b"after\n");
    slow.see(pane, "after");
}

fn vm(pid: u32, field: &str) -> u64 {
    std::fs::read_to_string(format!("/proc/{pid}/status"))
        .unwrap()
        .lines()
        .find_map(|l| l.strip_prefix(field))
        .and_then(|v| v.split_whitespace().next()?.parse().ok())
        .unwrap()
}

#[test]
fn without_acknowledgements_at_most_a_window_is_sent() {
    let fx = Fixture::new();
    let mut c = fx.connect();
    c.ack = false;
    let done = fx.dir.join("done");
    let pane = c.create(&format!(
        "stty -echo; read x; seq 1 600000; : > {}; exec cat",
        done.display()
    ));
    c.attach(pane);
    let start = c.panes[&pane].seq;
    c.input(pane, b"\n");
    wait_for("the program", || done.exists().then_some(()));
    // A reply proves everything queued before it has arrived.
    c.list();
    c.list();
    let sent = c.panes[&pane].seq - start;
    assert!(sent <= (1 << 20) + (64 << 10), "{sent}");
    assert_eq!(c.panes[&pane].attaches, 1);
    // Catching up brings a newer screen, and what the server had yet to read.
    c.ack = true;
    let seq = c.panes[&pane].seq;
    c.ack(pane, seq);
    c.until("a snapshot", |c| {
        (c.panes[&pane].attaches > 1 && !c.panes[&pane].in_snapshot).then_some(())
    });
    c.see(pane, "600000");
}

#[test]
fn a_program_that_reads_nothing_delays_no_one_and_its_input_is_bounded() {
    let fx = Fixture::new();
    let mut c = fx.connect();
    let stuck = c.create("stty raw -echo; printf up; exec sleep 1000");
    let other = c.create("exec cat");
    c.attach(stuck);
    c.see(stuck, "up");
    c.attach(other);
    let chunk = vec![b'x'; 256 << 10];
    for _ in 0..40 {
        c.input(stuck, &chunk);
    }
    c.input(other, b"alive\n");
    c.see(other, "alive\r\nalive");
    let dropped = c
        .messages
        .iter()
        .filter(|m| matches!(&m.body, Some(Reply::Error(e)) if e.code == "input_dropped"))
        .count();
    assert_eq!(dropped, 1);
    assert!(vm(fx.pid(), "VmRSS:") < 60 << 10);
    // It can still be ended.
    c.send(Request::Kill(pb::Kill { pane: stuck }));
    c.exit(stuck);
}

/// Times every thread of `pid` has gone to sleep or been preempted.
fn switches(pid: u32) -> u64 {
    std::fs::read_dir(format!("/proc/{pid}/task"))
        .unwrap()
        .filter_map(|t| std::fs::read_to_string(t.ok()?.path().join("status")).ok())
        .flat_map(|s| {
            s.lines()
                .filter(|l| l.contains("ctxt_switches"))
                .filter_map(|l| l.split_whitespace().nth(1)?.parse::<u64>().ok())
                .collect::<Vec<_>>()
        })
        .sum()
}

#[test]
fn an_idle_server_with_panes_and_a_client_never_wakes() {
    let fx = Fixture::new();
    let mut c = fx.connect();
    for _ in 0..3 {
        let pane = c.create("echo up; exec cat");
        c.attach(pane);
        c.see(pane, "up");
    }
    // Blocking threads used to start holders leave after ten idle seconds, so
    // wait for a quiet stretch rather than the first instant.
    wait_for("a quiet second", || {
        let before = switches(fx.pid());
        std::thread::sleep(Duration::from_secs(1));
        (switches(fx.pid()) == before).then_some(())
    });
}

#[test]
fn attaching_during_a_flood_shows_a_screen_and_stays_in_step() {
    let fx = Fixture::new();
    let mut a = fx.connect();
    let flood = a.create("exec yes flooding");
    let quiet = a.create("exec cat");
    a.attach(quiet);
    let mut b = fx.connect();
    b.attach(flood);
    b.until("several restarts or plenty of output", |c| {
        let p = &c.panes[&flood];
        (p.attaches > 1 || p.output.len() > 4 << 20).then_some(())
    });
    // Other panes are not held up, and the flooding one can be ended.
    a.input(quiet, b"echo\n");
    a.see(quiet, "echo\r\necho");
    a.send(Request::Kill(pb::Kill { pane: flood }));
    a.exit(flood);
    b.exit(flood);
    assert!(vm(fx.pid(), "VmRSS:") < 100 << 10);
}

#[test]
fn a_replay_carries_the_size_changes_in_their_places() {
    let fx = Fixture::new();
    let mut a = fx.connect();
    let pane = a.create("stty -echo; printf one; while read x; do stty size; done");
    a.attach_with(pb::Attach {
        have_seq: Some(0),
        ..attach(pane)
    });
    a.see(pane, "one");
    let seq = a.panes[&pane].seq;
    a.send(Request::Resize(pb::Resize {
        pane,
        cols: 50,
        rows: 12,
        ..Default::default()
    }));
    a.input(pane, b"\n");
    a.see(pane, "12 50");
    let mut b = fx.connect();
    let attached = b.attach_with(pb::Attach {
        cols: 50,
        rows: 12,
        have_seq: Some(0),
        ..attach(pane)
    });
    assert_eq!(
        (attached.mode(), attached.cols, attached.rows),
        (Mode::Replay, 80, 24)
    );
    b.see(pane, "12 50");
    let sizes = &b.panes[&pane].sizes;
    assert_eq!(sizes.len(), 1, "{sizes:?}");
    assert_eq!((sizes[0].0, sizes[0].1, sizes[0].2), (seq as usize, 50, 12));
}

#[test]
fn a_crashed_screen_process_is_invisible_to_clients() {
    let fx = Fixture::new();
    let mut c = fx.connect();
    let pane = c.create("echo before; exec cat");
    c.attach(pane);
    c.see(pane, "before");
    let screens = children(fx.pid());
    assert_eq!(screens.len(), 1, "{screens:?}");
    unsafe { libc::kill(screens[0], libc::SIGKILL) };
    c.input(pane, b"after\n");
    c.see(pane, "after\r\nafter");
    let mut fresh = fx.connect();
    fresh.attach(pane);
    // In the snapshot, or following it while the new screen still catches up.
    fresh.see(pane, "before");
    fresh.see(pane, "after");
}

/// Live children of `pid`, of any of its threads.
fn children(pid: u32) -> Vec<i32> {
    std::fs::read_dir(format!("/proc/{pid}/task"))
        .unwrap()
        .filter_map(|t| std::fs::read_to_string(t.ok()?.path().join("children")).ok())
        .flat_map(|s| {
            s.split_whitespace()
                .filter_map(|c| c.parse().ok())
                .collect::<Vec<_>>()
        })
        .collect()
}

#[test]
fn a_replay_says_where_what_was_already_held_ends() {
    let fx = Fixture::new();
    let mut watch = fx.connect();
    let pane = watch.create("stty -echo; echo one; read x; seq 1 100; exec cat");
    let first = watch.attach(pane);
    assert_eq!(first.end_seq, None, "only a replay has it");
    watch.see(pane, "one\r\n");
    let seq = watch.panes[&pane].seq;
    watch.input(pane, b"\n");
    watch.see(pane, "\n100\r\n");
    let end = watch.panes[&pane].seq;

    let mut c = fx.connect();
    let attached = c.attach_with(pb::Attach {
        have_seq: Some(seq),
        ..attach(pane)
    });
    assert_eq!(
        (attached.mode(), attached.start_seq, attached.end_seq),
        (Mode::Replay, seq, Some(end))
    );
    c.see(pane, "\n100\r\n");
    assert_eq!(c.panes[&pane].seq, end);

    // Nothing missed.
    let attached = c.attach_with(pb::Attach {
        have_seq: Some(end),
        ..attach(pane)
    });
    assert_eq!((attached.start_seq, attached.end_seq), (end, Some(end)));
}

#[test]
fn lines_are_seen_in_a_snapshot_as_in_output() {
    let fx = Fixture::new();
    let mut watch = fx.connect();
    let pane = watch.create("echo one; echo two; exec cat");
    watch.attach(pane);
    watch.see(pane, "two");
    // The screen has both lines by now, so no output follows its snapshot.
    let mut c = fx.connect();
    c.attach(pane);
    c.see(pane, "one\r\ntwo\r\n");
}
