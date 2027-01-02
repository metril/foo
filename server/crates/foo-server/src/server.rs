//! The server's state: panes, clients, and how they start and end.

use std::cell::{Cell, RefCell};
use std::collections::BTreeMap;
use std::ffi::OsString;
use std::io::{self, Write};
use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};
use std::path::{Path, PathBuf};
use std::process::ExitCode;
use std::rc::Rc;
use std::time::{SystemTime, UNIX_EPOCH};

use foo_hold::{HoldSpec, WinSize};
use foo_proto::pb;
use foo_screen::vt::{MAX_COLUMNS, MAX_ROWS};
use pb::server_message::Body as Reply;
use pb::target::To;
use prost::Message;
use rustix::fs::{FlockOperation, flock};
use tokio::net::UnixListener;
use tokio::signal::unix::{SignalKind, signal};
use tokio::task::{JoinSet, LocalSet, spawn_blocking, spawn_local};

use crate::arrange::{self, Refusal};
use crate::client::{self, Client, Key};
use crate::layout::Layout;
use crate::pane::{self, Pane, Start};
use crate::{Config, paths, shell, text};

const MAX_PANES: usize = 256;
const MAX_CLIENTS: usize = 64;
/// History memory for all panes together, shared out evenly.
const HISTORY_TOTAL: usize = 512 << 20;
const HISTORY_PANE: usize = 256 << 20;
const MAX_ARGS: usize = 1024;

pub fn message(id: u32, body: Reply) -> pb::ServerMessage {
    pb::ServerMessage {
        id,
        body: Some(body),
    }
}

pub fn event(pane: u32, kind: pb::event::Kind) -> pb::ServerMessage {
    message(
        0,
        Reply::Event(pb::Event {
            pane,
            kind: Some(kind),
        }),
    )
}

/// The host's clock, in Unix milliseconds.
pub fn now_ms() -> u64 {
    let now = SystemTime::now().duration_since(UNIX_EPOCH);
    now.map_or(0, |t| t.as_millis() as u64)
}

pub fn write_private(path: &Path, data: &[u8]) -> io::Result<()> {
    std::fs::OpenOptions::new()
        .write(true)
        .create(true)
        .truncate(true)
        .mode(0o600)
        .open(path)?
        .write_all(data)
}

pub struct Server {
    pub config: Config,
    pub(crate) panes: RefCell<BTreeMap<u32, Rc<Pane>>>,
    pub(crate) layout: RefCell<Layout>,
    clients: RefCell<BTreeMap<u64, Rc<Client>>>,
    /// The next number for a pane, tab, session or split, and the one a
    /// later server would start at.
    next_number: Cell<u32>,
    saved_number: Cell<u32>,
    instance: String,
    /// Panes being created.
    starting: Cell<usize>,
    next_request: Cell<u32>,
}

impl Server {
    pub fn instance(&self) -> &str {
        &self.instance
    }

    pub fn pane_dir(&self, id: u32) -> PathBuf {
        self.config.runtime_dir.join("panes").join(id.to_string())
    }

    pub fn pane(&self, id: u32) -> Option<Rc<Pane>> {
        self.panes.borrow().get(&id).cloned()
    }

    /// One pane's part of the history budget, with `more` panes about to join.
    pub fn history_share(&self, more: usize) -> usize {
        let panes = (self.panes.borrow().len() + more).max(1);
        (HISTORY_TOTAL / panes).clamp(1 << 20, HISTORY_PANE)
    }

    fn share_history(&self) {
        let share = self.history_share(0);
        for pane in self.panes.borrow().values() {
            pane.set_history_budget(share);
        }
    }

    fn insert(self: &Rc<Self>, start: Start) {
        let pane = Pane::start(self, start);
        self.panes.borrow_mut().insert(pane.id, pane);
        self.share_history();
    }

    pub fn remove(&self, id: u32) {
        self.panes.borrow_mut().remove(&id);
        self.share_history();
    }

    pub fn add_client(&self, client: Rc<Client>) {
        self.clients.borrow_mut().insert(client.id, client);
    }

    pub fn remove_client(&self, id: u64) {
        self.clients.borrow_mut().remove(&id);
    }

    pub fn broadcast(&self, message: pb::ServerMessage, key: Key) {
        self.broadcast_since(foo_proto::MIN_VERSION, message, Some(key));
    }

    /// Broadcast to the clients speaking `version` or newer.
    pub fn broadcast_since(&self, version: u32, message: pb::ServerMessage, key: Option<Key>) {
        for client in self
            .clients
            .borrow()
            .values()
            .filter(|c| c.version() >= version)
        {
            client.send(&message, key);
        }
    }

    pub fn exited(&self, pane: u32, status: i32, viewers: &[Rc<Client>]) {
        let message = event(pane, pb::event::Kind::Exited(status));
        for client in viewers {
            client.exited(pane, &message);
        }
        for client in self.clients.borrow().values() {
            if client.greeted() && !viewers.iter().any(|v| v.id == client.id) {
                client.send(&message, None);
            }
        }
        // After the event, which a client may still see second.
        let _ = self.arrange(|layout, _| Ok(layout.remove(pane)));
    }

    pub fn ask(&self, client: &Client, pane: u32, category: &str, detail: String) {
        let id = self.next_request.get().wrapping_add(1).max(1);
        self.next_request.set(id);
        let request = pb::PolicyRequest {
            pane,
            category: category.into(),
            detail,
        };
        let key = match category {
            "notifications" => 4,
            _ => 5,
        };
        client.send(
            &message(id, Reply::PolicyRequest(request)),
            Some((pane, key)),
        );
    }

    /// Leave in the runtime directory whether every screen is confined, for
    /// `foo server status`.
    fn record_sandbox(&self) {
        let confined = self
            .panes
            .borrow()
            .values()
            .filter_map(|p| p.sandboxed())
            .reduce(|a, b| a && b);
        let path = self.config.runtime_dir.join(paths::SANDBOX);
        let written = match confined {
            Some(true) => write_private(&path, b"on"),
            Some(false) => write_private(&path, b"off"),
            None => std::fs::remove_file(&path),
        };
        if let Err(e) = written
            && e.kind() != io::ErrorKind::NotFound
        {
            eprintln!("cannot record the sandbox: {e}");
        }
    }

    pub fn list(&self, version: u32) -> pb::ListReply {
        self.record_sandbox();
        let mut reply = pb::ListReply::default();
        if version >= arrange::SINCE {
            reply.sessions = self.layout.borrow().sessions().to_vec();
            reply.now_ms = now_ms();
        }
        pb::ListReply {
            panes: self
                .panes
                .borrow()
                .values()
                .map(|p| {
                    let mut info = p.info.borrow().clone();
                    if version < arrange::SINCE {
                        info.status = None;
                    }
                    info
                })
                .collect(),
            ..reply
        }
    }

    /// Take a number. `persist_numbers` must follow before it is shown.
    pub(crate) fn next_number(&self) -> u32 {
        let number = self.next_number.get();
        self.next_number.set(number.saturating_add(1));
        number
    }

    /// Have a later server start past the numbers taken, and `spare` more.
    pub(crate) fn persist_numbers(&self, spare: u32) -> io::Result<()> {
        let next = self.next_number.get();
        if next > self.saved_number.get() {
            self.write_number(next.saturating_add(spare))?;
        }
        Ok(())
    }

    fn write_number(&self, after: u32) -> io::Result<()> {
        let new = self.config.runtime_dir.join("next.new");
        write_private(&new, after.to_string().as_bytes())?;
        std::fs::rename(new, self.config.runtime_dir.join("next"))?;
        self.saved_number.set(after);
        Ok(())
    }

    /// Write all that a later server reads, changed or not: what was written
    /// long ago may have been cleared away while no one used it.
    fn save_for_restart(&self) {
        self.save_layout();
        let number = self.next_number.get().max(self.saved_number.get());
        if let Err(e) = arrange::save_instance(&self.config.runtime_dir, &self.instance)
            .and_then(|()| self.write_number(number))
        {
            eprintln!("cannot save what a restart reads: {e}");
        }
    }

    pub async fn create(self: &Rc<Self>, create: pb::Create) -> Result<u32, Refusal> {
        let failed = |e: &str| ("spawn_failed", e.to_owned());
        if self.panes.borrow().len() + self.starting.get() >= MAX_PANES {
            return Err(failed(&format!("there are already {MAX_PANES} panes")));
        }
        if create.argv.len() > MAX_ARGS {
            return Err(failed("too many arguments"));
        }
        let cells = |v: u32, default, max: u16| match u16::try_from(v) {
            Ok(0) => Ok(default),
            Ok(v) if v <= max => Ok(v),
            _ => Err(failed("size is out of range")),
        };
        let size = WinSize {
            cols: cells(create.cols, 80, MAX_COLUMNS)?,
            rows: cells(create.rows, 24, MAX_ROWS)?,
            width_px: 0,
            height_px: 0,
        };
        let id = self.next_number();
        if id == u32::MAX {
            return Err(failed("out of pane numbers"));
        }
        // A split may take one more, which this write then covers.
        let target = create.target.as_ref();
        let splits = matches!(target.and_then(|t| t.to.as_ref()), Some(To::Beside(_)));
        self.persist_numbers(splits.into())
            .map_err(|e| failed(&e.to_string()))?;
        let config = &self.config;
        let mut spec = HoldSpec::new(id.to_string(), &config.runtime_dir);
        spec.argv = create.argv.iter().map(OsString::from).collect();
        let cwd = match create.cwd.as_str() {
            "" => self
                .folder_of(target)
                .unwrap_or_else(|| std::env::var("HOME").unwrap_or_else(|_| "/".into())),
            cwd => cwd.into(),
        };
        spec.cwd = Some(PathBuf::from(&cwd));
        spec.size = size;
        spec.holder = config.holder.clone();
        // What draws the screen is xterm.js, whatever is installed here.
        spec.term = "xterm-256color".into();
        spec.env = vec![
            ("COLORTERM".into(), "truecolor".into()),
            // So that `foo` inside the pane talks to this server.
            ("FOO_RUNTIME_DIR".into(), config.runtime_dir.clone().into()),
        ];
        // A login shell is taught to mark its commands.
        if spec.argv.is_empty() && shell::enabled(&config.config_file) {
            let shell = std::env::var_os("SHELL").unwrap_or_else(|| "/bin/sh".into());
            spec.login_args = shell::prepare(Path::new(&shell), &config.runtime_dir, &mut spec.env);
        }
        let name = match create.name.as_str() {
            "" => create
                .argv
                .first()
                .and_then(|a| Path::new(a).file_name()?.to_str())
                .unwrap_or("shell")
                .to_owned(),
            name => name.to_owned(),
        };
        self.starting.set(self.starting.get() + 1);
        let result = async {
            let handle = spawn_blocking(move || foo_hold::spawn(&spec))
                .await
                .map_err(|e| failed(&e.to_string()))?
                .map_err(|e| failed(&text::clean(&e.to_string(), text::MAX_PATH)))?;
            pane::connect(&handle.socket)
                .await
                .map_err(|e| failed(&format!("cannot reach the holder: {e}")))
        }
        .await;
        self.starting.set(self.starting.get() - 1);
        let (stream, hello) = result?;
        // The target may have gone while the shell started: then the pane
        // gets a session of its own.
        // A name given for a new session is typed: no agent's replaces it.
        let typed = &create.name;
        let update = self.update(|layout, ids| {
            let target = create.target.as_ref();
            let name = match target.and_then(|t| t.to.as_ref()) {
                None | Some(To::NewSession(_)) => typed.clone(),
                _ => String::new(),
            };
            layout
                .add(id, name, target, ids)
                .or_else(|_| layout.add(id, typed.clone(), None, ids))
        });
        let (session, tab) = self.layout.borrow().find(id).unwrap_or((id, id));
        let info = pb::PaneInfo {
            pane: id,
            session,
            tab,
            name: text::clean(&name, text::MAX_NAME),
            title: String::new(),
            cwd: text::clean(&cwd, text::MAX_PATH),
            cols: size.cols.into(),
            rows: size.rows.into(),
            asks_secret: false,
            can_check_secret: hello.version >= 2,
            status: None,
        };
        self.insert(Start {
            stream,
            hello,
            info: info.clone(),
            size,
            last_resize: 0,
            adopted: false,
        });
        // The pane is announced before the session that holds it.
        self.broadcast(event(id, pb::event::Kind::Created(info)), (id, 0));
        if let Ok(update) = update {
            self.publish(update);
        }
        Ok(id)
    }

    /// Take over the panes an earlier server left running.
    async fn adopt(self: &Rc<Self>) {
        let listed = foo_hold::list(&self.config.runtime_dir).unwrap_or_else(|e| {
            eprintln!("cannot list panes: {e}");
            Vec::new()
        });
        let mut highest = 0;
        let mut connecting = JoinSet::new();
        for id in listed.iter().filter_map(|p| p.parse::<u32>().ok()) {
            highest = highest.max(id);
            let socket = foo_hold::socket_path(&self.config.runtime_dir, &id.to_string());
            connecting.spawn_local(async move { (id, pane::connect(&socket).await) });
        }
        let mut connected = connecting.join_all().await;
        connected.sort_by_key(|c| c.0);
        let mut adopted = Vec::new();
        for (id, result) in connected {
            let dir = self.pane_dir(id);
            let (stream, hello) = match result {
                Ok(connected) => connected,
                Err(e) if e.kind() == io::ErrorKind::ConnectionRefused => {
                    // Its holder was killed.
                    for name in ["hold.sock", "lock", "screen.snap", "screen.new", "meta"] {
                        let _ = std::fs::remove_file(dir.join(name));
                    }
                    let _ = std::fs::remove_dir(dir);
                    continue;
                }
                Err(e) => {
                    eprintln!("pane {id}: cannot adopt: {e}");
                    continue;
                }
            };
            let meta = std::fs::read(dir.join("meta")).unwrap_or_default();
            let (last_resize, info) = meta
                .split_first_chunk::<8>()
                .and_then(|(seq, rest)| {
                    Some((u64::from_le_bytes(*seq), pb::PaneInfo::decode(rest).ok()?))
                })
                .unwrap_or_default();
            let mut info = pb::PaneInfo {
                pane: id,
                // The holder says again whether it is asking.
                asks_secret: false,
                can_check_secret: hello.version >= 2,
                ..info
            };
            if info.cols == 0 || info.rows == 0 {
                (info.cols, info.rows) = (80, 24);
            }
            let size = WinSize {
                cols: info.cols.min(MAX_COLUMNS.into()) as u16,
                rows: info.rows.min(MAX_ROWS.into()) as u16,
                width_px: 0,
                height_px: 0,
            };
            adopted.push(Start {
                stream,
                hello,
                info,
                size,
                last_resize,
                adopted: true,
            });
        }
        let ids: Vec<u32> = adopted.iter().map(|s| s.info.pane).collect();
        let used = self.next_number.get().saturating_sub(1);
        // Panes out of reach keep their numbers too.
        let saved = arrange::saved(&self.config.runtime_dir);
        let layout = Layout::restore(&saved, &ids, used.max(highest));
        let past = highest.max(layout.highest()).saturating_add(1);
        self.next_number.set(self.next_number.get().max(past));
        if let Err(e) = self.persist_numbers(0) {
            eprintln!("cannot save the next number: {e}");
        }
        for mut start in adopted {
            (start.info.session, start.info.tab) = layout.find(start.info.pane).unwrap_or_default();
            let id = start.info.pane;
            self.insert(start);
            // The program in front may have changed while no server ran.
            if let Some(pane) = self.pane(id) {
                pane.look();
            }
        }
        self.layout.replace(layout);
        self.save_layout();
    }
}

struct Prepared {
    /// Held for as long as the server runs.
    locks: (std::fs::File, Option<std::fs::File>),
    listener: std::os::unix::net::UnixListener,
    instance: String,
}

fn prepare(config: &Config) -> io::Result<Prepared> {
    paths::private_dir(&config.runtime_dir)?;
    let kept = foo_hold::keep_from_cleanup(&config.runtime_dir);
    paths::private_dir(&config.runtime_dir.join("panes"))?;
    let lock = std::fs::OpenOptions::new()
        .write(true)
        .create(true)
        .truncate(false)
        .mode(0o600)
        .open(config.runtime_dir.join("server.lock"))?;
    // Connecting to a holder evicts its server, so there can be only one.
    flock(&lock, FlockOperation::NonBlockingLockExclusive)
        .map_err(|_| io::Error::other("a server is already running"))?;
    let instance = arrange::instance(&config.runtime_dir)?;
    // Shells then start without the marks.
    if let Err(e) = shell::install(&config.runtime_dir) {
        eprintln!("cannot write the shell scripts: {e}");
    }
    let socket = paths::socket(&config.runtime_dir);
    match std::fs::remove_file(&socket) {
        Err(e) if e.kind() != io::ErrorKind::NotFound => return Err(e),
        _ => {}
    }
    let listener = std::os::unix::net::UnixListener::bind(&socket)
        .map_err(|e| io::Error::other(format!("{}: {e}", socket.display())))?;
    std::fs::set_permissions(&socket, std::fs::Permissions::from_mode(0o600))?;
    listener.set_nonblocking(true)?;
    Ok(Prepared {
        locks: (lock, kept),
        listener,
        instance,
    })
}

async fn run(server: Rc<Server>, listener: UnixListener, ready: impl FnOnce()) -> io::Result<()> {
    let mut terminate = signal(SignalKind::terminate())?;
    let mut interrupt = signal(SignalKind::interrupt())?;
    server.adopt().await;
    ready();
    let mut next_client = 0;
    let me = rustix::process::getuid().as_raw();
    loop {
        tokio::select! {
            accepted = listener.accept() => {
                let stream = match accepted {
                    Ok((stream, _)) => stream,
                    Err(e) => {
                        // Out of descriptors: wait, rather than spin.
                        eprintln!("accept: {e}");
                        tokio::time::sleep(std::time::Duration::from_secs(1)).await;
                        continue;
                    }
                };
                if server.clients.borrow().len() < MAX_CLIENTS
                    && stream.peer_cred().is_ok_and(|c| c.uid() == me)
                {
                    next_client += 1;
                    spawn_local(client::serve(Rc::clone(&server), next_client, stream));
                }
            }
            _ = terminate.recv() => break,
            _ = interrupt.recv() => break,
        }
    }
    server.save_for_restart();
    // With what is still owed to the clients.
    for pane in server.panes.borrow().values() {
        pane.save();
    }
    Ok(())
}

/// Run a server until it is told to stop. `ready` hears once whether it
/// started. Programs in panes carry on after it returns.
pub fn serve(config: Config, ready: impl FnOnce(Result<(), String>)) -> ExitCode {
    let mut ready = Some(ready);
    let mut report = |result: Result<(), String>| {
        if let Some(ready) = ready.take() {
            ready(result);
        }
    };
    let started = prepare(&config).and_then(|prepared| {
        let runtime = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()?;
        Ok((prepared, runtime))
    });
    let (
        Prepared {
            locks,
            listener,
            instance,
        },
        runtime,
    ) = match started {
        Ok(started) => started,
        Err(e) => {
            report(Err(e.to_string()));
            return ExitCode::FAILURE;
        }
    };
    let socket = paths::socket(&config.runtime_dir);
    let next = std::fs::read_to_string(config.runtime_dir.join("next"))
        .ok()
        .and_then(|n| n.parse().ok())
        .unwrap_or(1);
    let server = Rc::new(Server {
        config,
        panes: RefCell::default(),
        layout: RefCell::default(),
        clients: RefCell::default(),
        next_number: Cell::new(next),
        saved_number: Cell::new(next),
        instance,
        starting: Cell::new(0),
        next_request: Cell::new(0),
    });
    let result = LocalSet::new().block_on(&runtime, async {
        let listener = UnixListener::from_std(listener)?;
        run(server, listener, || report(Ok(()))).await
    });
    let _ = std::fs::remove_file(socket);
    drop(locks);
    // Holders being started must not delay the exit.
    runtime.shutdown_background();
    match result {
        Ok(()) => ExitCode::SUCCESS,
        Err(e) => {
            report(Err(e.to_string()));
            eprintln!("{e}");
            ExitCode::FAILURE
        }
    }
}
