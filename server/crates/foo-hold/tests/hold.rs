//! Behaviour of a real holder process.

mod common;

use std::fs;
use std::io::{Read, Write};
use std::os::fd::AsRawFd;
use std::os::unix::fs::PermissionsExt;
use std::os::unix::net::{UnixListener, UnixStream};
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

use common::*;
use foo_hold::{Client, Event, Scope, Status, WinSize, proto};

const MIB: u64 = 1024 * 1024;
const RING: u64 = foo_hold::RING_CAPACITY as u64;

#[test]
fn hello_output_and_socket_permissions() {
    let fx = Fixture::new();
    let h = fx.sh("p1", "echo hi; exec sleep 30");
    let mut c = connect(&h);
    assert_eq!(c.hello().pid, h.child_pid);
    assert_eq!(c.hello().version, proto::VERSION);
    let seen = read_until(&mut c, 0, |s| s.data.len() >= 4);
    assert_eq!(text(&seen), "hi\r\n");

    let mode = |p: &std::path::Path| fs::metadata(p).unwrap().permissions().mode() & 0o7777;
    assert_eq!(h.socket, foo_hold::socket_path(&fx.dir, "p1"));
    assert_eq!(mode(&h.socket), 0o600);
    assert_eq!(mode(h.socket.parent().unwrap()), 0o700);
    assert_eq!(mode(&fx.path("panes")), 0o700);
    assert_eq!(foo_hold::list(&fx.dir).unwrap(), ["p1"]);
}

#[test]
fn child_is_clean_and_owns_its_terminal() {
    let fx = Fixture::new();
    // An inheritable descriptor, an ignored signal and a blocked one.
    let leak = fs::File::open("/dev/null").unwrap();
    unsafe {
        assert!(libc::fcntl(leak.as_raw_fd(), libc::F_SETFD, 0) == 0);
        libc::signal(libc::SIGINT, libc::SIG_IGN);
        let mut set: libc::sigset_t = std::mem::zeroed();
        libc::sigemptyset(&mut set);
        libc::sigaddset(&mut set, libc::SIGTERM);
        libc::pthread_sigmask(libc::SIG_BLOCK, &set, std::ptr::null_mut());
    }
    let out = fx.path("probe");
    let mut spec = fx.spec("p1", &[BIN, "probe", out.to_str().unwrap()]);
    spec.cwd = Some(fx.dir.clone());
    spec.env.push(("EXTRA".into(), "a b".into()));
    spec.term = "xterm-test".into();
    let h = foo_hold::spawn(&spec).unwrap();
    let report = wait_file(&out);
    let get = |k: &str| {
        report
            .lines()
            .find_map(|l| l.strip_prefix(k)?.strip_prefix('='))
            .unwrap_or_else(|| panic!("no {k} in {report}"))
    };
    assert_eq!(get("pid"), h.child_pid.to_string());
    assert_eq!(get("sid"), get("pid"), "own session");
    assert_ne!(get("tty"), "0", "controlling terminal");
    assert_eq!(get("foreground"), get("pid"));
    assert_eq!(get("fds"), "0,1,2");
    for k in ["SigBlk", "SigIgn", "SigCgt"] {
        // SIGPIPE and others may be caught by the Rust runtime of the probe.
        let v = u64::from_str_radix(get(k), 16).unwrap();
        assert_eq!(v & (1 << (libc::SIGINT - 1)), 0, "{k}");
        assert_eq!(v & (1 << (libc::SIGTERM - 1)), 0, "{k}");
    }
    assert_eq!(get("TERM"), "xterm-test");
    assert_eq!(get("FOO_PANE"), "p1");
    assert_eq!(get("EXTRA"), "a b");
    assert_eq!(get("cwd"), fx.dir.to_str().unwrap());
}

#[test]
fn holder_is_detached_from_its_starter() {
    let fx = Fixture::new();
    let h = fx.sh("p1", "exec sleep 30");
    let stat = fs::read_to_string(format!("/proc/{}/stat", h.holder_pid)).unwrap();
    let f: Vec<&str> = stat[stat.rfind(')').unwrap() + 2..].split(' ').collect();
    assert_ne!(f[1], std::process::id().to_string(), "not our child");
    let sid = unsafe { libc::getsid(0) };
    assert_ne!(f[3], sid.to_string(), "own session");
    assert_eq!(f[4], "0", "no controlling terminal");
    assert!(h.scope_unit.is_none());
}

#[test]
fn spawn_reports_failures() {
    let fx = Fixture::new();
    let err = |spec: &foo_hold::HoldSpec| foo_hold::spawn(spec).unwrap_err().to_string();

    let e = err(&fx.spec("p1", &["/no/such/program"]));
    assert!(
        e.contains("/no/such/program") && e.contains("No such file"),
        "{e}"
    );

    let mut spec = fx.spec("p2", &["true"]);
    spec.cwd = Some("/no/such/dir".into());
    assert!(err(&spec).contains("/no/such/dir"));

    assert!(err(&fx.spec("../x", &["true"])).contains("pane"));

    let mut spec = fx.spec("p5", &["true"]);
    spec.runtime_dir = "relative".into();
    assert!(err(&spec).contains("absolute"));

    let mut spec = fx.spec("p3", &["true"]);
    spec.holder = vec!["/no/such/holder".into()];
    assert!(err(&spec).contains("/no/such/holder"));

    fx.sh("p4", "exec sleep 30");
    assert!(err(&fx.spec("p4", &["true"])).contains("already held"));

    // Failed spawns leave no socket and no process behind.
    assert_eq!(foo_hold::list(&fx.dir).unwrap(), ["p4"]);
}

#[test]
fn unsafe_runtime_directory_is_refused() {
    let fx = Fixture::new();
    std::os::unix::fs::symlink("/tmp", fx.path("panes")).unwrap();
    let e = foo_hold::spawn(&fx.spec("p1", &["true"])).unwrap_err();
    assert!(e.to_string().contains("not a directory"), "{e}");
}

#[test]
fn input_resize_and_signal() {
    let fx = Fixture::new();
    let h = fx.sh(
        "p1",
        "trap 'echo got-int; exit 3' INT; trap 'stty size' WINCH; \
         echo ready; read x; echo \"read $x\"; while :; do sleep 0.05; done",
    );
    let mut c = connect(&h);
    read_until(&mut c, 0, |s| text(s).contains("ready"));
    c.write(b"abc\n").unwrap();
    read_until(&mut c, 0, |s| text(s).contains("read abc"));
    c.resize(WinSize {
        cols: 123,
        rows: 45,
        width_px: 1230,
        height_px: 900,
    })
    .unwrap();
    read_until(&mut c, 0, |s| text(s).contains("45 123"));
    c.signal(libc::SIGINT).unwrap();
    let seen = read_to_exit(&mut c, 0);
    assert!(text(&seen).contains("got-int"));
    assert_eq!(seen.status.unwrap().0, Status::Code(3));
}

#[test]
fn large_input_reaches_a_program_that_reads_late() {
    let fx = Fixture::new();
    let go = fx.path("go");
    let h = fx.sh(
        "p1",
        &format!(
            "stty raw -echo; echo up; while [ ! -e {} ]; do sleep 0.01; done; \
             head -c 1048576 | wc -c",
            go.display()
        ),
    );
    let mut c = connect(&h);
    read_until(&mut c, 0, |s| text(s).contains("up"));
    let input = vec![b'x'; MIB as usize];
    let mut sent = c.write(&input).unwrap();
    assert_eq!(
        sent,
        proto::INPUT_WINDOW,
        "the window bounds what is queued"
    );
    fs::write(go, "").unwrap();
    while sent < input.len() {
        if c.writable() == 0 {
            while !matches!(c.next_event().unwrap(), Event::Taken { .. }) {}
        }
        sent += c.write(&input[sent..]).unwrap();
    }
    let seen = read_to_exit(&mut c, 0);
    assert!(text(&seen).contains("1048576"), "{}", text(&seen));
}

#[test]
fn drains_without_a_server_and_reads_exact_bytes() {
    let fx = Fixture::new();
    let len = 10 * MIB + 7;
    let (h, marker) = fx.emit("p1", len);
    wait_file(&marker);

    // The marker means everything is written, not that it has all been read.
    let mut c = wait_for("all output", || {
        let c = connect(&h);
        (c.hello().next_seq == len).then_some(c)
    });
    let first = len - RING;
    assert_eq!(c.hello().first_seq, first);

    let seen = read_until(&mut c, 0, |s| s.end() == len);
    assert_eq!(seen.gaps, [first]);
    assert_eq!(seen.data.len() as u64, RING);
    seen.assert_pattern();

    for from in [first, first + 1, first + RING / 2 + 13, len - 1, len] {
        let mut c = connect(&h);
        let seen = read_until(&mut c, from, |s| s.end() == len);
        assert!(seen.gaps.is_empty());
        assert_eq!(seen.start, from);
        seen.assert_pattern();
    }
    let mut c = connect(&h);
    assert_eq!(
        read_until(&mut c, first - 1, |s| s.end() == len).gaps,
        [first]
    );

    // A sequence number from the future is a protocol error.
    let mut c = connect(&h);
    c.read_from(len + 1).unwrap();
    assert!(c.next_event().is_err());
}

#[test]
fn waits_for_a_slow_server_then_overwrites() {
    let fx = Fixture::new();
    let go = fx.path("go");
    let done = fx.path("done");
    let len = 16 * MIB;
    let h = fx.sh(
        "p1",
        &format!(
            "stty raw -echo; while [ ! -e {} ]; do sleep 0.01; done; {BIN} emit {len} {}",
            go.display(),
            done.display()
        ),
    );
    let mut stalled = connect(&h);
    stalled.read_from(0).unwrap();
    // A round trip proves the holder has taken the Read before output starts.
    sync(&mut stalled);
    let start = Instant::now();
    fs::write(&go, "").unwrap();
    wait_file(&done);
    assert!(
        start.elapsed() >= Duration::from_millis(900),
        "did not wait: {:?}",
        start.elapsed()
    );
    // The stalled server is still connected and learns what it lost.
    // By the Read already made: a second could be answered after its `Gone`.
    let mut seen = Seen::default();
    follow(&mut stalled, &mut seen, |s| s.end() == len);
    assert!(!seen.gaps.is_empty());
    assert!(seen.before_gaps > 0, "nothing arrived before the gap");
    assert!(!seen.data.is_empty());
    seen.assert_pattern();
}

/// Bytes the process has written, which shows whether it is being held up.
fn written(pid: u32) -> u64 {
    let io = fs::read_to_string(format!("/proc/{pid}/io")).unwrap();
    let line = io.lines().find_map(|l| l.strip_prefix("wchar: ")).unwrap();
    line.parse().unwrap()
}

#[test]
fn one_stall_costs_one_gap() {
    let fx = Fixture::new();
    let (go, done) = (fx.path("go"), fx.path("done"));
    let len = 96 * MIB;
    let paths = [done.to_str().unwrap(), go.to_str().unwrap()];
    let h = fx.spawn("p1", &[BIN, "emit", &len.to_string(), paths[0], paths[1]]);
    let mut c = connect(&h);
    c.read_from(0).unwrap();
    sync(&mut c);
    fs::write(&go, "").unwrap();
    // Far more than the ring and socket hold: the holder stopped waiting.
    wait_for("the holder to give up", || {
        (written(h.child_pid) > RING + 8 * MIB).then_some(())
    });
    let (mut at, mut gaps) = (0u64, 0);
    while at < len {
        match c.next_event().unwrap() {
            Event::Data { seq, bytes } => {
                assert_eq!(seq, at, "not contiguous");
                // A server slower than the program, about 60 MiB/s: a model of
                // load, not synchronisation.
                std::thread::sleep(Duration::from_nanos(16 * bytes.len() as u64));
                for &b in bytes {
                    assert_eq!(b, pattern(at), "byte {at}");
                    at += 1;
                }
            }
            Event::Gone { first_seq } => {
                gaps += 1;
                assert!(gaps == 1, "gap {gaps} at {at} to {first_seq}");
                at = first_seq;
            }
            _ => {}
        }
    }
    assert_eq!(gaps, 1);
}

#[test]
fn a_server_killed_mid_read_loses_nothing_it_had() {
    let fx = Fixture::new();
    let (h, done) = fx.emit("p1", 1 << 40);
    let progress = fx.path("progress");
    let mut reader = Command::new(BIN)
        .arg("reader")
        .args([&h.socket, &progress])
        .env("FOO_TEST_DIR", &fx.dir)
        .spawn()
        .unwrap();
    let at = wait_for("the reader to be well under way", || {
        let at: u64 = fs::read_to_string(&progress).ok()?.parse().ok()?;
        (at > 2 * MIB).then_some(at)
    });
    reader.kill().unwrap(); // SIGKILL, with output in flight
    let status = reader.wait().unwrap();
    assert_eq!(status.code(), None, "the reader failed on its own");

    // The program carries on, and a new server gets exact bytes.
    let next = wait_for("output without a server", || {
        let next = connect(&h).hello().next_seq;
        (next > at + 2 * RING).then_some(next)
    });
    let mut c = connect(&h);
    let from = c.hello().first_seq;
    assert!(from >= next - RING);
    let seen = read_until(&mut c, from, |s| s.data.len() as u64 > RING);
    seen.assert_pattern();
    assert!(alive(h.child_pid) && !done.exists());
}

#[test]
fn a_keeping_up_server_loses_nothing() {
    let fx = Fixture::new();
    let go = fx.path("go");
    let done = fx.path("done");
    let len = 32 * MIB;
    let h = fx.sh(
        "p1",
        &format!(
            "stty raw -echo; while [ ! -e {} ]; do sleep 0.01; done; {BIN} emit {len} {}",
            go.display(),
            done.display()
        ),
    );
    let mut c = connect(&h);
    c.read_from(0).unwrap();
    sync(&mut c);
    fs::write(&go, "").unwrap();
    let seen = read_until(&mut c, 0, |s| s.end() == len);
    assert!(seen.gaps.is_empty());
    seen.assert_pattern();
}

fn proc_counters(pid: u32) -> (u64, u64) {
    let status = fs::read_to_string(format!("/proc/{pid}/status")).unwrap();
    let switches = status
        .lines()
        .filter(|l| l.contains("ctxt_switches"))
        .map(|l| l.split_whitespace().nth(1).unwrap().parse::<u64>().unwrap())
        .sum();
    let stat = fs::read_to_string(format!("/proc/{pid}/stat")).unwrap();
    let f: Vec<&str> = stat[stat.rfind(')').unwrap() + 2..].split(' ').collect();
    (
        switches,
        f[11].parse::<u64>().unwrap() + f[12].parse::<u64>().unwrap(),
    )
}

#[test]
fn idle_holder_never_wakes() {
    let fx = Fixture::new();
    let h = fx.sh("p1", "echo up; exec sleep 30");
    let mut c = connect(&h);
    read_until(&mut c, 0, |s| text(s).contains("up"));
    sync(&mut c);
    for attached in [true, false] {
        if !attached {
            drop(std::mem::replace(&mut c, connect(&h)));
        }
        // Wait until it has stayed asleep for a whole observation window.
        // A holder that polls on a timer never satisfies this.
        wait_for("a quiet window", || {
            let before = proc_counters(h.holder_pid);
            std::thread::sleep(Duration::from_millis(500));
            (proc_counters(h.holder_pid) == before).then_some(())
        });
    }
}

#[test]
fn holder_with_no_client_at_all_never_wakes() {
    let fx = Fixture::new();
    let h = fx.sh("p1", "echo up; exec sleep 30");
    wait_for("a quiet window", || {
        let before = proc_counters(h.holder_pid);
        std::thread::sleep(Duration::from_millis(500));
        (proc_counters(h.holder_pid) == before).then_some(())
    });
}

/// A connection made by hand, to control exactly what is sent.
struct Raw(UnixStream, Vec<u8>);

impl Raw {
    fn open(h: &foo_hold::HoldHandle) -> Raw {
        Raw::speaking(h, proto::MIN_VERSION, proto::VERSION)
    }

    fn speaking(h: &foo_hold::HoldHandle, min: u16, max: u16) -> Raw {
        let s = UnixStream::connect(&h.socket).unwrap();
        s.set_read_timeout(Some(DEADLINE)).unwrap();
        s.set_write_timeout(Some(DEADLINE)).unwrap();
        let mut hello = Vec::new();
        proto::encode_hello(&mut hello, min, max);
        let mut raw = Raw(s, Vec::new());
        raw.send(&hello);
        raw
    }

    fn send(&mut self, bytes: &[u8]) {
        self.0.write_all(bytes).expect("send");
    }

    /// The next message's body, or `None` once the holder has closed.
    fn message(&mut self) -> Option<Vec<u8>> {
        loop {
            if let Some((body, used)) = proto::split(&self.1).unwrap() {
                let body = body.to_vec();
                self.1.drain(..used);
                return Some(body);
            }
            let mut buf = [0; 4096];
            let n = self.0.read(&mut buf).expect("no message");
            if n == 0 {
                return None;
            }
            self.1.extend_from_slice(&buf[..n]);
        }
    }

    /// Reads until a Pong.
    fn pong(&mut self) {
        loop {
            let body = self.message().expect("closed");
            if proto::decode_reply(&body) == Some(proto::Reply::Pong) {
                return;
            }
        }
    }
}

/// A pane whose program never reads its input.
fn deaf_pane(fx: &Fixture) -> (foo_hold::HoldHandle, std::path::PathBuf) {
    let size = fx.path("size");
    let h = fx.sh(
        "p1",
        &format!(
            "stty raw -echo; trap 'exit 3' INT; trap 'stty size > {}' WINCH; echo up; \
             while :; do sleep 0.02; done",
            size.display()
        ),
    );
    let mut c = connect(&h);
    read_until(&mut c, 0, |s| text(s).contains("up"));
    (h, size)
}

/// Control messages that must get through whatever input is queued.
fn controls() -> Vec<u8> {
    let mut out = Vec::new();
    proto::encode_resize(
        &mut out,
        WinSize {
            cols: 99,
            rows: 33,
            width_px: 0,
            height_px: 0,
        },
    );
    proto::encode_ping(&mut out);
    out
}

fn writes(bytes: usize) -> Vec<u8> {
    let mut out = Vec::new();
    for chunk in vec![b'x'; bytes].chunks(proto::MAX_CHUNK) {
        proto::encode_write(&mut out, chunk);
    }
    out
}

#[test]
fn control_messages_pass_a_stuck_paste() {
    let fx = Fixture::new();
    let (h, size) = deaf_pane(&fx);
    let mut raw = Raw::open(&h);
    raw.send(&writes(proto::INPUT_WINDOW));
    raw.send(&controls());
    raw.pong();
    wait_for("resize", || {
        (fs::read_to_string(&size).ok()? == "33 99\n").then_some(())
    });
    let mut int = Vec::new();
    proto::encode_signal(&mut int, libc::SIGINT);
    raw.send(&int);
    wait_for("interrupt", || (!alive(h.child_pid)).then_some(()));
}

#[test]
fn a_new_server_is_not_blocked_by_an_old_paste() {
    let fx = Fixture::new();
    let (h, _) = deaf_pane(&fx);
    // More than the holder will take, so this connection ends up paused.
    let mut old = Raw::open(&h);
    old.0.set_nonblocking(true).unwrap();
    let paste = writes(4 * proto::INPUT_WINDOW);
    let mut sent = 0;
    wait_for("the holder to stop taking the paste", || {
        let before = sent;
        while let Ok(n) = old.0.write(&paste[sent..]) {
            sent += n;
        }
        std::thread::sleep(Duration::from_millis(200));
        (sent == before).then_some(())
    });
    assert!(sent < paste.len());

    let mut new = Raw::open(&h);
    // The old paste is dropped: a full window of new input is accepted.
    new.send(&writes(proto::INPUT_WINDOW));
    new.send(&controls());
    new.pong();
}

#[test]
fn terminate_hangs_up_then_kills_what_is_left() {
    let fx = Fixture::new();
    let path = |n: &str| fx.path(n).display().to_string();
    // Each job records its pid once its signal handling is in place.
    let script = format!(
        "sh -c 'trap \"echo > {hupped}; exit\" HUP; echo $$ > {plain}; while :; do sleep 0.02; done' & \
         sh -c 'trap \"echo > {caught}\" HUP; echo $$ > {stubborn}; while :; do sleep 0.02; done' & \
         sh -c 'trap \"\" HUP; echo $$ > {nohup}; exec sleep 30' & \
         setsid sh -c 'echo $$ > {left}; exec sleep 30' & \
         wait",
        hupped = path("hupped"),
        plain = path("plain"),
        caught = path("caught"),
        stubborn = path("stubborn"),
        nohup = path("nohup"),
        left = path("left"),
    );
    let h = fx.sh("p1", &script);
    let pid = |n: &str| {
        wait_for(n, || {
            fs::read_to_string(fx.path(n))
                .ok()?
                .trim()
                .parse::<u32>()
                .ok()
        })
    };
    let [plain, stubborn, nohup, left] = ["plain", "stubborn", "nohup", "left"].map(pid);
    let mut c = connect(&h);
    let start = Instant::now();
    c.terminate().unwrap();
    let seen = read_to_exit(&mut c, 0);
    let took = start.elapsed();
    assert_eq!(seen.status.unwrap().0, Status::Signal(libc::SIGHUP));
    assert!(fx.path("hupped").exists() && fx.path("caught").exists());
    // Exited comes after the kill, which waits for the one that would not go.
    assert!(took >= Duration::from_millis(2900), "{took:?}");
    wait_for("the hung up and the killed", || {
        (!alive(plain) && !alive(stubborn)).then_some(())
    });
    assert!(alive(nohup), "ignores SIGHUP");
    assert!(alive(left), "left the session");
}

#[test]
fn terminate_is_prompt_when_everything_hangs_up() {
    let fx = Fixture::new();
    let h = fx.sh("p1", "echo up; sleep 30 & wait");
    let mut c = connect(&h);
    read_until(&mut c, 0, |s| text(s).contains("up"));
    let start = Instant::now();
    c.terminate().unwrap();
    read_to_exit(&mut c, 0);
    assert!(start.elapsed() < Duration::from_millis(2500));
}

#[test]
fn terminate_kills_a_program_that_ignores_hangup() {
    let fx = Fixture::new();
    let h = fx.sh("p1", "trap '' HUP; echo up; while :; do sleep 0.02; done");
    let mut c = connect(&h);
    read_until(&mut c, 0, |s| text(s).contains("up"));
    c.terminate().unwrap();
    let seen = read_to_exit(&mut c, 0);
    assert_eq!(seen.status.unwrap().0, Status::Signal(libc::SIGKILL));
}

#[test]
fn newest_server_wins() {
    let fx = Fixture::new();
    let h = fx.sh("p1", "echo up; exec sleep 30");
    let mut first = connect(&h);
    read_until(&mut first, 0, |s| text(s).contains("up"));

    // Connecting without saying Hello evicts nobody.
    let _silent = UnixStream::connect(&h.socket).unwrap();
    sync(&mut first);

    let mut second = connect(&h);
    assert!(first.next_event().is_err(), "old server is disconnected");
    read_until(&mut second, 0, |s| text(s).contains("up"));
}

/// Sends raw bytes and returns everything the holder answers before closing.
fn raw_exchange(h: &foo_hold::HoldHandle, bytes: &[u8]) -> Vec<u8> {
    let mut s = UnixStream::connect(&h.socket).unwrap();
    s.set_read_timeout(Some(DEADLINE)).unwrap();
    s.write_all(bytes).unwrap();
    let mut out = Vec::new();
    // A reset is as good as a close.
    let _ = s.read_to_end(&mut out);
    out
}

#[test]
fn hostile_and_incompatible_clients_are_dropped() {
    let fx = Fixture::new();
    let h = fx.sh("p1", "echo up; exec sleep 30");
    let mut good = connect(&h);

    assert!(raw_exchange(&h, &u32::MAX.to_le_bytes()).is_empty());
    assert!(raw_exchange(&h, &[0, 0, 0, 0]).is_empty());
    assert!(raw_exchange(&h, b"GET / HTTP/1.1\r\n\r\n").is_empty());
    // Anything before Hello.
    let mut msg = Vec::new();
    proto::encode_read(&mut msg, 0);
    assert!(raw_exchange(&h, &msg).is_empty());
    // No common version.
    let mut msg = Vec::new();
    proto::encode_hello(&mut msg, proto::VERSION + 1, proto::VERSION + 9);
    let reply = raw_exchange(&h, &msg);
    assert!(
        String::from_utf8_lossy(&reply).contains("version"),
        "{reply:?}"
    );
    // None of that disturbed the real server.
    sync(&mut good);
    read_until(&mut good, 0, |s| text(s).contains("up"));

    // An oversized message after Hello ends that connection only.
    let mut msg = Vec::new();
    proto::encode_hello(&mut msg, proto::VERSION, proto::VERSION);
    msg.extend_from_slice(&(10 * MIB as u32).to_le_bytes());
    raw_exchange(&h, &msg);
    assert!(connect(&h).hello().pid == h.child_pid);
}

#[test]
fn exit_status_survives_reconnect_until_acknowledged() {
    let fx = Fixture::new();
    let h = fx.sh("p1", "echo bye; exit 7");
    wait_for("child to exit", || (!alive(h.child_pid)).then_some(()));
    for _ in 0..3 {
        let mut c = connect(&h);
        let seen = read_to_exit(&mut c, 0);
        assert_eq!(text(&seen), "bye\r\n");
        assert_eq!(seen.status, Some((Status::Code(7), 5)));
    }
    let mut c = connect(&h);
    read_to_exit(&mut c, 0);
    c.ack_exit().unwrap();
    wait_for("holder to leave", || (!alive(h.holder_pid)).then_some(()));
    assert!(!h.socket.parent().unwrap().exists());
}

#[test]
fn signal_death_is_reported() {
    let fx = Fixture::new();
    let h = fx.sh("p1", "kill -KILL $$");
    let mut c = connect(&h);
    let seen = read_to_exit(&mut c, 0);
    assert_eq!(seen.status.unwrap().0, Status::Signal(libc::SIGKILL));
}

#[test]
fn unacknowledged_exit_times_out() {
    let fx = Fixture::new();
    let mut spec = fx.spec("p1", &["true"]);
    spec.exit_linger = Duration::from_millis(100);
    let h = foo_hold::spawn(&spec).unwrap();
    wait_for("holder to leave", || (!alive(h.holder_pid)).then_some(()));
    assert!(!h.socket.exists());
}

#[test]
fn all_output_precedes_exit() {
    let fx = Fixture::new();
    let h = fx.sh("p1", "stty -onlcr; head -c 3000000 /dev/zero; printf END");
    let mut c = connect(&h);
    let seen = read_to_exit(&mut c, 0);
    assert_eq!(seen.data.len(), 3_000_003);
    assert!(seen.data.ends_with(b"END"));
    assert_eq!(seen.status, Some((Status::Code(0), 3_000_003)));
}

#[test]
fn background_holding_the_terminal_does_not_delay_exit() {
    let fx = Fixture::new();
    let h = fx.sh("p1", "trap '' HUP; sleep 30 & echo done");
    let mut c = connect(&h);
    let start = Instant::now();
    let seen = read_to_exit(&mut c, 0);
    assert!(text(&seen).contains("done"));
    assert!(start.elapsed() < Duration::from_secs(10));
}

#[test]
fn background_that_keeps_printing_does_not_delay_exit() {
    let fx = Fixture::new();
    let h = fx.sh("p1", "trap '' HUP; yes & echo done");
    let mut c = connect(&h);
    let start = Instant::now();
    let seen = read_to_exit(&mut c, 0);
    assert!(seen.status.is_some());
    assert!(start.elapsed() < Duration::from_secs(10));
}

#[test]
fn killed_holder_leaves_a_socket_that_can_be_replaced() {
    let fx = Fixture::new();
    let h = fx.sh("p1", "exec sleep 30");
    unsafe { libc::kill(h.holder_pid as i32, libc::SIGKILL) };
    wait_for("holder to die", || (!alive(h.holder_pid)).then_some(()));
    assert!(h.socket.exists());
    assert!(h.connect().is_err());
    let h = fx.sh("p1", "exec sleep 30");
    assert_eq!(connect(&h).hello().pid, h.child_pid);
}

/// Runs the stand-in server and returns it with its one-line report.
fn start_server(fx: &Fixture, env: &[(&str, &str)], scope: &str) -> (std::process::Child, String) {
    let report = fx.path("report");
    let mut cmd = Command::new(BIN);
    cmd.args(["server", fx.dir.to_str().unwrap(), "p1", scope])
        .arg(&report)
        .stdin(Stdio::null());
    for (k, v) in env {
        cmd.env(k, v);
    }
    cmd.env_remove("DBUS_SESSION_BUS_ADDRESS");
    let child = cmd.spawn().unwrap();
    (child, wait_file(&report))
}

#[test]
fn killing_the_server_leaves_the_program_running() {
    let fx = Fixture::new();
    let (mut server, report) = start_server(&fx, &[], "never");
    let f: Vec<&str> = report.split_whitespace().collect();
    assert_eq!(f[0], "spawned", "{report}");
    let (child, holder): (u32, u32) = (f[1].parse().unwrap(), f[2].parse().unwrap());
    server.kill().unwrap(); // SIGKILL
    server.wait().unwrap();
    let mut c = Client::connect(&foo_hold::socket_path(&fx.dir, "p1")).unwrap();
    sync(&mut c);
    assert_eq!(c.hello().pid, child);
    assert!(alive(child) && alive(holder));
}

#[test]
fn falls_back_when_no_user_manager_answers() {
    // With no runtime directory at all, and with one whose manager socket is dead.
    for fake_socket in [false, true] {
        let fx = Fixture::new();
        let xdg = fx.path("xdg");
        fs::create_dir_all(xdg.join("systemd")).unwrap();
        if fake_socket {
            fs::write(xdg.join("systemd/private"), "").unwrap();
        }
        let env = [("XDG_RUNTIME_DIR", xdg.to_str().unwrap())];
        let (mut server, report) = start_server(&fx, &env, "auto");
        let f: Vec<&str> = report.split_whitespace().collect();
        assert_eq!(f.len(), 3, "spawned without a scope: {report}");
        assert_eq!(f[0], "spawned");
        server.kill().unwrap();
        server.wait().unwrap();
    }
    let _ = Scope::Auto;
}

/// A pane that runs `script` once the returned client is reading it.
fn gated(fx: &Fixture, script: &str) -> (Client, Seen) {
    let go = fx.path("go");
    let h = fx.sh(
        "p1",
        &format!(
            "while [ ! -e {} ]; do sleep 0.01; done; {script}",
            go.display()
        ),
    );
    let mut c = connect(&h);
    c.read_from(0).unwrap();
    sync(&mut c);
    fs::write(go, "").unwrap();
    (c, Seen::default())
}

const GETPASS: &str = "python3 -c 'import getpass; print(\"got[%s]\" % getpass.getpass())'; \
                       exec sleep 30";

#[test]
fn a_prompt_is_reported_once_and_its_end_once() {
    let fx = Fixture::new();
    let (mut c, mut seen) = gated(&fx, GETPASS);
    follow(&mut c, &mut seen, |s| !s.secrets.is_empty());
    c.write(b"x\n").unwrap();
    follow(&mut c, &mut seen, |s| {
        s.secrets.len() > 1 && text(s).contains("got[x]")
    });
    assert_eq!(seen.secrets, [true, false]);
}

#[test]
fn sudo_rs_style_prompts_count() {
    let fx = Fixture::new();
    let (mut c, mut seen) = gated(&fx, "stty -icanon -echo echonl; echo pw; exec sleep 30");
    follow(&mut c, &mut seen, |s| !s.secrets.is_empty());
    assert_eq!(seen.secrets, [true]);
}

#[test]
fn shells_and_full_screen_programs_are_not_prompts() {
    let fx = Fixture::new();
    // The sleeps are the quiet in which the holder looks. A slow machine can
    // only hide a failure, not cause one.
    let (mut c, mut seen) = gated(
        &fx,
        "stty -icanon -echo; echo editor; sleep 0.3; stty icanon echo; exec cat",
    );
    follow(&mut c, &mut seen, |s| text(s).contains("editor"));
    std::thread::sleep(Duration::from_millis(500));
    c.write(b"typed\n").unwrap();
    follow(&mut c, &mut seen, |s| text(s).matches("typed").count() == 2);
    std::thread::sleep(Duration::from_millis(200));
    c.write(b"more\n").unwrap();
    follow(&mut c, &mut seen, |s| text(s).matches("more").count() == 2);
    assert_eq!(seen.secrets, [] as [bool; 0]);
}

#[test]
fn nothing_is_looked_at_while_output_flows() {
    let fx = Fixture::new();
    // One process makes both changes of mode and the output between them, so
    // nothing has to be started while the terminal is quiet and not echoing.
    let (mut c, mut seen) = gated(
        &fx,
        "exec python3 -c 'import termios, sys, time
old = termios.tcgetattr(0)
new = old[:]
new[3] &= ~termios.ECHO
out = (\"y\\n\" * 2500000).encode()
termios.tcsetattr(0, termios.TCSANOW, new)
sys.stdout.buffer.write(out)
sys.stdout.flush()
termios.tcsetattr(0, termios.TCSANOW, old)
time.sleep(0.3)
print(\"fin\", flush=True)
time.sleep(30)'",
    );
    follow(&mut c, &mut seen, |s| s.data.ends_with(b"fin\r\n"));
    assert_eq!(seen.secrets, [] as [bool; 0]);
}

#[test]
fn nothing_is_looked_at_while_output_waits_for_the_server() {
    let fx = Fixture::new();
    let len = 16 * MIB;
    let restored = fx.path("restored");
    let (mut c, _) = gated(
        &fx,
        &format!(
            "exec python3 -c 'import termios, sys, time
old = termios.tcgetattr(0)
new = old[:]
new[1] &= ~termios.OPOST
new[3] &= ~termios.ECHO
termios.tcsetattr(0, termios.TCSANOW, new)
sys.stdout.buffer.write(bytes({len}))
sys.stdout.flush()
termios.tcsetattr(0, termios.TCSANOW, old)
open(\"{}\", \"w\")
time.sleep(30)'",
            restored.display()
        ),
    );
    // Not reading: the ring fills and the program is held up mid-output, for
    // far longer than the quiet a look waits for.
    wait_file(&restored);
    let (mut end, mut gaps) = (0, 0);
    while end < len {
        match c.next_event().unwrap() {
            Event::Data { seq, bytes } => end = seq + bytes.len() as u64,
            Event::Gone { .. } => gaps += 1,
            other => panic!("{other:?}"),
        }
    }
    assert!(gaps > 0, "the program was never held up");
}

#[test]
fn a_secret_is_written_while_asked() {
    let fx = Fixture::new();
    let (mut c, mut seen) = gated(&fx, GETPASS);
    follow(&mut c, &mut seen, |s| !s.secrets.is_empty());
    let secret = r#"p@ss w'rd "$HOME" \n"#;
    c.write_secret(secret.as_bytes()).unwrap();
    let want = format!("got[{secret}]");
    follow(&mut c, &mut seen, |s| {
        s.secrets.len() > 1 && text(s).contains(&want)
    });
    assert_eq!(seen.results, [true]);
    assert_eq!(seen.secrets, [true, false]);
    assert_eq!(seen.taken, 0, "a secret is not counted");
    assert_eq!(c.writable(), proto::INPUT_WINDOW);
}

#[test]
fn a_secret_after_the_prompt_ended_is_not_written() {
    let fx = Fixture::new();
    let (ended, done) = (fx.path("ended"), fx.path("done"));
    // The prompt ends without a byte of output, so only a new look can tell.
    let (mut c, mut seen) = gated(
        &fx,
        &format!(
            "stty -echo; echo ask; while [ ! -e {} ]; do sleep 0.01; done; stty echo; \
             : > {}; exec cat",
            ended.display(),
            done.display()
        ),
    );
    follow(&mut c, &mut seen, |s| !s.secrets.is_empty());
    fs::write(ended, "").unwrap();
    wait_file(&done);
    c.write_secret(b"hunter2").unwrap();
    follow(&mut c, &mut seen, |s| !s.results.is_empty());
    assert_eq!(seen.results, [false]);
    assert_eq!(seen.secrets, [true, false]);
    c.write(b"after\n").unwrap();
    follow(&mut c, &mut seen, |s| text(s).matches("after").count() == 2);
    assert!(!text(&seen).contains("hunter2"), "{}", text(&seen));
}

#[test]
fn a_secret_behind_queued_input_is_not_written() {
    let fx = Fixture::new();
    let (mut c, mut seen) = gated(&fx, "stty -icanon -echo echonl; echo pw; exec sleep 30");
    follow(&mut c, &mut seen, |s| !s.secrets.is_empty());
    // More than the terminal holds, for a program that does not read.
    c.write(&vec![b'x'; proto::INPUT_WINDOW]).unwrap();
    c.write_secret(b"hunter2").unwrap();
    follow(&mut c, &mut seen, |s| !s.results.is_empty());
    assert_eq!(seen.results, [false]);
    assert_eq!(seen.secrets, [true]);
}

/// Types a line and waits for `cat` to repeat it, then looks for `secret`.
fn cat_never_saw(c: &mut Client, seen: &mut Seen, secret: &str) {
    c.write(b"mark\n").unwrap();
    follow(c, seen, |s| text(s).matches("mark").count() == 2);
    assert!(!text(seen).contains(secret), "{}", text(seen));
}

#[test]
fn one_prompt_takes_one_secret() {
    let sudo_rs = "stty -icanon -echo echonl; echo pw; read -r x; echo \"got[$x]\"; \
                   stty icanon echo -echonl; exec cat";
    let getpass = GETPASS.replace("sleep 30", "cat");
    for script in [getpass.as_str(), sudo_rs] {
        let fx = Fixture::new();
        let (mut c, mut seen) = gated(&fx, script);
        follow(&mut c, &mut seen, |s| !s.secrets.is_empty());
        c.write_secret(b"first").unwrap();
        c.write_secret(b"second").unwrap();
        follow(&mut c, &mut seen, |s| {
            s.results.len() == 2 && s.secrets.len() > 1 && text(s).contains("got[first]")
        });
        assert_eq!(seen.results, [true, false], "{script}");
        cat_never_saw(&mut c, &mut seen, "second");
    }
}

#[test]
fn an_unread_secret_is_not_followed_by_another() {
    for modes in ["-echo", "-icanon -echo echonl"] {
        let fx = Fixture::new();
        let go = fx.path("go-read");
        let (mut c, mut seen) = gated(
            &fx,
            &format!(
                "stty {modes}; echo ask; while [ ! -e {} ]; do sleep 0.01; done; read -r x; \
                 echo \"got[$x]\"; stty icanon echo -echonl; exec cat",
                go.display()
            ),
        );
        follow(&mut c, &mut seen, |s| !s.secrets.is_empty());
        c.write_secret(b"first").unwrap();
        follow(&mut c, &mut seen, |s| !s.results.is_empty());
        // Long past the look that follows a write. A slow machine can only
        // hide a failure, not cause one.
        std::thread::sleep(Duration::from_millis(300));
        c.write_secret(b"second").unwrap();
        follow(&mut c, &mut seen, |s| s.results.len() == 2);
        assert_eq!(seen.results, [true, false], "{modes}");
        fs::write(go, "").unwrap();
        follow(&mut c, &mut seen, |s| {
            s.secrets.len() > 1 && text(s).contains("got[first]")
        });
        cat_never_saw(&mut c, &mut seen, "second");
    }
}

#[test]
fn the_next_prompt_takes_the_next_secret() {
    let fx = Fixture::new();
    let (mut c, mut seen) = gated(
        &fx,
        "python3 -c 'import getpass\nfor i in 1, 2: print(\"got[%s]\" % getpass.getpass())'; \
         exec sleep 30",
    );
    follow(&mut c, &mut seen, |s| !s.secrets.is_empty());
    c.write_secret(b"one").unwrap();
    follow(&mut c, &mut seen, |s| {
        text(s).contains("got[one]") && text(s).matches("Password:").count() == 2
    });
    // Nothing says when the holder has looked again. Refusals write nothing,
    // so ask until it takes it.
    wait_for("the second secret to be taken", || {
        let had = seen.results.len();
        c.write_secret(b"two").unwrap();
        follow(&mut c, &mut seen, |s| s.results.len() > had);
        seen.results[had].then_some(())
    });
    follow(&mut c, &mut seen, |s| text(s).contains("got[two]"));
}

#[test]
fn a_partly_typed_line_does_not_join_the_secret() {
    // With no kill character there is no way to discard it.
    for (stty, got) in [
        ("", "s3cret"),
        ("stty kill ^T; ", "s3cret"),
        ("stty kill undef; ", "abcs3cret"),
    ] {
        let fx = Fixture::new();
        let (mut c, mut seen) = gated(&fx, &format!("{stty}{GETPASS}"));
        follow(&mut c, &mut seen, |s| !s.secrets.is_empty());
        c.write(b"abc").unwrap();
        follow(&mut c, &mut seen, |s| s.taken == 3);
        c.write_secret(b"s3cret").unwrap();
        follow(&mut c, &mut seen, |s| {
            s.secrets.len() > 1 && text(s).ends_with("]\r\n")
        });
        assert_eq!(seen.results, [true], "{stty}");
        // Nothing is echoed or printed for the discarded line.
        assert_eq!(
            text(&seen),
            format!("Password: \r\ngot[{got}]\r\n"),
            "{stty}"
        );
    }
}

#[test]
fn a_version_1_server_never_hears_of_secrets() {
    let fx = Fixture::new();
    let h = fx.sh(
        "p1",
        "stty -echo; echo ask; sleep 0.3; echo end; exec sleep 30",
    );
    let mut raw = Raw::speaking(&h, 1, 1);
    let hello = raw.message().unwrap();
    assert!(matches!(
        proto::decode_reply(&hello),
        Some(proto::Reply::Hello(proto::Hello { version: 1, .. }))
    ));
    let mut read = Vec::new();
    proto::encode_read(&mut read, 0);
    raw.send(&read);
    let mut out = Vec::new();
    while !out.ends_with(b"end\r\n") {
        let body = raw.message().unwrap();
        match proto::decode_reply(&body) {
            Some(proto::Reply::Data { bytes, .. }) => out.extend_from_slice(bytes),
            other => panic!("{other:?}"),
        }
    }
    // Still asking, and a new Read does not mention it either.
    proto::encode_ping(&mut read);
    raw.send(&read);
    loop {
        let body = raw.message().unwrap();
        match proto::decode_reply(&body) {
            Some(proto::Reply::Data { .. }) => {}
            Some(proto::Reply::Pong) => break,
            other => panic!("{other:?}"),
        }
    }
    let mut secret = Vec::new();
    proto::encode_write_secret(&mut secret, b"hunter2");
    raw.send(&secret);
    while let Some(body) = raw.message() {
        assert!(matches!(
            proto::decode_reply(&body),
            Some(proto::Reply::Data { .. })
        ));
    }
}

#[test]
fn a_prompt_is_repeated_to_a_new_server() {
    let fx = Fixture::new();
    let h = fx.sh("p1", "stty -echo; echo ask; exec sleep 30");
    let mut first = connect(&h);
    read_until(&mut first, 0, |s| !s.secrets.is_empty());
    let mut second = connect(&h);
    let seen = read_until(&mut second, 0, |s| !s.secrets.is_empty());
    assert_eq!(seen.secrets, [true]);
}

#[test]
fn a_version_1_holder_is_not_sent_a_secret() {
    let fx = Fixture::new();
    let socket = fx.path("v1.sock");
    let listener = UnixListener::bind(&socket).unwrap();
    let holder = std::thread::spawn(move || {
        let mut s = listener.accept().unwrap().0;
        // Hello: version 1, pid 1, no output.
        let mut hello = 23u32.to_le_bytes().to_vec();
        hello.extend_from_slice(&[0x81, 1, 0, 1, 0, 0, 0]);
        hello.extend_from_slice(&[0; 16]);
        s.write_all(&hello).unwrap();
        let mut sent = Vec::new();
        s.read_to_end(&mut sent).unwrap();
        sent
    });
    let mut c = Client::connect(&socket).unwrap();
    assert_eq!(c.hello().version, 1);
    let e = c.write_secret(b"hunter2").unwrap_err();
    assert_eq!(e.kind(), std::io::ErrorKind::Unsupported);
    assert!(!e.to_string().contains("hunter2"));
    drop(c);
    let sent = holder.join().unwrap();
    // Only the Hello arrived.
    assert_eq!(proto::split(&sent).unwrap().unwrap().1, sent.len());
}

/// A server still running an older binary, after an install and before a
/// restart, starts holders from the new one.
#[test]
fn what_an_older_server_sends_starts_a_login_shell() {
    fn put(out: &mut Vec<u8>, bytes: &[u8]) {
        out.extend_from_slice(&(bytes.len() as u32).to_le_bytes());
        out.extend_from_slice(bytes);
    }
    let fx = Fixture::new();
    // The layout of e0ac729, written out here.
    let mut body = Vec::new();
    for field in [
        b"p1".as_slice(),
        b"xterm-256color",
        fx.dir.as_os_str().as_encoded_bytes(),
        b"/",
    ] {
        put(&mut body, field);
    }
    for size in [80u16, 24, 0, 0] {
        body.extend_from_slice(&size.to_le_bytes());
    }
    body.extend_from_slice(&86_400_000u64.to_le_bytes());
    // No arguments, then the environment to the end.
    body.extend_from_slice(&0u32.to_le_bytes());
    for field in [b"EXTRA".as_slice(), b"a b"] {
        put(&mut body, field);
    }
    let mut input = Vec::new();
    put(&mut input, &body);

    let mut holder = Command::new(BIN)
        .arg("hold")
        .env("SHELL", "/bin/sh")
        .env("HOME", &fx.dir)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .spawn()
        .unwrap();
    holder.stdin.take().unwrap().write_all(&input).unwrap();
    let mut report = Vec::new();
    holder
        .stdout
        .take()
        .unwrap()
        .read_to_end(&mut report)
        .unwrap();
    assert!(holder.wait().unwrap().success(), "{report:?}");
    assert_eq!((report.len(), report[0]), (9, 0), "{report:?}");
    let child = u32::from_le_bytes(report[5..9].try_into().unwrap());
    let read = |what| fs::read(format!("/proc/{child}/{what}")).unwrap();
    assert_eq!(read("cmdline"), b"-sh\0");
    assert!(
        read("environ")
            .split(|&b| b == 0)
            .any(|v| v == b"EXTRA=a b")
    );
}
