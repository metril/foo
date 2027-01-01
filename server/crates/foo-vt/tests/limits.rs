//! Events are only events, and everything kept is bounded.

use foo_vt::{Clipboard, Event, Limits, MAX_PENDING_EVENTS, Marks, Terminal};

fn terminal(limits: Limits) -> Terminal {
    Terminal::new(80, 24, limits).unwrap()
}

fn events(t: &mut Terminal, input: &[u8]) -> Vec<Event> {
    t.write(input);
    t.drain_events().collect()
}

#[test]
fn host_requests_become_events() {
    let mut t = terminal(Limits::default());
    let got = events(
        &mut t,
        b"\x1b]52;c;aGVsbG8=\x07\x07\x07\x1b]2;a title\x07\x1b]7;file://h/tmp\x07\
          \x1b]777;notify;Build;done\x07\x1b]133;A\x07\x1b]133;D;2\x07",
    );
    assert_eq!(
        got,
        [
            Event::ClipboardWrite {
                location: Clipboard::Standard,
                contents: vec![("text/plain".into(), b"hello".to_vec())],
            },
            Event::Bell,
            Event::Notification {
                title: "Build".into(),
                body: "done".into()
            },
            Event::Title("a title".into(), None),
            Event::Pwd("file://h/tmp".into()),
            Event::Command(Marks {
                started: false,
                open: false,
                exit: None
            }),
        ]
    );
    let mut replies = Vec::new();
    t.drain_replies(&mut replies);
    assert_eq!(replies, b"", "OSC 52 is never applied or acknowledged");
    assert_eq!(t.text().unwrap(), b"");
}

#[test]
fn titles_and_paths_are_cut_and_cleaned() {
    let mut t = terminal(Limits {
        title_bytes: 16,
        ..Limits::default()
    });
    // The library ignores sequences over 2 KiB, so stay under that.
    let long = "\u{e9}".repeat(600);
    t.write(format!("\x1b]2;a\u{9b}b{long}\x07\x1b]7;file://h/{long}\x07").as_bytes());
    for value in [t.title(), t.pwd()] {
        assert!(value.len() <= 16, "{value:?}");
        assert!(!value.chars().any(char::is_control), "{value:?}");
    }
    assert!(!t.title().is_empty());
}

#[test]
fn clipboard_and_event_queues_are_bounded() {
    let mut t = terminal(Limits {
        clipboard_bytes: 1024,
        ..Limits::default()
    });
    let big = format!("\x1b]52;c;{}\x07", "QUFB".repeat(1000));
    assert_eq!(events(&mut t, big.as_bytes()), []);
    let small = format!("\x1b]52;c;{}\x07", "QUFB".repeat(100));
    assert_eq!(events(&mut t, small.repeat(50).as_bytes()).len(), 3);
    assert_eq!(
        events(&mut t, small.as_bytes()).len(),
        1,
        "drain frees room"
    );
    let many = b"\x1b]9;hi\x07".repeat(10_000);
    assert_eq!(events(&mut t, &many).len(), MAX_PENDING_EVENTS);
}

#[test]
fn scrollback_is_limited_by_lines_and_bytes() {
    let fill = "x\r\n".repeat(50_000);
    let rows = |limits| {
        let mut t = terminal(limits);
        t.write(fill.as_bytes());
        t.scrollback_rows()
    };
    let unlimited = rows(Limits::default());
    assert!(unlimited > 49_000, "{unlimited}");
    let lines = rows(Limits {
        scrollback_lines: 1000,
        ..Limits::default()
    });
    assert!((500..2000).contains(&lines), "{lines}");
    let bytes = rows(Limits {
        scrollback_bytes: 1 << 20,
        ..Limits::default()
    });
    assert!(bytes < 10_000, "{bytes}");
    let off = rows(Limits {
        scrollback_lines: 0,
        ..Limits::default()
    });
    assert_eq!(off, 0);
}

/// A kitty transmit-and-query of a `side` x `side` RGB image.
fn image(id: u32, side: usize, medium: &str, payload: &str) -> Vec<u8> {
    format!("\x1b_Ga=t,f=24,i={id},s={side},v={side},t={medium};{payload}\x1b\\").into_bytes()
}

/// Bytes of memory that `input` adds. Nothing is answered about images, so
/// this is how storing one shows.
fn stored(t: &mut Terminal, input: &[u8]) -> u64 {
    let before = t.memory_bytes();
    t.write(input);
    t.memory_bytes() - before
}

#[test]
fn images_are_limited() {
    let pixels = "AAAA".repeat(32 * 32);
    let mut t = terminal(Limits::default());
    assert_eq!(stored(&mut t, &image(1, 32, "d", &pixels)), 32 * 32 * 3);
    let mut small = terminal(Limits {
        image_bytes: 1024,
        ..Limits::default()
    });
    assert_eq!(stored(&mut small, &image(1, 32, "d", &pixels)), 0);
}

#[test]
fn output_cannot_read_host_files_or_shared_memory() {
    let file =
        std::path::Path::new(env!("CARGO_TARGET_TMPDIR")).join("tty-graphics-protocol-pixel");
    std::fs::write(&file, [0u8; 3]).unwrap();
    // Base64 of the path, without a dependency.
    let encoded = base64(file.to_str().unwrap().as_bytes());
    let mut t = terminal(Limits::default());
    for medium in ["f", "t", "s"] {
        assert_eq!(
            stored(&mut t, &image(2, 1, medium, &encoded)),
            0,
            "{medium}"
        );
    }
    assert!(file.exists(), "a temporary-file load would delete it");
}

fn base64(data: &[u8]) -> String {
    const SET: &[u8] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::new();
    for chunk in data.chunks(3) {
        let n = chunk
            .iter()
            .chain([0, 0].iter())
            .take(3)
            .fold(0u32, |n, &b| n << 8 | u32::from(b));
        for i in 0..4 {
            out.push(if i <= chunk.len() {
                char::from(SET[(n >> (18 - 6 * i)) as usize & 63])
            } else {
                '='
            });
        }
    }
    out
}

#[test]
fn the_history_budget_can_be_lowered_later() {
    let mut term = foo_vt::Terminal::new(80, 24, foo_vt::Limits::default()).unwrap();
    let line = [b'x'; 79];
    let write = |term: &mut foo_vt::Terminal| {
        for _ in 0..20_000 {
            term.write(&line);
            term.write(b"\r\n");
        }
    };
    write(&mut term);
    let before = term.scrollback_rows();
    term.set_scrollback_bytes(1 << 20).unwrap();
    write(&mut term);
    assert!(term.scrollback_rows() < before / 2);
}

#[test]
fn a_change_of_screen_is_reported_once_and_last() {
    let mut term = Terminal::new(80, 24, Limits::default()).unwrap();
    term.write(b"\x1b[?1049h\x07");
    let events: Vec<_> = term.drain_events().collect();
    assert_eq!(events, [Event::Bell, Event::AlternateScreen(true)]);
    term.write(b"\x1b[?1049l\x1b[?1049h");
    assert_eq!(term.drain_events().count(), 0);
    // A restored screen owes no report of where it already is.
    let snapshot = term.snapshot(0).unwrap();
    let mut term = Terminal::from_snapshot(&snapshot, Limits::default()).unwrap();
    term.write(b"x");
    assert_eq!(term.drain_events().count(), 0);
    term.write(b"\x1bc");
    let events: Vec<_> = term.drain_events().collect();
    assert_eq!(events, [Event::AlternateScreen(false)]);
}

fn marks(started: bool, open: bool, exit: Option<i32>) -> Event {
    Event::Command(Marks {
        started,
        open,
        exit,
    })
}

#[test]
fn a_command_is_reported_as_state_past_any_number_of_events() {
    let mut t = terminal(Limits::default());
    let notes = "\x1b]9;n\x07".repeat(300);
    let write = format!("\x1b]133;C\x07{notes}\x1b]133;D;3\x07\x1b]133;A\x07");
    let got = events(&mut t, write.as_bytes());
    assert_eq!(got.len(), MAX_PENDING_EVENTS + 1);
    assert_eq!(got.last(), Some(&marks(true, false, Some(3))));
    assert_eq!(
        events(&mut t, b"\x1b]133;D;5\x07\x1b]133;C\x07"),
        [marks(true, true, None)]
    );
    // A prompt ends an open command.
    assert_eq!(
        events(&mut t, b"\x1b]133;A\x07\x1b]133;D;1\x07"),
        [marks(false, false, None)]
    );
    assert!(events(&mut t, b"\x1b]133;B\x07").is_empty());
}

#[test]
fn a_title_says_whether_a_command_ran_when_it_was_set() {
    let mut t = terminal(Limits::default());
    for (write, running) in [
        ("\x1b]2;a\x07", None),
        ("\x1b]2;b\x07\x1b]133;C\x07", None),
        ("\x1b]133;C\x07\x1b]2;c\x07\x1b]133;D\x07", Some(true)),
        ("\x1b]133;D\x07\x1b]2;d\x07", Some(false)),
    ] {
        let title = (events(&mut t, write.as_bytes()).into_iter()).find_map(|e| match e {
            Event::Title(_, running) => Some(running),
            _ => None,
        });
        assert_eq!(title, Some(running), "{write:?}");
    }
}
