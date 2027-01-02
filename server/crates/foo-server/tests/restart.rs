//! A server that crashes or is replaced, and what it finds afterwards.

mod common;

use std::io::Read;

use common::*;
use foo_proto::pb;

#[test]
fn a_killed_server_loses_nothing_of_a_printing_program() {
    let mut fx = Fixture::new();
    let mut c = fx.connect();
    let (step, done) = (fx.dir.join("step"), fx.dir.join("done"));
    let pane = c.create(&format!(
        "stty -echo; i=0; while [ $i -lt 3000 ]; do i=$((i+1)); echo $i; \
         [ $i -eq 1000 ] && while [ ! -e {} ]; do sleep 0.01; done; done; : > {}; exec cat",
        step.display(),
        done.display()
    ));
    c.attach_with(pb::Attach {
        have_seq: Some(0),
        ..attach(pane)
    });
    c.see(pane, "\n1000\r\n");
    let (mut seen, seq) = (c.panes[&pane].output.clone(), c.panes[&pane].seq);
    fx.kill_server();
    std::fs::write(&step, "").unwrap();
    wait_for("the program to run on without a server", || {
        done.exists().then_some(())
    });
    fx.start();
    let mut c = fx.connect();
    let attached = c.attach_with(pb::Attach {
        have_seq: Some(seq),
        ..attach(pane)
    });
    assert_eq!(attached.mode(), Mode::Replay);
    c.see(pane, "\n3000\r\n");
    seen.extend_from_slice(&c.panes[&pane].output);
    let expected: String = (1..=3000).map(|i| format!("{i}\r\n")).collect();
    assert_eq!(seen, expected.as_bytes());
    // And the screen was rebuilt from the start.
    let mut fresh = fx.connect();
    fresh.attach_with(pb::Attach {
        history_lines: 10_000,
        ..attach(pane)
    });
    let text = screen_text(&fresh.panes[&pane]).unwrap();
    assert!(text.contains("\n500\n") && text.contains("\n3000"));
}

#[test]
fn a_new_server_adopts_panes_with_their_names_sizes_and_numbers() {
    let mut fx = Fixture::new();
    let mut c = fx.connect();
    let first = c.create_argv(
        "one",
        &[
            "/bin/sh",
            "-c",
            "printf '\\033]2;titled\\007'; while read x; do stty size; done",
        ],
    );
    c.attach_with(pb::Attach {
        cols: 90,
        rows: 20,
        ..attach(first)
    });
    let ended = c.create("read x");
    wait_for("the title", || {
        (c.list()[0].title == "titled").then_some(())
    });
    let gone = c.create("exec sleep 1000");
    let gone_holder = holder(&fx, gone);
    fx.kill_server();
    // One program ends and one holder dies while no server runs.
    unsafe { libc::kill(gone_holder, libc::SIGKILL) };
    let socket = foo_hold::socket_path(&fx.runtime(), &ended.to_string());
    let mut holder = foo_hold::Client::connect(&socket).unwrap();
    holder.write(b"\n").unwrap();
    holder.read_from(0).unwrap();
    while !matches!(holder.next_event().unwrap(), foo_hold::Event::Exited { .. }) {}
    drop(holder);
    fx.start();
    let mut c = fx.connect();
    let panes = wait_for("the ended pane to be cleared", || {
        Some(c.list()).filter(|p| p.len() == 1)
    });
    let p = &panes[0];
    assert_eq!(
        (p.pane, p.name.as_str(), p.title.as_str(), p.cols, p.rows),
        (first, "one", "titled", 90, 20)
    );
    for pane in [ended, gone] {
        let dir = fx.runtime().join("panes").join(pane.to_string());
        wait_for("its files to go", || (!dir.exists()).then_some(()));
    }
    c.attach_with(pb::Attach {
        cols: 90,
        rows: 20,
        ..attach(first)
    });
    c.input(first, b"\n");
    c.see(first, "20 90");
    assert!(c.create("exec cat") > gone, "numbers are not reused");
}

/// The holder process of a pane: the one listening in its directory.
fn holder(fx: &Fixture, pane: u32) -> i32 {
    let socket = foo_hold::socket_path(&fx.runtime(), &pane.to_string());
    let stream = std::os::unix::net::UnixStream::connect(socket).unwrap();
    rustix::net::sockopt::socket_peercred(&stream)
        .unwrap()
        .pid
        .as_raw_nonzero()
        .get()
}

#[test]
fn only_one_server_runs_in_a_runtime_directory() {
    let fx = Fixture::new();
    let mut c = fx.connect();
    let pane = c.create("exec cat");
    c.attach(pane);
    let mut second = fx.command().spawn().unwrap();
    let mut said = String::new();
    second
        .stdout
        .take()
        .unwrap()
        .read_to_string(&mut said)
        .unwrap();
    assert!(!second.wait().unwrap().success());
    assert!(said.contains("already running"), "{said}");
    // The first still has its pane.
    c.input(pane, b"still\n");
    c.see(pane, "still\r\nstill");
}

#[test]
fn large_output_is_checkpointed_and_the_checkpoint_goes_with_the_pane() {
    let fx = Fixture::new();
    let mut c = fx.connect();
    let pane = c.create("seq 1 700000; echo end; read x");
    c.attach(pane);
    c.see(pane, "end");
    let snap = fx
        .runtime()
        .join("panes")
        .join(pane.to_string())
        .join("screen.snap");
    // Header: magic, then the position the snapshot was taken at.
    wait_for("a checkpoint past 2 MiB", || {
        let data = std::fs::read(&snap).ok()?;
        let seq = u64::from_le_bytes(data.get(4..12)?.try_into().ok()?);
        (seq >= 2 << 20).then_some(())
    });
    c.input(pane, b"\n");
    c.exit(pane);
    wait_for("it to be deleted", || (!snap.exists()).then_some(()));
}

#[test]
fn a_server_told_to_stop_leaves_programs_running() {
    let mut fx = Fixture::new();
    let mut c = fx.connect();
    let pane = c.create("exec cat");
    unsafe { libc::kill(fx.pid() as i32, libc::SIGTERM) };
    assert!(!{
        while c.step() {}
        fx.socket().exists() && std::os::unix::net::UnixStream::connect(fx.socket()).is_ok()
    });
    fx.wait_exit();
    fx.start();
    assert_eq!(fx.connect().list()[0].pane, pane);
}

#[test]
fn output_beyond_the_ring_while_no_server_runs_becomes_a_snapshot() {
    let mut fx = Fixture::new();
    let mut c = fx.connect();
    let (go, done) = (fx.dir.join("go"), fx.dir.join("done"));
    let pane = c.create(&format!(
        "echo start; while [ ! -e {} ]; do sleep 0.01; done; seq 1 900000; : > {}; exec cat",
        go.display(),
        done.display()
    ));
    c.attach(pane);
    c.see(pane, "start");
    let seq = c.panes[&pane].seq;
    fx.kill_server();
    std::fs::write(&go, "").unwrap();
    wait_for("the program", || done.exists().then_some(()));
    fx.start();
    let mut c = fx.connect();
    let attached = c.attach_with(pb::Attach {
        have_seq: Some(seq),
        ..attach(pane)
    });
    assert_eq!(attached.mode(), Mode::Snapshot);
    c.see(pane, "900000");
    c.input(pane, b"live\n");
    c.see(pane, "live\r\nlive");
}

fn instance(c: &Client) -> String {
    let id = c.hello.instance.clone();
    assert!(
        id.len() == 32 && id.bytes().all(|b| b.is_ascii_hexdigit()),
        "{id:?}"
    );
    id
}

#[test]
fn the_layout_and_instance_survive_a_restart() {
    let mut fx = Fixture::new();
    let mut c = fx.connect();
    let first = c.create("exec cat");
    let below = c.create_at(&["cat"], beside(first, true));
    let tab = c.create_at(&["cat"], To::Session(first));
    let other = c.create("exec cat");
    let Some(pb::node::Kind::Split(split)) = c.sessions()[0].tabs[0].root.clone().unwrap().kind
    else {
        panic!("no split")
    };
    for request in [
        Request::SetWeights(pb::SetWeights {
            split: split.split,
            weights: vec![3000, 7000],
        }),
        Request::Rename(pb::Rename {
            what: Some(pb::rename::What::Session(first)),
            name: "work".into(),
        }),
        Request::Rename(pb::Rename {
            what: Some(pb::rename::What::Tab(tab)),
            name: "logs".into(),
        }),
        Request::MoveSession(pb::MoveSession {
            session: other,
            index: 0,
        }),
    ] {
        assert_eq!(c.request(request), Reply::Done(pb::Done {}));
    }
    let (sessions, id) = (c.sessions(), instance(&c));
    assert_eq!(sessions[0].session, other);
    assert_eq!(panes_of(&sessions[1]), [vec![first, below], vec![tab]]);

    // Told to stop, and then as a crash would.
    unsafe { libc::kill(fx.pid() as i32, libc::SIGTERM) };
    fx.wait_exit();
    fx.start();
    let mut c = fx.connect();
    assert_eq!((c.sessions(), instance(&c)), (sessions.clone(), id.clone()));
    fx.kill_server();
    fx.start();
    let mut c = fx.connect();
    assert_eq!((c.sessions(), instance(&c)), (sessions, id));
    let new = c.create("exec cat");
    assert!(new > split.split && new > other, "numbers are not reused");
}

#[test]
fn a_pane_that_died_while_no_server_ran_is_dropped() {
    let mut fx = Fixture::new();
    let mut c = fx.connect();
    let first = c.create("exec cat");
    let second = c.create_at(&["cat"], beside(first, false));
    let holder = holder(&fx, second);
    fx.kill_server();
    unsafe { libc::kill(holder, libc::SIGKILL) };
    fx.start();
    let sessions = fx.connect().sessions();
    assert_eq!(sessions.len(), 1);
    assert_eq!(panes_of(&sessions[0]), [vec![first]]);
}

#[test]
fn panes_of_an_older_server_become_sessions() {
    let mut fx = Fixture::new();
    let mut c = fx.connect();
    let first = c.create("exec cat");
    let second = c.create_at(&["cat"], beside(first, false));
    let layout = fx.runtime().join("layout");
    let check = |fx: &Fixture| {
        let mut c = fx.connect();
        let sessions = c.sessions();
        let seen: Vec<_> = sessions.iter().map(|s| (s.session, panes_of(s))).collect();
        assert_eq!(
            seen,
            [(first, vec![vec![first]]), (second, vec![vec![second]])]
        );
        let panes = c.list();
        assert_eq!((panes[1].session, panes[1].tab), (second, second));
    };
    fx.kill_server();
    std::fs::remove_file(&layout).unwrap();
    fx.start();
    check(&fx);
    // One too large to be a layout is no layout.
    fx.kill_server();
    std::fs::write(&layout, vec![0; (1 << 20) + 1]).unwrap();
    fx.start_logged();
    check(&fx);
    let log = std::fs::read_to_string(fx.dir.join("log")).unwrap();
    assert_eq!(log.matches("cannot read the layout").count(), 1, "{log}");
}

#[test]
fn the_next_number_is_replaced_not_rewritten() {
    let fx = Fixture::new();
    let mut c = fx.connect();
    c.create("exec cat");
    // A second name for the file sees what is done to it in place.
    let (next, old) = (fx.runtime().join("next"), fx.dir.join("old"));
    std::fs::hard_link(&next, &old).unwrap();
    let before = std::fs::read_to_string(&old).unwrap();
    c.create("exec cat");
    assert_eq!(std::fs::read_to_string(&old).unwrap(), before);
    assert_ne!(std::fs::read_to_string(&next).unwrap(), before);
}

#[test]
fn a_pane_out_of_reach_at_one_start_is_a_session_at_the_next() {
    let mut fx = Fixture::new();
    let mut c = fx.connect();
    // The first pane's number is also that of the session it leaves.
    let first = c.create("exec cat");
    let second = c.create_at(&["cat"], beside(first, true));
    // A number used since, and free again.
    let ended = c.create("read x");
    c.request(Request::Kill(pb::Kill { pane: ended }));
    c.exit(ended);
    let dir = fx.runtime().join("panes").join(ended.to_string());
    wait_for("its holder to go", || (!dir.exists()).then_some(()));
    fx.kill_server();
    // Something else answers at its holder's socket, and hangs up.
    let socket = foo_hold::socket_path(&fx.runtime(), &first.to_string());
    let aside = socket.with_extension("aside");
    std::fs::rename(&socket, &aside).unwrap();
    let listener = std::os::unix::net::UnixListener::bind(&socket).unwrap();
    let other = std::thread::spawn(move || drop(listener.accept().unwrap()));
    fx.start();
    other.join().unwrap();
    let sessions = fx.connect().sessions();
    assert_eq!(sessions.len(), 1);
    assert_eq!(panes_of(&sessions[0]), [vec![second]]);

    fx.kill_server();
    std::fs::rename(&aside, &socket).unwrap();
    fx.start();
    let mut c = fx.connect();
    let sessions = c.sessions();
    assert_eq!(
        sessions.iter().map(panes_of).collect::<Vec<_>>(),
        [[[second]], [[first]]]
    );
    let (kept, back) = (&sessions[0], &sessions[1]);
    assert_eq!(kept.session, first);
    assert!(back.session > ended && back.tabs[0].tab > ended);
    c.attach(first);
    c.input(first, b"still\n");
    c.see(first, "still\r\nstill");
    assert!(c.create("exec cat") > back.session);
}

#[test]
fn a_damaged_next_number_does_not_stop_the_server() {
    let mut fx = Fixture::new();
    let mut c = fx.connect();
    let first = c.create("exec cat");
    fx.kill_server();
    std::fs::write(fx.runtime().join("next"), "0").unwrap();
    fx.start();
    assert!(fx.connect().create("exec cat") > first);
}

#[test]
fn a_pane_out_of_reach_keeps_its_number_when_the_saved_one_is_lost() {
    let mut fx = Fixture::new();
    let mut c = fx.connect();
    let first = c.create("exec cat");
    let second = c.create_at(&["cat"], beside(first, true));
    let third = c.create("exec cat");
    // First out of reach: the session of its number stays with the second.
    let refuse = |fx: &mut Fixture, pane: u32| {
        let socket = foo_hold::socket_path(&fx.runtime(), &pane.to_string());
        let aside = socket.with_extension("aside");
        std::fs::rename(&socket, &aside).unwrap();
        let listener = std::os::unix::net::UnixListener::bind(&socket).unwrap();
        let other = std::thread::spawn(move || drop(listener.accept().unwrap()));
        fx.start();
        other.join().unwrap();
        move || std::fs::rename(aside, socket).unwrap()
    };
    fx.kill_server();
    let back = refuse(&mut fx, first);
    fx.kill_server();
    back();
    // Now the third, whose number is the next one up.
    std::fs::write(fx.runtime().join("next"), "1").unwrap();
    let _back = refuse(&mut fx, third);
    let sessions = fx.connect().sessions();
    let moved = sessions
        .iter()
        .find(|s| panes_of(s) == [[first]])
        .expect("a session of its own");
    assert!(moved.session > third && moved.session > second);
}

#[test]
fn a_graceful_stop_writes_what_a_restart_reads() {
    let mut fx = Fixture::new();
    let mut c = fx.connect();
    c.create("exec cat");
    let names = ["layout", "instance", "next"];
    let read = |fx: &Fixture| names.map(|n| std::fs::read(fx.runtime().join(n)).ok());
    let before = read(&fx);
    // Gone, as after a cleanup of /tmp.
    for name in names {
        std::fs::remove_file(fx.runtime().join(name)).unwrap();
    }
    unsafe { libc::kill(fx.pid() as i32, libc::SIGTERM) };
    fx.wait_exit();
    assert_eq!(read(&fx), before);
}

/// The stock /tmp rule ages files out after 10 days; here after a second.
#[test]
fn aging_spares_the_runtime_directory_of_a_server_or_a_pane() {
    let mut fx = Fixture::new();
    let mut c = fx.connect();
    let pane = c.create("exec cat");
    let config = fx.dir.join("tmpfiles.conf");
    let rule = format!("e {} - - - 1s\n", fx.dir.display());
    std::fs::write(&config, rule).unwrap();
    // Outside the runtime directory, to show that the cleaning ran.
    let old = fx.dir.join("old");
    let clean = || {
        std::fs::write(&old, "").unwrap();
        std::thread::sleep(std::time::Duration::from_millis(1100));
        let run = std::process::Command::new("systemd-tmpfiles")
            .arg("--clean")
            .arg(&config)
            .status();
        match run {
            Ok(status) => assert!(status.success()),
            // No systemd here, so nothing ages anything.
            Err(e) => return assert_eq!(e.kind(), std::io::ErrorKind::NotFound),
        }
        assert!(!old.exists(), "nothing was cleaned");
    };
    let kept = [
        "layout".into(),
        "instance".into(),
        "next".into(),
        "server.sock".into(),
        format!("panes/{pane}/hold.sock"),
        format!("panes/{pane}/lock"),
        "shell/bash/foo.bash".into(),
        "shell/zsh/.zshenv".into(),
        "shell/fish/fish/vendor_conf.d/foo.fish".into(),
    ];
    let check = |fx: &Fixture| {
        for name in &kept {
            assert!(fx.runtime().join(name).exists(), "{name}");
        }
    };
    clean();
    check(&fx);
    // With no server, the pane's holder keeps them.
    fx.kill_server();
    clean();
    check(&fx);
}
