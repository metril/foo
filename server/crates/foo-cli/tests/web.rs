//! `foo web`: the real binary, and a browser's side of the WebSocket.

mod common;

use std::collections::VecDeque;
use std::fs::{self, File};
use std::io::{self, Read, Write};
use std::net::TcpStream;
use std::os::unix::net::{UnixListener, UnixStream};
use std::os::unix::process::ExitStatusExt;
use std::path::Path;
use std::process::{Command, Stdio};
use std::thread;
use std::time::{Duration, Instant};

use base64ct::{Base64UrlUnpadded as B64, Encoding};
use bytes::BytesMut;
use common::*;
use foo_proto::{Decoder, Encoder, Frame, pb};
use prost::Message as _;
use ring::rand::SystemRandom;
use ring::signature::{ECDSA_P256_SHA256_FIXED_SIGNING, EcdsaKeyPair, KeyPair};
use serde_json::{Value, json};
use tungstenite::client::IntoClientRequest;
use tungstenite::{Message, WebSocket};

/// A fixture whose `foo web` listens on a port of its own.
fn fixture() -> Fixture {
    configured("listen = \"127.0.0.1:0\"")
}

fn configured(web: &str) -> Fixture {
    let fx = Fixture::new();
    fs::create_dir_all(fx.dir.join("c")).unwrap();
    fs::write(fx.dir.join("c/config.toml"), format!("[web]\n{web}\n")).unwrap();
    fx
}

/// The origin and code of a link.
fn parts(url: &str) -> (&str, &str) {
    url.split_once("/#code=")
        .unwrap_or_else(|| panic!("no code in {url}"))
}

/// What a browser keeps.
struct Browser {
    pair: EcdsaKeyPair,
}

impl Browser {
    fn new() -> Browser {
        let random = SystemRandom::new();
        let alg = &ECDSA_P256_SHA256_FIXED_SIGNING;
        let pkcs8 = EcdsaKeyPair::generate_pkcs8(alg, &random).unwrap();
        Browser {
            pair: EcdsaKeyPair::from_pkcs8(alg, pkcs8.as_ref(), &random).unwrap(),
        }
    }

    fn public(&self) -> String {
        B64::encode_string(self.pair.public_key().as_ref())
    }

    fn id(&self) -> String {
        let digest = ring::digest::digest(&ring::digest::SHA256, self.pair.public_key().as_ref());
        digest.as_ref()[..16]
            .iter()
            .map(|b| format!("{b:02x}"))
            .collect()
    }

    /// Opens a WebSocket at `origin` and sends `message` with a signature.
    /// Returns the page and the host's answer.
    fn try_login(&self, origin: &str, mut message: Value) -> (Page, Value) {
        let host = origin.strip_prefix("http://").unwrap();
        let stream = TcpStream::connect(host).unwrap();
        stream
            .set_read_timeout(Some(Duration::from_secs(30)))
            .unwrap();
        let mut request = format!("ws://{host}/ws").into_client_request().unwrap();
        request
            .headers_mut()
            .insert("origin", origin.parse().unwrap());
        let (socket, _) = tungstenite::client(request, stream).unwrap();
        let mut page = Page {
            socket,
            early: VecDeque::new(),
        };
        let challenge = page.text();
        let signed = format!(
            "foo-web-login-1\n{}\n{origin}\n{}",
            challenge["host_id"].as_str().unwrap(),
            challenge["challenge"].as_str().unwrap()
        );
        let random = SystemRandom::new();
        let sig = self.pair.sign(&random, signed.as_bytes()).unwrap();
        message["sig"] = B64::encode_string(sig.as_ref()).into();
        page.say(&message);
        let answer = page.text();
        (page, answer)
    }

    /// Logs in with a link.
    fn enrol(&self, url: &str) -> Page {
        let (origin, code) = parts(url);
        let message = json!({"t": "code", "code": code, "public_key": self.public()});
        let (page, answer) = self.try_login(origin, message);
        assert_eq!(answer["t"], "in", "{answer}");
        page
    }

    fn again(&self, url: &str) -> (Page, Value) {
        self.try_login(parts(url).0, json!({"t": "key", "key": self.id()}))
    }
}

struct Page {
    socket: WebSocket<TcpStream>,
    early: VecDeque<u8>,
}

impl Page {
    fn say(&mut self, message: &Value) {
        self.socket
            .send(Message::text(message.to_string()))
            .unwrap();
    }

    fn send(&mut self, bytes: &[u8]) {
        self.socket.send(Message::binary(bytes.to_vec())).unwrap();
    }

    /// The next message, or `None` once closed.
    fn hear(&mut self) -> Option<Message> {
        loop {
            match self.socket.read() {
                Ok(m @ (Message::Text(_) | Message::Binary(_))) => return Some(m),
                Ok(_) => {}
                Err(tungstenite::Error::Io(e)) if e.kind() == io::ErrorKind::WouldBlock => {
                    panic!("nothing heard")
                }
                Err(_) => return None,
            }
        }
    }

    fn text(&mut self) -> Value {
        match self.hear() {
            Some(Message::Text(text)) => serde_json::from_str(&text).unwrap(),
            other => panic!("expected text, not {other:?}"),
        }
    }

    fn server_is(&mut self, up: bool) {
        assert_eq!(self.text(), json!({"t": "server", "up": up}));
    }

    fn closed(&mut self) {
        assert!(self.hear().is_none());
    }

    /// Exactly `n` bytes of the stream.
    fn bytes(&mut self, n: usize) -> Vec<u8> {
        while self.early.len() < n {
            match self.hear() {
                Some(Message::Binary(data)) => {
                    assert!(data.len() <= 64 << 10, "{} in one message", data.len());
                    self.early.extend(&data[..]);
                }
                other => panic!("expected bytes, not {other:?}"),
            }
        }
        self.early.drain(..n).collect()
    }

    /// Says Hello as Foo's client does, and expects the answer.
    fn greet(&mut self) {
        let hello = pb::ClientMessage {
            id: 7,
            body: Some(pb::client_message::Body::Hello(pb::Hello {
                min_version: 1,
                max_version: 1,
                client_id: "test".into(),
                compression: false,
                ghostty_commit: String::new(),
            })),
        };
        let mut out = BytesMut::new();
        Encoder::new(false)
            .encode(&Frame::control(&hello), &mut out)
            .unwrap();
        self.send(&out);
        let mut decoder = Decoder::new();
        loop {
            if let Some(frame) = decoder.next().unwrap() {
                let reply = pb::ServerMessage::decode(frame.payload).unwrap();
                assert_eq!(reply.id, 7);
                assert!(matches!(
                    reply.body,
                    Some(pb::server_message::Body::HelloReply(_))
                ));
                return;
            }
            let byte = self.bytes(1);
            decoder.push(&byte);
        }
    }
}

/// Starts `foo web` and returns what it printed.
fn start(fx: &Fixture) -> (String, i64) {
    let started = fx.json(&["web", "start"]);
    (
        started["url"].as_str().unwrap().to_owned(),
        started["pid"].as_i64().unwrap(),
    )
}

/// A stand-in for `foo server`, to see the bytes themselves.
fn fake_server(fx: &Fixture) -> UnixListener {
    UnixListener::bind(fx.dir.join("r/server.sock")).unwrap()
}

fn accept(server: &UnixListener) -> UnixStream {
    let (stream, _) = server.accept().unwrap();
    stream
        .set_read_timeout(Some(Duration::from_secs(30)))
        .unwrap();
    stream
}

fn pattern(n: usize) -> Vec<u8> {
    (0..n).map(|i| (i * 31 + i / 251) as u8).collect()
}

#[test]
fn start_prints_a_link_that_logs_in() {
    let fx = fixture();
    let out = fx.foo(&["web", "start"]);
    assert!(out.status.success(), "{out:?}");
    let said = text(&out.stdout);
    let (first, rest) = said.split_once('\n').unwrap();
    assert_eq!(rest, "Works once, for 10 minutes.\n");
    let url = first.strip_prefix("Open ").unwrap();
    let (origin, code) = parts(url);
    assert!(origin.starts_with("http://127.0.0.1:"), "{url}");

    let browser = Browser::new();
    let mut page = browser.enrol(url);
    page.server_is(false);
    let status = fx.json(&["web", "status"]);
    assert_eq!(status["running"], true);
    assert_eq!(status["pages"], 1);
    assert_eq!(status["server"], false);
    assert_eq!(status["addresses"], json!([origin.strip_prefix("http://")]));
    let status = text(&fx.foo(&["web", "status"]).stdout);
    assert!(!status.contains("code="), "{status}");
    let log = fs::read_to_string(fx.dir.join("s/web.log")).unwrap();
    assert!(!log.contains(code), "{log}");
    let socket = fs::symlink_metadata(fx.dir.join("r/web.sock")).unwrap();
    assert_eq!(
        std::os::unix::fs::PermissionsExt::mode(&socket.permissions()) & 0o777,
        0o600
    );
}

#[test]
fn starting_twice_gives_a_second_link() {
    let fx = fixture();
    let (first, pid) = start(&fx);
    let again = fx.json(&["web", "start"]);
    assert_eq!(again["already_running"], true);
    assert_eq!(again["pid"], pid);
    let second = again["url"].as_str().unwrap();
    assert_ne!(first, second);
    let link = fx.json(&["web", "link"]);
    for url in [first.as_str(), second, link["url"].as_str().unwrap()] {
        Browser::new().enrol(url).server_is(false);
    }
    // A second one beside it is refused, and leaves the first alone.
    let out = fx.foo(&["web", "run"]);
    assert_eq!(out.status.code(), Some(1), "{out:?}");
    assert!(text(&out.stderr).contains("already running"), "{out:?}");

    assert_eq!(fx.json(&["web", "stop"]), json!({"stopped": true}));
    assert!(!Path::new(&format!("/proc/{pid}/exe")).exists());
    for command in ["stop", "status", "link"] {
        let out = fx.foo(&["web", command]);
        assert_eq!(out.status.code(), Some(3), "{command}: {out:?}");
    }
    // One that was killed leaves its socket behind: it is replaced.
    let (_, pid) = start(&fx);
    // SAFETY: the process is this test's own.
    assert_eq!(unsafe { libc::kill(pid as i32, libc::SIGKILL) }, 0);
    wait_for("it to go", || {
        (fx.foo(&["web", "status"]).status.code() == Some(3)).then_some(())
    });
    assert!(fx.dir.join("r/web.sock").exists());
    let (url, _) = start(&fx);
    Browser::new().enrol(&url);
}

#[test]
fn it_never_starts_a_server_unasked() {
    let fx = fixture();
    let (url, _) = start(&fx);
    let mut page = Browser::new().enrol(&url);
    page.server_is(false);
    page.send(b"dropped");
    page.say(&json!({"t": "connect"}));
    page.say(&json!({"t": "unknown"}));
    // Everything before this has been acted on once it closes.
    page.say(&json!({"t": "logout"}));
    page.closed();
    assert!(!fx.dir.join("r/server.sock").exists());
}

#[test]
fn the_page_can_start_the_server() {
    let fx = fixture();
    let (url, _) = start(&fx);
    let mut page = Browser::new().enrol(&url);
    page.server_is(false);
    page.say(&json!({"t": "start"}));
    page.server_is(true);
    page.greet();
}

#[test]
fn a_start_that_fails_is_reported() {
    let fx = fixture();
    let (url, _) = start(&fx);
    // The server cannot put its socket here.
    fs::create_dir_all(fx.dir.join("r/server.sock/x")).unwrap();
    let mut page = Browser::new().enrol(&url);
    page.server_is(false);
    page.say(&json!({"t": "start"}));
    let failed = page.text();
    assert_eq!(failed["t"], "start_failed", "{failed}");
    let message = failed["message"].as_str().unwrap();
    assert!(message.contains("directory"), "{message}");
    assert!(message.len() <= 512 && !message.contains('\n'), "{message}");
}

#[test]
fn a_server_started_from_the_page_outlives_foo_web() {
    let fx = fixture();
    let (url, _) = start(&fx);
    let mut page = Browser::new().enrol(&url);
    page.server_is(false);
    page.say(&json!({"t": "start"}));
    page.server_is(true);
    let pid = fx.json(&["server", "status"])["pid"].clone();
    fx.json(&["web", "stop"]);
    page.closed();
    assert_eq!(fx.json(&["server", "status"])["pid"], pid);
}

#[test]
fn a_stopped_server_is_reported_and_found_again() {
    let fx = fixture();
    fx.json(&["server", "start"]);
    let (url, _) = start(&fx);
    let mut page = Browser::new().enrol(&url);
    page.server_is(true);
    page.greet();
    fx.json(&["server", "stop"]);
    page.server_is(false);
    page.send(b"dropped while down");
    fx.json(&["server", "start"]);
    page.say(&json!({"t": "connect"}));
    page.server_is(true);
    page.greet();
}

#[test]
fn bytes_pass_unchanged_however_they_are_cut() {
    let fx = fixture();
    let (url, _) = start(&fx);
    let server = fake_server(&fx);
    let mut page = Browser::new().enrol(&url);
    let mut stream = accept(&server);
    page.server_is(true);

    let sent = pattern(2000);
    for byte in &sent {
        page.send(&[*byte]);
    }
    let mut got = vec![0; sent.len()];
    stream.read_exact(&mut got).unwrap();
    assert_eq!(got, sent);
    // The largest message, far over what login allows.
    let sent = pattern(128 << 10);
    page.send(&sent);
    let mut got = vec![0; sent.len()];
    stream.read_exact(&mut got).unwrap();
    assert!(got == sent);

    let out = pattern(20 << 20);
    let expected = out.clone();
    let writer = thread::spawn(move || stream.write_all(&out).map(|()| stream));
    let got = page.bytes(expected.len());
    assert!(got == expected);
    let stream = writer.join().unwrap().unwrap();
    drop(stream);
    page.server_is(false);
    // One byte more than the largest ends the connection.
    let _ = page.socket.send(Message::binary(pattern((128 << 10) + 1)));
    page.closed();
}

/// Two of the largest messages: more than the server's socket takes unread,
/// so writing the second one waits.
fn stall(page: &mut Page) {
    for _ in 0..2 {
        page.send(&pattern(128 << 10));
    }
}

/// A page's last input and its leaving, sent in one write, may be read
/// together: the server, which reads, still gets all of the input.
#[test]
fn input_sent_just_before_leaving_arrives() {
    let fx = fixture();
    let (url, _) = start(&fx);
    let server = fake_server(&fx);
    let typist = Browser::new();
    typist.enrol(&url);
    drop(accept(&server));
    for round in 0..40 {
        for logout in [false, true] {
            let mut page = if logout {
                let link = fx.json(&["web", "link"]);
                Browser::new().enrol(link["url"].as_str().unwrap())
            } else {
                let (page, answer) = typist.again(&url);
                assert_eq!(answer["t"], "in", "{answer}");
                page
            };
            let mut stream = accept(&server);
            page.server_is(true);
            // Reading all along, as a server does.
            let reader = thread::spawn(move || {
                let mut got = Vec::new();
                stream.read_to_end(&mut got).map(|_| got)
            });
            // One message, or more of them than are handled in one turn.
            let sent = pattern(300);
            let size = if round % 2 == 0 { sent.len() } else { 1 };
            for chunk in sent.chunks(size) {
                page.socket.write(Message::binary(chunk.to_vec())).unwrap();
            }
            if logout {
                page.say(&json!({"t": "logout"}));
            } else {
                page.socket.close(None).unwrap();
            }
            page.closed();
            let got = reader.join().unwrap().unwrap();
            assert_eq!(got.len(), sent.len(), "round {round}, logout {logout}");
            assert_eq!(got, sent);
        }
    }
}

fn no_pages_left(fx: &Fixture) {
    wait_for("the page to be let go", || {
        (fx.json(&["web", "status"])["pages"] == 0).then_some(())
    });
}

#[test]
fn a_server_that_stops_reading_does_not_hold_the_page() {
    let fx = fixture();
    let (url, _) = start(&fx);
    let server = fake_server(&fx);
    let browser = Browser::new();
    let mut page = browser.enrol(&url);
    let _unread = accept(&server);
    page.server_is(true);
    stall(&mut page);
    // Closing is noticed.
    page.socket.close(None).unwrap();
    page.closed();
    no_pages_left(&fx);

    let (mut page, answer) = browser.again(&url);
    assert_eq!(answer["t"], "in", "{answer}");
    let _unread_too = accept(&server);
    page.server_is(true);
    stall(&mut page);
    page.say(&json!({"t": "logout"}));
    page.closed();
    assert_eq!(fx.json(&["web", "logout"]), json!({"logins": []}));
}

#[test]
fn a_page_can_leave_while_a_server_is_starting() {
    let fx = fixture();
    let (url, _) = start(&fx);
    // `foo server start` waits for this lock, for as long as it is held.
    let lock = File::create(fx.dir.join("r/start.lock")).unwrap();
    rustix::fs::flock(&lock, rustix::fs::FlockOperation::LockExclusive).unwrap();
    let browser = Browser::new();
    let mut page = browser.enrol(&url);
    page.server_is(false);
    page.say(&json!({"t": "start"}));
    page.socket.close(None).unwrap();
    page.closed();
    no_pages_left(&fx);

    let (mut page, _) = browser.again(&url);
    page.server_is(false);
    page.say(&json!({"t": "start"}));
    page.send(b"dropped");
    page.say(&json!({"t": "logout"}));
    let asked = Instant::now();
    page.closed();
    // Not only once the start has been given up.
    assert!(asked.elapsed() < Duration::from_secs(10));
    drop(lock);
}

fn resident(pid: i64) -> usize {
    let status = fs::read_to_string(format!("/proc/{pid}/status")).unwrap();
    let line = status.lines().find(|l| l.starts_with("VmRSS:")).unwrap();
    let kb: usize = line.split_whitespace().nth(1).unwrap().parse().unwrap();
    kb << 10
}

#[test]
fn a_browser_that_stops_reading_holds_up_nobody() {
    let fx = fixture();
    let (url, pid) = start(&fx);
    let server = fake_server(&fx);
    let browser = Browser::new();
    let mut stuck = browser.enrol(&url);
    let mut flood = accept(&server);
    stuck.server_is(true);
    let before = resident(pid);
    // Until nothing more is taken for a second.
    flood
        .set_write_timeout(Some(Duration::from_secs(1)))
        .unwrap();
    let chunk = vec![7; 64 << 10];
    let mut taken = 0;
    while let Ok(n) = flood.write(&chunk) {
        taken += n;
        assert!(taken < 64 << 20, "nothing holds the flood back");
    }
    let grown = resident(pid).saturating_sub(before);
    assert!(grown < 8 << 20, "grew by {grown} bytes");

    let (mut other, answer) = browser.again(&url);
    assert_eq!(answer["t"], "in", "{answer}");
    let mut stream = accept(&server);
    other.server_is(true);
    stream.write_all(b"pong").unwrap();
    assert_eq!(other.bytes(4), b"pong");
    other.send(b"ping");
    let mut got = [0; 4];
    stream.read_exact(&mut got).unwrap();
    assert_eq!(&got, b"ping");
    // The stuck one can still be logged out.
    assert_eq!(fx.json(&["web", "logout", "--all"]), json!({"ended": 1}));
    other.closed();
    wait_for("the stuck one to be let go", || {
        let gone = flood.write(&chunk);
        gone.is_err_and(|e| e.kind() == io::ErrorKind::BrokenPipe)
            .then_some(())
    });
}

#[test]
fn logout_closes_open_pages() {
    let fx = fixture();
    let (url, _) = start(&fx);
    let (one, two) = (Browser::new(), Browser::new());
    let mut first = one.enrol(&url);
    first.server_is(false);
    let (mut second, _) = one.again(&url);
    second.server_is(false);
    let link = fx.json(&["web", "link"]);
    let mut other = two.enrol(link["url"].as_str().unwrap());
    other.server_is(false);

    let listed = fx.json(&["web", "logout"]);
    let logins = listed["logins"].as_array().unwrap();
    assert_eq!(logins.len(), 2);
    assert_eq!(logins[0]["id"], one.id());
    assert!(logins[0]["used"].as_u64().unwrap() > 0);
    let said = text(&fx.foo(&["web", "logout"]).stdout);
    assert!(said.contains(&two.id()) && said.contains("today"), "{said}");

    let out = fx.foo(&["web", "logout", "nonesuch"]);
    assert_eq!(out.status.code(), Some(1), "{out:?}");
    assert_eq!(fx.json(&["web", "logout", &one.id()]), json!({"ended": 1}));
    first.closed();
    second.closed();
    assert_eq!(one.again(&url).1, json!({"t": "out", "reason": "key"}));
    // The other login is untouched, until its own page ends it.
    other.say(&json!({"t": "connect"}));
    let (mut also, answer) = two.again(&url);
    assert_eq!(answer["t"], "in", "{answer}");
    also.server_is(false);
    other.say(&json!({"t": "logout"}));
    other.closed();
    also.closed();
    assert_eq!(two.again(&url).1, json!({"t": "out", "reason": "key"}));

    // With nothing running, the command does it itself.
    let link = fx.json(&["web", "link"]);
    two.enrol(link["url"].as_str().unwrap());
    fx.json(&["web", "stop"]);
    assert_eq!(fx.json(&["web", "logout", "--all"]), json!({"ended": 1}));
    assert_eq!(fx.json(&["web", "logout"]), json!({"logins": []}));
}

/// `foo web passwd --stdin` with `line`.
fn passwd(fx: &Fixture, line: &str) -> std::process::Output {
    let mut child = fx
        .command(&["web", "passwd", "--stdin"])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();
    writeln!(child.stdin.take().unwrap(), "{line}").unwrap();
    child.wait_with_output().unwrap()
}

#[test]
fn a_password_is_set_and_removed() {
    let fx = fixture();
    let short = passwd(&fx, "seven77");
    assert_eq!(short.status.code(), Some(1), "{short:?}");
    assert!(text(&short.stderr).contains("8 characters"), "{short:?}");
    let piped = fx.foo(&["web", "passwd"]);
    assert_eq!(piped.status.code(), Some(2), "{piped:?}");
    for long in ["x".repeat(1025), "x".repeat(5000), "é".repeat(513)] {
        let out = passwd(&fx, &long);
        assert_eq!(out.status.code(), Some(1), "{out:?}");
        assert!(text(&out.stderr).contains("at most 1024 bytes"), "{out:?}");
    }
    assert!(passwd(&fx, &"x".repeat(1024)).status.success());
    assert!(passwd(&fx, "long enough").status.success());

    let (url, _) = start(&fx);
    let browser = Browser::new();
    let with = |password: &str| {
        let message =
            json!({"t": "password", "password": password, "public_key": browser.public()});
        browser.try_login(parts(&url).0, message).1
    };
    assert_eq!(with("long enough")["t"], "in");
    assert_eq!(
        fx.json(&["web", "passwd", "--remove"]),
        json!({"password": false})
    );
    assert_eq!(with("long enough")["t"], "out");
}

/// On a terminal of the test's own: what is typed does not show, and the
/// terminal is left as it was, also after Ctrl-C and signals.
#[test]
fn a_password_is_typed_without_echo() {
    use rustix::event::{PollFd, PollFlags, poll};
    use rustix::pty::{OpenptFlags, grantpt, openpt, ptsname, unlockpt};
    use rustix::termios::{LocalModes, tcgetattr};

    let fx = fixture();
    let master = openpt(OpenptFlags::RDWR | OpenptFlags::NOCTTY | OpenptFlags::CLOEXEC).unwrap();
    grantpt(&master).unwrap();
    unlockpt(&master).unwrap();
    let name = ptsname(&master, Vec::new()).unwrap().into_string().unwrap();
    let slave = File::options().read(true).write(true).open(name).unwrap();
    let mut master = File::from(master);
    let modes = || tcgetattr(&slave).unwrap().local_modes;
    let before = modes();
    assert!(before.contains(LocalModes::ECHO));

    let mut seen = String::new();
    let mut until = |master: &mut File, what: &str, count: usize| {
        let mut buf = [0; 256];
        while seen.matches(what).count() < count {
            let limit = rustix::event::Timespec {
                tv_sec: 30,
                tv_nsec: 0,
            };
            let mut ready = [PollFd::new(&*master, PollFlags::IN)];
            assert!(
                poll(&mut ready, Some(&limit)).unwrap() > 0,
                "{what}: {seen}"
            );
            let n = master.read(&mut buf).unwrap();
            seen += &text(&buf[..n]);
        }
        assert!(!seen.contains("hunter"), "{seen}");
    };
    let spawn = || {
        fx.command(&["web", "passwd"])
            .stdin(slave.try_clone().unwrap())
            .stdout(slave.try_clone().unwrap())
            .stderr(slave.try_clone().unwrap())
            .spawn()
            .unwrap()
    };
    for (typed, result, count) in [
        (["hunter2hunter2\r", "hunter2hunter2\r"], "Password set", 1),
        (["hunter2hunter2\r", "hunter3hunter3\r"], "differ", 2),
        (["hunter2\u{3}", ""], "interrupted", 3),
    ] {
        let mut child = spawn();
        until(&mut master, "New password", count);
        master.write_all(typed[0].as_bytes()).unwrap();
        if !typed[1].is_empty() {
            until(&mut master, "Again", count);
            master.write_all(typed[1].as_bytes()).unwrap();
        }
        until(&mut master, result, 1);
        let status = child.wait().unwrap();
        assert_eq!(status.success(), result == "Password set", "{result}");
        assert_eq!(modes(), before, "{result}");
    }
    // Too long is said at once, not cut.
    let mut child = spawn();
    until(&mut master, "New password", 4);
    let long = format!("{}\r", "x".repeat(1025));
    master.write_all(long.as_bytes()).unwrap();
    until(&mut master, "at most 1024 bytes", 1);
    assert!(!child.wait().unwrap().success());
    assert_eq!(modes(), before);

    let signals = [libc::SIGINT, libc::SIGTERM, libc::SIGHUP, libc::SIGQUIT];
    for (signal, count) in signals.into_iter().zip(5..) {
        let mut child = spawn();
        until(&mut master, "New password", count);
        assert!(!modes().contains(LocalModes::ECHO));
        // SAFETY: the process is this test's own.
        assert_eq!(unsafe { libc::kill(child.id() as i32, signal) }, 0);
        assert_eq!(child.wait().unwrap().signal(), Some(signal));
        assert_eq!(modes(), before, "signal {signal}");
    }

    // A stop waits until the terminal is back as it was.
    #[expect(clippy::zombie_processes, reason = "waitpid, to see the stop")]
    let child = spawn();
    let pid = child.id() as i32;
    until(&mut master, "New password", 9);
    // SAFETY: the process is this test's own.
    assert_eq!(unsafe { libc::kill(pid, libc::SIGTSTP) }, 0);
    master.write_all(b"hunter2hunter2\r").unwrap();
    until(&mut master, "Again", 3);
    master.write_all(b"hunter2hunter2\r").unwrap();
    loop {
        let mut status = 0;
        // SAFETY: the process is this test's own, and `status` outlives the call.
        assert_eq!(
            unsafe { libc::waitpid(pid, &mut status, libc::WUNTRACED) },
            pid
        );
        if !libc::WIFSTOPPED(status) {
            assert_eq!(status, 0);
            break;
        }
        assert_eq!(modes(), before, "stopped");
        // SAFETY: as above.
        assert_eq!(unsafe { libc::kill(pid, libc::SIGCONT) }, 0);
    }
    assert_eq!(modes(), before);
}

#[test]
fn an_unprotected_address_is_refused_with_the_reason() {
    let fx = configured("listen = \"0.0.0.0:0\"");
    let out = fx.foo(&["web", "start"]);
    assert_eq!(out.status.code(), Some(1), "{out:?}");
    let error = text(&out.stderr);
    assert!(error.contains("reachable from other hosts"), "{error}");
    assert_eq!(fx.foo(&["web", "status"]).status.code(), Some(3));
}

#[test]
fn the_link_uses_the_url_or_https() {
    let fx = configured("listen = \"127.0.0.1:0\"\nurl = \"https://box.example/\"");
    let (url, _) = start(&fx);
    assert_eq!(parts(&url).0, "https://box.example");
}

/// A `systemctl` that, besides noting its calls, does `then`.
fn service_manager(fx: &Fixture, then: &str) {
    let calls = fx.dir.join("calls");
    let script = format!(
        "#!/bin/sh\necho systemctl \"$@\" >> {}\n{then}\n",
        calls.display()
    );
    fs::write(fx.dir.join("stubs/systemctl"), script).unwrap();
}

/// One whose restart of the unit starts `foo web`, as the real one would.
fn starting_manager(fx: &Fixture) {
    let then = format!(
        "case \"$*\" in *\"restart foo-web.service\") {BIN} web start >/dev/null 2>&1 ;; esac"
    );
    service_manager(fx, &then);
}

/// Why `install --service` failed.
fn not_started(fx: &Fixture) -> String {
    let out = fx.foo(&["web", "install", "--service"]);
    assert_eq!(out.status.code(), Some(1), "{out:?}");
    let error = text(&out.stderr);
    assert!(error.contains("foo web did not start"), "{error}");
    assert!(error.contains("systemctl --user status foo-web"), "{error}");
    error
}

#[test]
fn a_service_that_does_not_answer_is_a_failure() {
    let fx = fixture();
    assert!(not_started(&fx).contains("no answer"));
    assert!(fx.calls().contains("restart foo-web.service"));
}

#[test]
fn a_service_with_a_bad_config_says_what_is_wrong() {
    let fx = configured("listen = \"0.0.0.0:0\"");
    let error = not_started(&fx);
    assert!(error.contains("reachable from other hosts"), "{error}");
}

#[test]
fn a_service_that_fails_to_start_says_what_it_logged() {
    let fx = fixture();
    service_manager(&fx, "case \"$*\" in *restart*) exit 1 ;; esac");
    let journal = "#!/bin/sh\necho 'error: cannot listen on 10.0.0.9:1: not there'\necho more\n";
    fs::write(fx.dir.join("stubs/journalctl"), journal).unwrap();
    let error = not_started(&fx);
    assert!(
        error.contains("cannot listen on 10.0.0.9:1: not there"),
        "{error}"
    );
}

/// `foo web run` is what the service runs: its status says whether to try again.
#[test]
fn settings_that_cannot_be_served_are_told_from_an_address_not_there_yet() {
    let status = |web: &str| configured(web).foo(&["web", "run"]).status.code();
    assert_eq!(status("listen = \"0.0.0.0:0\""), Some(78));
    assert_eq!(status("listen = 1"), Some(78));
    // A documentation address: this machine does not have it.
    assert_eq!(status("listen = \"192.0.2.1:0\"\ninsecure = true"), Some(1));
}

#[test]
fn uninstall_says_that_a_foo_web_outside_the_service_still_runs() {
    let fx = fixture();
    start(&fx);
    let report = fx.json(&["server", "uninstall"]);
    assert!(
        report["warnings"]
            .to_string()
            .contains("foo web is still running"),
        "{report}"
    );
    assert_eq!(fx.json(&["web", "status"])["running"], true);
}

#[test]
fn the_unit_leaves_other_processes_alone() {
    let fx = fixture();
    starting_manager(&fx);
    let report = fx.json(&["web", "install", "--service"]);
    let unit_path = fx.dir.join("home/.config/systemd/user/foo-web.service");
    let unit = fs::read_to_string(&unit_path).unwrap();
    let binary = fx.dir.join("home/.local/bin/foo");
    assert!(unit.contains(&format!("ExecStart=\"{}\" web run\n", binary.display())));
    assert!(unit.contains("KillMode=process\n"), "{unit}");
    // An address that comes late at boot is waited for, not given up on.
    let (head, service) = unit.split_once("[Service]").unwrap();
    assert!(head.contains("StartLimitIntervalSec=0\n"), "{unit}");
    assert!(service.contains("RestartSec=5\n"), "{unit}");
    // Bad settings do not mend by waiting.
    assert!(service.contains("RestartPreventExitStatus=78\n"), "{unit}");
    // Starting it waits until it is ready, or has failed.
    assert!(service.contains("Type=notify\n"), "{unit}");
    let calls = fx.calls();
    for call in [
        "systemctl --user daemon-reload",
        "systemctl --user enable foo-web.service",
        "systemctl --user restart foo-web.service",
    ] {
        assert!(calls.contains(call), "{call}: {calls} {report}");
    }
    let state = fs::metadata(fx.dir.join("s")).unwrap();
    let mode = std::os::unix::fs::PermissionsExt::mode(&state.permissions());
    assert_eq!(mode & 0o777, 0o700);

    // One that the service did not start is left running.
    fs::remove_file(fx.dir.join("calls")).unwrap();
    let report = fx.json(&["web", "install", "--service"]);
    assert!(
        report["warnings"]
            .to_string()
            .contains("systemctl --user start foo-web.service"),
        "{report}"
    );
    assert!(!fx.calls().contains("restart foo-web.service"));
    assert_eq!(fx.json(&["web", "status"])["running"], true);

    fx.json(&["server", "uninstall"]);
    assert!(!unit_path.exists() && !binary.exists());
    assert!(
        fx.calls()
            .contains("systemctl --user disable --now foo-web.service")
    );
}

/// With the real service manager, under a unit name of its own: stopping the
/// unit of `foo web` leaves the server it started.
#[test]
fn stopping_the_unit_does_not_end_the_server() {
    let Some(xdg) = std::env::var_os("XDG_RUNTIME_DIR")
        .filter(|d| Path::new(d).join("systemd/private").exists())
    else {
        eprintln!("skipped: no user service manager");
        return;
    };
    let fx = fixture();
    let unit = format!("foo-test-web-{}.service", std::process::id());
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
        // As the installed unit: started means ready.
        "-p".to_owned(),
        "Type=notify".to_owned(),
        "-p".to_owned(),
        "TimeoutStartSec=20".to_owned(),
    ];
    for (name, dir) in [
        ("HOME", "home"),
        ("FOO_RUNTIME_DIR", "r"),
        ("FOO_STATE_DIR", "s"),
        ("FOO_CONFIG_DIR", "c"),
    ] {
        args.push(format!("--setenv={name}={}", fx.dir.join(dir).display()));
    }
    let bin = ["/usr/bin/env", "-u", "XDG_RUNTIME_DIR", BIN, "web", "run"];
    args.extend(bin.map(String::from));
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

    let url = wait_for("the unit's foo web", || {
        let out = fx.foo(&["web", "link", "--json"]);
        let link: Value = serde_json::from_slice(&out.stdout).ok()?;
        Some(link["url"].as_str()?.to_owned())
    });
    let mut page = Browser::new().enrol(&url);
    page.server_is(false);
    page.say(&json!({"t": "start"}));
    page.server_is(true);
    let pid = fx.json(&["server", "status"])["pid"].clone();
    // The socket that says "ready" is the unit's alone.
    let environ = fs::read(format!("/proc/{pid}/environ")).unwrap();
    assert!(!String::from_utf8_lossy(&environ).contains("NOTIFY_SOCKET"));
    let stopped = manager("systemctl", &["--user", "stop", &unit]);
    assert!(stopped.status.success(), "{stopped:?}");
    page.closed();
    assert_eq!(fx.json(&["server", "status"])["pid"], pid);
}
