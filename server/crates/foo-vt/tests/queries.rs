//! Each query from milestone 0's list is answered exactly once.

use foo_vt::{Limits, Terminal};

fn terminal() -> Terminal {
    let mut t = Terminal::new(80, 24, Limits::default()).unwrap();
    t.resize(80, 24, (9, 18)).unwrap();
    assert_eq!(replies(&mut t), b"");
    t
}

fn replies(t: &mut Terminal) -> Vec<u8> {
    let mut out = Vec::new();
    t.drain_replies(&mut out);
    out
}

const QUERIES: &[(&str, &str)] = &[
    ("\x1b[c", "\x1b[?62;22c"),
    ("\x1b[>c", "\x1b[>1;10;0c"),
    ("\x1b[5n", "\x1b[0n"),
    ("\x1b[6n", "\x1b[1;1R"),
    ("\x1b[14t", "\x1b[4;432;720t"),
    ("\x1b[18t", "\x1b[8;24;80t"),
    ("\x1b[?2048h", "\x1b[48;24;80;432;720t"),
    ("\x1b[?996n", "\x1b[?997;1n"),
    (
        "\x1bP+q544e\x1b\\",
        "\x1bP1+r544E=787465726D2D67686F73747479\x1b\\",
    ),
    ("\x1b]11;?\x1b\\", "\x1b]11;rgb:2828/2c2c/3434\x1b\\"),
    // ENQ has no answerback configured, as in Ghostty by default.
    ("\x05", ""),
];

#[test]
fn each_query_is_answered_once() {
    for &(query, reply) in QUERIES {
        let mut t = terminal();
        t.write(query.as_bytes());
        assert_eq!(
            String::from_utf8(replies(&mut t)).unwrap(),
            reply,
            "{query:?}"
        );
        assert_eq!(replies(&mut t), b"", "drained once: {query:?}");
    }
}

#[test]
fn a_query_split_at_every_byte_is_answered_once() {
    for &(query, reply) in QUERIES {
        let mut t = terminal();
        for byte in query.as_bytes() {
            t.write(std::slice::from_ref(byte));
        }
        assert_eq!(
            String::from_utf8(replies(&mut t)).unwrap(),
            reply,
            "{query:?}"
        );
    }
}

#[test]
fn a_restored_terminal_answers_too_and_repeats_nothing() {
    let mut t = terminal();
    t.write(b"\x1b[6n\x1b[5");
    assert_eq!(replies(&mut t), b"\x1b[1;1R");
    let snapshot = t.snapshot(0).unwrap();
    let mut restored = Terminal::from_snapshot(&snapshot, Limits::default()).unwrap();
    assert_eq!(replies(&mut restored), b"");
    restored.write(b"n");
    assert_eq!(replies(&mut restored), b"\x1b[0n");
}

#[test]
fn title_is_never_reported_back() {
    let mut t = terminal();
    t.write(b"\x1b]2;rm -rf\x07\x1b[21t");
    assert_eq!(replies(&mut t), b"");
}

#[test]
fn clipboard_reads_are_never_answered() {
    let mut t = terminal();
    t.write(b"\x1b]52;c;?\x07\x1b]52;p;?\x1b\\");
    assert_eq!(replies(&mut t), b"");
    assert_eq!(t.drain_events().count(), 0);
}

#[test]
fn pending_replies_are_bounded() {
    let mut t = terminal();
    t.write(&b"\x1b[c".repeat(100_000));
    let n = replies(&mut t).len();
    assert!(n > 0 && n <= foo_vt::MAX_PENDING_REPLY_BYTES, "{n}");
}
