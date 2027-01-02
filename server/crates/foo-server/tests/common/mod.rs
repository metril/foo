//! A server with its own directories, and a protocol client for it.
#![allow(dead_code)]

use std::collections::BTreeMap;
use std::fs;
use std::io::{BufRead, BufReader, Read, Write};
use std::os::unix::fs::DirBuilderExt;
use std::os::unix::net::UnixStream;
use std::path::PathBuf;
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicU32, Ordering};
use std::time::{Duration, Instant};

use bytes::BytesMut;
use foo_proto::{Decoder, Encoder, Frame, Kind, pb};
pub use pb::attached::Mode;
pub use pb::client_message::Body as Request;
pub use pb::event::Kind as Event;
pub use pb::server_message::Body as Reply;
pub use pb::target::To;
use prost::Message;

pub const BIN: &str = env!("CARGO_BIN_EXE_foo-server-test");
pub const COMMIT: &str = foo_server::GHOSTTY_COMMIT;
pub const DEADLINE: Duration = Duration::from_secs(30);
/// FooCore's `PaneStream.acknowledgeEvery` and `Connection.acknowledgeDelay`.
const ACK_EVERY: u64 = 256 << 10;
const ACK_DELAY: Duration = Duration::from_millis(500);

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

/// Private runtime, state and home directories. Dropping it kills every
/// process that carries the path, so a failing test leaves nothing behind.
pub struct Fixture {
    pub dir: PathBuf,
    server: Option<Child>,
}

impl Fixture {
    pub fn new() -> Self {
        let mut fixture = Self::stopped();
        fixture.start();
        fixture
    }

    pub fn stopped() -> Self {
        static N: AtomicU32 = AtomicU32::new(0);
        let n = N.fetch_add(1, Ordering::Relaxed);
        let nanos = std::time::UNIX_EPOCH.elapsed().unwrap().subsec_nanos();
        // Short, because socket paths are limited to 108 bytes.
        let dir = PathBuf::from(format!("/tmp/fs-{}-{n}-{nanos:x}", std::process::id()));
        fs::DirBuilder::new().mode(0o700).create(&dir).unwrap();
        Fixture { dir, server: None }
    }

    pub fn runtime(&self) -> PathBuf {
        self.dir.join("r")
    }

    pub fn command(&self) -> Command {
        let mut command = Command::new(BIN);
        command
            .arg("run")
            .env_clear()
            .env("PATH", "/usr/bin:/bin")
            .env("SHELL", "/bin/sh")
            .env("HOME", &self.dir)
            .env("FOO_RUNTIME_DIR", self.runtime())
            .env("FOO_STATE_DIR", self.dir.join("s"))
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::inherit());
        command
    }

    pub fn start(&mut self) {
        let command = self.command();
        self.run(command);
    }

    /// Start with the server's log in the file `log`.
    pub fn start_logged(&mut self) {
        let mut command = self.command();
        command.stderr(fs::File::create(self.dir.join("log")).unwrap());
        self.run(command);
    }

    /// Start with what `change` does to the command.
    pub fn start_with(&mut self, change: impl FnOnce(&mut Command)) {
        let mut command = self.command();
        change(&mut command);
        self.run(command);
    }

    fn run(&mut self, mut command: Command) {
        let mut child = command.spawn().unwrap();
        let mut line = String::new();
        BufReader::new(child.stdout.take().unwrap())
            .read_line(&mut line)
            .unwrap();
        assert_eq!(line, "ready\n");
        self.server = Some(child);
    }

    pub fn pid(&self) -> u32 {
        self.server.as_ref().expect("running").id()
    }

    /// Wait for a server told to stop. Its connections close before it has
    /// let go of the runtime directory.
    pub fn wait_exit(&mut self) {
        assert!(
            self.server
                .take()
                .expect("running")
                .wait()
                .unwrap()
                .success()
        );
    }

    /// `kill -9`, as a crash would.
    pub fn kill_server(&mut self) {
        let mut child = self.server.take().expect("running");
        child.kill().unwrap();
        child.wait().unwrap();
        // A helper it was starting shares its lock until that has run.
        let lock = fs::File::open(self.runtime().join("server.lock")).unwrap();
        wait_for("its lock to be free", || {
            rustix::fs::flock(&lock, rustix::fs::FlockOperation::NonBlockingLockExclusive).ok()
        });
    }

    pub fn socket(&self) -> PathBuf {
        foo_server::paths::socket(&self.runtime())
    }

    pub fn connect(&self) -> Client {
        Client::new(&self.socket(), COMMIT, true)
    }

    /// Processes that belong to this fixture.
    pub fn processes(&self) -> Vec<i32> {
        let needle = self.dir.as_os_str().as_encoded_bytes();
        let has =
            |p: String| fs::read(p).is_ok_and(|d| d.windows(needle.len()).any(|w| w == needle));
        fs::read_dir("/proc")
            .unwrap()
            .filter_map(|e| e.ok()?.file_name().to_str()?.parse::<i32>().ok())
            .filter(|&pid| pid != std::process::id() as i32)
            .filter(|pid| {
                has(format!("/proc/{pid}/environ")) || has(format!("/proc/{pid}/cmdline"))
            })
            .collect()
    }
}

impl Drop for Fixture {
    fn drop(&mut self) {
        if let Some(mut child) = self.server.take() {
            let _ = child.kill();
            let _ = child.wait();
        }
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

/// What one attached pane has received.
#[derive(Default)]
pub struct Pane {
    pub attached: Option<pb::Attached>,
    /// How many `Attached` arrived.
    pub attaches: usize,
    pub snapshot: Vec<u8>,
    pub in_snapshot: bool,
    /// Output since the last `Attached`.
    pub output: Vec<u8>,
    /// Position after `output`, all of it consumed at once.
    pub seq: u64,
    /// The last position acknowledged.
    acked: u64,
    pub frames: Vec<usize>,
    /// Bytes of output and snapshots, ever.
    pub bytes: usize,
    /// Each with the length of `output` when it arrived.
    pub sizes: Vec<(usize, u32, u32)>,
    pub exited: Option<i32>,
}

pub struct Client {
    pub stream: UnixStream,
    decoder: Decoder,
    encoder: Encoder,
    next_id: u32,
    /// Acknowledge as FooCore does.
    pub ack: bool,
    /// When the idle acknowledgement is due.
    ack_due: Option<Instant>,
    pub panes: BTreeMap<u32, Pane>,
    /// Every control message, in order.
    pub messages: Vec<pb::ServerMessage>,
    pub hello: pb::HelloReply,
    pub received: usize,
}

impl Client {
    pub fn raw(socket: &std::path::Path) -> Self {
        let stream = UnixStream::connect(socket).unwrap();
        stream.set_read_timeout(Some(DEADLINE)).unwrap();
        Client {
            stream,
            decoder: Decoder::new(),
            encoder: Encoder::new(false),
            next_id: 0,
            ack: true,
            ack_due: None,
            panes: BTreeMap::new(),
            messages: Vec::new(),
            hello: Default::default(),
            received: 0,
        }
    }

    pub fn new(socket: &std::path::Path, commit: &str, compression: bool) -> Self {
        let versions = (foo_proto::MIN_VERSION, foo_proto::VERSION);
        Self::speaking(socket, commit, compression, versions)
    }

    /// Say Hello offering the protocol versions `min..=max`.
    pub fn speaking(
        socket: &std::path::Path,
        commit: &str,
        compression: bool,
        (min_version, max_version): (u32, u32),
    ) -> Self {
        let mut client = Self::raw(socket);
        let Reply::HelloReply(hello) = client.request(Request::Hello(pb::Hello {
            min_version,
            max_version,
            client_id: "test".into(),
            compression,
            ghostty_commit: commit.into(),
        })) else {
            panic!("no HelloReply")
        };
        client.hello = hello;
        client
    }

    pub fn write_frame(&mut self, frame: Frame) {
        self.write_frames(&[frame]);
    }

    /// In one write, so that the server takes them in one turn.
    pub fn write_frames(&mut self, frames: &[Frame]) {
        let mut out = BytesMut::new();
        for frame in frames {
            self.encoder.encode(frame, &mut out).unwrap();
        }
        self.stream.write_all(&out).unwrap();
    }

    pub fn send(&mut self, body: Request) -> u32 {
        let (id, frame) = self.prepare(body);
        self.write_frame(frame);
        id
    }

    /// A request's id and frame, not yet written.
    pub fn prepare(&mut self, body: Request) -> (u32, Frame) {
        self.next_id += 1;
        let message = pb::ClientMessage {
            id: self.next_id,
            body: Some(body),
        };
        (self.next_id, Frame::control(&message))
    }

    pub fn request(&mut self, body: Request) -> Reply {
        let id = self.send(body);
        self.until("a reply", |c| c.reply(id))
    }

    pub fn reply(&self, id: u32) -> Option<Reply> {
        self.messages
            .iter()
            .find(|m| m.id == id && !matches!(m.body, Some(Reply::PolicyRequest(_))))
            .and_then(|m| m.body.clone())
    }

    /// Read one frame. False at end of file.
    pub fn step(&mut self) -> bool {
        loop {
            if let Some(frame) = self.decoder.next().unwrap() {
                self.take(frame);
                return true;
            }
            let mut buf = [0; 64 * 1024];
            let due = self
                .ack_due
                .map(|d| d.saturating_duration_since(Instant::now()));
            if due == Some(Duration::ZERO) {
                self.ack_idle();
                continue;
            }
            self.stream
                .set_read_timeout(Some(due.unwrap_or(DEADLINE).min(DEADLINE)))
                .unwrap();
            match self.stream.read(&mut buf) {
                Ok(0) => return false,
                Ok(n) => {
                    self.received += n;
                    self.decoder.push(&buf[..n]);
                }
                Err(e) if e.kind() == std::io::ErrorKind::ConnectionReset => return false,
                Err(e) if due.is_some() && e.kind() == std::io::ErrorKind::WouldBlock => {}
                Err(e) => panic!("read: {e}; {}", self.summary()),
            }
        }
    }

    /// Take whatever arrives for `time`.
    pub fn listen(&mut self, time: Duration) {
        let end = Instant::now() + time;
        let mut buf = [0; 64 * 1024];
        loop {
            while let Some(frame) = self.decoder.next().unwrap() {
                self.take(frame);
            }
            let left = end.saturating_duration_since(Instant::now());
            if left.is_zero() {
                return;
            }
            self.stream.set_read_timeout(Some(left)).unwrap();
            match self.stream.read(&mut buf) {
                Ok(0) => panic!("closed"),
                Ok(n) => {
                    self.received += n;
                    self.decoder.push(&buf[..n]);
                }
                Err(e) if e.kind() == std::io::ErrorKind::WouldBlock => {}
                Err(e) => panic!("read: {e}"),
            }
        }
    }

    fn summary(&self) -> String {
        let panes: Vec<String> = self
            .panes
            .iter()
            .map(|(id, p)| {
                let tail = &p.output[p.output.len().saturating_sub(200)..];
                format!(
                    "pane {id}: seq {} attaches {} tail {:?}",
                    p.seq,
                    p.attaches,
                    String::from_utf8_lossy(tail)
                )
            })
            .collect();
        format!("{panes:?}")
    }

    fn take(&mut self, frame: Frame) {
        match frame.kind {
            Kind::Control => {
                let message = pb::ServerMessage::decode(frame.payload).unwrap();
                match &message.body {
                    Some(Reply::Attached(a)) => {
                        let pane = self.panes.entry(a.pane).or_default();
                        pane.attached = Some(*a);
                        pane.attaches += 1;
                        pane.seq = a.start_seq;
                        pane.acked = a.start_seq;
                        pane.output.clear();
                        pane.sizes.clear();
                        pane.snapshot.clear();
                        pane.in_snapshot = a.mode() != Mode::Replay;
                    }
                    Some(Reply::Event(e)) => {
                        let pane = self.panes.entry(e.pane).or_default();
                        match e.kind {
                            Some(Event::Exited(status)) => pane.exited = Some(status),
                            Some(Event::Resized(s)) => {
                                pane.sizes.push((pane.output.len(), s.cols, s.rows));
                            }
                            _ => {}
                        }
                    }
                    _ => {}
                }
                self.messages.push(message);
            }
            Kind::Output => {
                let pane = self.panes.get_mut(&frame.channel).expect("not attached");
                assert!(!pane.in_snapshot, "output inside a snapshot");
                assert!(pane.exited.is_none(), "output after exit");
                pane.seq += frame.payload.len() as u64;
                pane.frames.push(frame.payload.len());
                pane.bytes += frame.payload.len();
                pane.output.extend_from_slice(&frame.payload);
                let (seq, unacked) = (pane.seq, pane.seq - pane.acked);
                if unacked >= ACK_EVERY {
                    self.consumed(frame.channel, seq);
                } else {
                    self.ack_due
                        .get_or_insert_with(|| Instant::now() + ACK_DELAY);
                }
            }
            Kind::Snapshot => {
                let pane = self.panes.get_mut(&frame.channel).expect("not attached");
                assert!(pane.in_snapshot, "snapshot without Attached");
                pane.bytes += frame.payload.len();
                if frame.payload.is_empty() {
                    // The server waits for this one: at once, although the
                    // position counts no new bytes.
                    pane.in_snapshot = false;
                    let seq = pane.seq;
                    self.consumed(frame.channel, seq);
                } else {
                    pane.snapshot.extend_from_slice(&frame.payload);
                }
            }
            Kind::Input => panic!("input from the server"),
        }
    }

    fn consumed(&mut self, pane: u32, seq: u64) {
        self.panes.get_mut(&pane).expect("not attached").acked = seq;
        if self.ack {
            self.ack(pane, seq);
        }
    }

    fn ack_idle(&mut self) {
        self.ack_due = None;
        let owed: Vec<(u32, u64)> = self
            .panes
            .iter()
            .filter(|(_, p)| !p.in_snapshot && p.seq > p.acked)
            .map(|(&id, p)| (id, p.seq))
            .collect();
        for (pane, seq) in owed {
            self.consumed(pane, seq);
        }
    }

    pub fn ack(&mut self, pane: u32, seq: u64) {
        let message = pb::ClientMessage {
            id: 0,
            body: Some(Request::Ack(pb::Ack { pane, seq })),
        };
        self.write_frame(Frame::control(&message));
    }

    pub fn until<T>(&mut self, what: &str, mut f: impl FnMut(&Self) -> Option<T>) -> T {
        let end = Instant::now() + DEADLINE;
        loop {
            if let Some(v) = f(self) {
                return v;
            }
            assert!(
                Instant::now() < end,
                "timed out: {what}; {}",
                self.summary()
            );
            assert!(self.step(), "closed while waiting for {what}");
        }
    }

    pub fn create(&mut self, script: &str) -> u32 {
        self.create_argv("p", &["/bin/sh", "-c", script])
    }

    pub fn create_argv(&mut self, name: &str, argv: &[&str]) -> u32 {
        let reply = self.request(Request::Create(pb::Create {
            name: name.into(),
            ..create("/", argv, None)
        }));
        match reply {
            Reply::CreateReply(r) => r.pane,
            other => panic!("{other:?}"),
        }
    }

    /// A pane running `argv` at `to`.
    pub fn create_at(&mut self, argv: &[&str], to: To) -> u32 {
        match self.request(Request::Create(create("/", argv, Some(to)))) {
            Reply::CreateReply(r) => r.pane,
            other => panic!("{other:?}"),
        }
    }

    pub fn sessions(&mut self) -> Vec<pb::Session> {
        match self.request(Request::List(pb::List {})) {
            Reply::ListReply(l) => l.sessions,
            other => panic!("{other:?}"),
        }
    }

    pub fn events(&self) -> impl Iterator<Item = &pb::Event> {
        self.messages.iter().filter_map(|m| match &m.body {
            Some(Reply::Event(e)) => Some(e),
            _ => None,
        })
    }

    /// The code of the error `body` is answered with.
    pub fn refused(&mut self, body: Request) -> String {
        match self.request(body) {
            Reply::Error(e) => e.code,
            other => panic!("{other:?}"),
        }
    }

    pub fn list(&mut self) -> Vec<pb::PaneInfo> {
        match self.request(Request::List(pb::List {})) {
            Reply::ListReply(l) => l.panes,
            other => panic!("{other:?}"),
        }
    }

    pub fn attach_with(&mut self, attach: pb::Attach) -> pb::Attached {
        let pane = attach.pane;
        let before = self.panes.entry(pane).or_default().attaches;
        let id = self.send(Request::Attach(attach));
        let attached = self.until("Attached", |c| match c.reply(id) {
            Some(Reply::Attached(a)) => Some(a),
            Some(other) => panic!("{other:?}"),
            None => None,
        });
        assert!(self.panes[&pane].attaches > before);
        self.until("the snapshot", |c| {
            (!c.panes[&pane].in_snapshot).then_some(())
        });
        attached
    }

    pub fn attach(&mut self, pane: u32) -> pb::Attached {
        self.attach_with(attach(pane))
    }

    pub fn input(&mut self, pane: u32, bytes: &[u8]) {
        self.write_frame(Frame {
            kind: Kind::Input,
            channel: pane,
            payload: bytes.to_vec().into(),
        });
    }

    /// Wait until the snapshot or output holds `text`, with lines ended as a
    /// terminal sends them.
    pub fn see(&mut self, pane: u32, text: &str) {
        let needle = text.as_bytes();
        // A snapshot's lines have no CR, and its last line no end.
        let lines = text.replace("\r\n", "\n");
        let has = move |d: &[u8]| d.windows(needle.len()).any(|w| w == needle);
        self.until(text, |c| {
            let p = c.panes.get(&pane)?;
            let shown = || screen_text(p).is_some_and(|t| (t + "\n").contains(&lines));
            (has(&p.output) || !p.in_snapshot && shown()).then_some(())
        });
    }

    pub fn exit(&mut self, pane: u32) -> i32 {
        self.until("the exit", |c| c.panes.get(&pane)?.exited)
    }
}

pub fn create(cwd: &str, argv: &[&str], to: Option<To>) -> pb::Create {
    pb::Create {
        name: String::new(),
        cwd: cwd.into(),
        argv: argv.iter().map(|a| a.to_string()).collect(),
        cols: 80,
        rows: 24,
        target: to.map(|to| pb::Target { to: Some(to) }),
    }
}

pub fn beside(pane: u32, down: bool) -> To {
    To::Beside(pb::Beside {
        pane,
        down,
        before: false,
    })
}

/// A session's tabs as lists of panes, left to right.
pub fn panes_of(session: &pb::Session) -> Vec<Vec<u32>> {
    fn walk(node: &pb::Node, into: &mut Vec<u32>) {
        match &node.kind {
            Some(pb::node::Kind::Pane(p)) => into.push(*p),
            Some(pb::node::Kind::Split(s)) => s.children.iter().for_each(|c| walk(c, into)),
            None => {}
        }
    }
    session
        .tabs
        .iter()
        .map(|t| {
            let mut panes = Vec::new();
            walk(t.root.as_ref().expect("a tree"), &mut panes);
            panes
        })
        .collect()
}

pub fn attach(pane: u32) -> pb::Attach {
    pb::Attach {
        pane,
        cols: 80,
        rows: 24,
        ..Default::default()
    }
}

/// The text of a snapshot in the form it arrived.
pub fn screen_text(pane: &Pane) -> Option<String> {
    if pane.snapshot.is_empty() {
        return None;
    }
    if pane.attached.as_ref()?.mode() == Mode::ScreenText {
        return Some(String::from_utf8_lossy(&pane.snapshot).into_owned());
    }
    let mut term = foo_vt::Terminal::from_snapshot(&pane.snapshot, Default::default()).ok()?;
    Some(String::from_utf8_lossy(&term.text().unwrap()).into_owned())
}
