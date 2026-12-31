//! Random hostile input. About 3 s with a fixed seed in the normal run; set
//! `FOO_FUZZ_SECONDS=60` (and optionally `FOO_FUZZ_SEED`) for a long one.

use std::time::{Duration, Instant};

use foo_vt::{Limits, Terminal};

struct Rng(u64);

impl Rng {
    fn below(&mut self, n: usize) -> usize {
        // xorshift64
        self.0 ^= self.0 << 13;
        self.0 ^= self.0 >> 7;
        self.0 ^= self.0 << 17;
        (self.0 % n as u64) as usize
    }
}

const PIECES: &[&str] = &[
    "\x1b[",
    "\x1b]",
    "\x1bP",
    "\x1b_G",
    "\x1b\\",
    "\x07",
    "\x18",
    ";",
    ":",
    "?",
    "$",
    ">",
    "=",
    "0",
    "1",
    "2",
    "7",
    "9",
    "52",
    "133",
    "777",
    "999999999",
    "-1",
    "h",
    "l",
    "m",
    "n",
    "t",
    "c",
    "p",
    "q",
    "r",
    "J",
    "H",
    "L",
    "M",
    "P",
    "S",
    "T",
    "X",
    "@",
    "b",
    "s",
    "u",
    "#8",
    "(0",
    "D",
    "+q544e",
    "1049",
    "2004",
    "2026",
    "2048",
    "a=T,f=24,s=9999,v=9999,",
    "m=1,",
    "t=f,",
    "c;",
    "aGVsbG8=",
    "file://h/",
    "\r\n",
    "\t",
    "\u{8}",
    "text ",
    "\u{4f60}",
    "\u{1f469}\u{200d}",
    "\u{301}\u{301}\u{301}",
    "\u{9b}",
    "\u{9d}",
];

fn chunk(rng: &mut Rng, out: &mut Vec<u8>) {
    out.clear();
    for _ in 0..rng.below(200) {
        match rng.below(10) {
            0 => out.push(rng.below(256) as u8),
            1 => {
                let byte = rng.below(256) as u8;
                out.extend(std::iter::repeat_n(byte, rng.below(600)));
            }
            _ => out.extend_from_slice(PIECES[rng.below(PIECES.len())].as_bytes()),
        }
    }
}

fn limits() -> Limits {
    Limits {
        scrollback_lines: 2000,
        scrollback_bytes: 4 << 20,
        image_bytes: 1 << 20,
        apc_bytes: 1 << 16,
        continuation_bytes: 1 << 14,
        ..Limits::default()
    }
}

#[test]
fn hostile_input() {
    let var = |name| std::env::var(name).ok().and_then(|v| v.parse::<u64>().ok());
    let time = Duration::from_secs(var("FOO_FUZZ_SECONDS").unwrap_or(3));
    let seed = var("FOO_FUZZ_SEED").unwrap_or(0x9e37_79b9_7f4a_7c15);
    let mut rng = Rng(seed.max(1));
    let start = Instant::now();
    let mut t = Terminal::new(80, 24, limits()).unwrap();
    let (mut input, mut replies, mut writes) = (Vec::new(), Vec::new(), 0u64);
    while start.elapsed() < time {
        chunk(&mut rng, &mut input);
        t.write(&input);
        writes += 1;
        t.drain_replies(&mut replies);
        replies.clear();
        t.drain_events();
        match rng.below(400) {
            0 => {
                let (cols, rows) = (1 + rng.below(200) as u16, 1 + rng.below(80) as u16);
                t.resize(cols, rows, (rng.below(30) as u32, rng.below(40) as u32))
                    .unwrap();
            }
            // An over-long unfinished sequence may refuse to snapshot.
            1 => {
                if let Ok(snapshot) = t.snapshot(rng.below(3000)) {
                    if rng.below(4) == 0 {
                        let mut bad = snapshot.clone();
                        let at = rng.below(bad.len());
                        bad[at] = bad[at].wrapping_add(1);
                        assert!(Terminal::from_snapshot(&bad, limits()).is_err());
                    }
                    t = Terminal::from_snapshot(&snapshot, limits())
                        .unwrap_or_else(|e| panic!("seed {seed:#x}: {e}"));
                }
            }
            2 => {
                t.text().unwrap();
            }
            3 => while t.compress() {},
            4 if rng.below(20) == 0 => t = Terminal::new(80, 24, limits()).unwrap(),
            _ => {}
        }
    }
    println!("seed {seed:#x}: {writes} writes");
}
