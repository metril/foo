//! One pane: its holder connection, its screen process and who is watching.

use std::cell::{Cell, RefCell};
use std::collections::VecDeque;
use std::io;
use std::rc::{Rc, Weak};
use std::time::Duration;

use bytes::{Buf, Bytes, BytesMut};
use foo_hold::proto::{self, Reply, Status};
use foo_hold::{Hello, WinSize};
use foo_proto::pb;
use foo_screen::vt::Event;
use foo_screen::{Notice, Output, Screen, Snapshot, State};
use prost::Message;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::UnixStream;
use tokio::net::unix::{OwnedReadHalf, OwnedWriteHalf};
use tokio::sync::{Notify, mpsc};
use tokio::task::{JoinHandle, spawn_local};
use tokio::time::{Instant, sleep_until, timeout};

use crate::client::Client;
use crate::queue::WINDOW;
use crate::server::{Server, event};
use crate::status::Fact;
use crate::text;
use crate::watch::{SETTLE, Watch};

/// A shell sent a Return less than this ago may not have started the command.
const JUST_ENTERED: Duration = Duration::from_secs(1);
/// Input queued for a program that is not reading it.
const INPUT_LIMIT: usize = 4 << 20;
/// Resizes remembered for replays.
const RESIZE_LOG: usize = 64;
/// After a size change, output is held until it pauses this long...
const HOLD_QUIET: Duration = Duration::from_millis(5);
/// ...or for this long altogether, or this much of it.
const HOLD_MAX: Duration = Duration::from_millis(50);
const HOLD_BYTES: usize = 256 << 10;
/// Longest text sent to the client with a clipboard request.
const CLIPBOARD_LIMIT: usize = 512 << 10;
const READ_SPACE: usize = 64 << 10;
/// Output read in one turn.
const YIELD_AFTER: usize = 128 << 10;

pub struct Pane {
    pub id: u32,
    pub(crate) server: Rc<Server>,
    /// The program in the pane, as the holder knows it.
    pub program_pid: u32,
    pub info: RefCell<pb::PaneInfo>,
    screen: RefCell<Option<Rc<Screen>>>,
    pub io: RefCell<Io>,
    /// Apart from `io`, which is never borrowed across a call into a client.
    pub viewers: RefCell<Vec<Rc<Client>>>,
    write_wake: Notify,
    read_wake: Notify,
    /// Kinds of screen notice already logged.
    logged: Cell<u8>,
    pub(crate) watch: Watch,
    /// A title was set while a command was open, by a write whose state has
    /// yet to arrive.
    titled: Cell<bool>,
    /// When a client last sent a Return.
    entered: Cell<Option<Instant>>,
}

impl Hold {
    fn new(now: Instant) -> Self {
        Hold {
            end: now + HOLD_MAX,
            quiet: None,
            data: Vec::new(),
            bytes: 0,
        }
    }

    /// Keep output that arrived `now`. True once too much is held.
    fn add(&mut self, now: Instant, seq: u64, data: Bytes) -> bool {
        self.bytes += data.len();
        self.data.push((seq, data));
        self.quiet = Some(now + HOLD_QUIET);
        self.bytes >= HOLD_BYTES
    }

    /// When to send what is held if nothing more arrives.
    fn due(&self) -> Instant {
        self.quiet.map_or(self.end, |q| q.min(self.end))
    }
}

struct Hold {
    end: Instant,
    /// Set by the first output.
    quiet: Option<Instant>,
    data: Vec<(u64, Bytes)>,
    bytes: usize,
}

pub struct Io {
    /// Position of the next byte to take from the holder; `MAX` before the
    /// first `Read`. What is on the way may answer an earlier `Read`, so only
    /// positions say what to take: output that has this byte, or a `Gone` past
    /// it.
    read_pos: u64,
    /// Position after the newest output known of.
    pub end: u64,
    /// Position after the newest output handed to the clients.
    pub delivered: u64,
    /// Encoded holder messages, sent before any input.
    control: Vec<u8>,
    input: VecDeque<Bytes>,
    input_bytes: usize,
    /// Input the holder has not taken yet.
    window_used: usize,
    /// The client that last used the pane.
    pub active: Option<u64>,
    pub size: WinSize,
    /// Size changes, with the position each applies from.
    pub log: VecDeque<(u64, u16, u16)>,
    /// The log is complete from here, where the size was `floor_size`.
    floor: u64,
    floor_size: (u16, u16),
    last_resize: u64,
    hold: Option<Hold>,
    ended: bool,
    /// Who sent each secret the holder has yet to answer, and the request's id.
    secrets: VecDeque<(Weak<Client>, u32)>,
}

impl Io {
    /// Whether output from `seq` can be replayed to a client.
    pub fn replayable(&self, seq: u64) -> bool {
        seq <= self.end && self.end - seq <= WINDOW && seq >= self.floor
    }

    pub fn size_at(&self, seq: u64) -> (u16, u16) {
        self.log
            .iter()
            .rev()
            .find(|r| r.0 <= seq)
            .map_or(self.floor_size, |r| (r.1, r.2))
    }
}

pub fn resized(pane: u32, cols: u16, rows: u16) -> Bytes {
    let size = pb::Size {
        cols: cols.into(),
        rows: rows.into(),
    };
    event(pane, pb::event::Kind::Resized(size))
        .encode_to_vec()
        .into()
}

/// Connect to a holder and become its server.
pub async fn connect(socket: &std::path::Path) -> io::Result<(UnixStream, Hello)> {
    let mut stream = UnixStream::connect(socket).await?;
    if stream.peer_cred()?.uid() != rustix::process::getuid().as_raw() {
        return Err(io::ErrorKind::PermissionDenied.into());
    }
    let mut hello = Vec::new();
    proto::encode_hello(&mut hello, proto::MIN_VERSION, proto::VERSION);
    let exchange = async {
        stream.write_all(&hello).await?;
        let mut len = [0; 4];
        stream.read_exact(&mut len).await?;
        let len = u32::from_le_bytes(len) as usize;
        if len == 0 || len > proto::MAX_MESSAGE {
            return Err(io::Error::from(io::ErrorKind::InvalidData));
        }
        let mut body = vec![0; len];
        stream.read_exact(&mut body).await?;
        match proto::decode_reply(&body) {
            Some(Reply::Hello(hello)) => Ok(hello),
            _ => Err(io::ErrorKind::InvalidData.into()),
        }
    };
    let hello = timeout(Duration::from_secs(5), exchange)
        .await
        .map_err(|_| io::Error::from(io::ErrorKind::TimedOut))??;
    Ok((stream, hello))
}

/// What a new pane starts from.
pub struct Start {
    pub stream: UnixStream,
    pub hello: Hello,
    pub info: pb::PaneInfo,
    pub size: WinSize,
    /// Position of the last size change, from before a restart.
    pub last_resize: u64,
    pub adopted: bool,
}

fn screen_size(size: WinSize) -> foo_screen::Size {
    let cell = |px: u16, cells: u16, default| match u32::from(px) / u32::from(cells.max(1)) {
        0 => default,
        n => n,
    };
    foo_screen::Size {
        cols: size.cols,
        rows: size.rows,
        cell_width: cell(size.width_px, size.cols, 8),
        cell_height: cell(size.height_px, size.rows, 16),
    }
}

impl Pane {
    pub fn start(server: &Rc<Server>, start: Start) -> Rc<Self> {
        let id = start.info.pane;
        let size = start.size;
        let mut spec = foo_screen::Spec::new(
            server.config.screen.clone(),
            server.pane_dir(id).join("screen.snap"),
            screen_size(size),
        );
        spec.start_seq = start.hello.first_seq;
        spec.limits.scrollback_lines = server.config.scrollback_lines;
        spec.limits.scrollback_bytes = server.history_share(1);
        let (screen, outputs) = foo_screen::spawn(spec);
        // Resizes since the checkpoint are lost with the old server.
        if start.adopted {
            screen.resize(screen_size(size));
        }
        let end = start.hello.next_seq;
        let pane = Rc::new(Pane {
            id,
            server: Rc::clone(server),
            program_pid: start.hello.pid,
            info: RefCell::new(start.info),
            screen: RefCell::new(Some(Rc::new(screen))),
            io: RefCell::new(Io {
                read_pos: u64::MAX,
                end,
                delivered: end,
                control: Vec::new(),
                input: VecDeque::new(),
                input_bytes: 0,
                window_used: 0,
                active: None,
                size,
                log: VecDeque::new(),
                floor: start.last_resize,
                floor_size: (size.cols, size.rows),
                last_resize: start.last_resize,
                hold: None,
                ended: false,
                secrets: VecDeque::new(),
            }),
            viewers: RefCell::default(),
            write_wake: Notify::new(),
            read_wake: Notify::new(),
            logged: Cell::new(0),
            watch: Watch::default(),
            titled: Cell::new(false),
            entered: Cell::new(None),
        });
        let (read, write) = start.stream.into_split();
        let screen_task = spawn_local(Rc::clone(&pane).follow_screen(outputs));
        spawn_local(Rc::clone(&pane).write_holder(write));
        spawn_local(Rc::clone(&pane).read_holder(read, screen_task));
        pane.save();
        pane
    }

    pub fn screen(&self) -> Option<Rc<Screen>> {
        self.screen.borrow().clone()
    }

    /// Whether the screen process is confined; `None` before it has started.
    pub fn sandboxed(&self) -> Option<bool> {
        self.screen.borrow().as_ref()?.sandboxed()
    }

    pub fn set_history_budget(&self, bytes: usize) {
        if let Some(screen) = &*self.screen.borrow() {
            screen.set_scrollback_bytes(bytes);
        }
    }

    /// Record what a later server needs to adopt this pane.
    pub fn save(&self) {
        let io = self.io.borrow();
        if io.ended {
            return;
        }
        let mut data = io.last_resize.to_le_bytes().to_vec();
        data.extend(self.info.borrow().encode_to_vec());
        let dir = self.server.pane_dir(self.id);
        let new = dir.join("meta.new");
        if let Err(e) = crate::server::write_private(&new, &data)
            .and_then(|()| std::fs::rename(&new, dir.join("meta")))
        {
            eprintln!("pane {}: cannot save: {e}", self.id);
        }
    }

    // Input and size.

    /// Queue input for the program. False if it is too far behind.
    /// Take note of a Return among what a client sent to be typed.
    pub fn note_return(&self, bytes: &[u8]) {
        if bytes.iter().any(|b| b"\r\n".contains(b)) {
            self.entered.set(Some(Instant::now()));
        }
    }

    pub fn just_entered(&self) -> bool {
        self.entered
            .get()
            .is_some_and(|at| at.elapsed() < JUST_ENTERED)
    }

    pub fn input(&self, bytes: Bytes) -> bool {
        let mut io = self.io.borrow_mut();
        if io.input_bytes + bytes.len() > INPUT_LIMIT {
            return false;
        }
        if !bytes.is_empty() {
            io.input_bytes += bytes.len();
            io.input.push_back(bytes);
            self.write_wake.notify_one();
        }
        true
    }

    /// Pass the answer to a password prompt to the holder, which answers
    /// later. `Err` is an error code. The value is never queued behind input.
    pub fn secret(
        &self,
        value: &[u8],
        from: &Rc<Client>,
        request: u32,
    ) -> Result<(), &'static str> {
        let valid = std::str::from_utf8(value).is_ok_and(|v| {
            (1..=proto::MAX_SECRET).contains(&v.len()) && !v.contains(char::is_control)
        });
        if !valid {
            return Err("secret_invalid");
        }
        let info = self.info.borrow();
        // An older holder would close the connection on it.
        if !info.can_check_secret {
            return Err("secret_unsupported");
        }
        let mut io = self.io.borrow_mut();
        // The holder gets control messages first, so it cannot see this input.
        if !info.asks_secret || !io.input.is_empty() {
            return Err("secret_ended");
        }
        proto::encode_write_secret(&mut io.control, value);
        io.secrets.push_back((Rc::downgrade(from), request));
        self.write_wake.notify_one();
        Ok(())
    }

    /// Answer the oldest secret outstanding. False if there is none.
    fn secret_result(&self, written: bool) -> bool {
        let Some((client, request)) = self.io.borrow_mut().secrets.pop_front() else {
            return false;
        };
        if let Some(client) = client.upgrade() {
            client.secret_answered(request, self.id, written);
        }
        true
    }

    fn asks_secret(&self, asking: bool) {
        if self.info.borrow().asks_secret != asking {
            self.info.borrow_mut().asks_secret = asking;
            let message = event(self.id, pb::event::Kind::AsksSecret(asking));
            self.server.broadcast_since(2, message, Some((self.id, 3)));
        }
    }

    pub fn terminate(&self) {
        proto::encode_terminate(&mut self.io.borrow_mut().control);
        self.write_wake.notify_one();
    }

    /// Change the size, telling everyone watching and holding output so the
    /// program's redraw arrives whole.
    pub fn resize(&self, size: WinSize) {
        let changed_grid = {
            let mut io = self.io.borrow_mut();
            let Some(screen) = self.screen() else { return };
            if io.size == size || !screen.resize(screen_size(size)) {
                return;
            }
            let changed = (io.size.cols, io.size.rows) != (size.cols, size.rows);
            io.size = size;
            proto::encode_resize(&mut io.control, size);
            self.write_wake.notify_one();
            if changed {
                let pos = io.end;
                io.last_resize = pos;
                io.log.push_back((pos, size.cols, size.rows));
                if io.log.len() > RESIZE_LOG
                    && let Some((pos, cols, rows)) = io.log.pop_front()
                {
                    (io.floor, io.floor_size) = (pos, (cols, rows));
                }
                if io.hold.is_none() && !self.viewers.borrow().is_empty() {
                    io.hold = Some(Hold::new(Instant::now()));
                    self.read_wake.notify_one();
                }
            }
            changed.then_some(io.end)
        };
        if let Some(pos) = changed_grid {
            for client in self.viewers.borrow().iter() {
                client.resized(self.id, pos, resized(self.id, size.cols, size.rows));
            }
            let mut info = self.info.borrow_mut();
            (info.cols, info.rows) = (size.cols.into(), size.rows.into());
            drop(info);
            self.save();
        }
    }

    // Output.

    /// Have the holder send from `from` again, if it is past that.
    pub fn rewind(&self, from: u64) {
        let mut io = self.io.borrow_mut();
        if from < io.read_pos && from <= io.end {
            proto::encode_read(&mut io.control, from);
            io.read_pos = from;
            self.write_wake.notify_one();
        }
    }

    /// End any resize hold.
    pub fn release(&self) {
        let held = self.io.borrow_mut().hold.take();
        for (seq, bytes) in held.into_iter().flat_map(|h| h.data) {
            self.deliver(seq, &bytes);
        }
    }

    fn deliver(&self, seq: u64, bytes: &Bytes) {
        {
            let mut io = self.io.borrow_mut();
            io.delivered = io.delivered.max(seq + bytes.len() as u64);
        }
        for client in self.viewers.borrow().iter() {
            client.output(self.id, seq, bytes);
        }
    }

    fn output(&self, mut seq: u64, mut bytes: Bytes) {
        let mut io = self.io.borrow_mut();
        let end = seq + bytes.len() as u64;
        if seq > io.read_pos || end <= io.read_pos {
            return;
        }
        bytes.advance((io.read_pos - seq) as usize);
        seq = io.read_pos;
        io.read_pos = end;
        io.end = io.end.max(io.read_pos);
        if let Some(screen) = &*self.screen.borrow() {
            screen.write(seq, bytes.clone());
        }
        match &mut io.hold {
            Some(hold) => {
                if hold.add(Instant::now(), seq, bytes) {
                    drop(io);
                    self.release();
                }
            }
            None => {
                drop(io);
                self.deliver(seq, &bytes);
            }
        }
    }

    /// Output before `first` is gone from the holder.
    fn gone(&self, first: u64) {
        if first <= self.io.borrow().read_pos {
            return;
        }
        self.release();
        let mut io = self.io.borrow_mut();
        io.read_pos = first;
        io.end = io.end.max(first);
        if let Some(screen) = &*self.screen.borrow() {
            screen.gone(first);
        }
    }

    // Tasks.

    async fn read_holder(self: Rc<Self>, mut read: OwnedReadHalf, screen_task: JoinHandle<()>) {
        let mut screen_task = Some(screen_task);
        let mut buf = BytesMut::new();
        let mut unyielded = 0;
        'connection: loop {
            buf.reserve(READ_SPACE);
            let deadline = self.io.borrow().hold.as_ref().map(Hold::due);
            let n = tokio::select! {
                n = read.read_buf(&mut buf) => n,
                () = self.read_wake.notified() => continue,
                () = async { match deadline {
                    Some(at) => sleep_until(at).await,
                    None => std::future::pending().await,
                } } => {
                    self.release();
                    continue;
                }
            };
            let Ok(n @ 1..) = n else { break };
            unyielded += n;
            loop {
                let used = match proto::split(&buf) {
                    Ok(Some((_, used))) => used,
                    Ok(None) => break,
                    Err(()) => break 'connection,
                };
                let message = buf.split_to(used).freeze();
                match proto::decode_reply(&message[4..]) {
                    Some(Reply::Data { seq, bytes }) => {
                        self.output(seq, message.slice_ref(bytes));
                    }
                    Some(Reply::Gone { first_seq }) => self.gone(first_seq),
                    Some(Reply::Taken { bytes }) => {
                        let mut io = self.io.borrow_mut();
                        io.window_used = io.window_used.saturating_sub(bytes as usize);
                        self.write_wake.notify_one();
                    }
                    Some(Reply::Exited { status, .. }) => {
                        if let Some(task) = screen_task.take() {
                            let code = match status {
                                Status::Code(code) => code,
                                Status::Signal(signal) => 128 + signal,
                            };
                            spawn_local(Rc::clone(&self).end(code, task, true));
                        }
                    }
                    Some(Reply::Secret { asking }) => self.asks_secret(asking),
                    Some(Reply::SecretResult { written }) => {
                        self.secret_result(written);
                    }
                    Some(Reply::Pong) => {}
                    _ => break 'connection,
                }
            }
            // Writers and acknowledgements get a turn well within the window,
            // or a flood would outrun even a client that keeps up.
            if unyielded >= YIELD_AFTER {
                unyielded = 0;
                tokio::task::yield_now().await;
            }
        }
        // The holder is gone without saying how the program ended.
        if let Some(task) = screen_task.take() {
            self.end(255, task, false).await;
        }
    }

    async fn write_holder(self: Rc<Self>, mut write: OwnedWriteHalf) {
        let mut out = Vec::new();
        loop {
            out.clear();
            let done = {
                let mut io = self.io.borrow_mut();
                let io = &mut *io;
                out.append(&mut io.control);
                let room = proto::INPUT_WINDOW - io.window_used;
                if out.is_empty()
                    && room > 0
                    && let Some(front) = io.input.front_mut()
                {
                    let n = front.len().min(room).min(proto::MAX_CHUNK);
                    proto::encode_write(&mut out, &front.split_to(n));
                    io.window_used += n;
                    io.input_bytes -= n;
                    if front.is_empty() {
                        io.input.pop_front();
                    }
                }
                io.ended && out.is_empty()
            };
            if done {
                return;
            }
            if out.is_empty() {
                self.write_wake.notified().await;
            } else if write.write_all(&out).await.is_err() {
                return;
            }
        }
    }

    async fn follow_screen(self: Rc<Self>, mut outputs: mpsc::Receiver<Output>) {
        while let Some(output) = outputs.recv().await {
            self.screen_output(output);
        }
    }

    fn screen_output(self: &Rc<Self>, output: Output) {
        match output {
            Output::Reply { bytes, .. } => {
                self.input(bytes.into());
            }
            Output::NeedOutput { from } => self.rewind(from),
            Output::Event { event, .. } => self.screen_event(event),
            Output::State(state) => self.screen_state(state),
            Output::Notice(notice) => {
                // Gaps and restarts are routine under a flood. The others are
                // logged once a pane, so the log cannot grow without bound.
                let (bit, code) = match notice {
                    Notice::Skipped { .. } => (1, Some("screen_reset")),
                    Notice::Disabled => (2, Some("screen_disabled")),
                    Notice::CheckpointFailed => (4, None),
                    Notice::Gap { .. } | Notice::Restarted => return,
                };
                if self.logged.get() & bit == 0 {
                    self.logged.set(self.logged.get() | bit);
                    eprintln!("pane {}: screen: {notice:?}", self.id);
                }
                let Some(code) = code else { return };
                for client in self.viewers.borrow().iter() {
                    client.error(0, code, &format!("pane {}", self.id));
                }
            }
        }
    }

    /// Take in the command and screen, looking the program up if they moved.
    fn screen_state(self: &Rc<Self>, state: State) {
        let seen = || {
            let info = self.info.borrow();
            let s = info.status.as_ref()?;
            let command = s.command.as_ref().map(|c| (c.number, c.ended_ms.is_some()));
            Some((command, s.full_screen))
        };
        let before = seen().unwrap_or_default();
        self.fact(Fact::Screen(state, self.titled.take()));
        let after = seen().unwrap_or_default();
        if before != after {
            let started = before.0 != after.0 && self.command_open();
            self.look_later(if started { SETTLE } else { Duration::ZERO });
        }
    }

    fn screen_event(self: &Rc<Self>, happened: Event) {
        match happened {
            Event::Title(title, ran) => {
                let title = text::clean(&title, text::MAX_NAME);
                let changed = self.info.borrow().title != title;
                if changed {
                    self.info.borrow_mut().title = title.clone();
                    self.save();
                    self.server
                        .broadcast(event(self.id, pb::event::Kind::Title(title)), (self.id, 1));
                }
                self.titled.set(ran == Some(true));
                self.fact(Fact::Title(ran));
                if changed {
                    self.look_later(Duration::ZERO);
                }
            }
            Event::Pwd(report) => {
                if let Some(cwd) = text::cwd(&report)
                    && self.info.borrow().cwd != cwd
                {
                    self.info.borrow_mut().cwd = cwd.clone();
                    self.save();
                    self.server
                        .broadcast(event(self.id, pb::event::Kind::Cwd(cwd)), (self.id, 2));
                }
            }
            Event::ClipboardWrite { contents, .. } => {
                let text = contents
                    .iter()
                    .find(|(mime, _)| mime.starts_with("text/plain"))
                    .map(|(_, data)| String::from_utf8_lossy(data).into_owned());
                // Empty contents ask for the clipboard to be cleared.
                let detail = match text {
                    Some(text) if text.len() <= CLIPBOARD_LIMIT => text,
                    None if contents.is_empty() => String::new(),
                    _ => return,
                };
                self.ask("clipboard_write", detail);
            }
            Event::Notification { title, body } => {
                let title = text::clean(&title, text::MAX_NAME);
                let body = text::clean(&body, text::MAX_PATH);
                let said = format!("{title}: {body}");
                self.fact(Fact::Notification(match title.is_empty() {
                    true => body,
                    false => said.clone(),
                }));
                self.ask("notifications", said);
            }
            Event::Bell => self.fact(Fact::Bell),
            // The screen's supervisor keeps these as state.
            Event::AlternateScreen(_) | Event::Command(_) => {}
        }
    }

    /// Ask the active client only. With none, the answer is no.
    fn ask(&self, category: &str, detail: String) {
        let active = self.io.borrow().active;
        let viewers = self.viewers.borrow();
        if let Some(client) = viewers.iter().find(|c| Some(c.id) == active) {
            self.server.ask(client, self.id, category, detail);
        }
    }

    /// Show a client that is behind the screen as the program left it.
    async fn last_screen(&self, screen: &Screen, client: &Client) {
        let end = self.io.borrow().end;
        let Some((history, exact)) = client.behind(self.id, end) else {
            return;
        };
        // A screen that was outrun asks for the output again, so it may take
        // a few answers to reach the end.
        for attempt in 1.. {
            let snapshot = if exact {
                screen.snapshot(history).await
            } else {
                screen.text(history).await
            };
            let Ok(snapshot) = snapshot else { return };
            let (Snapshot::State { seq, .. } | Snapshot::Text { seq, .. }) = snapshot;
            if seq >= end || attempt == 64 {
                client.last_screen(self, snapshot);
                return;
            }
        }
    }

    /// The program has ended: tell everyone, and leave nothing behind.
    async fn end(self: Rc<Self>, status: i32, screen_task: JoinHandle<()>, acknowledge: bool) {
        self.release();
        self.info.borrow_mut().asks_secret = false;
        while self.secret_result(false) {}
        self.server.remove(self.id);
        let viewers = std::mem::take(&mut *self.viewers.borrow_mut());
        let end = self.io.borrow().end;
        let behind = viewers.iter().any(|c| c.behind(self.id, end).is_some());
        if !behind {
            self.server.exited(self.id, status, &viewers);
        }
        // Let the last output be parsed, for events it asked for.
        if let Some(screen) = self.screen() {
            let _ = screen.checkpoint().await;
            for client in &viewers {
                self.last_screen(&screen, client).await;
            }
        }
        if behind {
            self.server.exited(self.id, status, &viewers);
        }
        self.screen.borrow_mut().take();
        let _ = screen_task.await;
        self.io.borrow_mut().ended = true;
        let dir = self.server.pane_dir(self.id);
        for name in ["screen.snap", "screen.new", "meta", "meta.new"] {
            let _ = std::fs::remove_file(dir.join(name));
        }
        if acknowledge {
            proto::encode_ack_exit(&mut self.io.borrow_mut().control);
        }
        self.write_wake.notify_one();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_hold_ends_after_a_pause_at_its_cap_or_when_full() {
        let start = Instant::now();
        let after = |ms| start + Duration::from_millis(ms);
        let byte = || Bytes::from_static(b"x");
        let mut hold = Hold::new(start);
        assert_eq!(hold.due(), after(50), "no output yet");
        assert!(!hold.add(after(1), 0, byte()));
        assert_eq!(hold.due(), after(6), "a 5 ms pause");
        // Output that never pauses runs into the cap.
        for ms in 2..60 {
            hold.add(after(ms), ms, byte());
        }
        assert_eq!(hold.due(), after(50));
        assert!(hold.add(after(60), 60, vec![0; HOLD_BYTES].into()));
    }
}
