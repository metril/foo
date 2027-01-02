//! The server against a scripted holder, which answers when the test says.

mod common;

use std::fs;
use std::io::{Read, Write};
use std::os::unix::fs::DirBuilderExt;
use std::os::unix::net::{UnixListener, UnixStream};
use std::time::Duration;

use common::*;
use foo_hold::proto::{self, Request as Ask};
use foo_proto::pb;

/// Pane 1's holder, as far as the protocol shows one.
struct Holder {
    stream: UnixStream,
    buf: Vec<u8>,
}

impl Holder {
    /// A server that has adopted a pane with output `0..next`.
    fn adopted(next: u64) -> (Fixture, Holder) {
        let mut fx = Fixture::stopped();
        let dir = fx.runtime().join("panes/1");
        fs::DirBuilder::new()
            .recursive(true)
            .mode(0o700)
            .create(&dir)
            .unwrap();
        let listener = UnixListener::bind(dir.join("hold.sock")).unwrap();
        let greeting = std::thread::spawn(move || {
            let (stream, _) = listener.accept().unwrap();
            stream.set_read_timeout(Some(DEADLINE)).unwrap();
            let mut holder = Holder {
                stream,
                buf: Vec::new(),
            };
            holder.until(|ask| matches!(ask, Ask::Hello { .. }));
            let pid = std::process::id().to_le_bytes();
            let parts = [&2u16.to_le_bytes()[..], &pid, &[0; 8], &next.to_le_bytes()];
            holder.send(0x81, &parts.concat());
            holder
        });
        fx.start();
        (fx, greeting.join().unwrap())
    }

    fn until(&mut self, wanted: impl Fn(&Ask) -> bool) {
        loop {
            while let Some((body, used)) = proto::split(&self.buf).unwrap() {
                let found = wanted(&proto::decode_request(body).unwrap());
                self.buf.drain(..used);
                if found {
                    return;
                }
            }
            let mut more = [0; 4096];
            let n = self.stream.read(&mut more).expect("a request");
            assert!(n > 0, "the server left");
            self.buf.extend_from_slice(&more[..n]);
        }
    }

    fn until_read(&mut self, from: u64) {
        self.until(|ask| matches!(ask, Ask::Read { from_seq } if *from_seq == from));
    }

    fn send(&mut self, kind: u8, payload: &[u8]) {
        let mut message = (payload.len() as u32 + 1).to_le_bytes().to_vec();
        message.push(kind);
        message.extend_from_slice(payload);
        self.stream.write_all(&message).unwrap();
    }

    fn data(&mut self, seq: u64, bytes: &[u8]) {
        self.send(0x82, &[&seq.to_le_bytes(), bytes].concat());
    }

    fn gone(&mut self, first: u64) {
        self.send(0x83, &first.to_le_bytes());
    }
}

fn from(seq: u64) -> Request {
    Request::Attach(pb::Attach {
        have_seq: Some(seq),
        ..attach(1)
    })
}

/// 100 lines of 10 bytes.
fn output() -> Vec<u8> {
    (0..100)
        .flat_map(|i| format!("line {i:03}\r\n").into_bytes())
        .collect()
}

/// Three Reads: the answer to the first arrives after the second was sent, and
/// the answer to the second after the third. The last Gone is then older than
/// the third Read, and the output that follows starts where that one asked.
#[test]
fn a_gone_that_answers_an_earlier_read_does_not_stop_the_pane() {
    let all = output();
    let (fx, mut holder) = Holder::adopted(1000);
    holder.until_read(0);
    holder.data(0, &all);
    let mut watch = fx.connect();
    watch.attach(1);
    watch.see(1, "line 099");

    let (mut a, mut b, mut c) = (fx.connect(), fx.connect(), fx.connect());
    a.send(from(500));
    holder.until_read(500);
    b.send(from(400));
    holder.until_read(400);
    // The ring starts at 600 when the holder comes to the first.
    holder.gone(600);
    holder.data(600, &all[600..]);
    holder.data(1000, b"one\r\n");
    watch.see(1, "one");
    c.send(from(800));
    holder.until_read(800);
    // It had come to the second, and then finds the third.
    holder.gone(650);
    holder.data(800, &[&all[800..], b"one\r\n"].concat());
    holder.data(1005, b"two\r\n");

    c.until("the rest", |c| (c.panes.get(&1)?.seq == 1010).then_some(()));
    let want = [&all[800..], b"one\r\ntwo\r\n"].concat();
    assert_eq!(c.panes[&1].output, want, "once and in order");
    for client in [&mut watch, &mut a, &mut b] {
        client.see(1, "two");
    }
}

/// Two Reads answered with a Gone each: what is sent twice is shown once.
#[test]
fn a_second_gone_repeats_nothing() {
    let all = output();
    let (fx, mut holder) = Holder::adopted(1000);
    holder.until_read(0);
    holder.data(0, &all);
    let mut watch = fx.connect();
    watch.attach(1);
    watch.see(1, "line 099");
    let start = watch.panes[&1].seq;

    let (mut a, mut b) = (fx.connect(), fx.connect());
    a.send(from(500));
    holder.until_read(500);
    b.send(from(400));
    holder.until_read(400);
    holder.gone(600);
    holder.data(600, &all[600..]);
    holder.data(1000, b"one\r\n");
    holder.gone(650);
    holder.data(650, &[&all[650..], b"one\r\n"].concat());
    holder.data(1005, b"two\r\n");

    for client in [&mut watch, &mut a, &mut b] {
        client.see(1, "two");
    }
    watch.listen(Duration::from_millis(20));
    let p = &watch.panes[&1];
    assert_eq!((start, p.attaches), (1000, 1));
    assert_eq!(p.output, b"one\r\ntwo\r\n");
}
