//! How many cells this engine gives each character, written to a file that the
//! web page's tests hold its own table to. After a change of the engine:
//! `FOO_WRITE_VECTORS=1 cargo nextest run -p foo-vt --test widths`.

use std::fmt::Write;

use foo_vt::{Limits, Terminal};

const VECTORS: &str = concat!(
    env!("CARGO_MANIFEST_DIR"),
    "/../../../proto/vectors/widths.json"
);

/// Text whose characters join, or not, by mode 2027.
const CLUSTERS: [&str; 12] = [
    "\u{1F1E9}\u{1F1EA}",
    "\u{1F1E9}\u{1F1EA}\u{1F1EB}",
    "\u{1F468}\u{200D}\u{1F469}\u{200D}\u{1F467}\u{200D}\u{1F466}",
    "\u{1F44D}\u{1F3FD}",
    "\u{2764}\u{FE0F}",
    "\u{2705}\u{FE0E}",
    "1\u{FE0F}\u{20E3}",
    "e\u{301}",
    "\u{1F3F3}\u{FE0F}\u{200D}\u{1F308}",
    "\u{1F3F4}\u{E0067}\u{E0062}\u{E007F}",
    "\u{1100}\u{1161}\u{11A8}",
    "a\u{1F600}\u{1F600}\u{301}b",
];

/// The cells `text` takes at the start of a line.
fn cells(t: &mut Terminal, text: &str) -> u16 {
    t.write(b"\r\x1b[K");
    t.write(text.as_bytes());
    t.cursor().0
}

/// The characters after a letter that take `width` cells, as ranges.
fn ranges(widths: &[(u32, u16)], width: u16) -> String {
    let mut ranges: Vec<(u32, u32)> = Vec::new();
    for &(c, _) in widths.iter().filter(|&&(_, w)| w == width) {
        match ranges.last_mut() {
            Some((_, end)) if *end + 1 == c => *end = c,
            _ => ranges.push((c, c)),
        }
    }
    let ranges: Vec<String> = ranges.iter().map(|(a, b)| format!("[{a},{b}]")).collect();
    ranges.join(",")
}

#[test]
fn widths_are_as_the_vectors_say() {
    let mut t = Terminal::new(80, 2, Limits::default()).unwrap();
    let widths: Vec<(u32, u16)> = (' '..=char::MAX)
        .filter(|c| !c.is_control())
        .map(|c| (u32::from(c), cells(&mut t, &format!("a{c}")) - 1))
        .collect();
    let mut clusters = Vec::new();
    for text in CLUSTERS {
        t.write(b"\x1b[?2027l");
        let off = cells(&mut t, text);
        t.write(b"\x1b[?2027h");
        let on = cells(&mut t, text);
        let points: Vec<String> = text.chars().map(|c| u32::from(c).to_string()).collect();
        clusters.push(format!(
            "{{\"text\":[{}],\"off\":{off},\"on\":{on}}}",
            points.join(",")
        ));
    }
    let mut found = String::new();
    writeln!(found, "{{\"zero\":[{}],", ranges(&widths, 0)).unwrap();
    writeln!(found, "\"wide\":[{}],", ranges(&widths, 2)).unwrap();
    writeln!(found, "\"clusters\":[{}]}}", clusters.join(",")).unwrap();

    if std::env::var_os("FOO_WRITE_VECTORS").is_some() {
        std::fs::write(VECTORS, &found).unwrap();
    }
    assert_eq!(std::fs::read_to_string(VECTORS).unwrap_or_default(), found);
}
