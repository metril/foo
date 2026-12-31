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
