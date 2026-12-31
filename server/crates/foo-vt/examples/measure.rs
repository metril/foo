//! Smoke test for a linked binary, plus throughput and memory figures.
//! `cargo run --release -p foo-vt --example measure`

use std::time::Instant;

use foo_vt::{Limits, Terminal};

fn main() {
    let mut t = Terminal::new(80, 24, Limits::default()).expect("terminal");
    t.write(b"hello \x1b[6n");
    let mut reply = Vec::new();
    t.drain_replies(&mut reply);
    assert_eq!(reply, b"\x1b[1;7R");
    let snapshot = t.snapshot(0).expect("snapshot");
    let mut restored = Terminal::from_snapshot(&snapshot, Limits::default()).expect("restore");
    assert_eq!(restored.text().expect("text"), b"hello");
    println!("smoke: ok");

    let plain: String = (0..1000)
        .map(|i| format!("{i:06} the quick brown fox jumps over the lazy dog, again\r\n"))
        .collect();
    let coloured: String = (0..1000)
        .map(|i| {
            format!("\x1b[32mINFO\x1b[0m \x1b[38;5;{}mrequest {i:06}\x1b[0m handled in \x1b[1m{} ms\x1b[0m\r\n", i % 256, i % 97)
        })
        .collect();
    // Without history, and at the history limit where pages are pruned.
    for (name, chunk) in [("plain", &plain), ("coloured", &coloured)] {
        for scrollback_lines in [0, Limits::default().scrollback_lines] {
            let limits = Limits {
                scrollback_lines,
                ..Limits::default()
            };
            let mut t = Terminal::new(80, 24, limits).expect("terminal");
            let (start, mut bytes) = (Instant::now(), 0);
            while bytes < 200_000_000 {
                for part in chunk.as_bytes().chunks(65536) {
                    t.write(part);
                }
                bytes += chunk.len();
            }
            let rate = bytes as f64 / 1e6 / start.elapsed().as_secs_f64();
            println!("{name}, {scrollback_lines} history lines: {rate:.0} MB/s");
        }
    }

    for (name, chunk) in [("plain", &plain), ("coloured", &coloured)] {
        let before = rss();
        let mut t = Terminal::new(80, 24, Limits::default()).expect("terminal");
        for _ in 0..100 {
            t.write(chunk.as_bytes());
        }
        let (rows, full) = (t.scrollback_rows(), t.memory_bytes());
        let resident = rss().saturating_sub(before);
        while t.compress() {}
        let packed = t.memory_bytes();
        let start = Instant::now();
        let all = t.snapshot(usize::MAX).expect("snapshot").len();
        let all_ms = start.elapsed().as_millis();
        let start = Instant::now();
        let some = t.snapshot(10_000).expect("snapshot").len();
        let some_ms = start.elapsed().as_millis();
        println!(
            "{name} 100k lines: {rows} rows, {} MiB ({} MiB RSS), compressed {} MiB; \
             snapshot all {} KiB in {all_ms} ms, 10k lines {} KiB in {some_ms} ms",
            full >> 20,
            resident >> 20,
            packed >> 20,
            all >> 10,
            some >> 10,
        );
    }
}

fn rss() -> u64 {
    let status = std::fs::read_to_string("/proc/self/status").unwrap_or_default();
    status
        .lines()
        .find_map(|l| l.strip_prefix("VmRSS:"))
        .and_then(|v| v.trim().trim_end_matches(" kB").parse::<u64>().ok())
        .map_or(0, |kb| kb * 1024)
}
