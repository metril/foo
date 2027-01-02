//! The `foo` command: the server's life, the commands and installing.

mod common;

use std::fs;
use std::io::{Read, Write};
use std::os::unix::ffi::OsStrExt;
use std::os::unix::fs::PermissionsExt;
use std::os::unix::net::{UnixListener, UnixStream};
use std::path::Path;
use std::process::{Command, Output, Stdio};
use std::time::{Duration, Instant};

use bytes::BytesMut;
use common::*;
use foo_proto::{Decoder, Encoder, Frame, pb};
use prost::Message;
use serde_json::{Value, json};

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
            "session_name": "a[2Jb", "tab_name": null, "status": null,
        }]})
    );
    assert_eq!(fx.json(&["kill", "a[2Jb"]), json!({"killed": 1}));
    wait_for("the pane to go", || {
        (fx.json(&["ls"])["panes"] == json!([])).then_some(())
    });
    assert_eq!(fx.foo(&["kill", "nothing"]).status.code(), Some(1));
    assert_eq!(fx.foo(&["frobnicate"]).status.code(), Some(2));
    assert_eq!(fx.json(&["version"])["protocol"], 3);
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
    // The installed entry is not what panes get.
    assert_eq!(pane_term(&fx, 1), "xterm-256color");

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
    assert_eq!(pane_term(&fx, 2), "xterm-256color");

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

#[test]
fn installing_over_a_running_server_says_how_the_service_takes_over() {
    let fx = Fixture::new();
    fx.json(&["server", "start"]);
    let report = fx.json(&["server", "install", "--service"]);
    let warnings = report["warnings"].to_string();
    assert!(
        warnings.contains("systemctl --user start foo.service"),
        "{warnings}"
    );
    assert!(!fx.calls().contains("start foo.service"));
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

/// Read one control message, of either side.
fn receive<M: Message + Default>(stream: &mut UnixStream, decoder: &mut Decoder) -> Option<M> {
    let mut buf = [0; 4096];
    loop {
        if let Some(frame) = decoder.next().unwrap() {
            return Some(M::decode(frame.payload).unwrap());
        }
        match stream.read(&mut buf).unwrap() {
            0 => return None,
            n => decoder.push(&buf[..n]),
        }
    }
}

fn send(stream: &mut UnixStream, message: &impl Message) {
    let mut out = BytesMut::new();
    Encoder::new(false)
        .encode(&Frame::control(message), &mut out)
        .unwrap();
    stream.write_all(&out).unwrap();
}

/// Ask the server for what the commands cannot do.
fn ask(fx: &Fixture, body: pb::client_message::Body) {
    use pb::client_message::Body;
    use pb::server_message::Body as Reply;
    let mut stream = UnixStream::connect(fx.dir.join("r/server.sock")).unwrap();
    let mut decoder = Decoder::new();
    let hello = Body::Hello(pb::Hello {
        min_version: 3,
        max_version: 3,
        ..Default::default()
    });
    for (id, body) in [(1, hello), (2, body)] {
        send(
            &mut stream,
            &pb::ClientMessage {
                id,
                body: Some(body),
            },
        );
        loop {
            let answer: pb::ServerMessage = receive(&mut stream, &mut decoder).unwrap();
            if answer.id == id {
                assert!(!matches!(answer.body, Some(Reply::Error(_))), "{answer:?}");
                break;
            }
        }
    }
}

/// A hook has 1 s of its own. The rest is for starting the process on a loaded
/// machine, where 200 ms is too little; what this catches is one that hangs.
const HOOK_LIMIT: Duration = Duration::from_secs(5);

/// Run as a hook in `pane` would.
fn hook(fx: &Fixture, pane: &str, args: &[&str]) -> Command {
    let mut command = fx.command(args);
    command.env("FOO_PANE", pane);
    command
}

/// Exit 0 with nothing said, as every report ends.
fn quiet(out: Output) {
    assert!(out.status.success(), "{out:?}");
    assert_eq!(
        (text(&out.stdout), text(&out.stderr)),
        (String::new(), String::new())
    );
}

/// Give `input` to a hook and close it.
fn fed(mut command: Command, input: &[u8]) {
    let mut child = command
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();
    // All of it is taken, however long.
    child.stdin.take().unwrap().write_all(input).unwrap();
    quiet(child.wait_with_output().unwrap());
}

fn status(fx: &Fixture) -> Value {
    fx.json(&["ls"])["panes"][0]["status"].clone()
}

fn reported(fx: &Fixture) -> (Value, Value) {
    let agent = status(fx)["agent"].clone();
    (agent["state"].clone(), agent["text"].clone())
}

fn sleeper(fx: &Fixture) {
    fx.json(&["new", "p", "--", "sh", "-c", "exec sleep 1000"]);
}

#[test]
fn an_agent_reports_from_its_pane() {
    let fx = Fixture::new();
    let script =
        format!("{BIN} agent waiting 'may I?' > out 2>&1; echo $? >> out; exec sleep 1000");
    fx.json(&["new", "--", "sh", "-c", &script]);
    wait_for("the report", || {
        (reported(&fx) == (json!("waiting"), json!("may I?"))).then_some(())
    });
    wait_for("the exit status", || {
        (fs::read_to_string(fx.dir.join("out")).ok()? == "0\n").then_some(())
    });
    for state in ["working", "done"] {
        quiet(hook(&fx, "1", &["agent", state]).output().unwrap());
        assert_eq!(reported(&fx), (json!(state), json!("")));
    }
    // A pane that has gone is nothing to tell a hook about.
    quiet(hook(&fx, "99", &["agent", "done"]).output().unwrap());
    assert_eq!(
        text(
            &hook(&fx, "1", &["--json", "agent", "done"])
                .output()
                .unwrap()
                .stdout
        ),
        "{\"pane\":1}\n"
    );
    for wrong in [
        &["agent"][..],
        &["agent", "idle"],
        &["agent", "working", "text"],
        &["agent", "done", "text"],
        &["agent", "waiting", "a", "b"],
        &["name", "a", "b"],
        &["name", "--stdin"],
    ] {
        let out = hook(&fx, "1", wrong).output().unwrap();
        assert_eq!(out.status.code(), Some(2), "{wrong:?}: {out:?}");
    }
}

#[test]
fn a_hook_message_is_read_from_standard_input() {
    let fx = Fixture::new();
    sleeper(&fx);
    let waiting = || hook(&fx, "1", &["agent", "waiting", "--stdin"]);
    fed(
        waiting(),
        br#"{"hook_event_name":"Notification","message":"Allow \u001bBash?"}"#,
    );
    assert_eq!(reported(&fx), (json!("waiting"), json!("Allow Bash?")));
    fed(waiting(), b"{\"message\":\"bad \xff byte\"}");
    assert_eq!(reported(&fx).1, "bad \u{fffd} byte");
    let long = format!("{{\"message\":\"{}\"}}", "x".repeat(200 << 10));
    for input in [
        &b"not json"[..],
        b"[1]",
        br#"{"message":7}"#,
        b"",
        long.as_bytes(),
    ] {
        fed(waiting(), br#"{"message":"before"}"#);
        fed(waiting(), input);
        assert_eq!(reported(&fx), (json!("waiting"), json!("")));
    }
    // 64 KiB is the most that is read.
    let mut input = br#"{"message":"edge"}"#.to_vec();
    input.resize(64 << 10, b' ');
    fed(waiting(), &input);
    assert_eq!(reported(&fx).1, "edge");
    input.push(b' ');
    fed(waiting(), &input);
    assert_eq!(reported(&fx).1, "");
    // A typed text stands in for a missing message.
    fed(
        hook(&fx, "1", &["agent", "waiting", "typed", "--stdin"]),
        b"{}",
    );
    assert_eq!(reported(&fx).1, "typed");

    // Input that is never closed does not hold up the report.
    let start = Instant::now();
    let mut child = hook(&fx, "1", &["agent", "done", "--stdin"])
        .stdin(Stdio::piped())
        .spawn()
        .unwrap();
    assert!(child.wait().unwrap().success());
    assert!(start.elapsed() < HOOK_LIMIT, "{:?}", start.elapsed());
    assert_eq!(reported(&fx).0, "done");

    // Without --stdin it is not read.
    let file = fx.dir.join("input");
    fs::write(&file, br#"{"message":"no"}"#).unwrap();
    let mut input = fs::File::open(&file).unwrap();
    let mut command = hook(&fx, "1", &["agent", "waiting"]);
    quiet(command.stdin(input.try_clone().unwrap()).output().unwrap());
    let mut rest = String::new();
    input.read_to_string(&mut rest).unwrap();
    assert_eq!(rest, r#"{"message":"no"}"#);
}

#[test]
fn outside_foo_it_does_nothing_and_succeeds() {
    let fx = Fixture::new();
    let all = [
        &["agent", "working"][..],
        &["agent", "waiting", "--stdin"],
        &["name", "x"],
    ];
    let nothing = |command: &dyn Fn(&[&str]) -> Command| {
        for args in all {
            let start = Instant::now();
            quiet(command(args).output().unwrap());
            assert!(start.elapsed() < HOOK_LIMIT, "{args:?}");
        }
    };
    // No server, and none is started.
    nothing(&|args| hook(&fx, "1", args));
    assert!(!fx.dir.join("r/server.sock").exists());
    sleeper(&fx);
    nothing(&|args| fx.command(args));
    nothing(&|args| hook(&fx, "one", args));
    nothing(&|args| {
        let mut command = hook(&fx, "1", args);
        command.env("TMUX", "/tmp/tmux-0/default,1,0");
        command
    });
    assert_eq!(status(&fx), Value::Null);
    // With --json too.
    quiet(fx.foo(&["--json", "agent", "done"]));

    // A socket that never answers, then a server too old to be told.
    let other = fx.dir.join("other");
    fs::create_dir(&other).unwrap();
    let listener = UnixListener::bind(other.join("server.sock")).unwrap();
    let there = |args: &[&str]| {
        let mut command = hook(&fx, "1", args);
        command.env("FOO_RUNTIME_DIR", &other);
        command
    };
    nothing(&there);
    for _ in all {
        drop(listener.accept().unwrap());
    }
    let old = std::thread::spawn(move || {
        let (mut stream, _) = listener.accept().unwrap();
        let mut decoder = Decoder::new();
        let hello: pb::ClientMessage = receive(&mut stream, &mut decoder).unwrap();
        let reply = pb::server_message::Body::HelloReply(pb::HelloReply {
            version: 2,
            ..Default::default()
        });
        send(
            &mut stream,
            &pb::ServerMessage {
                id: hello.id,
                body: Some(reply),
            },
        );
        // Nothing more is sent to it.
        assert!(receive::<pb::ClientMessage>(&mut stream, &mut decoder).is_none());
    });
    quiet(there(&["agent", "done"]).output().unwrap());
    old.join().unwrap();
}

#[test]
fn a_name_is_set_and_cleared() {
    let fx = Fixture::new();
    sleeper(&fx);
    quiet(
        hook(&fx, "1", &["name", "fix the\u{1b} build"])
            .output()
            .unwrap(),
    );
    assert_eq!(status(&fx)["agent_name"], "fix the build");
    quiet(hook(&fx, "1", &["name"]).output().unwrap());
    assert_eq!(status(&fx)["agent_name"], Value::Null);
    let mut command = hook(&fx, "1", &["name"]);
    command.arg(std::ffi::OsStr::from_bytes(b"a\xffb"));
    quiet(command.output().unwrap());
    assert_eq!(status(&fx)["agent_name"], "a\u{fffd}b");
}

#[test]
fn a_text_that_starts_with_a_dash_goes_after_two_dashes() {
    let fx = Fixture::new();
    sleeper(&fx);
    quiet(hook(&fx, "1", &["name", "--", "- fix"]).output().unwrap());
    assert_eq!(status(&fx)["agent_name"], "- fix");
    quiet(
        hook(&fx, "1", &["agent", "waiting", "--", "--json"])
            .output()
            .unwrap(),
    );
    assert_eq!(reported(&fx), (json!("waiting"), json!("--json")));
    quiet(hook(&fx, "1", &["name", "--"]).output().unwrap());
    assert_eq!(status(&fx)["agent_name"], Value::Null);
}

#[test]
fn ls_shows_names_and_status() {
    use pb::client_message::Body;
    let fx = Fixture::new();
    sleeper(&fx);
    sleeper(&fx);
    quiet(hook(&fx, "1", &["agent", "working"]).output().unwrap());
    let rename = |what, name: &str| {
        ask(
            &fx,
            Body::Rename(pb::Rename {
                what: Some(what),
                name: name.into(),
            }),
        );
    };
    use pb::rename::What;
    rename(What::Session(1), "web");
    rename(What::Tab(1), "logs");
    let panes = fx.json(&["ls"])["panes"].clone();
    assert_eq!(panes[0]["session_name"], "web");
    assert_eq!(panes[0]["tab_name"], "logs");
    // The name given to `foo new` is typed for the session too.
    assert_eq!(panes[1]["session_name"], "p");
    let mut status = panes[0]["status"].clone();
    assert!(status["agent"]["at_ms"].as_u64().unwrap() > 0);
    status["agent"]["at_ms"].take();
    assert_eq!(
        status,
        json!({
            "program": "sleep", "full_screen": false, "running": null, "exit": null,
            "attention": null, "agent_name": null,
            "agent": {"state": "working", "text": "", "at_ms": null},
        })
    );

    // A session of two panes is not one pane to kill.
    ask(
        &fx,
        Body::Create(pb::Create {
            argv: vec!["sleep".into(), "1000".into()],
            target: Some(pb::Target {
                to: Some(pb::target::To::Session(1)),
            }),
            ..Default::default()
        }),
    );
    let refused = |name: &str, code: i32| {
        let out = fx.foo(&["kill", name]);
        assert_eq!(out.status.code(), Some(code), "{name}: {out:?}");
        assert_eq!(fx.json(&["ls"])["panes"].as_array().unwrap().len(), 3);
        text(&out.stderr)
    };
    assert!(refused("web", 2).contains("several panes"));
    refused("we", 1);
    refused("", 1);
    // Nor is a name that a pane and a session both have.
    rename(What::Session(2), "p");
    refused("p", 2);
    rename(What::Session(2), "solo");
    assert_eq!(fx.json(&["kill", "solo"]), json!({"killed": 2}));
}

#[test]
fn a_pane_knows_nothing_of_the_terminal_the_server_was_started_in() {
    let fx = Fixture::new();
    let outer = [
        "TMUX",
        "TMUX_PANE",
        "STY",
        "ZELLIJ",
        "ZELLIJ_PANE_ID",
        "ZELLIJ_SESSION_NAME",
        "TERM_PROGRAM",
        "TERM_PROGRAM_VERSION",
        "VTE_VERSION",
        "WINDOWID",
        "KITTY_WINDOW_ID",
        "KITTY_PID",
        "KITTY_LISTEN_ON",
        "KITTY_PUBLIC_KEY",
        "KITTY_INSTALLATION_DIR",
        "WEZTERM_PANE",
        "WEZTERM_UNIX_SOCKET",
        "WEZTERM_EXECUTABLE",
        "WEZTERM_EXECUTABLE_DIR",
        "GHOSTTY_RESOURCES_DIR",
        "GHOSTTY_BIN_DIR",
        "GHOSTTY_SHELL_FEATURES",
    ];
    // The agent's report is what an outer TMUX would swallow.
    let script = format!("{BIN} agent waiting hi; env > env.new; mv env.new env; exec sleep 1000");
    let mut new = fx.command(&["new", "--", "sh", "-c", &script]);
    for name in outer {
        new.env(name, "outer");
    }
    new.env("FOO_PANE", "99")
        .env("KITTY_CONFIG_DIRECTORY", "mine");
    let out = new.output().unwrap();
    assert!(out.status.success(), "{out:?}");
    let env = wait_for("the pane's environment", || {
        fs::read_to_string(fx.dir.join("env")).ok()
    });
    for name in outer {
        assert!(!env.contains(&format!("\n{name}=")), "{name}: {env}");
    }
    assert!(env.contains("\nFOO_PANE=1\n"), "{env}");
    assert!(env.contains("\nKITTY_CONFIG_DIRECTORY=mine\n"), "{env}");
    assert_eq!(reported(&fx), (json!("waiting"), json!("hi")));
}

#[test]
fn a_new_name_is_the_sessions_and_still_means_one_pane() {
    use pb::client_message::Body;
    let fx = Fixture::new();
    fx.json(&["new", "build", "--", "sleep", "1000"]);
    fx.json(&["new", "--", "sleep", "1000"]);
    let panes = fx.json(&["ls"])["panes"].clone();
    assert_eq!(panes[0]["session_name"], "build");
    // A name taken from the command is not typed.
    assert_eq!(panes[1]["session_name"], Value::Null);
    // Another pane in the session does not make the name ambiguous.
    let joins = |name: &str| {
        ask(
            &fx,
            Body::Create(pb::Create {
                name: name.into(),
                argv: vec!["sleep".into(), "1000".into()],
                target: Some(pb::Target {
                    to: Some(pb::target::To::Session(1)),
                }),
                ..Default::default()
            }),
        );
    };
    joins("logs");
    assert_eq!(fx.json(&["ls"])["panes"][2]["session_name"], "build");
    assert_eq!(fx.json(&["kill", "build"]), json!({"killed": 1}));
}
