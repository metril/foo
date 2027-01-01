//! The `foo` command: the server's life, the commands and installing.

use std::fs;
use std::io::{Read, Write};
use std::os::unix::fs::{DirBuilderExt, PermissionsExt};
use std::path::{Path, PathBuf};
use std::process::{Command, Output, Stdio};
use std::sync::atomic::{AtomicU32, Ordering};
use std::time::{Duration, Instant};

use bytes::BytesMut;
use foo_proto::{Decoder, Encoder, Frame, pb};
use prost::Message;
use serde_json::{Value, json};

const BIN: &str = env!("CARGO_BIN_EXE_foo");

/// A home, runtime and state directory of its own, with stubs for the service
/// manager. Dropping it kills every process that carries the path.
struct Fixture {
    dir: PathBuf,
}

fn wait_for<T>(what: &str, mut f: impl FnMut() -> Option<T>) -> T {
    let end = Instant::now() + Duration::from_secs(30);
    loop {
        if let Some(v) = f() {
            return v;
        }
        assert!(Instant::now() < end, "timed out waiting for {what}");
        std::thread::sleep(Duration::from_millis(2));
    }
}

impl Fixture {
    fn new() -> Self {
        static N: AtomicU32 = AtomicU32::new(0);
        let n = N.fetch_add(1, Ordering::Relaxed);
        let nanos = std::time::UNIX_EPOCH.elapsed().unwrap().subsec_nanos();
        let dir = PathBuf::from(format!("/tmp/fc-{}-{n}-{nanos:x}", std::process::id()));
        fs::DirBuilder::new().mode(0o700).create(&dir).unwrap();
        fs::create_dir_all(dir.join("home")).unwrap();
        fs::create_dir_all(dir.join("stubs")).unwrap();
        for name in ["systemctl", "loginctl"] {
            let stub = dir.join("stubs").join(name);
            fs::write(
                &stub,
                format!("#!/bin/sh\necho {name} \"$@\" >> {}/calls\n", dir.display()),
            )
            .unwrap();
            fs::set_permissions(&stub, fs::Permissions::from_mode(0o755)).unwrap();
        }
        Fixture { dir }
    }

    fn env(&self, command: &mut Command) {
        command
            .env_clear()
            .env(
                "PATH",
                format!("{}:/usr/bin:/bin", self.dir.join("stubs").display()),
            )
            .env("SHELL", "/bin/sh")
            .env("HOME", self.dir.join("home"))
            .env("FOO_RUNTIME_DIR", self.dir.join("r"))
            .env("FOO_STATE_DIR", self.dir.join("s"))
            .current_dir(&self.dir);
    }

    fn command(&self, args: &[&str]) -> Command {
        let mut command = Command::new(BIN);
        self.env(&mut command);
        command.args(args).stdin(Stdio::null());
        command
    }

    fn foo(&self, args: &[&str]) -> Output {
        self.command(args).output().unwrap()
    }

    /// Run with `--json`, expecting success.
    fn json(&self, args: &[&str]) -> Value {
        let mut all = vec!["--json"];
        all.extend_from_slice(args);
        // `--json` goes first: after `--` it belongs to the program.
        let out = self.foo(&all);
        assert!(out.status.success(), "{args:?}: {out:?}");
        serde_json::from_slice(&out.stdout).unwrap()
    }

    fn calls(&self) -> String {
        fs::read_to_string(self.dir.join("calls")).unwrap_or_default()
    }
}

impl Drop for Fixture {
    fn drop(&mut self) {
        let needle = self.dir.as_os_str().as_encoded_bytes().to_vec();
        let has =
            |p: String| fs::read(p).is_ok_and(|d| d.windows(needle.len()).any(|w| w == needle));
        let end = Instant::now() + Duration::from_secs(20);
        loop {
            let pids: Vec<i32> = fs::read_dir("/proc")
                .unwrap()
                .filter_map(|e| e.ok()?.file_name().to_str()?.parse::<i32>().ok())
                .filter(|&pid| pid != std::process::id() as i32)
                .filter(|pid| {
                    has(format!("/proc/{pid}/environ")) || has(format!("/proc/{pid}/cmdline"))
                })
                .collect();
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

fn text(data: &[u8]) -> String {
    String::from_utf8_lossy(data).into_owned()
}

#[test]
fn start_is_idempotent_and_detached_and_stop_leaves_programs() {
    let fx = Fixture::new();
    let first = fx.json(&["server", "start"]);
    assert_eq!(first["already_running"], false);
    let again = fx.json(&["server", "start"]);
    assert_eq!(again["already_running"], true);
    assert_eq!(again["pid"], first["pid"]);
    // Its own session, with no terminal and nothing of ours open.
    let pid = first["pid"].as_i64().unwrap() as i32;
    assert_eq!(unsafe { libc::getsid(pid) }, pid);
    for fd in [0, 1] {
        let link = fs::read_link(format!("/proc/{pid}/fd/{fd}")).unwrap();
        assert_eq!(link, Path::new("/dev/null"));
    }
    assert_eq!(
        fs::read_link(format!("/proc/{pid}/cwd")).unwrap(),
        Path::new("/")
    );
    let pane = fx.json(&["new", "keeper", "--", "sleep", "1000"]);
    assert_eq!(pane, json!({"pane": 1}));
    let stopped = fx.foo(&["server", "stop"]);
    assert!(stopped.status.success());
    assert!(
        text(&stopped.stdout).contains("keep running"),
        "{stopped:?}"
    );
    assert_eq!(fx.json(&["server", "stop"])["stopped"], false);
    fx.json(&["server", "start"]);
    assert_eq!(fx.json(&["ls"])["panes"][0]["name"], "keeper");
}

#[test]
fn a_server_that_cannot_start_says_why() {
    let fx = Fixture::new();
    fs::write(fx.dir.join("r"), "not a directory").unwrap();
    let out = fx.foo(&["server", "start"]);
    assert_eq!(out.status.code(), Some(1), "{out:?}");
    assert!(text(&out.stderr).contains("not a directory"), "{out:?}");
    // A failure inside the server process is passed on too.
    fs::remove_file(fx.dir.join("r")).unwrap();
    fs::create_dir_all(fx.dir.join("r/server.sock/x")).unwrap();
    let out = fx.foo(&["server", "start"]);
    assert_eq!(out.status.code(), Some(1), "{out:?}");
    assert!(text(&out.stderr).contains("directory"), "{out:?}");
}

#[test]
fn without_a_server_commands_exit_3_and_start_none() {
    let fx = Fixture::new();
    for args in [
        &["connect"][..],
        &["ls"],
        &["kill", "1"],
        &["server", "status"],
    ] {
        let out = fx.foo(args);
        assert_eq!(out.status.code(), Some(3), "{args:?}: {out:?}");
    }
    let out = fx.foo(&["ls", "--json"]);
    let error: Value = serde_json::from_slice(&out.stderr).unwrap();
    assert_eq!(error["error"]["code"], "no_server");
    assert!(!fx.dir.join("r/server.sock").exists());
}

#[test]
fn status_names_the_runtime_directory() {
    let fx = Fixture::new();
    fx.json(&["server", "start"]);
    let status = fx.json(&["server", "status"]);
    assert_eq!(status["running"], true);
    assert_eq!(status["panes"], 0);
    assert_eq!(status["runtime_dir"], fx.dir.join("r").to_str().unwrap());
    assert_eq!(status["runtime_dir_reason"], "set by FOO_RUNTIME_DIR");
    for key in [
        "pid",
        "version",
        "linger",
        "kill_user_processes",
        "warnings",
    ] {
        assert!(!status[key].is_null(), "{key}");
    }
    let mode = fs::metadata(fx.dir.join("r")).unwrap().permissions().mode();
    assert_eq!(mode & 0o777, 0o700);
    let socket = fs::metadata(fx.dir.join("r/server.sock")).unwrap();
    assert_eq!(socket.permissions().mode() & 0o777, 0o600);
}

#[test]
fn ls_new_and_kill_print_safely_and_stable_json() {
    let fx = Fixture::new();
    let evil = "a\u{1b}[2Jb";
    // `new` is an explicit request for a server.
    let out = fx.foo(&["new", evil, "--", "sh", "-c", "exec sleep 1000"]);
    assert_eq!(text(&out.stdout), "created pane 1\n", "{out:?}");
    let listed = fx.foo(&["ls"]);
    assert!(!listed.stdout.contains(&0x1b), "{listed:?}");
    assert!(text(&listed.stdout).starts_with("1\ta[2Jb\t80x24\t"));
    assert_eq!(
        fx.json(&["ls"]),
        json!({"panes": [{
            "pane": 1, "session": 1, "tab": 1, "name": "a[2Jb", "title": "",
            "cwd": fx.dir.to_str().unwrap(), "cols": 80, "rows": 24,
        }]})
    );
    assert_eq!(fx.json(&["kill", "a[2Jb"]), json!({"killed": 1}));
    wait_for("the pane to go", || {
        (fx.json(&["ls"])["panes"] == json!([])).then_some(())
    });
    assert_eq!(fx.foo(&["kill", "nothing"]).status.code(), Some(1));
    assert_eq!(fx.foo(&["frobnicate"]).status.code(), Some(2));
    assert_eq!(fx.json(&["version"])["protocol"], 2);
}

#[test]
fn connect_bridges_the_socket_after_its_greeting_even_behind_a_banner() {
    let fx = Fixture::new();
    fx.json(&["server", "start"]);
    let mut shell = Command::new("/bin/sh");
    fx.env(&mut shell);
    let mut child = shell
        .args(["-c", &format!("echo Welcome; exec {BIN} connect")])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .spawn()
        .unwrap();
    let mut out = child.stdout.take().unwrap();
    let mut head = [0; 13];
    out.read_exact(&mut head).unwrap();
    assert_eq!(&head, b"Welcome\nFOO1\n");
    // Hello with no overlapping version: the answer, then end of file.
    let mut input = child.stdin.take().unwrap();
    let hello = pb::ClientMessage {
        id: 1,
        body: Some(pb::client_message::Body::Hello(pb::Hello {
            min_version: 9,
            max_version: 9,
            ..Default::default()
        })),
    };
    let mut frame = BytesMut::new();
    Encoder::new(false)
        .encode(&Frame::control(&hello), &mut frame)
        .unwrap();
    input.write_all(&frame).unwrap();
    let mut reply = Vec::new();
    out.read_to_end(&mut reply).unwrap();
    let mut decoder = Decoder::new();
    decoder.push(&reply);
    let answer = decoder.next().unwrap().expect("a frame");
    let answer = pb::ServerMessage::decode(answer.payload).unwrap();
    assert!(matches!(
        answer.body,
        Some(pb::server_message::Body::HelloReply(r)) if r.version == 0
    ));
    assert!(child.wait().unwrap().success());
}

fn pane_term(fx: &Fixture, n: usize) -> String {
    let out = fx.dir.join(format!("term{n}"));
    let script = format!(
        "printf %s \"$TERM\" > {0}.new; mv {0}.new {0}",
        out.display()
    );
    fx.json(&["new", "--", "sh", "-c", &script]);
    wait_for("TERM", || fs::read_to_string(&out).ok())
}

#[test]
fn install_and_uninstall_stay_under_home() {
    let fx = Fixture::new();
    let home = fx.dir.join("home");
    let system_entry = ["/etc/terminfo", "/lib/terminfo", "/usr/share/terminfo"]
        .iter()
        .any(|d| Path::new(d).join("x/xterm-ghostty").exists());
    if !system_entry {
        assert_eq!(pane_term(&fx, 0), "xterm-256color");
        fx.json(&["server", "stop"]);
    }
    let report = fx.json(&["server", "install"]);
    assert_eq!(report["service"], false);
    let binary = home.join(".local/bin/foo");
    assert_eq!(
        fs::metadata(&binary).unwrap().permissions().mode() & 0o777,
        0o755
    );
    assert!(home.join(".terminfo/x/xterm-ghostty").is_file());
    assert!(!home.join(".config").exists());
    assert_eq!(fx.calls(), "");
    assert_eq!(pane_term(&fx, 1), "xterm-ghostty");

    // Upgrading over a running server: it can still start panes.
    let mut installed = Command::new(&binary);
    fx.env(&mut installed);
    fx.json(&["server", "stop"]);
    assert!(
        installed
            .args(["server", "start"])
            .status()
            .unwrap()
            .success()
    );
    fx.json(&["server", "install"]);
    assert_eq!(pane_term(&fx, 2), "xterm-ghostty");

    let report = fx.json(&["server", "uninstall"]);
    assert!(!binary.exists() && !home.join(".terminfo/x/xterm-ghostty").exists());
    assert!(text(report["warnings"].to_string().as_bytes()).contains("still running"));
    assert_eq!(fx.calls(), "");
}

#[test]
fn the_service_is_installed_with_linger_and_removed_again() {
    let fx = Fixture::new();
    let report = fx.json(&["server", "install", "--service"]);
    let unit_path = fx.dir.join("home/.config/systemd/user/foo.service");
    let unit = fs::read_to_string(&unit_path).unwrap();
    let binary = fx.dir.join("home/.local/bin/foo");
    assert!(unit.contains(&format!("ExecStart=\"{}\" server run\n", binary.display())));
    assert!(unit.contains("KillMode=process\n"), "{unit}");
    assert!(unit.contains("WantedBy=default.target\n"));
    let calls = fx.calls();
    for call in [
        "systemctl --user daemon-reload",
        "systemctl --user enable foo.service",
        "systemctl --user start foo.service",
    ] {
        assert!(calls.contains(call), "{call}: {calls} {report}");
    }
    let linger_was_off = calls.contains("loginctl enable-linger");
    fx.json(&["server", "uninstall"]);
    assert!(!unit_path.exists() && !binary.exists());
    let calls = fx.calls();
    assert!(calls.contains("systemctl --user disable --now foo.service"));
    assert_eq!(calls.contains("loginctl disable-linger"), linger_was_off);
}

/// With the real service manager, under a unit name of its own.
#[test]
fn restarting_the_unit_does_not_end_panes() {
    let Some(xdg) = std::env::var_os("XDG_RUNTIME_DIR")
        .filter(|d| Path::new(d).join("systemd/private").exists())
    else {
        eprintln!("skipped: no user service manager");
        return;
    };
    let fx = Fixture::new();
    let unit = format!("foo-test-{}.service", std::process::id());
    let manager = |program: &str, args: &[&str]| {
        Command::new(program)
            .env("XDG_RUNTIME_DIR", &xdg)
            .args(args)
            .output()
            .unwrap()
    };
    let mut args = vec![
        "--user".to_owned(),
        "--collect".to_owned(),
        format!("--unit={unit}"),
        "-p".to_owned(),
        "KillMode=process".to_owned(),
    ];
    for (name, dir) in [
        ("HOME", "home"),
        ("FOO_RUNTIME_DIR", "r"),
        ("FOO_STATE_DIR", "s"),
    ] {
        args.push(format!("--setenv={name}={}", fx.dir.join(dir).display()));
    }
    // No XDG_RUNTIME_DIR for the server, so its holders stay in the unit.
    args.extend(
        [
            "/usr/bin/env",
            "-u",
            "XDG_RUNTIME_DIR",
            BIN,
            "server",
            "run",
        ]
        .map(String::from),
    );
    let args: Vec<&str> = args.iter().map(String::as_str).collect();
    let started = manager("systemd-run", &args);
    assert!(started.status.success(), "{started:?}");

    struct Stop<F: Fn()>(F);
    impl<F: Fn()> Drop for Stop<F> {
        fn drop(&mut self) {
            (self.0)();
        }
    }
    let _stop = Stop(|| {
        manager("systemctl", &["--user", "stop", &unit]);
        manager("systemctl", &["--user", "reset-failed", &unit]);
    });

    let status = || {
        let out = fx.foo(&["server", "status", "--json"]);
        serde_json::from_slice::<Value>(&out.stdout).ok()
    };
    let before = wait_for("the unit's server", || {
        status().filter(|s| s["running"] == true)
    });
    let marker = fx.dir.join("alive");
    let script = format!(
        "while :; do read x < {0}.in && echo $x > {0}; done",
        marker.display()
    );
    assert!(
        manager("mkfifo", &[&format!("{}.in", marker.display())])
            .status
            .success()
    );
    fx.json(&["new", "--", "sh", "-c", &script]);
    let restarted = manager("systemctl", &["--user", "restart", &unit]);
    assert!(restarted.status.success(), "{restarted:?}");
    wait_for("the new server", || {
        status().filter(|s| s["running"] == true && s["pid"] != before["pid"] && s["panes"] == 1)
    });
    fs::write(format!("{}.in", marker.display()), "yes\n").unwrap();
    wait_for("the program to answer", || {
        fs::read_to_string(&marker).ok().filter(|s| s == "yes\n")
    });
}

/// Fill every client slot with connections that say nothing, so that a live
/// server fails the handshake.
fn occupy(fx: &Fixture) -> Vec<std::os::unix::net::UnixStream> {
    let socket = fx.dir.join("r/server.sock");
    (0..64)
        .map(|_| std::os::unix::net::UnixStream::connect(&socket).unwrap())
        .collect()
}

#[test]
fn a_server_that_fails_the_handshake_is_still_running_and_can_be_stopped() {
    let fx = Fixture::new();
    let pid = fx.json(&["server", "start"])["pid"].clone();
    let silent = occupy(&fx);
    let status = fx.foo(&["--json", "server", "status"]);
    let json: Value = serde_json::from_slice(&status.stdout).unwrap();
    assert_eq!(
        (&json["running"], &json["pid"]),
        (&json!(true), &pid),
        "{status:?}"
    );
    assert_eq!(status.status.code(), Some(1));
    let stopped = fx.json(&["server", "stop"]);
    assert_eq!(stopped, json!({"stopped": true, "panes_left": null}));
    drop(silent);
    assert_eq!(fx.foo(&["server", "status"]).status.code(), Some(3));
}

#[test]
fn status_says_whether_screens_are_sandboxed() {
    let fx = Fixture::new();
    fx.json(&["server", "start"]);
    assert_eq!(fx.json(&["server", "status"])["sandboxed"], Value::Null);
    fx.json(&["new", "p", "--", "/bin/sh", "-c", "exec cat"]);
    // The screen reports as soon as it has started.
    wait_for("the screen", || {
        (fx.json(&["server", "status"])["sandboxed"] == json!(true)).then_some(())
    });
    let out = fx.foo(&["server", "status"]);
    assert!(text(&out.stdout).contains("\nsandbox: on"), "{out:?}");
}

/// `scripts/gen-terminfo.sh --check` compares the entry itself; this notices
/// that Ghostty has moved on without it.
#[test]
fn the_terminfo_entry_is_from_the_pinned_ghostty() {
    let crate_dir = Path::new(env!("CARGO_MANIFEST_DIR"));
    let pin = fs::read_to_string(crate_dir.join("../../../vendor/ghostty/PIN")).unwrap();
    let commit = pin.lines().find_map(|l| l.strip_prefix("commit=")).unwrap();
    let entry = fs::read_to_string(crate_dir.join("terminfo/xterm-ghostty.terminfo")).unwrap();
    assert!(
        entry.contains(&format!("from Ghostty {commit}.")),
        "run scripts/gen-terminfo.sh"
    );
}
