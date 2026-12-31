//! Snapshots restore through the library's own decoder; resize behaves.

use foo_vt::{Error, Limits, Terminal};

/// Styles, wide characters, a title, a working directory and `lines` of history.
fn busy(lines: usize) -> Terminal {
    let mut t = Terminal::new(80, 24, Limits::default()).unwrap();
    for i in 0..lines {
        t.write(format!("\x1b[3{}mline {i}\x1b[0m \u{4f60}\u{597d}\r\n", i % 8).as_bytes());
    }
    t.write(b"\x1b]2;work\x07\x1b]7;file://host/srv\x07\x1b[1;4mbold\x1b[5;7H");
    t
}

fn restore(t: &mut Terminal, history: usize) -> Terminal {
    let snapshot = t.snapshot(history).unwrap();
    Terminal::from_snapshot(&snapshot, Limits::default()).unwrap()
}

fn assert_same(a: &mut Terminal, b: &mut Terminal) {
    assert_eq!(a.size(), b.size());
    assert_eq!(a.cursor(), b.cursor());
    assert_eq!(a.alternate_screen(), b.alternate_screen());
    assert_eq!(a.title(), b.title());
    assert_eq!(a.pwd(), b.pwd());
    assert_eq!(
        String::from_utf8_lossy(&a.vt_text().unwrap()),
        String::from_utf8_lossy(&b.vt_text().unwrap())
    );
}

#[test]
fn round_trip_with_all_history() {
    let mut a = busy(3000);
    while a.compress() {}
    let mut b = restore(&mut a, usize::MAX);
    assert_eq!(a.scrollback_rows(), b.scrollback_rows());
    assert_same(&mut a, &mut b);
}

#[test]
fn history_is_trimmed_to_the_newest_lines() {
    let mut a = busy(20_000);
    let full = a.snapshot(usize::MAX).unwrap().len();
    let all = a.text().unwrap();
    let mut last = 0;
    for want in [0, 1000, 5000] {
        let snapshot = a.snapshot(want).unwrap();
        assert!(snapshot.len() < full);
        let mut b = Terminal::from_snapshot(&snapshot, Limits::default()).unwrap();
        let rows = b.scrollback_rows();
        assert!(rows >= want && rows < want + 1500, "{want}: {rows}");
        assert!(rows >= last);
        last = rows;
        assert!(all.ends_with(&b.text().unwrap()), "{want}");
        assert_eq!(a.cursor(), b.cursor());
    }
    // Encoding changes nothing.
    assert_eq!(a.text().unwrap(), all);
}

#[test]
fn alternate_screen_and_unfinished_input_survive() {
    let mut a = busy(100);
    a.write(b"\x1b[?1049h\x1b[2J\x1b[3;3Hfull screen\x1b[?1000h\x1b[3");
    let mut b = restore(&mut a, usize::MAX);
    assert!(b.alternate_screen());
    for t in [&mut a, &mut b] {
        t.write(b"1mred\xe4\xbd");
    }
    let mut c = restore(&mut b, usize::MAX);
    for t in [&mut a, &mut b, &mut c] {
        t.write(b"\xa0 done");
    }
    assert_same(&mut a, &mut b);
    assert_same(&mut a, &mut c);
    for t in [&mut a, &mut c] {
        t.write(b"\x1b[?1049l");
    }
    assert_same(&mut a, &mut c);
}

#[test]
fn corrupt_snapshots_are_refused() {
    let snapshot = busy(2000).snapshot(100).unwrap();
    for len in [0, 1, 10, 100, snapshot.len() / 2, snapshot.len() - 1] {
        assert!(Terminal::from_snapshot(&snapshot[..len], Limits::default()).is_err());
    }
    for at in (0..snapshot.len()).step_by(snapshot.len() / 97) {
        let mut bad = snapshot.clone();
        bad[at] ^= 0x40;
        assert!(
            Terminal::from_snapshot(&bad, Limits::default()).is_err(),
            "{at}"
        );
    }
}

#[test]
fn resize_reflows_and_reports() {
    let mut t = Terminal::new(10, 4, Limits::default()).unwrap();
    t.write(b"abcdefghij0123456789");
    t.resize(20, 6, (8, 16)).unwrap();
    assert_eq!(t.size(), (20, 6));
    assert_eq!(t.text().unwrap(), b"abcdefghij0123456789");
    t.write(b"\x1b[?2048h");
    let mut out = Vec::new();
    t.drain_replies(&mut out);
    out.clear();
    t.resize(30, 5, (10, 20)).unwrap();
    t.drain_replies(&mut out);
    assert_eq!(out, b"\x1b[48;5;30;100;300t");
}

#[test]
fn screen_text_is_the_screen_without_history() {
    let mut t = busy(100);
    let screen = t.screen_vt().unwrap();
    let mut copy = Terminal::new(80, 24, Limits::default()).unwrap();
    copy.write(&screen);
    assert_eq!(copy.scrollback_rows(), 0);
    assert!(t.text().unwrap().ends_with(&copy.text().unwrap()));
    assert_eq!(copy.cursor(), t.cursor());
}

#[test]
fn a_finished_snapshot_can_be_trimmed() {
    let mut t = busy(20_000);
    let full = t.snapshot(usize::MAX).unwrap();
    let trimmed = foo_vt::trim_snapshot(&full, 100).unwrap();
    assert_eq!(trimmed, t.snapshot(100).unwrap());
    assert_eq!(foo_vt::trim_snapshot(&full[..full.len() - 1], 100), None);
}

#[test]
fn bad_sizes_are_refused() {
    let new = |c, r| Terminal::new(c, r, Limits::default());
    assert_eq!(new(0, 24).err(), Some(Error::InvalidValue));
    assert_eq!(new(80, 1025).err(), Some(Error::InvalidValue));
    assert_eq!(new(2049, 24).err(), Some(Error::InvalidValue));
    assert!(new(2048, 1024).is_ok());
    let mut t = new(80, 24).unwrap();
    assert_eq!(t.resize(0, 0, (8, 16)), Err(Error::InvalidValue));
    assert_eq!(t.size(), (80, 24));
}

#[test]
fn moves_between_threads() {
    let mut t = busy(10);
    let text = std::thread::spawn(move || t.text().unwrap())
        .join()
        .unwrap();
    assert!(text.starts_with(b"line 0"));
}
