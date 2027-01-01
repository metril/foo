//! A text snapshot carries the colours a program changed, and no others: the
//! client keeps its own.

use foo_vt::{Colors, Limits, Terminal};

fn terminal() -> Terminal {
    let mut t = Terminal::new(40, 5, Limits::default()).unwrap();
    // The host's defaults are not a program's doing.
    t.set_colors(Colors::default());
    t.write(b"one\r\ntwo\r\nthree\r\nfour\r\nfive\r\nsix\r\nseven");
    t
}

/// Every way a screen is drawn with its colours.
fn drawn(t: &mut Terminal) -> [String; 3] {
    let snapshot = t.snapshot(usize::MAX).unwrap();
    let mut copy = Terminal::from_snapshot(&snapshot, Limits::default()).unwrap();
    [t.vt_text(), t.screen_vt(), copy.vt_text()].map(|b| String::from_utf8(b.unwrap()).unwrap())
}

/// The colour sequences in `text`, each up to its terminator.
fn colors(text: &str) -> Vec<&str> {
    text.split("\x1b]")
        .skip(1)
        .filter(|s| ["4;", "10;", "11;", "12;"].iter().any(|n| s.starts_with(n)))
        .map(|s| s.split("\x1b\\").next().unwrap())
        .collect()
}

#[test]
fn an_untouched_terminal_sends_no_colors() {
    for text in drawn(&mut terminal()) {
        assert_eq!(colors(&text), [""; 0]);
    }
}

#[test]
fn one_changed_palette_entry_is_sent_alone() {
    let mut t = terminal();
    t.write(b"\x1b]4;1;#ff8000\x1b\\");
    for text in drawn(&mut t) {
        assert_eq!(colors(&text), ["4;1;rgb:ff/80/00"]);
    }
    t.write(b"\x1b]104\x1b\\");
    for text in drawn(&mut t) {
        assert_eq!(colors(&text), [""; 0]);
    }
}

#[test]
fn foreground_background_and_cursor_are_sent_when_a_program_set_them() {
    let mut t = terminal();
    t.write(b"\x1b]10;#010203\x07\x1b]11;#040506\x07\x1b]12;#070809\x07");
    for text in drawn(&mut t) {
        assert_eq!(
            colors(&text),
            ["10;rgb:01/02/03", "11;rgb:04/05/06", "12;rgb:07/08/09"]
        );
    }
    t.write(b"\x1b]110\x07\x1b]111\x07\x1b]112\x07");
    for text in drawn(&mut t) {
        assert_eq!(colors(&text), [""; 0]);
    }
}
