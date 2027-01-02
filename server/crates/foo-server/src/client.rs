//! One connected client: its requests, and the frames it is owed.

use std::cell::{Cell, RefCell};
use std::collections::{BTreeMap, VecDeque};
use std::io::{self, IoSlice};
use std::rc::Rc;
use std::time::Duration;

use bytes::{Buf, Bytes, BytesMut};
use foo_hold::WinSize;
use foo_proto::{Decoder, Encoder, Frame, Kind, MIN_VERSION, VERSION as PROTOCOL, pb};
use foo_screen::Snapshot;
use foo_screen::vt::{MAX_COLUMNS, MAX_ROWS};
use pb::attached::Mode;
use pb::client_message::Body as Request;
use pb::server_message::Body as Reply;
use prost::Message;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::UnixStream;
use tokio::net::unix::OwnedWriteHalf;
use tokio::sync::Notify;
use tokio::task::spawn_local;
use tokio::time::{Instant, sleep, sleep_until};

use crate::arrange::{self, Refusal};
use crate::pane::{Pane, resized};
use crate::queue::{Item, Queue, State, WINDOW};
use crate::server::{Server, message};
use crate::text;

/// A connection that has not said Hello by now is closed.
const HELLO_DEADLINE: Duration = Duration::from_secs(10);
/// Under load, a pane's output is combined for this long...
const COMBINE: Duration = Duration::from_millis(4);
/// ...unless this much is waiting.
const COMBINE_BYTES: usize = 32 << 10;
/// A busy focused pane gets this many bytes for each one of the others'.
const BACKGROUND_SHARE: i64 = 4;
/// ...but wait no longer than this for it.
const BACKGROUND_WAIT: Duration = Duration::from_millis(500);
/// Largest output frame.
const OUTPUT_FRAME: usize = 64 << 10;
/// Output replayed without first weighing it against a snapshot.
const CHEAP_REPLAY: u64 = 16 << 10;
/// History in a snapshot when the client names none, and the most it may ask.
const HISTORY: u32 = 2_000;
const MAX_HISTORY: u32 = 100_000;
/// Replies and events waiting for a client that is not reading.
const CONTROL_ITEMS: usize = 4096;
const CONTROL_BYTES: usize = 8 << 20;
const READ_SPACE: usize = 64 << 10;

struct Attach {
    pane: Rc<Pane>,
    queue: Queue,
    read_only: bool,
    size: WinSize,
    history: usize,
    /// Tells a late snapshot that it is no longer wanted.
    generation: u64,
    /// The `Attach` still to be answered, or 0.
    request: u32,
    input_dropped: bool,
}

/// What makes a queued control message replaceable by a newer one.
pub type Key = (u32, u8);

#[derive(Default)]
struct Out {
    control: VecDeque<(Option<Key>, Bytes)>,
    control_bytes: usize,
    panes: BTreeMap<u32, Attach>,
    focused: u32,
    last_served: u32,
    /// Bytes the other panes may send while the focused one is busy.
    credit: i64,
    /// When the focused pane was last given something.
    focus_sent: Option<Instant>,
    /// Close once everything queued is written.
    closing: bool,
}

pub struct Client {
    pub id: u64,
    /// Panes call back into this. Never call into a pane while it is borrowed.
    out: RefCell<Out>,
    wake: Notify,
    dead: Notify,
    /// The protocol version spoken; 0 before Hello.
    version: Cell<u32>,
    compression: Cell<bool>,
    same_commit: Cell<bool>,
    generations: Cell<u64>,
}

enum Job {
    Write {
        kind: Kind,
        channel: u32,
        chunks: Vec<Bytes>,
        /// The pane position reached once written.
        sent: Option<(u32, u64)>,
    },
    Sleep(Instant),
    Idle,
    Close,
}

fn control(chunks: Bytes) -> Job {
    Job::Write {
        kind: Kind::Control,
        channel: 0,
        chunks: vec![chunks],
        sent: None,
    }
}

impl Out {
    fn pick(&mut self) -> Job {
        if let Some((_, bytes)) = self.control.pop_front() {
            self.control_bytes -= bytes.len();
            return control(bytes);
        }
        let now = Instant::now();
        let mut wake: Option<Instant> = None;
        // While the focused pane has a backlog or is being restarted, the
        // others share what it leaves them, so that it comes first even though
        // a flood keeps dropping its own backlog. Never for longer than
        // `BACKGROUND_WAIT` without a frame of it: a client that has stopped
        // consuming it must not stall the rest.
        let waiting = self.panes.get(&self.focused).is_some_and(|a| {
            a.queue.state != State::Live
                || a.queue.output_bytes >= COMBINE_BYTES
                || matches!(
                    a.queue.items.front(),
                    Some(Item::Snapshot(_) | Item::SnapshotEnd(_))
                )
        });
        let until = self
            .focus_sent
            .map(|at| at + BACKGROUND_WAIT)
            .filter(|&until| waiting && now < until);
        if until.is_none() {
            self.credit = 0;
        }
        let held = until.filter(|_| self.credit <= 0);
        let focused = self.focused;
        let mut ready = |id: u32, attach: &Attach| {
            let queue = &attach.queue;
            if matches!(queue.state, State::Pending { .. }) {
                return false;
            }
            match queue.items.front() {
                None => false,
                Some(Item::Output { .. } | Item::Snapshot(_))
                    if held.is_some() && id != focused =>
                {
                    wake = wake.into_iter().chain(held).min();
                    false
                }
                Some(Item::Output { .. }) => {
                    if queue.output_bytes < COMBINE_BYTES
                        && let Some(at) = queue.last_flush.map(|t| t + COMBINE)
                        && now < at
                    {
                        wake = Some(wake.map_or(at, |w| w.min(at)));
                        return false;
                    }
                    true
                }
                Some(_) => true,
            }
        };
        // The focused pane first, then the others in turn.
        let next = self
            .panes
            .get_key_value(&self.focused)
            .into_iter()
            .chain(self.panes.range(self.last_served + 1..))
            .chain(self.panes.range(..=self.last_served))
            .find(|&(&id, attach)| ready(id, attach))
            .map(|(&id, _)| id);
        if let Some(id) = next
            && let Some(attach) = self.panes.get_mut(&id)
        {
            let queue = &mut attach.queue;
            if id != self.focused {
                self.last_served = id;
            }
            let snapshot = |data: Vec<Bytes>, sent| Job::Write {
                kind: Kind::Snapshot,
                channel: id,
                chunks: data,
                sent,
            };
            let job = match queue.items.pop_front().expect("front") {
                Item::Attached(bytes) | Item::Resized { message: bytes, .. } => control(bytes),
                Item::Snapshot(data) => snapshot(vec![data], None),
                Item::SnapshotEnd(seq) => snapshot(Vec::new(), Some((id, seq))),
                Item::Exited(bytes) => {
                    self.panes.remove(&id);
                    control(bytes)
                }
                Item::Output { mut data, mut end } => {
                    let mut chunks = Vec::new();
                    let mut len = 0;
                    loop {
                        if len + data.len() > OUTPUT_FRAME {
                            let rest = data.split_off(OUTPUT_FRAME - len);
                            let cut = end - rest.len() as u64;
                            queue.items.push_front(Item::Output { data: rest, end });
                            end = cut;
                        }
                        len += data.len();
                        chunks.push(data);
                        if len >= OUTPUT_FRAME
                            || !matches!(queue.items.front(), Some(Item::Output { .. }))
                        {
                            break;
                        }
                        let Some(Item::Output { data: next, end: e }) = queue.items.pop_front()
                        else {
                            unreachable!("checked above");
                        };
                        (data, end) = (next, e);
                    }
                    queue.output_bytes -= len;
                    queue.last_flush = Some(now);
                    Job::Write {
                        kind: Kind::Output,
                        channel: id,
                        chunks,
                        sent: Some((id, end)),
                    }
                }
            };
            if let Job::Write { kind, chunks, .. } = &job
                && *kind != Kind::Control
            {
                let bytes = chunks.iter().map(Bytes::len).sum::<usize>() as i64;
                if id == self.focused {
                    let share = self.credit + bytes / BACKGROUND_SHARE;
                    self.credit = share.min(OUTPUT_FRAME as i64);
                    self.focus_sent = Some(now);
                } else if until.is_some() {
                    self.credit = (self.credit - bytes).max(-(WINDOW as i64));
                }
            }
            return job;
        }
        match wake {
            Some(at) => Job::Sleep(at),
            None if self.closing => Job::Close,
            None => Job::Idle,
        }
    }
}

impl Client {
    fn new(id: u64) -> Self {
        Client {
            id,
            out: RefCell::default(),
            wake: Notify::new(),
            dead: Notify::new(),
            version: Cell::new(0),
            compression: Cell::new(false),
            same_commit: Cell::new(false),
            generations: Cell::new(0),
        }
    }

    pub fn greeted(&self) -> bool {
        self.version() != 0
    }

    pub fn version(&self) -> u32 {
        self.version.get()
    }

    fn close(&self) {
        self.dead.notify_one();
    }

    /// Queue a message that is not part of a pane's stream. One with a `key`
    /// replaces an unsent one with the same key.
    pub fn send(&self, message: &pb::ServerMessage, key: Option<Key>) {
        let bytes: Bytes = message.encode_to_vec().into();
        let mut out = self.out.borrow_mut();
        if key.is_some()
            && let Some(old) = out.control.iter().position(|c| c.0 == key)
            && let Some((_, old)) = out.control.remove(old)
        {
            out.control_bytes -= old.len();
        }
        out.control_bytes += bytes.len();
        out.control.push_back((key, bytes));
        if out.control.len() > CONTROL_ITEMS || out.control_bytes > CONTROL_BYTES {
            self.close();
        }
        self.wake.notify_one();
    }

    fn reply(&self, id: u32, body: Reply) {
        self.send(&message(id, body), None);
    }

    pub fn error(&self, id: u32, code: &str, text: &str) {
        self.reply(
            id,
            Reply::Error(pb::Error {
                code: code.into(),
                message: text.into(),
            }),
        );
    }

    fn done(&self, id: u32) {
        if id != 0 {
            self.reply(id, Reply::Done(pb::Done {}));
        }
    }

    /// Answer a request that has no reply of its own.
    fn arranged(&self, id: u32, result: Result<(), Refusal>) {
        match result {
            Ok(()) => self.done(id),
            Err((code, text)) => self.error(id, code, &text),
        }
    }

    // What panes tell their viewers.

    /// The holder's verdict on this client's `SendSecret`.
    pub fn secret_answered(&self, id: u32, pane: u32, written: bool) {
        if written {
            self.done(id);
        } else {
            self.error(id, "secret_ended", &format!("pane {pane}"));
        }
    }

    pub fn output(&self, pane: u32, seq: u64, data: &Bytes) {
        if let Some(attach) = self.out.borrow_mut().panes.get_mut(&pane) {
            attach.queue.push(seq, data);
            self.wake.notify_one();
        }
    }

    pub fn resized(&self, pane: u32, pos: u64, event: Bytes) {
        if let Some(attach) = self.out.borrow_mut().panes.get_mut(&pane) {
            attach.queue.resize(pos, event);
            self.wake.notify_one();
        }
    }

    /// The pane's program ended. `event` follows the pane's last output.
    pub fn exited(&self, pane: u32, event: &pb::ServerMessage) {
        let mut out = self.out.borrow_mut();
        match out.panes.get_mut(&pane) {
            Some(attach) if attach.queue.state == State::Live => {
                attach
                    .queue
                    .items
                    .push_back(Item::Exited(event.encode_to_vec().into()));
                self.wake.notify_one();
            }
            _ => {
                out.panes.remove(&pane);
                drop(out);
                self.send(event, None);
            }
        }
    }

    /// What a last snapshot of an ended pane must be like, if this client
    /// has not been given output up to `end`: history, and whether exact.
    pub fn behind(&self, pane: u32, end: u64) -> Option<(usize, bool)> {
        let out = self.out.borrow();
        let attach = out.panes.get(&pane)?;
        (attach.queue.state != State::Live || attach.queue.next < end)
            .then_some((attach.history, self.same_commit.get()))
    }

    /// The screen an ended pane left, for a client that is behind.
    pub fn last_screen(&self, pane: &Pane, snapshot: Snapshot) {
        let (mode, seq, data, size) = parts(snapshot);
        let generation = self.next_generation();
        if let Some(attach) = self.out.borrow_mut().panes.get_mut(&pane.id) {
            attach.generation = generation;
            let request = std::mem::take(&mut attach.request);
            let attached = Self::attached(pane, request, mode, seq, size, None);
            attach.queue.finish(attached, data, seq);
            self.wake.notify_one();
        }
    }

    // Attaching.

    fn attached(
        pane: &Pane,
        id: u32,
        mode: Mode,
        seq: u64,
        (cols, rows): (u16, u16),
        end_seq: Option<u64>,
    ) -> Bytes {
        message(
            id,
            Reply::Attached(pb::Attached {
                start_seq: seq,
                mode: mode.into(),
                cols: cols.into(),
                rows: rows.into(),
                pane: pane.id,
                end_seq,
            }),
        )
        .encode_to_vec()
        .into()
    }

    /// A queue that replays from `seq`, size changes included.
    fn replay(pane: &Pane, request: u32, seq: u64) -> Queue {
        let mut queue = Queue::new(seq, State::Live);
        let (size, end) = {
            let io = pane.io.borrow();
            (io.size_at(seq), io.end)
        };
        queue.items.push_back(Item::Attached(Self::attached(
            pane,
            request,
            Mode::Replay,
            seq,
            size,
            Some(end),
        )));
        for &(pos, cols, rows) in pane.io.borrow().log.iter().filter(|r| r.0 > seq) {
            queue.resize(pos, resized(pane.id, cols, rows));
        }
        queue
    }

    fn next_generation(&self) -> u64 {
        self.generations.set(self.generations.get() + 1);
        self.generations.get()
    }

    fn attach(self: &Rc<Self>, server: &Server, request: u32, a: pb::Attach) {
        let Some(pane) = server.pane(a.pane) else {
            return self.error(request, "no_such_pane", &format!("pane {}", a.pane));
        };
        self.detach(a.pane);
        let size = match win_size(a.cols, a.rows, a.width_px, a.height_px) {
            Some(size) => size,
            None if a.read_only => pane.io.borrow().size,
            None => return self.error(request, "bad_size", "size is out of range"),
        };
        if !a.read_only {
            pane.io.borrow_mut().active = Some(self.id);
            pane.resize(size);
        }
        // Held output goes to the others first, or this client would miss it.
        pane.release();
        let history = match a.history_lines {
            0 => HISTORY,
            n => n.min(MAX_HISTORY),
        } as usize;
        let generation = self.next_generation();
        let (replay, end, delivered) = {
            let io = pane.io.borrow();
            let replay = a.have_seq.filter(|&seq| io.replayable(seq));
            (replay, io.end, io.delivered)
        };
        let now = replay.filter(|&seq| end - seq <= CHEAP_REPLAY);
        let queue = match now {
            Some(seq) => Self::replay(&pane, request, seq),
            None => Queue::new(
                delivered,
                State::Pending {
                    from: delivered,
                    truncated: false,
                },
            ),
        };
        self.out.borrow_mut().panes.insert(
            a.pane,
            Attach {
                pane: Rc::clone(&pane),
                queue,
                read_only: a.read_only,
                size,
                history,
                generation,
                request: if now.is_some() { 0 } else { request },
                input_dropped: false,
            },
        );
        pane.viewers.borrow_mut().push(Rc::clone(self));
        match now {
            Some(seq) => pane.rewind(seq),
            None => {
                spawn_local(Rc::clone(self).snapshot(pane, generation, request, replay));
            }
        }
        self.wake.notify_one();
    }

    /// Restart a dropped pane once the client has caught up.
    fn resume(self: &Rc<Self>, pane: u32) {
        let generation = self.next_generation();
        let pane = match self.out.borrow_mut().panes.get_mut(&pane) {
            Some(attach) => {
                attach.generation = generation;
                Rc::clone(&attach.pane)
            }
            None => return,
        };
        // Outside the borrow: releasing calls back into this client.
        pane.release();
        let from = pane.io.borrow().delivered;
        if let Some(attach) = self.out.borrow_mut().panes.get_mut(&pane.id) {
            let debt = attach.queue.debt + attach.queue.unacknowledged();
            attach.queue = Queue::new(
                from,
                State::Pending {
                    from,
                    truncated: false,
                },
            );
            attach.queue.debt = debt;
        }
        spawn_local(Rc::clone(self).snapshot(pane, generation, 0, None));
    }

    async fn snapshot(
        self: Rc<Self>,
        pane: Rc<Pane>,
        generation: u64,
        request: u32,
        replay: Option<u64>,
    ) {
        let Some(history) = self.out.borrow().panes.get(&pane.id).map(|a| a.history) else {
            return;
        };
        let Some(screen) = pane.screen() else { return };
        let snapshot = if self.same_commit.get() {
            screen.snapshot(history).await
        } else {
            screen.text(history).await
        };
        drop(screen);
        let Ok(snapshot) = snapshot else { return };
        let (mode, seq, data, size) = parts(snapshot);
        pane.release();
        let replay = replay.filter(|&from| {
            let io = pane.io.borrow();
            io.replayable(from) && io.end - from < data.len() as u64
        });
        let again = {
            let mut out = self.out.borrow_mut();
            let Some(attach) = out.panes.get_mut(&pane.id) else {
                return;
            };
            if attach.generation != generation {
                return;
            }
            attach.request = 0;
            match replay {
                Some(from) => {
                    attach.queue = Self::replay(&pane, request, from);
                    Some(from)
                }
                None => {
                    let attached = Self::attached(&pane, request, mode, seq, size, None);
                    let (end, now) = {
                        let io = pane.io.borrow();
                        (io.end, io.size_at(seq))
                    };
                    let event = (now != size).then(|| resized(pane.id, now.0, now.1));
                    let again = attach.queue.snapshot(attached, data, seq, end, event);
                    if let Some(from) = again {
                        for &(pos, cols, rows) in pane.io.borrow().log.iter() {
                            if pos > from {
                                attach.queue.resize(pos, resized(pane.id, cols, rows));
                            }
                        }
                    }
                    again
                }
            }
        };
        if let Some(from) = again {
            pane.rewind(from);
        }
        self.wake.notify_one();
    }

    fn detach(&self, pane: u32) -> bool {
        let Some(attach) = self.out.borrow_mut().panes.remove(&pane) else {
            return false;
        };
        attach.pane.viewers.borrow_mut().retain(|c| c.id != self.id);
        let mut io = attach.pane.io.borrow_mut();
        if io.active == Some(self.id) {
            io.active = None;
        }
        true
    }

    /// This client is now the one using the pane: its size applies.
    fn activate(&self, pane: u32) -> Option<Rc<Pane>> {
        let (pane, size) = {
            let out = self.out.borrow();
            let attach = out.panes.get(&pane).filter(|a| !a.read_only)?;
            (Rc::clone(&attach.pane), attach.size)
        };
        pane.io.borrow_mut().active = Some(self.id);
        pane.resize(size);
        Some(pane)
    }

    fn input(&self, pane: u32, bytes: Bytes) {
        if let Some(attach) = self.out.borrow_mut().panes.get_mut(&pane) {
            // The echo must not wait.
            attach.queue.last_flush = None;
        }
        let Some(target) = self.activate(pane) else {
            return;
        };
        target.release();
        target.note_return(&bytes);
        let accepted = target.input(bytes);
        let mut out = self.out.borrow_mut();
        let Some(attach) = out.panes.get_mut(&pane) else {
            return;
        };
        let first = !accepted && !attach.input_dropped;
        attach.input_dropped = !accepted;
        drop(out);
        if first {
            self.error(
                0,
                "input_dropped",
                &format!("pane {pane} is not reading its input"),
            );
        }
    }

    /// Answer a password prompt. Success is answered by the pane, once the
    /// holder has said.
    fn secret(self: &Rc<Self>, id: u32, secret: pb::SendSecret) {
        let pane = secret.pane;
        let result = match self.activate(pane) {
            Some(target) => {
                target.release();
                // It is sent with a Return.
                target.note_return(b"\r");
                target.secret(&secret.value, self, id)
            }
            None => Err("not_attached"),
        };
        if let Err(code) = result {
            self.error(id, code, &format!("pane {pane}"));
        }
    }

    fn request(self: &Rc<Self>, server: &Rc<Server>, message: pb::ClientMessage) {
        let id = message.id;
        let Some(body) = message.body else {
            return self.error(id, "bad_request", "unknown request");
        };
        match body {
            Request::Hello(_) => self.error(id, "bad_request", "already greeted"),
            Request::List(_) => {
                self.reply(id, Reply::ListReply(server.list(self.version())));
            }
            Request::Create(create) => {
                // Now, so that a target gone by the time the shell has
                // started is not an error.
                if let Err((code, text)) = server.check_target(create.target.as_ref()) {
                    return self.error(id, code, &text);
                }
                let (server, client) = (Rc::clone(server), Rc::clone(self));
                spawn_local(async move {
                    match server.create(create).await {
                        Ok(pane) => client.reply(id, Reply::CreateReply(pb::CreateReply { pane })),
                        Err((code, text)) => client.error(id, code, &text),
                    }
                });
            }
            Request::Attach(attach) => self.attach(server, id, attach),
            Request::Detach(d) => {
                self.detach(d.pane);
                self.done(id);
            }
            Request::Resize(r) => {
                let Some(size) = win_size(r.cols, r.rows, r.width_px, r.height_px) else {
                    return self.error(id, "bad_size", "size is out of range");
                };
                if let Some(attach) = self.out.borrow_mut().panes.get_mut(&r.pane) {
                    attach.size = size;
                }
                match self.activate(r.pane) {
                    Some(_) => self.done(id),
                    None => self.error(id, "not_attached", "not attached for writing"),
                }
            }
            Request::Focus(f) => {
                self.out.borrow_mut().focused = f.pane;
                self.activate(f.pane);
                self.done(id);
            }
            Request::Kill(k) => match server.pane(k.pane) {
                Some(pane) => {
                    pane.terminate();
                    self.done(id);
                }
                None => self.error(id, "no_such_pane", &format!("pane {}", k.pane)),
            },
            Request::Ack(ack) => {
                if let Some(attach) = self.out.borrow_mut().panes.get_mut(&ack.pane) {
                    attach.queue.ack(ack.seq);
                }
                self.wake.notify_one();
                self.done(id);
            }
            Request::SendSecret(secret) => self.secret(id, secret),
            Request::Place(place) => self.arranged(id, server.place(&place)),
            Request::SetWeights(weights) => self.arranged(id, server.set_weights(&weights)),
            Request::Swap(swap) => self.arranged(id, server.swap(&swap)),
            Request::Rename(rename) => self.arranged(id, server.rename(&rename)),
            Request::MoveSession(to) => self.arranged(id, server.move_session(&to)),
            Request::Close(close) => match server.close(close.pane) {
                Ok(reply) => self.reply(id, Reply::CloseReply(reply)),
                Err((code, text)) => self.error(id, code, &text),
            },
            Request::EndSession(end) => match server.end_session(&end) {
                Ok(reply) => self.reply(id, Reply::EndSessionReply(reply)),
                Err((code, text)) => self.error(id, code, &text),
            },
            Request::Report(report) => self.arranged(id, server.report(report)),
            // The Mac applies what it allows; nothing here waits for it.
            Request::PolicyReply(_) => {}
        }
    }

    /// False to close the connection.
    fn frame(self: &Rc<Self>, server: &Rc<Server>, frame: Frame) -> bool {
        let greeted = self.greeted();
        match frame.kind {
            Kind::Input if greeted => self.input(frame.channel, frame.payload),
            Kind::Control => {
                let Ok(message) = pb::ClientMessage::decode(frame.payload) else {
                    return false;
                };
                if greeted {
                    self.request(server, message);
                } else {
                    let Some(Request::Hello(hello)) = message.body else {
                        return false;
                    };
                    return self.hello(server, message.id, hello);
                }
            }
            _ => return false,
        }
        true
    }

    fn hello(&self, server: &Server, id: u32, hello: pb::Hello) -> bool {
        // The highest version both speak, or 0.
        let highest = hello.max_version.min(PROTOCOL);
        let common = highest >= hello.min_version.max(MIN_VERSION);
        let version = if common { highest } else { 0 };
        self.compression.set(hello.compression);
        self.same_commit
            .set(hello.ghostty_commit == crate::GHOSTTY_COMMIT);
        let (instance, home) = if version >= arrange::SINCE {
            // As shells inherit it, and cut as their folders are.
            let home = std::env::var("HOME").unwrap_or_default();
            (
                server.instance().to_owned(),
                text::clean(&home, text::MAX_PATH),
            )
        } else {
            Default::default()
        };
        self.reply(
            id,
            Reply::HelloReply(pb::HelloReply {
                version,
                server_version: crate::VERSION.into(),
                ghostty_commit: crate::GHOSTTY_COMMIT.into(),
                instance,
                home,
            }),
        );
        self.version.set(version);
        common
    }

    async fn write(self: Rc<Self>, mut write: OwnedWriteHalf) -> io::Result<()> {
        let mut encoder = None;
        let mut header = BytesMut::new();
        loop {
            let caught_up: Vec<u32> = self
                .out
                .borrow()
                .panes
                .iter()
                .filter(|p| p.1.queue.caught_up())
                .map(|p| *p.0)
                .collect();
            for pane in caught_up {
                self.resume(pane);
            }
            let job = self.out.borrow_mut().pick();
            match job {
                Job::Write {
                    kind,
                    channel,
                    chunks,
                    sent,
                } => {
                    // Made after Hello, which says whether to compress.
                    let encoder = match &mut encoder {
                        Some(encoder) => encoder,
                        none if self.greeted() => none.insert(Encoder::new(self.compression.get())),
                        _ => &mut Encoder::new(false),
                    };
                    header.clear();
                    let compressed = encoder
                        .encode_header(kind, channel, &chunks, &mut header)
                        .map_err(io::Error::other)?;
                    match compressed {
                        Some(body) => write_all(&mut write, &header, &[body]).await?,
                        None => write_all(&mut write, &header, &chunks).await?,
                    }
                    if let Some((pane, seq)) = sent
                        && let Some(attach) = self.out.borrow_mut().panes.get_mut(&pane)
                    {
                        attach.queue.sent = attach.queue.sent.max(seq);
                    }
                }
                Job::Sleep(until) => {
                    tokio::select! {
                        () = self.wake.notified() => {}
                        () = sleep_until(until) => {}
                    }
                }
                Job::Idle => self.wake.notified().await,
                Job::Close => return write.shutdown().await,
            }
        }
    }
}

/// Write the header and the chunks after it without joining them.
async fn write_all(write: &mut OwnedWriteHalf, header: &[u8], chunks: &[Bytes]) -> io::Result<()> {
    let mut header = header;
    let mut at = 0;
    let mut skip = 0;
    while header.has_remaining() || at < chunks.len() {
        let mut slices = [IoSlice::new(&[]); 32];
        slices[0] = IoSlice::new(header);
        let mut n = 1;
        for (i, chunk) in chunks[at..].iter().take(slices.len() - 1).enumerate() {
            slices[n] = IoSlice::new(&chunk[if i == 0 { skip } else { 0 }..]);
            n += 1;
        }
        let mut written = write.write_vectored(&slices[..n]).await?;
        if written == 0 {
            return Err(io::ErrorKind::WriteZero.into());
        }
        let of_header = written.min(header.len());
        header = &header[of_header..];
        written -= of_header;
        while at < chunks.len() && written >= chunks[at].len() - skip {
            written -= chunks[at].len() - skip;
            (at, skip) = (at + 1, 0);
        }
        skip += written;
    }
    Ok(())
}

fn parts(snapshot: Snapshot) -> (Mode, u64, Bytes, (u16, u16)) {
    match snapshot {
        Snapshot::State {
            seq, data, size, ..
        } => (Mode::Snapshot, seq, data, (size.cols, size.rows)),
        Snapshot::Text { seq, data, size } => (Mode::ScreenText, seq, data, (size.cols, size.rows)),
    }
}

fn win_size(cols: u32, rows: u32, width_px: u32, height_px: u32) -> Option<WinSize> {
    let within = |v: u32, max: u16| u16::try_from(v).ok().filter(|v| (1..=max).contains(v));
    let pixels = |v: u32| u16::try_from(v).unwrap_or(u16::MAX);
    Some(WinSize {
        cols: within(cols, MAX_COLUMNS)?,
        rows: within(rows, MAX_ROWS)?,
        width_px: pixels(width_px),
        height_px: pixels(height_px),
    })
}

/// Serve one connection until it ends. It counts as a client from this call
/// on, not from the future's first poll, so a burst cannot pass the limit.
pub fn serve(server: Rc<Server>, id: u64, stream: UnixStream) -> impl Future<Output = ()> {
    let client = Rc::new(Client::new(id));
    server.add_client(Rc::clone(&client));
    converse(server, client, stream)
}

async fn converse(server: Rc<Server>, client: Rc<Client>, stream: UnixStream) {
    let id = client.id;
    let (mut read, write) = stream.into_split();
    let mut writer = spawn_local(Rc::clone(&client).write(write));
    let mut decoder = Decoder::new();
    let mut finish = false;
    // Dropped after Hello, so that an idle client has no timer.
    let mut hello = Some(Box::pin(sleep(HELLO_DEADLINE)));
    'connection: loop {
        decoder.read_buf().reserve(READ_SPACE);
        tokio::select! {
            n = read.read_buf(decoder.read_buf()) => {
                if !matches!(n, Ok(1..)) {
                    break;
                }
            }
            () = client.dead.notified() => break,
            () = async { match &mut hello {
                Some(deadline) => deadline.await,
                None => std::future::pending().await,
            } } => break,
            _ = &mut writer => break,
        }
        loop {
            match decoder.next() {
                Ok(Some(frame)) => {
                    let greeted = client.greeted();
                    if !client.frame(&server, frame) {
                        // A version mismatch is answered before closing.
                        finish = !greeted;
                        break 'connection;
                    }
                }
                Ok(None) => break,
                Err(_) => break 'connection,
            }
        }
        if client.greeted() {
            hello = None;
        }
    }
    let panes: Vec<u32> = client.out.borrow().panes.keys().copied().collect();
    for pane in panes {
        client.detach(pane);
    }
    server.remove_client(id);
    if finish {
        client.out.borrow_mut().closing = true;
        client.wake.notify_one();
        let _ = tokio::time::timeout(Duration::from_secs(1), &mut writer).await;
    }
    writer.abort();
}
