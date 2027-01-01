//! Password prompts, and the secrets that answer them.

mod common;

use std::fs;
use std::io::{Read, Write};
use std::os::unix::fs::DirBuilderExt;
use std::os::unix::net::{UnixListener, UnixStream};
use std::path::Path;
use std::sync::mpsc::{Receiver, channel};

use common::*;
use foo_proto::{Frame, Kind, pb};

/// Asks once, and prints what it was given.
const PROMPT: &str = "stty -echo; printf 'pw: '; IFS= read -r x; stty echo; \
     printf 'got[%s]\\n' \"$x\"; exec sleep 1000";

/// Every change of the pane's prompt that `c` has heard of.
fn asks(c: &Client, pane: u32) -> Vec<bool> {
    c.messages
        .iter()
        .filter_map(|m| match &m.body {
            Some(Reply::Event(e)) if e.pane == pane => match e.kind {
                Some(Event::AsksSecret(asking)) => Some(asking),
                _ => None,
            },
            _ => None,
        })
        .collect()
}

fn hear(c: &mut Client, pane: u32, want: &[bool]) {
    c.until("the prompt", |c| (asks(c, pane) == want).then_some(()));
}

/// A pane running `script`, attached and asking.
fn asking(c: &mut Client, script: &str) -> u32 {
    let pane = c.create(script);
    c.attach(pane);
    hear(c, pane, &[true]);
    pane
}

fn secret(pane: u32, value: &[u8]) -> Request {
    Request::SendSecret(pb::SendSecret {
        pane,
        value: value.to_vec(),
    })
}

/// "ok", or the code of the error.
fn outcome(reply: Reply) -> String {
    match reply {
        Reply::Done(_) => "ok".into(),
        Reply::Error(e) => e.code,
        other => panic!("{other:?}"),
    }
}

fn send(c: &mut Client, pane: u32, value: &[u8]) -> String {
    outcome(c.request(secret(pane, value)))
}

#[test]
fn both_clients_hear_a_prompt_start_and_end() {
    let fx = Fixture::new();
    let (mut a, mut b) = (fx.connect(), fx.connect());
    assert_eq!((a.hello.version, b.hello.version), (3, 3));
    // `b` only watches the list.
    b.list();
    let pane = asking(&mut a, PROMPT);
    hear(&mut b, pane, &[true]);
    assert_eq!(send(&mut a, pane, b"x"), "ok");
    hear(&mut a, pane, &[true, false]);
    hear(&mut b, pane, &[true, false]);
}

#[test]
fn a_late_client_sees_it_in_the_list() {
    let mut fx = Fixture::new();
    let mut a = fx.connect();
    let pane = a.create(PROMPT);
    hear(&mut a, pane, &[true]);
    let created = a.messages.iter().find_map(|m| match &m.body {
        Some(Reply::Event(e)) => match &e.kind {
            Some(Event::Created(info)) => Some(info.clone()),
            _ => None,
        },
        _ => None,
    });
    assert!(created.expect("created").can_check_secret);
    let listed = fx.connect().list();
    assert!(listed[0].asks_secret && listed[0].can_check_secret);
    // A new server hears it from the holder again.
    fx.kill_server();
    fx.start();
    let mut c = fx.connect();
    wait_for("the prompt", || c.list()[0].asks_secret.then_some(()));
    assert!(c.list()[0].can_check_secret);
}

#[test]
fn a_secret_reaches_the_program_exactly() {
    let fx = Fixture::new();
    let mut c = fx.connect();
    let value = "pä55 wörd ";
    let out = fx.dir.join("out");
    // Takes the secret, its Return and one byte typed afterwards.
    let pane = asking(
        &mut c,
        &format!(
            "stty -icanon -icrnl -echo echonl min 1; echo; head -c {} > {out}.new; \
             mv {out}.new {out}; exec sleep 1000",
            value.len() + 2,
            out = out.display()
        ),
    );
    assert_eq!(send(&mut c, pane, value.as_bytes()), "ok");
    c.input(pane, b"z");
    let got = wait_for("the program", || fs::read(&out).ok());
    assert_eq!(got, format!("{value}\rz").into_bytes());
}

#[test]
fn control_characters_are_refused() {
    let fx = Fixture::new();
    let mut c = fx.connect();
    let pane = asking(&mut c, PROMPT);
    let long = [b'x'; 1025];
    let bad: [&[u8]; 7] = [
        b"a\nb",
        b"\x03",
        b"a\x7f",
        "a\u{85}".as_bytes(),
        b"\xff",
        b"",
        &long,
    ];
    for value in bad {
        assert_eq!(send(&mut c, pane, value), "secret_invalid", "{value:?}");
    }
    // Only a client that may type may answer.
    let mut other = fx.connect();
    assert_eq!(send(&mut other, pane, b"x"), "not_attached");
    other.attach_with(pb::Attach {
        read_only: true,
        ..attach(pane)
    });
    assert_eq!(send(&mut other, pane, b"x"), "not_attached");
    // Nothing was written: the longest value allowed is the whole line.
    assert_eq!(send(&mut c, pane, &long[..1024]), "ok");
    c.see(pane, "got[x");
    c.see(pane, "x]");
    let text = String::from_utf8_lossy(&c.panes[&pane].output).replace("\r\n", "");
    let line = format!("got[{}]", "x".repeat(1024));
    assert!(text.contains(&line), "{text}");
}

#[test]
fn a_secret_after_the_end_is_refused() {
    let fx = Fixture::new();
    let mut c = fx.connect();
    let pane = asking(&mut c, PROMPT);
    assert_eq!(send(&mut c, pane, b"one"), "ok");
    hear(&mut c, pane, &[true, false]);
    assert_eq!(send(&mut c, pane, b"two"), "secret_ended");

    // Echo comes back without any output, so only the holder's own look
    // when the secret arrives can tell.
    let (gate, done) = (fx.dir.join("gate"), fx.dir.join("done"));
    let pane = asking(
        &mut c,
        &format!(
            "stty -echo; echo; while [ ! -e {} ]; do sleep 0.01; done; \
             stty echo; : > {}; exec sleep 1000",
            gate.display(),
            done.display()
        ),
    );
    fs::write(&gate, "").unwrap();
    wait_for("echo", || done.exists().then_some(()));
    assert_eq!(send(&mut c, pane, b"late"), "secret_ended");
    hear(&mut c, pane, &[true, false]);
    assert!(!c.list().iter().any(|p| p.asks_secret));
}

#[test]
fn one_prompt_takes_one_secret_from_two_clients() {
    let fx = Fixture::new();
    let (mut a, mut b) = (fx.connect(), fx.connect());
    let pane = asking(&mut a, &PROMPT.replace("sleep 1000", "cat"));
    b.attach(pane);
    let first = a.send(secret(pane, b"from-a"));
    let second = b.send(secret(pane, b"from-b"));
    let mut outcomes = [
        outcome(a.until("a reply", |c| c.reply(first))),
        outcome(b.until("a reply", |c| c.reply(second))),
    ];
    let loser = if outcomes[0] == "ok" {
        "from-b"
    } else {
        "from-a"
    };
    outcomes.sort();
    assert_eq!(outcomes, ["ok", "secret_ended"]);
    // Echo is back once the program has spoken.
    a.see(pane, "got[from-");
    a.input(pane, b"mark\n");
    a.see(pane, "mark\r\nmark");
    assert!(!String::from_utf8_lossy(&a.panes[&pane].output).contains(loser));
}

#[test]
fn a_prompt_and_a_notification_do_not_replace_each_other() {
    let fx = Fixture::new();
    let (mut slow, mut watch) = (fx.connect(), fx.connect());
    watch.list();
    let gate = fx.dir.join("gate");
    let pane = slow.create(&format!(
        "while [ ! -e {} ]; do sleep 0.01; done; \
         printf '\\033]9;ding\\007\\033]2;rung\\007'; stty -echo; echo; exec sleep 1000",
        gate.display()
    ));
    slow.attach(pane);
    // Replies it does not read, far more than its socket holds, so that what
    // follows stays queued.
    let mut frames: Vec<Frame> = (0..2000)
        .map(|_| slow.prepare(Request::List(pb::List {})).1)
        .collect();
    let (last, marker) = slow.prepare(Request::Create(pb::Create {
        argv: vec!["/bin/sleep".into(), "1000".into()],
        ..Default::default()
    }));
    frames.push(marker);
    slow.write_frames(&frames);
    watch.until("the requests to be taken", |c| {
        c.messages.iter().find_map(|m| match &m.body {
            Some(Reply::Event(e)) if e.pane != pane => {
                matches!(e.kind, Some(Event::Created(_))).then_some(())
            }
            _ => None,
        })
    });
    fs::write(gate, "").unwrap();
    // The title follows the notification, and the prompt both.
    hear(&mut watch, pane, &[true]);
    watch.until("the title", |c| {
        c.messages.iter().find_map(|m| match &m.body {
            Some(Reply::Event(e)) => matches!(e.kind, Some(Event::Title(_))).then_some(()),
            _ => None,
        })
    });
    let end = slow.send(Request::List(pb::List {}));
    slow.until("every reply", |c| c.reply(end));
    assert!(slow.reply(last).is_some());
    assert_eq!(asks(&slow, pane), [true]);
    assert!(slow.messages.iter().any(|m| matches!(
        &m.body,
        Some(Reply::PolicyRequest(p)) if p.category == "notifications"
    )));
}

#[test]
fn a_secret_behind_typed_input_is_refused() {
    let fx = Fixture::new();
    let mut c = fx.connect();
    let pane = asking(&mut c, PROMPT);
    // Taken in one turn, the input is still in the server's queue. The holder
    // has none, and would write the secret ahead of it.
    let typed = Frame {
        kind: Kind::Input,
        channel: pane,
        payload: "typed".into(),
    };
    let (id, frame) = c.prepare(secret(pane, b"secret"));
    c.write_frames(&[typed, frame]);
    let reply = c.until("a reply", |c| c.reply(id));
    assert_eq!(outcome(reply), "secret_ended");
    c.input(pane, b"\r");
    c.see(pane, "got[typed]");
}

/// A holder that says it speaks `version`. One of version 2 asks for a
/// password, and goes away when it is answered. Yields the types of the
/// messages it receives.
fn fake_holder(fx: &Fixture, pane: u32, version: u16) -> Receiver<u8> {
    let socket = foo_hold::socket_path(&fx.runtime(), &pane.to_string());
    fs::DirBuilder::new()
        .recursive(true)
        .mode(0o700)
        .create(socket.parent().unwrap())
        .unwrap();
    let listener = UnixListener::bind(socket).unwrap();
    let (seen, received) = channel();
    fn read(stream: &mut UnixStream) -> Option<u8> {
        let mut len = [0; 4];
        stream.read_exact(&mut len).ok()?;
        let mut body = vec![0; u32::from_le_bytes(len) as usize];
        stream.read_exact(&mut body).ok()?;
        body.first().copied()
    }
    fn reply(stream: &mut UnixStream, body: &[u8]) {
        let mut message = (body.len() as u32).to_le_bytes().to_vec();
        message.extend_from_slice(body);
        stream.write_all(&message).unwrap();
    }
    std::thread::spawn(move || {
        let (mut stream, _) = listener.accept().unwrap();
        read(&mut stream);
        let mut hello = vec![0x81];
        hello.extend(version.to_le_bytes());
        hello.extend(1u32.to_le_bytes());
        hello.extend([0; 16]);
        reply(&mut stream, &hello);
        if version >= 2 {
            reply(&mut stream, &[0x88, 1]);
        }
        while let Some(kind) = read(&mut stream) {
            let _ = seen.send(kind);
            if kind == 0x09 {
                break;
            }
        }
    });
    received
}

const WRITE: u8 = 0x03;
const WRITE_SECRET: u8 = 0x09;

#[test]
fn an_old_holder_has_no_check() {
    let mut fx = Fixture::stopped();
    let received = fake_holder(&fx, 1, 1);
    fx.start();
    let mut c = fx.connect();
    let listed = c.list();
    assert!(!listed[0].can_check_secret && !listed[0].asks_secret);
    c.attach(1);
    assert_eq!(send(&mut c, 1, b"x"), "secret_unsupported");
    // It would have arrived before this.
    c.input(1, b"y");
    loop {
        let kind = received.recv_timeout(DEADLINE).unwrap();
        assert_ne!(kind, WRITE_SECRET);
        if kind == WRITE {
            break;
        }
    }
}

#[test]
fn a_holder_that_goes_ends_what_it_was_asked() {
    let mut fx = Fixture::stopped();
    let _received = fake_holder(&fx, 1, 2);
    fx.start();
    let mut c = fx.connect();
    c.attach(1);
    wait_for("the prompt", || c.list()[0].asks_secret.then_some(()));
    assert_eq!(send(&mut c, 1, b"x"), "secret_ended");
    assert_eq!(c.exit(1), 255);
}

fn assert_absent(dir: &Path, needle: &[u8]) {
    for entry in fs::read_dir(dir).unwrap() {
        let path = entry.unwrap().path();
        if path.is_dir() {
            assert_absent(&path, needle);
        } else if let Ok(data) = fs::read(&path) {
            let found = data.windows(needle.len()).any(|w| w == needle);
            assert!(!found, "in {}", path.display());
        }
    }
}

#[test]
fn a_secret_never_appears_in_the_log_or_an_error() {
    const CANARY: &str = "c4n4ry-s3cr3t";
    let mut fx = Fixture::stopped();
    let _old = fake_holder(&fx, 1, 1);
    let _gone = fake_holder(&fx, 2, 2);
    fx.start_logged();
    let mut c = fx.connect();
    let value = CANARY.as_bytes();
    assert_eq!(send(&mut c, 9, value), "not_attached");
    c.attach(1);
    assert_eq!(send(&mut c, 1, value), "secret_unsupported");
    c.attach(2);
    wait_for("the prompt", || c.list()[1].asks_secret.then_some(()));
    assert_eq!(send(&mut c, 2, value), "secret_ended");
    let pane = asking(&mut c, PROMPT.replace("got[%s]", "done").as_str());
    let control = format!("{CANARY}\n");
    assert_eq!(send(&mut c, pane, control.as_bytes()), "secret_invalid");
    let long = CANARY.repeat(100);
    assert_eq!(send(&mut c, pane, long.as_bytes()), "secret_invalid");
    assert_eq!(send(&mut c, pane, value), "ok");
    c.see(pane, "done");
    assert_eq!(send(&mut c, pane, value), "secret_ended");
    let heard = format!("{:?}", c.messages);
    assert!(!heard.contains(CANARY), "{heard}");
    // The server's log, and everything it and the holder keep.
    assert_absent(&fx.dir, value);
}

#[test]
fn a_version_1_client_still_works() {
    let fx = Fixture::new();
    let speaking = |versions| Client::speaking(&fx.socket(), COMMIT, true, versions);
    assert_eq!(speaking((2, 2)).hello.version, 2);
    assert_eq!(speaking((1, 9)).hello.version, 3);
    assert_eq!(speaking((4, 9)).hello.version, 0);
    let mut old = speaking((1, 1));
    assert_eq!(old.hello.version, 1);
    let mut new = fx.connect();
    new.list();
    let pane = old.create(PROMPT);
    old.attach(pane);
    old.see(pane, "pw: ");
    hear(&mut new, pane, &[true]);
    // The event would have reached it before this reply.
    old.list();
    assert_eq!(asks(&old, pane), [] as [bool; 0]);
    old.input(pane, b"typed\r");
    old.see(pane, "got[typed]");
}
