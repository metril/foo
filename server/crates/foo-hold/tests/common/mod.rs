//! Fixture shared by the integration tests.
#![allow(dead_code)]

use std::fs;
use std::os::unix::fs::DirBuilderExt;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU32, Ordering};
use std::time::{Duration, Instant};

use foo_hold::{Client, Event, HoldHandle, HoldSpec, Scope, Status};

pub const BIN: &str = env!("CARGO_BIN_EXE_foo-hold-test");
pub const DEADLINE: Duration = Duration::from_secs(20);

pub fn pattern(seq: u64) -> u8 {
    (seq.wrapping_mul(0x9E37_79B9_7F4A_7C15) >> 56) as u8
}

/// A private runtime directory. Dropping it kills every process that carries
/// its path, so a failing test leaves nothing behind.
pub struct Fixture {
    pub dir: PathBuf,
}

impl Fixture {
    pub fn new() -> Self {
        static N: AtomicU32 = AtomicU32::new(0);
        let n = N.fetch_add(1, Ordering::Relaxed);
        let nanos = std::time::UNIX_EPOCH.elapsed().unwrap().subsec_nanos();
        // Short, because socket paths are limited to 108 bytes.
        let dir = PathBuf::from(format!("/tmp/fh-{}-{n}-{nanos:x}", std::process::id()));
        fs::DirBuilder::new().mode(0o700).create(&dir).unwrap();
        Fixture { dir }
    }

    /// A spec that does not touch the user's service manager.
    pub fn spec(&self, pane: &str, argv: &[&str]) -> HoldSpec {
        let mut spec = HoldSpec::new(pane, &self.dir);
        spec.argv = argv.iter().map(Into::into).collect();
        spec.env = vec![("FOO_TEST_DIR".into(), self.dir.clone().into())];
        spec.holder = vec![BIN.into(), "hold".into(), self.dir.clone().into()];
        spec.scope = Scope::Never;
        spec
    }

    pub fn path(&self, name: &str) -> PathBuf {
        self.dir.join(name)
    }

    pub fn spawn(&self, pane: &str, argv: &[&str]) -> HoldHandle {
        foo_hold::spawn(&self.spec(pane, argv)).expect("spawn")
    }

    pub fn sh(&self, pane: &str, script: &str) -> HoldHandle {
        self.spawn(pane, &["/bin/sh", "-c", script])
    }

    /// A pane running `emit`, plus the marker it creates when all is written.
    pub fn emit(&self, pane: &str, len: u64) -> (HoldHandle, PathBuf) {
        let marker = self.path(&format!("{pane}.done"));
        let h = self.spawn(
            pane,
            &[BIN, "emit", &len.to_string(), marker.to_str().unwrap()],
        );
        (h, marker)
    }

    /// Processes that belong to this fixture.
    pub fn processes(&self) -> Vec<i32> {
        let needle = self.dir.as_os_str().as_encoded_bytes();
        let has =
            |p: PathBuf| fs::read(p).is_ok_and(|d| d.windows(needle.len()).any(|w| w == needle));
        fs::read_dir("/proc")
            .unwrap()
            .filter_map(|e| e.ok()?.file_name().to_str()?.parse::<i32>().ok())
            .filter(|&pid| pid != std::process::id() as i32)
            .filter(|pid| {
                has(format!("/proc/{pid}/environ").into())
                    || has(format!("/proc/{pid}/cmdline").into())
            })
            .collect()
    }
}

impl Drop for Fixture {
    fn drop(&mut self) {
        let end = Instant::now() + DEADLINE;
        loop {
            let pids = self.processes();
            if pids.is_empty() || Instant::now() > end {
                break;
            }
            for pid in pids {
                unsafe { libc::kill(pid, libc::SIGKILL) };
            }
            std::thread::yield_now();
        }
        let _ = fs::remove_dir_all(&self.dir);
    }
}

/// Waits for a condition, failing the test after `DEADLINE`.
pub fn wait_for<T>(what: &str, mut f: impl FnMut() -> Option<T>) -> T {
    let end = Instant::now() + DEADLINE;
    loop {
        if let Some(v) = f() {
            return v;
        }
        assert!(Instant::now() < end, "timed out waiting for {what}");
        // Back off between checks; correctness does not depend on the duration.
        std::thread::sleep(Duration::from_millis(2));
    }
}

pub fn wait_file(path: &Path) -> String {
    wait_for(&path.display().to_string(), || {
        fs::read_to_string(path).ok()
    })
}

/// Running, meaning present and not a zombie.
pub fn alive(pid: u32) -> bool {
    fs::read_to_string(format!("/proc/{pid}/stat"))
        .is_ok_and(|s| !s[s.rfind(')').unwrap() + 2..].starts_with('Z'))
}

pub fn sync(client: &mut Client) {
    client.ping().unwrap();
    while client.next_event().expect("event") != Event::Pong {}
}

pub fn connect(h: &HoldHandle) -> Client {
    let client = h.connect().expect("connect");
    client.set_timeout(Some(DEADLINE)).unwrap();
    client
}

/// What a client saw while reading.
#[derive(Default, Debug)]
pub struct Seen {
    /// Sequence number of `data[0]`; reset by every gap.
    pub start: u64,
    pub data: Vec<u8>,
    pub gaps: Vec<u64>,
    /// Bytes checked and then dropped because a gap followed them.
    pub before_gaps: u64,
    pub status: Option<(Status, u64)>,
    /// Every `Secret` and `SecretResult`, in order.
    pub secrets: Vec<bool>,
    pub results: Vec<bool>,
    /// Input reported by `Taken`.
    pub taken: u64,
}

impl Seen {
    pub fn end(&self) -> u64 {
        self.start + self.data.len() as u64
    }

    pub fn assert_pattern(&self) {
        for (i, &b) in self.data.iter().enumerate() {
            assert_eq!(
                b,
                pattern(self.start + i as u64),
                "byte {i} from {}",
                self.start
            );
        }
    }
}

/// Issues `Read{from}` and collects events until `done`. Data must be
/// contiguous except where the holder announced a gap.
pub fn read_until(client: &mut Client, from: u64, done: impl Fn(&Seen) -> bool) -> Seen {
    client.read_from(from).unwrap();
    let mut seen = Seen {
        start: from,
        ..Seen::default()
    };
    follow(client, &mut seen, done);
    seen
}

/// Collects further events into `seen` until `done`, without a new `Read`.
pub fn follow(client: &mut Client, seen: &mut Seen, done: impl Fn(&Seen) -> bool) {
    while !done(seen) {
        match client.next_event().expect("event") {
            Event::Data { seq, bytes } => {
                assert_eq!(seq, seen.end(), "data is not contiguous");
                seen.data.extend_from_slice(bytes);
            }
            Event::Gone { first_seq } => {
                assert!(first_seq > seen.end());
                // Every test that provokes a gap uses `emit`.
                seen.assert_pattern();
                seen.before_gaps += seen.data.len() as u64;
                seen.gaps.push(first_seq);
                seen.start = first_seq;
                seen.data.clear();
            }
            Event::Pong => {}
            Event::Taken { bytes } => seen.taken += u64::from(bytes),
            Event::Secret { asking } => seen.secrets.push(asking),
            Event::SecretResult { written } => seen.results.push(written),
            Event::Exited { status, end_seq } => {
                seen.status = Some((status, end_seq));
            }
        }
    }
}

pub fn read_to_exit(client: &mut Client, from: u64) -> Seen {
    read_until(client, from, |s| s.status.is_some())
}

pub fn text(seen: &Seen) -> String {
    String::from_utf8_lossy(&seen.data).into_owned()
}
