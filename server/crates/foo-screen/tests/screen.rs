//! The screen process: parsing, recovery, limits and confinement.

mod common;

use std::io::{BufRead, BufReader};
use std::os::fd::{AsRawFd, FromRawFd, OwnedFd};
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

use common::{Pane, SIZE, checkpoint_path, spec};
use foo_screen::{Notice, Size, Snapshot, Spec, State};
use foo_vt::{Event, Limits, Terminal};

/// A command that ended with 3, and the alternate screen.
const MARKED: &[u8] = b"\x1b]133;C\x07\x1b]133;D;3\x07\x1b[?1049h";
const STATE: State = State {
    number: 1,
    open: false,
    exit: Some(3),
    alternate: true,
};

fn kill(pid: u32) {
    assert!(pid > 1);
    // SAFETY: the screen process this test started.
    assert_eq!(unsafe { libc::kill(pid as i32, libc::SIGKILL) }, 0);
}

fn lines(n: usize) -> Vec<u8> {
    (0..n)
        .flat_map(|i| format!("\x1b[3{}mline {i}\x1b[0m\r\n", i % 8).into_bytes())
        .collect()
}

fn failing(n: &Notice) -> bool {
    matches!(n, Notice::Skipped { .. })
}

#[tokio::test]
async fn replies_and_events_arrive_once_and_snapshots_match() {
    let mut pane = Pane::new(spec());
    pane.feed(b"one \x1b]2;title\x07\x07\x1b[6");
    pane.feed(b"n two");
    pane.settle().await;
    assert_eq!(pane.requested, [0]);
    assert_eq!(pane.replies, b"\x1b[1;5R");
    assert_eq!(
        pane.events,
        [Event::Bell, Event::Title("title".into(), None)]
    );
    assert_eq!(pane.attached_text().await, "one  two");
    assert!(pane.notices.is_empty(), "{:?}", pane.notices);
}

#[tokio::test]
async fn resizes_apply_in_order_and_bad_sizes_are_refused() {
    let mut pane = Pane::new(spec());
    pane.feed(&[b'a'; 100]);
    pane.resize(Size { cols: 20, ..SIZE });
    pane.feed(b"\x1b[?2048h\r\nnext\x1b[18t");
    assert!(!pane.screen.resize(Size { cols: 2049, ..SIZE }));
    assert!(!pane.screen.resize(Size { rows: 1025, ..SIZE }));
    assert!(!pane.screen.resize(Size { rows: 0, ..SIZE }));
    let state = pane.snapshot(100).await;
    let mut term = pane.restore(&state);
    assert_eq!(term.size(), (20, 24));
    assert_eq!(term.text().unwrap(), pane.direct().text().unwrap());
    let replies = String::from_utf8_lossy(&pane.replies).into_owned();
    assert_eq!(replies.matches("\x1b[8;24;20t").count(), 1, "{replies:?}");
}

#[tokio::test]
async fn a_killed_process_is_rebuilt_without_repeating_replies() {
    let mut pane = Pane::new(spec());
    pane.feed(b"\x1b[6n\x07before\r\n");
    pane.resize(Size { cols: 100, ..SIZE });
    pane.feed(b"\x1b[5n");
    pane.settle().await;
    let (replies, events) = (pane.replies.clone(), pane.events.clone());
    let old = pane.screen.pid();
    kill(old);
    pane.until_notice(|n| *n == Notice::Restarted).await;
    pane.feed(b"after\x1b[c");
    pane.settle().await;
    assert_ne!(pane.screen.pid(), old);
    assert!(
        !std::path::Path::new(&format!("/proc/{old}")).exists(),
        "zombie"
    );
    assert_eq!(pane.requested, [0, 0]);
    assert_eq!(pane.replies, [&replies[..], b"\x1b[?1;2c"].concat());
    assert_eq!(pane.events, events);
    assert_eq!(pane.attached_text().await, pane.direct_text());
}

#[tokio::test]
async fn checkpoints_bound_the_replay_and_survive_a_new_server() {
    let mut first = Pane::new(Spec {
        checkpoint_every: 4096,
        ..spec()
    });
    for _ in 0..8 {
        first.feed(&lines(200));
        first.feed(b"\x1b[5n");
        first.settle().await;
    }
    first.checkpoint().await.expect("a checkpoint");
    let (log, text) = (first.log.clone(), first.direct_text());
    let path = first.screen_spec_path();
    drop(first);
    let mut next = Pane::resume(
        Spec {
            checkpoint: path,
            ..spec()
        },
        log,
    );
    // A query the old server never saw answered.
    next.settle().await;
    assert_eq!(next.requested, [next.log.len() as u64]);
    assert_eq!(next.replies, b"", "nothing is answered twice");
    next.feed(b"\x1b[5n");
    assert_eq!(next.attached_text().await, text);
    assert_eq!(next.replies, b"\x1b[0n");
}

#[tokio::test]
async fn the_state_is_given_once_to_the_next_server() {
    let mut first = Pane::new(spec());
    first.feed(MARKED);
    first.settle().await;
    assert_eq!(first.states.last(), Some(&STATE));
    assert!(first.events.is_empty(), "{:?}", first.events);
    let (path, log) = (first.screen_spec_path(), first.log.clone());
    drop(first);
    let mut next = Pane::resume(
        Spec {
            checkpoint: path,
            ..spec()
        },
        log,
    );
    next.settle().await;
    assert_eq!(next.states, [STATE]);
}

#[tokio::test]
async fn a_full_queue_keeps_the_latest_state() {
    let mut pane = Pane::new(spec());
    let notes = "\x1b]9;n\x07".repeat(256);
    // Nothing is read while more arrives than is held for the server.
    for _ in 0..40 {
        pane.feed(notes.as_bytes());
        pane.screen.checkpoint().await.expect("open");
    }
    pane.feed(MARKED);
    pane.screen.checkpoint().await.expect("open");
    pane.settle().await;
    assert!(pane.events.len() < 40 * 256, "the queue was not full");
    assert_eq!(pane.states.last(), Some(&STATE));
}

#[tokio::test]
async fn a_blank_terminal_is_not_on_the_alternate_screen() {
    let mut pane = Pane::new(spec());
    pane.feed(MARKED);
    pane.settle().await;
    pane.feed(b"@CRASH");
    pane.until_notice(failing).await;
    pane.settle().await;
    let blank = State {
        alternate: false,
        ..STATE
    };
    assert_eq!(pane.states.last(), Some(&blank));

    // And when the checkpoint does not restore.
    let mut first = Pane::new(spec());
    first.feed(MARKED);
    first.checkpoint().await.expect("a checkpoint");
    first.settle().await;
    let (path, log) = (first.screen_spec_path(), first.log.clone());
    drop(first);
    let mut data = std::fs::read(&path).unwrap();
    data.truncate(data.len() - 20);
    std::fs::write(&path, data).unwrap();
    let mut next = Pane::resume(
        Spec {
            checkpoint: path,
            ..spec()
        },
        log,
    );
    next.settle().await;
    assert_eq!(next.states, [STATE, blank]);
}

/// A new server's screen, after `spoil` has had the checkpoint of `first`.
async fn resumed(first: Pane, spoil: impl FnOnce(Vec<u8>) -> Vec<u8>) -> Pane {
    let (path, log) = (first.screen_spec_path(), first.log.clone());
    drop(first);
    let data = std::fs::read(&path).unwrap();
    std::fs::write(&path, spoil(data)).unwrap();
    let mut next = Pane::resume(
        Spec {
            checkpoint: path,
            ..spec()
        },
        log,
    );
    next.settle().await;
    next
}

#[tokio::test]
async fn an_old_checkpoint_on_the_alternate_screen_says_so() {
    let mut first = Pane::new(spec());
    first.feed(b"\x1b[?1049h");
    first.checkpoint().await.expect("a checkpoint");
    first.settle().await;
    // As it was written before the state: without it.
    let next = resumed(first, |data| [b"FOOC", &data[4..20], &data[29..]].concat()).await;
    assert!(next.states.last().expect("a state").alternate);
}

#[tokio::test]
async fn a_replay_of_a_checkpoint_that_does_not_restore_finds_the_screen() {
    let mut first = Pane::new(spec());
    first.settle().await;
    // Both after the only checkpoint, which the first process took.
    first.feed(MARKED);
    first.settle().await;
    let next = resumed(first, |mut data| {
        data.truncate(data.len() - 20);
        data
    })
    .await;
    // Nothing is said of the screen until the replay is where it was.
    assert_eq!(next.states, [STATE]);
}

#[tokio::test]
async fn output_missed_while_down_is_answered_by_the_next_server() {
    let path = checkpoint_path();
    let resume = |log| {
        Pane::resume(
            Spec {
                checkpoint: path.clone(),
                ..spec()
            },
            log,
        )
    };
    let mut first = resume(Vec::new());
    first.feed(b"\x1b[5n");
    first.settle().await;
    let mut log = first.log.clone();
    drop(first);
    log.extend_from_slice(b"printed while down\x1b[6n");
    let mut next = resume(log);
    next.settle().await;
    assert_eq!(next.replies, b"\x1b[1;19R");
}

#[tokio::test]
async fn output_that_fails_twice_is_skipped() {
    for (mark, spec) in [
        ("@CRASH", spec()),
        (
            "@SPIN",
            Spec {
                cpu: Duration::from_millis(100),
                ..spec()
            },
        ),
        (
            "@HANG",
            Spec {
                stall: Duration::from_millis(300),
                ..spec()
            },
        ),
        (
            "@ALLOC",
            Spec {
                address_space: 512 << 20,
                ..spec()
            },
        ),
    ] {
        let mut pane = Pane::new(spec);
        pane.feed(b"kept until the failure\x1b[5n");
        pane.settle().await;
        let from = pane.log.len() as u64;
        pane.feed(mark.as_bytes());
        pane.until_notice(failing).await;
        pane.feed(b"carries on\x1b[5n");
        pane.settle().await;
        assert_eq!(
            pane.notices,
            [
                Notice::Restarted,
                Notice::Skipped {
                    from,
                    to: from + mark.len() as u64
                }
            ],
            "{mark}"
        );
        assert_eq!(pane.replies, b"\x1b[0n\x1b[0n", "{mark}");
        assert_eq!(pane.attached_text().await, "carries on", "{mark}");
    }
}

#[tokio::test]
async fn restarts_are_limited() {
    let window = Duration::from_secs(2);
    let mut pane = Pane::new(Spec {
        max_restarts: 2,
        restart_window: window,
        ..spec()
    });
    for _ in 0..2 {
        pane.feed(b"@CRASH");
        pane.settle().await;
        if pane.notices.contains(&Notice::Disabled) {
            break;
        }
    }
    pane.until_notice(|n| *n == Notice::Disabled).await;
    let off = Instant::now();
    assert_eq!(pane.screen.pid(), 0);
    pane.feed(b"dropped");
    // Attaching still works, from the checkpoint and the ring.
    let state = pane.snapshot_now(100).await;
    pane.restore(&state);
    tokio::time::sleep(window.saturating_sub(off.elapsed()) + Duration::from_millis(100)).await;
    pane.feed(b"back");
    pane.settle().await;
    assert!(pane.screen.pid() > 0);
    assert_eq!(pane.attached_text().await, "back");
}

#[tokio::test]
async fn a_slow_screen_is_fed_again_from_the_ring() {
    let mut pane = Pane::new(Spec {
        queue_bytes: 1024,
        ..spec()
    });
    let pid = {
        pane.settle().await;
        pane.screen.pid()
    };
    let start = Instant::now();
    for _ in 0..200 {
        pane.feed(&lines(50));
    }
    assert!(start.elapsed() < Duration::from_secs(1), "write waited");
    assert_eq!(pane.attached_text().await, pane.direct_text());
    assert!(pane.requested.len() > 1, "{:?}", pane.requested);
    assert_eq!(pane.screen.pid(), pid, "a healthy process is kept");
}

#[tokio::test]
async fn output_that_left_the_ring_is_a_gap_and_history_stays() {
    let mut pane = Pane::new(Spec {
        queue_bytes: 16,
        ..spec()
    });
    pane.feed(b"early\r\n\x1b]0;unfinished");
    pane.settle().await;
    // Turned away: the queue is full. Then the ring moves past it.
    pane.feed(b"x".repeat(32).as_slice());
    pane.feed(b"lost");
    let from = pane.log.len() - 4;
    pane.first = pane.log.len();
    pane.feed(b"late");
    pane.settle().await;
    let gap = pane
        .notices
        .iter()
        .find(|n| matches!(n, Notice::Gap { .. }));
    assert!(gap.is_some(), "{:?} {from}", pane.notices);
    let text = pane.attached_text().await;
    assert!(text.contains("early") && text.contains("late"), "{text:?}");
}

#[tokio::test]
async fn an_unfinished_string_attaches_from_the_checkpoint() {
    let mut spec = spec();
    spec.limits.continuation_bytes = 64;
    let mut pane = Pane::new(spec);
    pane.feed(b"seen\r\n");
    let at = pane.checkpoint().await.expect("checkpoint");
    pane.resize(Size { cols: 90, ..SIZE });
    pane.feed(b"more\x1b]2;");
    pane.feed(&[b't'; 500]);
    let state = pane.snapshot(100).await;
    assert!(
        matches!(state, Snapshot::State { seq, .. } if seq == at),
        "{state:?}"
    );
    // Applying the output from there, the client is where the server is.
    pane.feed(b"\x07done");
    let mut client = pane.restore(&state);
    assert_eq!(client.vt_text().unwrap(), pane.direct().vt_text().unwrap());
}

#[tokio::test]
async fn an_oversized_snapshot_falls_back_to_the_screen() {
    let mut pane = Pane::new(Spec {
        max_snapshot: 4096,
        ..spec()
    });
    pane.feed(&lines(2000));
    let state = pane.snapshot(usize::MAX).await;
    let Snapshot::Text { seq, data, .. } = state else {
        panic!("{state:?}");
    };
    assert_eq!(seq, pane.log.len() as u64);
    let text = String::from_utf8_lossy(&data);
    assert!(text.contains("line 1999") && !text.contains("line 1000"));
}

/// A shell with more history than 16 KiB of text holds, then a full-screen program over it.
const PROGRAM: &[u8] =
    b"\x1b[?1049h\x1b[H\x1b[2Jfile contents\x1b[?1002h\x1b[?1006h\x1b[2;9r\x1b[7;3H";

async fn full_screen(spec: Spec) -> Pane {
    let mut pane = Pane::new(spec);
    pane.feed(&lines(1000));
    pane.feed(b"\x1b[1m$ vim\x1b[0m notes\x1b[32m\r\n");
    pane.feed(PROGRAM);
    pane.settle().await;
    pane
}

/// A new terminal fed the screen as text.
async fn redrawn(pane: &Pane, history: usize) -> Terminal {
    let Ok(Snapshot::Text { data, .. }) = pane.screen.text(history).await else {
        panic!("not text")
    };
    let mut term = Terminal::new(SIZE.cols, SIZE.rows, Limits::default()).unwrap();
    term.write(&data);
    term
}

fn plain(term: &mut Terminal) -> String {
    String::from_utf8(term.text().unwrap()).unwrap()
}

#[tokio::test]
async fn text_keeps_the_shell_behind_a_full_screen_program() {
    let pane = full_screen(spec()).await;
    let (mut term, mut direct) = (redrawn(&pane, 10_000).await, pane.direct());
    for t in [&mut term, &mut direct] {
        t.write(b"\x1b[?1049l");
    }
    assert_eq!(plain(&mut term), plain(&mut direct));
    assert!(plain(&mut term).contains("line 0\n"), "history");
    assert_eq!(term.cursor(), direct.cursor());
    // Row colours, the style being written in and the modes too.
    assert_eq!(
        String::from_utf8(term.screen_vt().unwrap()).unwrap(),
        String::from_utf8(direct.screen_vt().unwrap()).unwrap()
    );
    // The shell's next output is drawn as it was going to be.
    for t in [&mut term, &mut direct] {
        t.write(b"typed");
    }
    assert_eq!(plain(&mut term), plain(&mut direct));
    assert_eq!(term.cursor(), direct.cursor());
}

#[tokio::test]
async fn text_keeps_the_view_where_blank_rows_end_the_screen() {
    for tail in ["", "\x1b[2J", "\x1b[2;20r"] {
        let mut pane = Pane::new(spec());
        pane.feed(&lines(100));
        pane.feed(b"\r\n\r\n\r\n");
        pane.feed(tail.as_bytes());
        pane.settle().await;
        let (mut term, mut direct) = (redrawn(&pane, 10_000).await, pane.direct());
        for t in [&mut term, &mut direct] {
            t.write(b"typed");
        }
        assert_eq!(plain(&mut term), plain(&mut direct), "{tail:?}");
        assert_eq!(term.cursor(), direct.cursor(), "{tail:?}");
    }
}

#[tokio::test]
async fn text_of_a_full_screen_program_shows_its_own_screen() {
    let pane = full_screen(spec()).await;
    let mut term = redrawn(&pane, 10_000).await;
    assert!(term.alternate_screen());
    assert_eq!(term.cursor(), pane.direct().cursor());
    let text = plain(&mut term);
    assert!(
        text.contains("file contents") && !text.contains("line "),
        "{text:?}"
    );
    term.drain_replies(&mut Vec::new());
    term.write(b"\x1b[?1002$p\x1b[?1006$p\x1bP$qr\x1b\\");
    let mut modes = Vec::new();
    term.drain_replies(&mut modes);
    assert_eq!(
        String::from_utf8(modes).unwrap(),
        "\x1b[?1002;1$y\x1b[?1006;1$y\x1bP1$r2;9r\x1b\\"
    );
}

#[tokio::test]
async fn text_without_history_still_has_both_screens() {
    // Asked for none, or too large with it.
    for (max_snapshot, history) in [
        (Spec::new("".into(), "".into(), SIZE).max_snapshot, 0),
        (16 << 10, 10_000),
    ] {
        let pane = full_screen(Spec {
            max_snapshot,
            ..spec()
        })
        .await;
        let Ok(Snapshot::Text { data, .. }) = pane.screen.text(history).await else {
            panic!("not text")
        };
        assert!(data.len() <= max_snapshot, "{}", data.len());
        let mut term = redrawn(&pane, history).await;
        assert!(plain(&mut term).contains("file contents"));
        term.write(b"\x1b[?1049l");
        let text = plain(&mut term);
        assert!(
            text.contains("line 999") && text.contains("$ vim notes"),
            "{text:?}"
        );
        assert!(!text.contains("line 10\n"), "history: {text:?}");
        let mut direct = pane.direct();
        direct.write(b"\x1b[?1049l");
        assert_eq!(term.cursor(), direct.cursor());
    }
}

/// A screen with every cell in colours of its own.
fn dense(letter: char) -> Vec<u8> {
    let mut out = b"\x1b[H".to_vec();
    for i in 0..usize::from(SIZE.cols) * usize::from(SIZE.rows) {
        let cell = format!("\x1b[38;2;{};2;3;48;5;{}m{letter}", i % 251, 16 + i % 200);
        out.extend(cell.into_bytes());
    }
    out
}

#[tokio::test]
async fn text_is_never_larger_than_a_snapshot_may_be() {
    // Both screens, the program's alone, the same without styles, nothing.
    for (max_snapshot, behind, program) in [
        (1 << 20, true, true),
        (64 << 10, false, true),
        (16 << 10, false, true),
        (256, false, false),
    ] {
        let mut pane = Pane::new(Spec {
            max_snapshot,
            ..spec()
        });
        pane.feed(&dense('s'));
        pane.feed(b"\x1b[?1049h");
        pane.feed(&dense('p'));
        pane.settle().await;
        for history in [10_000, 0] {
            let Ok(Snapshot::Text { data, .. }) = pane.screen.text(history).await else {
                panic!("not text")
            };
            assert!(
                data.len() <= max_snapshot,
                "{} > {max_snapshot}",
                data.len()
            );
            let mut term = redrawn(&pane, history).await;
            let shown = plain(&mut term);
            assert_eq!(shown.contains("pppp"), program, "{max_snapshot}");
            if program {
                // Every row starts at the left edge, styled or not.
                assert_eq!(shown.lines().filter(|l| *l == "p".repeat(80)).count(), 24);
            }
            term.write(b"\x1b[?1049l");
            assert_eq!(plain(&mut term).contains("ssss"), behind, "{max_snapshot}");
        }
    }
}

#[tokio::test]
async fn the_process_is_confined_and_inherits_nothing() {
    let file = std::fs::File::open("/dev/null").expect("open");
    // SAFETY: a duplicate without close-on-exec, owned from here.
    let leaked = unsafe { OwnedFd::from_raw_fd(libc::dup(file.as_raw_fd())) };
    let mut pane = Pane::new(spec());
    pane.feed(b"@PROBE");
    pane.settle().await;
    drop(leaked);
    let replies = String::from_utf8_lossy(&pane.replies).into_owned();
    assert_eq!(
        replies,
        "file=false net=false exec=false fds=0 own=true signal=false owner=false affinity=false"
    );
}

/// Voluntary and involuntary context switches of every thread of `pid`.
fn switches(pid: u32) -> u64 {
    std::fs::read_dir(format!("/proc/{pid}/task"))
        .expect("threads")
        .flat_map(|task| std::fs::read_to_string(task.unwrap().path().join("status")))
        .flat_map(|status| {
            status
                .lines()
                .filter(|l| l.contains("ctxt_switches"))
                .filter_map(|l| l.split_whitespace().nth(1)?.parse::<u64>().ok())
                .collect::<Vec<_>>()
        })
        .sum()
}

#[tokio::test]
async fn an_idle_screen_never_wakes() {
    let mut pane = Pane::new(spec());
    pane.feed(&lines(5000));
    pane.settle().await;
    let pid = pane.screen.pid();
    let before = switches(pid);
    tokio::time::sleep(Duration::from_millis(500)).await;
    assert_eq!(switches(pid), before);
}

#[tokio::test]
async fn dropping_the_handle_ends_the_process() {
    let mut pane = Pane::new(spec());
    pane.settle().await;
    let pid = pane.screen.pid();
    let exit = pidfd(pid);
    drop(pane);
    wait_for_exit(exit).await;
}

fn pidfd(pid: u32) -> OwnedFd {
    // SAFETY: returns a new descriptor or -1.
    let fd = unsafe { libc::syscall(libc::SYS_pidfd_open, pid, 0) };
    assert!(fd >= 0, "pidfd_open");
    // SAFETY: just opened, owned from here.
    unsafe { OwnedFd::from_raw_fd(fd as i32) }
}

/// A pidfd turns readable when the process has ended.
async fn wait_for_exit(fd: OwnedFd) {
    // SAFETY: the descriptor stays open while registered.
    let fd = unsafe { tokio::io::unix::AsyncFd::register(fd) }.expect("register");
    let ready = tokio::time::timeout(Duration::from_secs(10), fd.readable()).await;
    drop(
        ready
            .expect("the screen process is still running")
            .expect("poll"),
    );
}

#[tokio::test]
async fn the_process_dies_with_a_killed_server() {
    // Idle, and too busy to notice end of file.
    for input in ["", "@HANG"] {
        let mut server = Command::new(env!("CARGO_BIN_EXE_foo-screen-test"))
            .arg("server")
            .arg(checkpoint_path())
            .env("FOO_SCREEN_TEST_INPUT", input)
            .stdout(Stdio::piped())
            .spawn()
            .expect("server");
        let mut line = String::new();
        BufReader::new(server.stdout.take().unwrap())
            .read_line(&mut line)
            .expect("pid");
        let exit = pidfd(line.trim().parse().expect("pid"));
        server.kill().expect("kill -9");
        server.wait().expect("reap");
        wait_for_exit(exit).await;
    }
}

#[tokio::test]
async fn a_resize_beside_a_checkpoint_survives_a_restart() {
    let mut pane = Pane::new(spec());
    pane.feed(&[b'a'; 100]);
    pane.settle().await;
    let screen = std::sync::Arc::clone(&pane.screen);
    let mut checkpoint = std::pin::pin!(screen.checkpoint());
    // Ask, let the request go out, then resize at the same position.
    // One poll registers the request without letting anything else run.
    std::future::poll_fn(|cx| {
        assert!(checkpoint.as_mut().poll(cx).is_pending());
        std::task::Poll::Ready(())
    })
    .await;
    tokio::task::yield_now().await;
    pane.resize(Size { cols: 20, ..SIZE });
    pane.settle().await;
    kill(pane.screen.pid());
    pane.until_notice(|n| *n == Notice::Restarted).await;
    pane.settle().await;
    let state = pane.snapshot(100).await;
    assert_eq!(pane.restore(&state).size(), (20, 24));
}

#[tokio::test]
async fn a_checkpoint_that_does_not_restore_is_replaced() {
    let path = checkpoint_path();
    let mut first = Pane::new(Spec {
        checkpoint: path.clone(),
        ..spec()
    });
    first.feed(b"hello");
    first.checkpoint().await.expect("checkpoint");
    drop(first);
    let mut bytes = std::fs::read(&path).expect("file");
    *bytes.last_mut().unwrap() ^= 1;
    std::fs::write(&path, bytes).expect("damage");
    let mut next = Pane::resume(
        Spec {
            checkpoint: path,
            ..spec()
        },
        b"hello".to_vec(),
    );
    next.feed(b" again\x1b[5n");
    next.settle().await;
    assert_eq!(next.replies, b"\x1b[0n");
}

#[tokio::test]
async fn text_for_another_ghostty_commit_includes_recent_history() {
    let mut pane = Pane::new(spec());
    pane.feed(&lines(2000));
    pane.settle().await;
    let Ok(Snapshot::Text { data, .. }) = pane.screen.text(10_000).await else {
        panic!("not text")
    };
    let text = String::from_utf8_lossy(&data);
    assert!(
        text.contains("line 10\x1b") || text.contains("line 10\r"),
        "history"
    );
    assert!(text.contains("line 1999"));
    pane.screen.set_scrollback_bytes(1 << 20);
    pane.settle().await;
    assert!(pane.notices.is_empty(), "{:?}", pane.notices);
}
