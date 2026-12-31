//! Behaviour of a real holder process.

mod common;

use std::fs;
use std::io::{Read, Write};
use std::os::fd::AsRawFd;
use std::os::unix::fs::PermissionsExt;
use std::os::unix::net::UnixStream;
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

use common::*;
use foo_hold::{Client, Scope, Status, WinSize, proto};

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
    let writer = std::thread::spawn(move || {
        c.write(&vec![b'x'; MIB as usize]).unwrap();
        c
    });
    fs::write(go, "").unwrap();
    let mut c = writer.join().unwrap();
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
    let seen = read_until(&mut stalled, 0, |s| s.end() == len);
    assert!(!seen.gaps.is_empty());
    seen.assert_pattern();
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
