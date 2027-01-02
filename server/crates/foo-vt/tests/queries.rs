//! Each query from milestone 0's list is answered exactly once. What a query
//! says about the terminal is what xterm.js 6.0.0, which draws it, would say.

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
    ("\x1b[c", "\x1b[?1;2c"),
    ("\x1b[>c", "\x1b[>0;276;0c"),
    ("\x1b[5n", "\x1b[0n"),
    ("\x1b[6n", "\x1b[1;1R"),
    ("\x1b[14t", "\x1b[4;432;720t"),
    ("\x1b[18t", "\x1b[8;24;80t"),
    ("\x1b[?2048h", "\x1b[48;24;80;432;720t"),
    ("\x1b[?996n", "\x1b[?997;1n"),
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

/// Feeds `query` to a fresh terminal, whole or a byte at a time.
fn answer(query: &str, split: bool) -> String {
    let mut t = terminal();
    for part in query.as_bytes().chunks(if split { 1 } else { query.len() }) {
        t.write(part);
    }
    String::from_utf8(replies(&mut t)).unwrap()
}

/// The server answers these itself, so it knows them and xterm.js does not.
const OWN_MODES: &[(&str, &str)] = &[
    ("\x1b[?2031$p", "\x1b[?2031;2$y"),
    ("\x1b[?2048$p", "\x1b[?2048;2$y"),
];

/// xterm.js reports these; the library calls them unknown without naming the
/// request, so only a patched Ghostty could answer. We claim less, not more.
const KNOWN_DIFFERENCES: &[(&str, &str)] = &[
    ("\x1bP$q\"p\x1b\\", "\x1bP0$r\x1b\\"),
    ("\x1bP$q\"q\x1b\\", "\x1bP0$r\x1b\\"),
];

#[test]
fn identity_answers_match_xterm_js() {
    let all: Vec<(String, String)> =
        serde_json::from_str(include_str!("xterm-replies.json")).unwrap();
    assert!(all.len() > 40, "{}", all.len());
    for (query, xterm) in &all {
        let mut ours = OWN_MODES.iter().chain(KNOWN_DIFFERENCES);
        let own = ours.find(|(q, _)| q == query);
        let want = own.map_or(xterm.as_str(), |&(_, reply)| reply);
        for split in [false, true] {
            assert_eq!(answer(query, split), want, "{query:?}, split: {split}");
        }
    }
}

#[test]
fn other_things_xterm_js_cannot_do_are_not_offered() {
    for query in [
        // Visibility reports, asked for and switched on.
        "\x1b[?998n",
        "\x1b[?2033h",
        // Kitty's colour and clipboard protocols.
        "\x1b]21;foreground=?\x1b\\",
        "\x1b]5522;type=read;dGV4dC9wbGFpbg==\x1b\\",
        // Several XTGETTCAP names at once.
        "\x1bP+q544e;436f\x1b\\",
    ] {
        assert_eq!(answer(query, false), "", "{query:?}");
    }
    // Left and right margins are not a setting xterm.js reports.
    assert_eq!(answer("\x1b[?69h\x1bP$qs\x1b\\", false), "\x1bP0$r\x1b\\");
    // Colours are still the server's.
    assert_eq!(
        answer("\x1b]10;?\x07", false),
        "\x1b]10;rgb:ffff/ffff/ffff\x07"
    );
}

#[test]
fn kitty_keyboard_and_graphics_are_never_offered() {
    for query in [
        "\x1b[?u",
        // Pushed without asking: the page does not do it all the same.
        "\x1b[>1u\x1b[?u",
        "\x1b_Gi=1,a=q;AAAA\x1b\\",
        "\x1b_Gi=1,s=1,v=1,a=q,f=24;AAAA\x1b\\",
        "\x1b_25a1;s\x1b\\",
    ] {
        for split in [false, true] {
            assert_eq!(answer(query, split), "", "{query:?}, split: {split}");
        }
    }
    let mut t = terminal();
    t.write(b"\x1b[>1u");
    let text = String::from_utf8(t.vt_text().unwrap()).unwrap();
    assert!(
        !text.contains("\x1b[=") && !text.contains("\x1b[>1u"),
        "{text:?}"
    );
}
