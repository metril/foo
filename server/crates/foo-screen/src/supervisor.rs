//! The server's side: feed a screen process, checkpoint it, and replace it
//! when it fails. Nothing here blocks on the process or wakes while it is idle.

use std::collections::VecDeque;
use std::ffi::OsString;
use std::io;
use std::os::fd::OwnedFd;
use std::os::unix::net::UnixStream as StdStream;
use std::path::PathBuf;
use std::process::Stdio;
use std::sync::atomic::{AtomicU8, AtomicU32, AtomicU64, Ordering};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::Duration;

use bytes::Bytes;
use foo_vt::{Event, Limits, MAX_COLUMNS, MAX_ROWS};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::UnixStream;
use tokio::process::{Child, Command};
use tokio::sync::{Notify, mpsc, oneshot};
use tokio::time::Instant;

use crate::checkpoint::{Checkpoint, State, Store};
use crate::wire::{self, Fields};

/// Largest piece of output in one request.
const PIECE: usize = 64 << 10;
/// Output requests in flight.
const PIPELINE: usize = 4;
/// Reply and event bytes held for a server that is not reading.
const OUTBOX_BYTES: usize = 4 << 20;
/// History kept in a checkpoint too large to import whole.
const SHORT_HISTORY: u64 = 10_000;
/// CAN: abandon any unfinished sequence before skipping lost output.
const CANCEL: &[u8] = b"\x18";
/// Resizes replayed from a checkpoint before a new one is worth taking.
const RESIZES: usize = 64;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Size {
    pub cols: u16,
    pub rows: u16,
    pub cell_width: u32,
    pub cell_height: u32,
}

/// How to run one pane's screen.
#[derive(Clone, Debug)]
pub struct Spec {
    /// The command that calls [`crate::run`], normally `foo screen`.
    pub program: PathBuf,
    pub args: Vec<OsString>,
    /// Where checkpoints go; an existing one is resumed.
    pub checkpoint: PathBuf,
    /// Size and position of a pane with no checkpoint yet.
    pub size: Size,
    pub start_seq: u64,
    pub limits: Limits,
    /// Address-space limit of the process.
    pub address_space: u64,
    /// CPU time allowed for each 64 KiB of output.
    pub cpu: Duration,
    /// Longest wait for any one answer.
    pub stall: Duration,
    /// Output between checkpoints. Keep well under `ring_bytes`.
    pub checkpoint_every: u64,
    /// The holder's ring: older output cannot be replayed.
    pub ring_bytes: u64,
    /// Output waiting for the process before more is left in the ring.
    pub queue_bytes: usize,
    /// Largest snapshot handed out: what the Mac imports.
    pub max_snapshot: usize,
    /// Restarts allowed in `restart_window` before the screen is switched off
    /// for one window.
    pub max_restarts: usize,
    pub restart_window: Duration,
}

impl Spec {
    pub fn new(program: PathBuf, checkpoint: PathBuf, size: Size) -> Self {
        Self {
            program,
            args: vec!["screen".into()],
            checkpoint,
            size,
            start_seq: 0,
            limits: Limits::default(),
            address_space: 1 << 30,
            cpu: Duration::from_secs(2),
            stall: Duration::from_secs(20),
            checkpoint_every: 2 << 20,
            ring_bytes: 4 << 20,
            queue_bytes: 4 << 20,
            max_snapshot: 64 << 20,
            max_restarts: 5,
            restart_window: Duration::from_secs(60),
        }
    }
}

#[derive(Debug, PartialEq, Eq)]
pub enum Notice {
    /// The process failed and is being rebuilt from the checkpoint.
    Restarted,
    /// Output in `from..to` failed twice and was dropped; the screen is new.
    Skipped { from: u64, to: u64 },
    /// Output in `from..to` left the ring before it was parsed.
    Gap { from: u64, to: u64 },
    /// Too many failures: no screen until output arrives after the window.
    Disabled,
    /// The checkpoint could not be written.
    CheckpointFailed,
}

/// What the server must act on.
#[derive(Debug, PartialEq, Eq)]
pub enum Output {
    /// Bytes for the program, owed for output before `seq`. Never repeated.
    Reply {
        seq: u64,
        bytes: Vec<u8>,
    },
    Event {
        seq: u64,
        event: Event,
    },
    /// Call [`Screen::write`] again with output from `from`, out of the ring,
    /// through to the newest; [`Screen::gone`] if the ring starts later.
    /// Clients must not be sent these bytes twice.
    NeedOutput {
        from: u64,
    },
    /// Given once at the start, then on each change. A newer one replaces an
    /// unread one, and none is dropped.
    State(State),
    Notice(Notice),
}

/// A pane's state for a client that is attaching.
#[derive(Debug, PartialEq, Eq)]
pub enum Snapshot {
    /// Exact: import `data`, then apply output from `seq`, resizing at each
    /// position in `resizes`.
    State {
        seq: u64,
        data: Bytes,
        resizes: Vec<(u64, Size)>,
        /// The size of the terminal in `data`.
        size: Size,
    },
    /// The visible screen as escape sequences; approximate. Empty if there is
    /// no process to ask.
    Text { seq: u64, data: Bytes, size: Size },
}

#[derive(Debug, PartialEq, Eq)]
pub struct Closed;

enum Ask {
    Snapshot(u64, oneshot::Sender<Snapshot>),
    Checkpoint(oneshot::Sender<Option<u64>>),
    Text(u64, oneshot::Sender<Snapshot>),
}

enum Item {
    Bytes(u64, Bytes),
    /// Output from the first position to the second is lost.
    Gap(u64, u64),
}

#[derive(Default)]
struct Inbox {
    queue: VecDeque<Item>,
    bytes: usize,
    /// Position of the next byte to accept.
    next: u64,
    /// Output past `next` has been turned away.
    missed: bool,
    /// `NeedOutput` was sent and nothing has been accepted since.
    asked: bool,
    /// Each with the position it applies at.
    resizes: Vec<(u64, Size)>,
    /// Requests, each with the position it must reflect.
    asks: Vec<(u64, Ask)>,
    closed: bool,
    /// A new history budget to pass on.
    limit: Option<usize>,
}

struct Shared {
    inbox: Mutex<Inbox>,
    wake: Notify,
    applied: AtomicU64,
    pid: AtomicU32,
    /// 0 until a process reports; then 1 if it is confined, 2 if not.
    confined: AtomicU8,
    limit: usize,
}

impl Shared {
    fn inbox(&self) -> MutexGuard<'_, Inbox> {
        self.inbox.lock().unwrap_or_else(|e| e.into_inner())
    }
}

/// A handle to one pane's screen. Dropping it ends the process.
pub struct Screen {
    shared: Arc<Shared>,
}

impl Screen {
    /// Take output starting at `seq`. Never waits. What is already held is
    /// ignored, and so is anything that does not follow on or does not fit:
    /// [`Output::NeedOutput`] asks for it again.
    pub fn write(&self, seq: u64, mut bytes: Bytes) {
        let mut inbox = self.shared.inbox();
        let end = seq + bytes.len() as u64;
        if end <= inbox.next {
            return;
        }
        if seq > inbox.next || inbox.bytes >= self.shared.limit {
            inbox.missed = true;
        } else {
            let fresh = bytes.split_off((inbox.next - seq) as usize);
            let at = inbox.next;
            inbox.next = end;
            inbox.bytes += fresh.len();
            inbox.queue.push_back(Item::Bytes(at, fresh));
            (inbox.missed, inbox.asked) = (false, false);
        }
        drop(inbox);
        self.shared.wake.notify_one();
    }

    /// The ring no longer holds anything before `first`.
    pub fn gone(&self, first: u64) {
        let mut inbox = self.shared.inbox();
        if first <= inbox.next {
            return;
        }
        let from = inbox.next;
        inbox.queue.push_back(Item::Gap(from, first));
        inbox.next = first;
        drop(inbox);
        self.shared.wake.notify_one();
    }

    /// Applies after the output written so far. False, and nothing happens,
    /// for a size the Mac cannot import.
    pub fn resize(&self, size: Size) -> bool {
        let ok = (1..=MAX_COLUMNS).contains(&size.cols) && (1..=MAX_ROWS).contains(&size.rows);
        if ok {
            let mut inbox = self.shared.inbox();
            let at = inbox.next;
            inbox.resizes.push((at, size));
            drop(inbox);
            self.shared.wake.notify_one();
        }
        ok
    }

    fn ask(&self, ask: Ask) {
        let mut inbox = self.shared.inbox();
        let after = inbox.next;
        inbox.asks.push((after, ask));
        drop(inbox);
        self.shared.wake.notify_one();
    }

    /// The state after at least the output written so far, unless the exact
    /// fallback is an older checkpoint.
    pub async fn snapshot(&self, history_lines: usize) -> Result<Snapshot, Closed> {
        let (tx, rx) = oneshot::channel();
        self.ask(Ask::Snapshot(history_lines as u64, tx));
        rx.await.map_err(|_| Closed)
    }

    /// Checkpoint now. `None` if the screen cannot be snapshotted at present.
    pub async fn checkpoint(&self) -> Result<Option<u64>, Closed> {
        let (tx, rx) = oneshot::channel();
        self.ask(Ask::Checkpoint(tx));
        rx.await.map_err(|_| Closed)
    }

    /// Text that redraws the screen after roughly `history_lines` of history
    /// on a reset terminal, for a client that cannot import a snapshot.
    pub async fn text(&self, history_lines: usize) -> Result<Snapshot, Closed> {
        let (tx, rx) = oneshot::channel();
        self.ask(Ask::Text(history_lines as u64, tx));
        rx.await.map_err(|_| Closed)
    }

    /// Change `Limits::scrollback_bytes` of this screen and its successors.
    pub fn set_scrollback_bytes(&self, bytes: usize) {
        self.shared.inbox().limit = Some(bytes);
        self.shared.wake.notify_one();
    }

    /// Output before this has been parsed.
    pub fn applied_seq(&self) -> u64 {
        self.shared.applied.load(Ordering::Acquire)
    }

    /// Whether the kernel confines the screen process; `None` until one has
    /// started.
    pub fn sandboxed(&self) -> Option<bool> {
        match self.shared.confined.load(Ordering::Acquire) {
            0 => None,
            state => Some(state == 1),
        }
    }

    /// The current process, or 0.
    pub fn pid(&self) -> u32 {
        self.shared.pid.load(Ordering::Acquire)
    }
}

impl Drop for Screen {
    fn drop(&mut self) {
        self.shared.inbox().closed = true;
        self.shared.wake.notify_one();
    }
}

/// Start supervising a screen. Must be called inside a tokio runtime with time
/// and I/O enabled. The first message is `NeedOutput` with where to read from.
pub fn spawn(spec: Spec) -> (Screen, mpsc::Receiver<Output>) {
    let mut store = Store::new(spec.checkpoint.clone());
    let (checkpoint, handled, state) = store.load().unwrap_or_else(|| {
        let checkpoint = Checkpoint {
            seq: spec.start_seq,
            size: spec.size,
            data: Bytes::new(),
        };
        (checkpoint, spec.start_seq, State::default())
    });
    let shared = Arc::new(Shared {
        inbox: Mutex::new(Inbox {
            next: checkpoint.seq,
            asked: true,
            ..Inbox::default()
        }),
        wake: Notify::new(),
        applied: AtomicU64::new(checkpoint.seq),
        pid: AtomicU32::new(0),
        confined: AtomicU8::new(0),
        limit: spec.queue_bytes,
    });
    let (tx, rx) = mpsc::channel(64);
    let mut supervisor = Supervisor {
        pos: checkpoint.seq,
        size: checkpoint.size,
        ck: checkpoint,
        handled,
        state,
        alternate: state.alternate,
        store,
        spec,
        shared: Arc::clone(&shared),
        outbox: VecDeque::new(),
        outbox_bytes: 0,
        process: None,
        resizes: VecDeque::new(),
        asks: Vec::new(),
        retry_checkpoint_at: 0,
        failed: None,
        restore_failed: false,
        restarts: VecDeque::new(),
        disabled_until: None,
    };
    supervisor.emit(Output::NeedOutput {
        from: supervisor.pos,
    });
    supervisor.emit(Output::State(state));
    tokio::spawn(supervisor.run(tx));
    (Screen { shared }, rx)
}

/// A resize, from its position on.
struct Resize {
    seq: u64,
    size: Size,
    sent: bool,
    /// Its replies have been passed on.
    delivered: bool,
}

/// What an unanswered request was.
enum Sent {
    Ready,
    Output {
        from: u64,
        to: u64,
    },
    Resize {
        seq: u64,
    },
    Snapshot {
        history: u64,
        seq: u64,
        size: Size,
        reply: oneshot::Sender<Snapshot>,
    },
    /// `covered`: resizes the snapshot already includes.
    Checkpoint {
        seq: u64,
        size: Size,
        covered: usize,
        full: bool,
        reply: Option<oneshot::Sender<Option<u64>>>,
    },
    Text {
        history: u64,
        seq: u64,
        size: Size,
        reply: oneshot::Sender<Snapshot>,
    },
    Limit,
}

type Frame = ([u8; 5], Bytes);

struct Process {
    child: Child,
    requests: mpsc::UnboundedSender<Frame>,
    answers: mpsc::Receiver<(u8, Vec<u8>)>,
    sent: VecDeque<Sent>,
    /// When the oldest request's wait began.
    since: Instant,
}

impl Process {
    fn send(&mut self, kind: u8, payload: Bytes, what: Sent) {
        if self.sent.is_empty() {
            self.since = Instant::now();
        }
        self.sent.push_back(what);
        // A closed channel shows up as the end of `answers`.
        let _ = self
            .requests
            .send((wire::header(kind, payload.len()), payload));
    }

    fn outputs(&self) -> usize {
        self.sent
            .iter()
            .filter(|s| matches!(s, Sent::Output { .. }))
            .count()
    }
}

fn start(spec: &Spec) -> io::Result<Process> {
    let (ours, theirs) = StdStream::pair()?;
    ours.set_nonblocking(true)?;
    let child = Command::new(&spec.program)
        .args(&spec.args)
        .env_clear()
        .current_dir("/")
        .stdin(Stdio::from(OwnedFd::from(theirs)))
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .kill_on_drop(true)
        .spawn()?;
    let (mut read, mut write) = UnixStream::from_std(ours)?.into_split();
    let (requests, mut outgoing) = mpsc::unbounded_channel::<Frame>();
    let (incoming, answers) = mpsc::channel(PIPELINE);
    tokio::spawn(async move {
        while let Some((head, payload)) = outgoing.recv().await {
            if write.write_all(&head).await.is_err() || write.write_all(&payload).await.is_err() {
                break;
            }
        }
    });
    tokio::spawn(async move {
        let mut head = [0; 5];
        while read.read_exact(&mut head).await.is_ok() {
            let Ok(len) = wire::payload_len(&head) else {
                break;
            };
            let mut body = vec![0; len];
            if read.read_exact(&mut body).await.is_err()
                || incoming.send((head[4], body)).await.is_err()
            {
                break;
            }
        }
    });
    Ok(Process {
        child,
        requests,
        answers,
        sent: VecDeque::new(),
        since: Instant::now(),
    })
}

struct Supervisor {
    spec: Spec,
    shared: Arc<Shared>,
    store: Store,
    ck: Checkpoint,
    /// Replies and events for output before this have been passed on.
    handled: u64,
    /// The pane as of that output.
    state: State,
    /// Whether the process's terminal is on the alternate screen, which a
    /// replay may not yet have brought up to `handled`.
    alternate: bool,
    /// Position of the next byte to send.
    pos: u64,
    size: Size,
    outbox: VecDeque<Output>,
    outbox_bytes: usize,
    process: Option<Process>,
    /// Every resize since the checkpoint.
    resizes: VecDeque<Resize>,
    asks: Vec<(u64, Ask)>,
    retry_checkpoint_at: u64,
    /// The range of the last request that killed a process.
    failed: Option<(u64, u64)>,
    /// The last process died before it was ready.
    restore_failed: bool,
    restarts: VecDeque<Instant>,
    disabled_until: Option<Instant>,
}

enum Wake {
    Inbox,
    Answer(Option<(u8, Vec<u8>)>),
    Stalled,
    Room(bool),
}

fn weight(output: &Output) -> usize {
    match output {
        Output::Reply { bytes, .. } => bytes.len() + 64,
        Output::Event { event, .. } => match event {
            Event::ClipboardWrite { contents, .. } => {
                contents
                    .iter()
                    .map(|c| c.0.len() + c.1.len())
                    .sum::<usize>()
                    + 64
            }
            _ => 1024,
        },
        _ => 0,
    }
}

impl Supervisor {
    /// Queue for the server. Replies and events are dropped when it is far
    /// behind; requests and notices never are.
    fn emit(&mut self, output: Output) {
        // It weighs nothing, so only the one it replaces goes.
        if matches!(output, Output::State(_)) {
            self.outbox.retain(|o| !matches!(o, Output::State(_)));
        }
        let weight = weight(&output);
        if weight == 0 || self.outbox_bytes + weight <= OUTBOX_BYTES {
            self.outbox_bytes += weight;
            self.outbox.push_back(output);
        }
    }

    async fn run(mut self, tx: mpsc::Sender<Output>) {
        loop {
            if !self.take_inbox() {
                break;
            }
            self.pump();
            let stall = self
                .process
                .as_ref()
                .filter(|p| !p.sent.is_empty())
                .map(|p| p.since + self.spec.stall);
            let wake = {
                let answers = self.process.as_mut().map(|p| &mut p.answers);
                tokio::select! {
                    () = self.shared.wake.notified() => Wake::Inbox,
                    a = async { match answers {
                        Some(answers) => answers.recv().await,
                        None => std::future::pending().await,
                    } } => Wake::Answer(a),
                    () = async { match stall {
                        Some(at) => tokio::time::sleep_until(at).await,
                        None => std::future::pending().await,
                    } } => Wake::Stalled,
                    permit = tx.reserve(), if !self.outbox.is_empty() => Wake::Room(match permit {
                        Ok(permit) => {
                            if let Some(output) = self.outbox.pop_front() {
                                self.outbox_bytes -= weight(&output);
                                permit.send(output);
                            }
                            true
                        }
                        Err(_) => false,
                    }),
                }
            };
            match wake {
                Wake::Inbox | Wake::Room(true) => {}
                // The server dropped the receiver.
                Wake::Room(false) => break,
                Wake::Answer(Some((kind, body))) => {
                    if self.answer(kind, body).is_none() {
                        self.fail().await;
                    }
                }
                Wake::Answer(None) | Wake::Stalled => self.fail().await,
            }
        }
        self.stop().await;
    }

    async fn stop(&mut self) -> VecDeque<Sent> {
        let Some(mut process) = self.process.take() else {
            return VecDeque::new();
        };
        self.shared.pid.store(0, Ordering::Release);
        let _ = process.child.start_kill();
        // Reap it, so no zombie is left.
        let _ = process.child.wait().await;
        process.sent
    }

    /// Move resizes and requests over. False once the handle is dropped.
    fn take_inbox(&mut self) -> bool {
        let mut inbox = self.shared.inbox();
        for (seq, size) in inbox.resizes.drain(..) {
            self.size = size;
            self.resizes.push_back(Resize {
                seq,
                size,
                sent: false,
                delivered: false,
            });
        }
        self.asks.append(&mut inbox.asks);
        let closed = inbox.closed;
        let limit = inbox.limit.take();
        drop(inbox);
        if let Some(bytes) = limit {
            self.spec.limits.scrollback_bytes = bytes;
            if let Some(process) = &mut self.process {
                let payload = (bytes as u64).to_le_bytes().to_vec();
                process.send(wire::LIMIT, payload.into(), Sent::Limit);
            }
        }
        !closed
    }

    /// Send whatever can be sent now.
    fn pump(&mut self) {
        if let Some(until) = self.disabled_until {
            self.pump_disabled(until);
            return;
        }
        if self.process.is_none() {
            self.launch();
        }
        if self.process.is_none() {
            return;
        }
        loop {
            self.send_resizes();
            self.send_asks();
            let Some(process) = &self.process else { return };
            if process.outputs() >= PIPELINE || !self.send_output() {
                break;
            }
        }
        let mut inbox = self.shared.inbox();
        // Everything taken and something turned away: ask for it again.
        if inbox.queue.is_empty() && inbox.missed && !inbox.asked {
            (inbox.asked, inbox.missed) = (true, false);
            let from = inbox.next;
            drop(inbox);
            self.emit(Output::NeedOutput { from });
        }
    }

    fn launch(&mut self) {
        let mut process = match start(&self.spec) {
            Ok(process) => process,
            Err(_) => {
                self.disable();
                return;
            }
        };
        let mut init = Vec::new();
        wire::put_size(&mut init, self.ck.size);
        init.extend((self.spec.cpu.as_millis() as u64).to_le_bytes());
        init.extend(self.spec.address_space.to_le_bytes());
        init.extend((self.spec.max_snapshot as u64).to_le_bytes());
        wire::put_limits(&mut init, &self.spec.limits);
        init.extend_from_slice(&self.ck.data);
        process.send(wire::INIT, init.into(), Sent::Ready);
        self.shared
            .pid
            .store(process.child.id().unwrap_or(0), Ordering::Release);
        let first = self.ck.data.is_empty();
        self.process = Some(process);
        // So there is always something to fall back to.
        if first && self.pos == self.ck.seq {
            self.send_checkpoint(true, None);
        }
    }

    fn send_resizes(&mut self) {
        let Some(process) = &mut self.process else {
            return;
        };
        for r in self.resizes.iter_mut().filter(|r| !r.sent) {
            if r.seq > self.pos {
                break;
            }
            r.sent = true;
            let mut payload = Vec::new();
            wire::put_size(&mut payload, r.size);
            process.send(wire::RESIZE, payload.into(), Sent::Resize { seq: r.seq });
        }
    }

    fn send_checkpoint(&mut self, full: bool, reply: Option<oneshot::Sender<Option<u64>>>) {
        let history = if full { u64::MAX } else { SHORT_HISTORY };
        let size = self.sent_size();
        let covered = self.resizes.iter().take_while(|r| r.sent).count();
        if let Some(process) = &mut self.process {
            let what = Sent::Checkpoint {
                seq: self.pos,
                size,
                covered,
                full,
                reply,
            };
            process.send(wire::SNAPSHOT, history.to_le_bytes().to_vec().into(), what);
        }
    }

    fn send_asks(&mut self) {
        let mut i = 0;
        while i < self.asks.len() {
            if self.asks[i].0 > self.pos {
                i += 1;
                continue;
            }
            match self.asks.remove(i).1 {
                Ask::Snapshot(history, reply) => {
                    let what = Sent::Snapshot {
                        history,
                        seq: self.pos,
                        size: self.sent_size(),
                        reply,
                    };
                    if let Some(process) = &mut self.process {
                        process.send(wire::SNAPSHOT, history.to_le_bytes().to_vec().into(), what);
                    }
                }
                Ask::Checkpoint(reply) => self.send_checkpoint(true, Some(reply)),
                Ask::Text(history, reply) => self.send_text(history, reply),
            }
        }
    }

    /// The size of the terminal once it has read all that was sent.
    fn sent_size(&self) -> Size {
        self.resizes
            .iter()
            .rev()
            .find(|r| r.sent)
            .map_or(self.ck.size, |r| r.size)
    }

    /// Send one piece of output; false if there is none.
    fn send_output(&mut self) -> bool {
        let mut inbox = self.shared.inbox();
        let (payload, to) = match inbox.queue.front_mut() {
            None => return false,
            Some(&mut Item::Gap(from, to)) => {
                inbox.queue.pop_front();
                drop(inbox);
                self.emit(Output::Notice(Notice::Gap { from, to }));
                (Bytes::from_static(CANCEL), to)
            }
            Some(Item::Bytes(at, bytes)) => {
                // Never straddle a resize, or what was already answered.
                let mut len = bytes.len().min(PIECE) as u64;
                for stop in self
                    .resizes
                    .iter()
                    .map(|r| r.seq)
                    .chain([self.handled])
                    .filter(|&s| s > *at)
                {
                    len = len.min(stop - *at);
                }
                let piece = bytes.split_to(len as usize);
                *at += len;
                let to = *at;
                if bytes.is_empty() {
                    inbox.queue.pop_front();
                }
                inbox.bytes -= piece.len();
                drop(inbox);
                (piece, to)
            }
        };
        let from = std::mem::replace(&mut self.pos, to);
        if let Some(process) = &mut self.process {
            process.send(wire::OUTPUT, payload, Sent::Output { from, to });
        }
        true
    }

    /// `None` if the answer makes no sense.
    fn answer(&mut self, kind: u8, body: Vec<u8>) -> Option<()> {
        let process = self.process.as_mut()?;
        let what = process.sent.pop_front()?;
        process.since = Instant::now();
        let body = Bytes::from(body);
        match what {
            Sent::Ready => {
                (kind == wire::READY).then_some(())?;
                self.restore_failed = false;
                let confined = if body.first() == Some(&1) { 1 } else { 2 };
                self.shared.confined.store(confined, Ordering::Release);
                if !self.ck.data.is_empty() && body.get(1) != Some(&1) {
                    // The checkpoint does not restore; carry on without it.
                    self.ck.data = Bytes::new();
                }
                // The terminal says which screen it restored, if any.
                self.alternate = body.get(2) == Some(&1);
                if self.ck.seq >= self.handled {
                    let state = self.on_screen(self.state);
                    if self.publish(state) {
                        self.store.set_handled(self.handled, state);
                    }
                }
            }
            Sent::Output { to, .. } => {
                self.shared.applied.store(to, Ordering::Release);
                let fresh = to > self.handled;
                self.done(kind, &body, to, fresh)?;
                if fresh {
                    self.handled = to;
                }
                // The range that once failed has now been parsed.
                if self.failed.is_some_and(|(_, end)| to >= end) {
                    self.failed = None;
                }
                if to.saturating_sub(self.ck.seq) >= self.spec.checkpoint_every {
                    self.checkpoint_due(to);
                }
            }
            Sent::Resize { seq } => {
                let resize = self
                    .resizes
                    .iter_mut()
                    .find(|r| r.seq == seq && r.sent && !r.delivered);
                let fresh = seq >= self.handled && resize.is_some();
                if let Some(r) = resize {
                    r.delivered = true;
                }
                self.done(kind, &body, seq, fresh)?;
                if self.resizes.len() >= RESIZES {
                    self.checkpoint_due(self.pos);
                }
            }
            Sent::Snapshot {
                history,
                seq,
                size,
                reply,
            } => {
                (kind == wire::DATA).then_some(())?;
                match *body.first()? {
                    wire::DATA_OK => {
                        let _ = reply.send(Snapshot::State {
                            seq,
                            data: body.slice(1..),
                            resizes: Vec::new(),
                            size,
                        });
                    }
                    // An older exact state beats a newer approximate one.
                    wire::DATA_UNAVAILABLE => match self.checkpoint_state(history) {
                        Some(state) => drop(reply.send(state)),
                        None => self.send_text(0, reply),
                    },
                    _ => self.send_text(0, reply),
                }
            }
            Sent::Checkpoint {
                seq,
                size,
                covered,
                full,
                reply,
            } => {
                (kind == wire::DATA).then_some(())?;
                match *body.first()? {
                    wire::DATA_OK => {
                        self.save(Checkpoint {
                            seq,
                            size,
                            data: body.slice(1..),
                        });
                        self.resizes.drain(..covered.min(self.resizes.len()));
                        if let Some(reply) = reply {
                            let _ = reply.send(Some(seq));
                        }
                    }
                    wire::DATA_TOO_LARGE if full => self.send_checkpoint(false, reply),
                    _ => {
                        self.retry_checkpoint_at = seq + self.spec.checkpoint_every / 4;
                        if let Some(reply) = reply {
                            let _ = reply.send(None);
                        }
                    }
                }
            }
            Sent::Limit => (kind == wire::DONE).then_some(())?,
            Sent::Text {
                seq, size, reply, ..
            } => {
                (kind == wire::DATA && body.first() == Some(&wire::DATA_OK)).then_some(())?;
                let _ = reply.send(Snapshot::Text {
                    size,
                    seq,
                    data: body.slice(1..),
                });
            }
        }
        Some(())
    }

    fn done(&mut self, kind: u8, body: &[u8], seq: u64, fresh: bool) -> Option<()> {
        (kind == wire::DONE).then_some(())?;
        let mut f = Fields(body);
        let replies = f.bytes()?;
        let count = f.u32()?;
        if fresh && !replies.is_empty() {
            self.emit(Output::Reply {
                seq,
                bytes: replies.to_vec(),
            });
        }
        let mut state = self.state;
        for _ in 0..count {
            match wire::event(&mut f)? {
                // A replayed screen is followed too: it may be all there is.
                Event::AlternateScreen(on) => self.alternate = on,
                _ if !fresh => {}
                Event::Command(marks) => state.mark(marks),
                event => self.emit(Output::Event { seq, event }),
            }
        }
        if seq >= self.handled {
            state = self.on_screen(state);
        }
        // Events come first: a title is judged by the state before them.
        let changed = self.publish(state);
        if changed || fresh && (!replies.is_empty() || count > 0) {
            self.store.set_handled(seq.max(self.handled), state);
        }
        Some(())
    }

    fn save(&mut self, checkpoint: Checkpoint) {
        // A few milliseconds at worst: the directory is in memory.
        if self
            .store
            .save(&checkpoint, self.handled, self.state)
            .is_err()
        {
            self.emit(Output::Notice(Notice::CheckpointFailed));
        }
        self.ck = checkpoint;
    }

    /// Ask for a checkpoint unless one is on the way or has just failed.
    fn checkpoint_due(&mut self, at: u64) {
        let waiting = self
            .process
            .as_ref()
            .is_some_and(|p| p.sent.iter().any(|s| matches!(s, Sent::Checkpoint { .. })));
        if !waiting && at >= self.retry_checkpoint_at {
            self.send_checkpoint(true, None);
        }
    }

    fn send_text(&mut self, history: u64, reply: oneshot::Sender<Snapshot>) {
        let size = self.sent_size();
        if let Some(process) = &mut self.process {
            let what = Sent::Text {
                history,
                seq: self.pos,
                size,
                reply,
            };
            process.send(wire::TEXT, history.to_le_bytes().to_vec().into(), what);
        }
    }

    /// The last checkpoint, if the output since it is still in the ring.
    fn checkpoint_state(&self, history: u64) -> Option<Snapshot> {
        let next = self.shared.inbox().next;
        if self.ck.data.is_empty() || next.saturating_sub(self.ck.seq) > self.spec.ring_bytes {
            return None;
        }
        let data = foo_vt::trim_snapshot(&self.ck.data, history as usize)?;
        (data.len() <= self.spec.max_snapshot).then(|| Snapshot::State {
            seq: self.ck.seq,
            data: data.into(),
            size: self.ck.size,
            resizes: self.resizes.iter().map(|r| (r.seq, r.size)).collect(),
        })
    }

    /// `state` on the screen the terminal shows.
    fn on_screen(&self, state: State) -> State {
        State {
            alternate: self.alternate,
            ..state
        }
    }

    /// Take `state` as the pane's, and tell the server if it changed.
    fn publish(&mut self, state: State) -> bool {
        let changed = state != self.state;
        if changed {
            self.state = state;
            self.emit(Output::State(state));
        }
        changed
    }

    /// Forget the terminal; carry on with a new one from `seq`.
    fn fresh(&mut self, seq: u64) {
        self.handled = self.handled.max(seq);
        self.resizes.clear();
        self.save(Checkpoint {
            seq,
            size: self.size,
            data: Bytes::new(),
        });
    }

    /// Restart reading from `seq`, forgetting what is queued.
    fn rewind(&mut self, seq: u64) {
        self.pos = seq;
        for r in &mut self.resizes {
            r.sent = false;
        }
        self.shared.applied.store(seq, Ordering::Release);
        let mut inbox = self.shared.inbox();
        let replay = inbox.next > seq;
        inbox.queue.clear();
        inbox.bytes = 0;
        inbox.next = seq;
        inbox.missed = false;
        inbox.asked = replay;
        drop(inbox);
        if replay {
            self.emit(Output::NeedOutput { from: seq });
        }
    }

    async fn fail(&mut self) {
        let mut sent = self.stop().await;
        let culprit = sent.pop_front();
        // Requests that only waited behind the culprit are asked again.
        for other in sent {
            self.requeue(other);
        }
        let range = match &culprit {
            Some(Sent::Output { from, to }) => Some((*from, *to)),
            Some(Sent::Resize { seq }) => Some((*seq, *seq + 1)),
            _ => None,
        };
        let twice =
            range.filter(|&(from, to)| self.failed.is_some_and(|(a, b)| from < b && a < to));
        self.failed = range.or(self.failed);

        let now = Instant::now();
        self.restarts.push_back(now);
        while self
            .restarts
            .front()
            .is_some_and(|&t| now - t > self.spec.restart_window)
        {
            self.restarts.pop_front();
        }

        let culprit_was_ready = matches!(culprit, Some(Sent::Ready));
        match culprit {
            Some(Sent::Snapshot {
                history,
                seq,
                reply,
                ..
            }) => match self.checkpoint_state(history) {
                Some(state) => drop(reply.send(state)),
                None => self.asks.push((seq, Ask::Snapshot(history, reply))),
            },
            Some(Sent::Checkpoint { seq, reply, .. }) => {
                self.retry_checkpoint_at = seq + self.spec.checkpoint_every;
                if let Some(reply) = reply {
                    let _ = reply.send(None);
                }
            }
            // The same request again fails the same way: answer nothing.
            // History is what made it fail: the screen alone, once.
            Some(Sent::Text {
                history,
                seq,
                reply,
                ..
            }) if history > 0 => self.asks.push((seq, Ask::Text(0, reply))),
            Some(Sent::Text {
                seq, size, reply, ..
            }) => drop(reply.send(Snapshot::Text {
                size,
                seq,
                data: Bytes::new(),
            })),
            _ => {}
        }

        // A checkpoint that kills the process twice is given up.
        if culprit_was_ready {
            if self.restore_failed {
                self.ck.data = Bytes::new();
            }
            self.restore_failed = true;
        }

        if self.restarts.len() > self.spec.max_restarts {
            self.disable();
        } else if let Some((from, to)) = twice {
            self.emit(Output::Notice(Notice::Skipped { from, to }));
            // A failed resize skips no output.
            let resume = match self.resizes.iter().any(|r| r.seq == from && to == from + 1) {
                true => from,
                false => to,
            };
            self.fresh(resume);
            self.failed = None;
            self.rewind(resume);
        } else {
            self.emit(Output::Notice(Notice::Restarted));
            self.rewind(self.ck.seq);
        }
    }

    fn requeue(&mut self, sent: Sent) {
        match sent {
            Sent::Snapshot {
                history,
                seq,
                reply,
                ..
            } => self.asks.push((seq, Ask::Snapshot(history, reply))),
            Sent::Text {
                history,
                seq,
                reply,
                ..
            } => self.asks.push((seq, Ask::Text(history, reply))),
            Sent::Checkpoint {
                seq,
                reply: Some(reply),
                ..
            } => self.asks.push((seq, Ask::Checkpoint(reply))),
            _ => {}
        }
    }

    fn disable(&mut self) {
        self.emit(Output::Notice(Notice::Disabled));
        self.disabled_until = Some(Instant::now() + self.spec.restart_window);
    }

    /// No process: take output and drop it. Output after the window brings a
    /// new screen.
    fn pump_disabled(&mut self, until: Instant) {
        let mut inbox = self.shared.inbox();
        let arrived = !inbox.queue.is_empty() || inbox.missed;
        if Instant::now() >= until && arrived {
            // Start with what just arrived.
            let from = match inbox.queue.front() {
                Some(&Item::Bytes(at, _)) => at,
                _ => inbox.next,
            };
            drop(inbox);
            self.disabled_until = None;
            self.restarts.clear();
            self.failed = None;
            self.fresh(from);
            self.rewind(from);
            self.pump();
            return;
        }
        inbox.queue.clear();
        inbox.bytes = 0;
        inbox.missed = false;
        let next = inbox.next;
        drop(inbox);
        self.pos = next;
        self.shared.applied.store(next, Ordering::Release);
        for (_, ask) in std::mem::take(&mut self.asks) {
            match ask {
                Ask::Snapshot(history, reply) => {
                    let state = self.checkpoint_state(history).unwrap_or(Snapshot::Text {
                        size: self.size,
                        seq: next,
                        data: Bytes::new(),
                    });
                    let _ = reply.send(state);
                }
                Ask::Checkpoint(reply) => drop(reply.send(None)),
                Ask::Text(_, reply) => drop(reply.send(Snapshot::Text {
                    size: self.size,
                    seq: next,
                    data: Bytes::new(),
                })),
            }
        }
    }
}
