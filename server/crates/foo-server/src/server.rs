//! The server's state: panes, clients, and how they start and end.

use std::cell::{Cell, RefCell};
use std::collections::BTreeMap;
use std::ffi::OsString;
use std::io::{self, Write};
use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};
use std::path::{Path, PathBuf};
use std::process::ExitCode;
use std::rc::Rc;

use foo_hold::{HoldSpec, WinSize};
use foo_proto::pb;
use foo_screen::vt::{MAX_COLUMNS, MAX_ROWS};
use pb::server_message::Body as Reply;
use prost::Message;
use rustix::fs::{FlockOperation, flock};
use tokio::net::UnixListener;
use tokio::signal::unix::{SignalKind, signal};
use tokio::task::{JoinSet, LocalSet, spawn_blocking, spawn_local};

use crate::client::{self, Client, Key};
use crate::pane::{self, Pane, Start};
use crate::{Config, paths, text};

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
    panes: RefCell<BTreeMap<u32, Rc<Pane>>>,
    clients: RefCell<BTreeMap<u64, Rc<Client>>>,
    next_pane: Cell<u32>,
    /// Panes being created.
    starting: Cell<usize>,
    next_request: Cell<u32>,
}

impl Server {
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
        self.broadcast_since(foo_proto::MIN_VERSION, message, key);
    }

    /// Broadcast to the clients speaking `version` or newer.
    pub fn broadcast_since(&self, version: u32, message: pb::ServerMessage, key: Key) {
        for client in self
            .clients
            .borrow()
            .values()
            .filter(|c| c.version() >= version)
        {
            client.send(&message, Some(key));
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

    pub fn list(&self) -> pb::ListReply {
        self.record_sandbox();
        pb::ListReply {
            panes: self
                .panes
                .borrow()
                .values()
                .map(|p| p.info.borrow().clone())
                .collect(),
        }
    }

    fn take_id(&self) -> io::Result<u32> {
        let id = self.next_pane.get();
        let next = id
            .checked_add(1)
            .ok_or_else(|| io::Error::other("out of pane numbers"))?;
        write_private(
            &self.config.runtime_dir.join("next"),
            next.to_string().as_bytes(),
        )?;
        self.next_pane.set(next);
        Ok(id)
    }

    pub async fn create(self: &Rc<Self>, create: pb::Create) -> Result<u32, String> {
        if self.panes.borrow().len() + self.starting.get() >= MAX_PANES {
            return Err(format!("there are already {MAX_PANES} panes"));
        }
        if create.argv.len() > MAX_ARGS {
            return Err("too many arguments".into());
        }
        let cells = |v: u32, default, max: u16| match u16::try_from(v) {
            Ok(0) => Ok(default),
            Ok(v) if v <= max => Ok(v),
            _ => Err("size is out of range".to_owned()),
        };
        let size = WinSize {
            cols: cells(create.cols, 80, MAX_COLUMNS)?,
            rows: cells(create.rows, 24, MAX_ROWS)?,
            width_px: 0,
            height_px: 0,
        };
        let id = self.take_id().map_err(|e| e.to_string())?;
        let config = &self.config;
        let mut spec = HoldSpec::new(id.to_string(), &config.runtime_dir);
        spec.argv = create.argv.iter().map(OsString::from).collect();
        let cwd = match create.cwd.as_str() {
            "" => std::env::var("HOME").unwrap_or_else(|_| "/".into()),
            cwd => cwd.into(),
        };
        spec.cwd = Some(PathBuf::from(&cwd));
        spec.size = size;
        spec.holder = config.holder.clone();
        spec.term = if paths::has_terminfo("xterm-ghostty") {
            "xterm-ghostty".into()
        } else {
            "xterm-256color".into()
        };
        spec.env = vec![
            ("COLORTERM".into(), "truecolor".into()),
            // So that `foo` inside the pane talks to this server.
            ("FOO_RUNTIME_DIR".into(), config.runtime_dir.clone().into()),
        ];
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
                .map_err(|e| e.to_string())?
                .map_err(|e| text::clean(&e.to_string(), text::MAX_PATH))?;
            pane::connect(&handle.socket)
                .await
                .map_err(|e| format!("cannot reach the holder: {e}"))
        }
        .await;
        self.starting.set(self.starting.get() - 1);
        let (stream, hello) = result?;
        let info = pb::PaneInfo {
            pane: id,
            // Protocol 1 cannot add to a session or tab: one of each per pane.
            session: id,
            tab: id,
            name: text::clean(&name, text::MAX_NAME),
            title: String::new(),
            cwd: text::clean(&cwd, text::MAX_PATH),
            cols: size.cols.into(),
            rows: size.rows.into(),
            asks_secret: false,
            can_check_secret: hello.version >= 2,
        };
        self.insert(Start {
            stream,
            hello,
            info: info.clone(),
            size,
            last_resize: 0,
            adopted: false,
        });
        self.broadcast(event(id, pb::event::Kind::Created(info)), (id, 0));
        Ok(id)
    }

    /// Take over the panes an earlier server left running.
    async fn adopt(self: &Rc<Self>) {
        let listed = foo_hold::list(&self.config.runtime_dir).unwrap_or_else(|e| {
            eprintln!("cannot list panes: {e}");
            Vec::new()
        });
        let mut connecting = JoinSet::new();
        for id in listed.iter().filter_map(|p| p.parse::<u32>().ok()) {
            self.next_pane.set(self.next_pane.get().max(id + 1));
            let socket = foo_hold::socket_path(&self.config.runtime_dir, &id.to_string());
            connecting.spawn_local(async move { (id, pane::connect(&socket).await) });
        }
        let mut connected = connecting.join_all().await;
        connected.sort_by_key(|c| c.0);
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
                session: id,
                tab: id,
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
            self.insert(Start {
                stream,
                hello,
                info,
                size,
                last_resize,
                adopted: true,
            });
        }
    }
}

fn prepare(config: &Config) -> io::Result<(std::fs::File, std::os::unix::net::UnixListener)> {
    paths::private_dir(&config.runtime_dir)?;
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
    let socket = paths::socket(&config.runtime_dir);
    match std::fs::remove_file(&socket) {
        Err(e) if e.kind() != io::ErrorKind::NotFound => return Err(e),
        _ => {}
    }
    let listener = std::os::unix::net::UnixListener::bind(&socket)
        .map_err(|e| io::Error::other(format!("{}: {e}", socket.display())))?;
    std::fs::set_permissions(&socket, std::fs::Permissions::from_mode(0o600))?;
    listener.set_nonblocking(true)?;
    Ok((lock, listener))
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
            _ = terminate.recv() => return Ok(()),
            _ = interrupt.recv() => return Ok(()),
        }
    }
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
    let ((lock, listener), runtime) = match started {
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
        clients: RefCell::default(),
        next_pane: Cell::new(next),
        starting: Cell::new(0),
        next_request: Cell::new(0),
    });
    let result = LocalSet::new().block_on(&runtime, async {
        let listener = UnixListener::from_std(listener)?;
        run(server, listener, || report(Ok(()))).await
    });
    let _ = std::fs::remove_file(socket);
    drop(lock);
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
