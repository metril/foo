//! One WebSocket: login, then the relay to `foo server`.
//!
//! The relay copies bytes without looking into them, and waits for each send,
//! so that `foo server`'s own flow control does the rest.

use std::io;
use std::path::PathBuf;
use std::process::Stdio;
use std::sync::Arc;
use std::time::Duration;

use axum::body::Body;
use axum::extract::FromRequestParts;
use axum::extract::ws::{CloseFrame, Message, Utf8Bytes, WebSocket, WebSocketUpgrade, close_code};
use axum::http::request::Parts;
use axum::http::{Response, StatusCode, header};
use axum::response::IntoResponse;
use bytes::{BufMut, Bytes, BytesMut};
use foo_server::paths;
use foo_server::text::clean;
use futures_util::stream::{SplitSink, SplitStream};
use futures_util::{Sink, SinkExt, StreamExt};
use serde::{Deserialize, Serialize};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::UnixStream;
use tokio::net::unix::{OwnedReadHalf, OwnedWriteHalf};
use tokio::process::Command;
use tokio::sync::{Mutex, OwnedSemaphorePermit, Semaphore, broadcast, oneshot};
use tokio::task::spawn_blocking;
use tokio::time::{Instant, Interval, MissedTickBehavior, interval_at, timeout, timeout_at};

use crate::login::{Attempt, Gate, Refusal, Visit};
use crate::store::Key;
use crate::{Access, Dirs, PAGE_VERSION, b64, log, random};

const MAX_WAITING: usize = 32;
/// Logged in at once: as many as `foo server` takes.
const MAX_ONLINE: usize = 64;
/// From taking a waiting slot until the socket is logged in, or closed.
pub(crate) const LOGIN_TIMEOUT: Duration = Duration::from_secs(10);
/// A text message, and any message before login.
const MAX_MESSAGE: usize = 4 << 10;
/// A binary message: a page splits its input at 64 KiB.
const MAX_INPUT: usize = 128 << 10;
/// The most read from the server at once.
const CHUNK: usize = 64 << 10;
const START_TIMEOUT: Duration = Duration::from_secs(20);
const MAX_WHY: usize = 512;
/// For a browser to take the close.
const CLOSE_TIMEOUT: Duration = Duration::from_secs(5);

/// What every socket shares.
pub(crate) struct Host {
    pub gate: Arc<Gate>,
    login_timeout: Duration,
    /// Connections that have yet to log in.
    waiting: Arc<Semaphore>,
    online: Arc<Semaphore>,
    name: String,
    user: String,
    /// The `foo` binary.
    program: PathBuf,
    runtime: Option<PathBuf>,
    ping: Option<Duration>,
    /// The ID of each login as it is ended; `None` is all of them.
    removed: broadcast::Sender<Option<Arc<str>>>,
    /// Held while a server is started: one at a time.
    starting: Mutex<()>,
}

impl Host {
    pub fn new(gate: Gate, dirs: &Dirs, login_timeout: Duration, ping: Option<Duration>) -> Host {
        let uid = rustix::process::getuid().as_raw();
        // A static build cannot ask a directory service for the name.
        let user = foo_hold::user_name(uid).or_else(|| std::env::var_os("USER"));
        Host {
            gate: Arc::new(gate),
            login_timeout,
            waiting: Arc::new(Semaphore::new(MAX_WAITING)),
            online: Arc::new(Semaphore::new(MAX_ONLINE)),
            name: rustix::system::uname()
                .nodename()
                .to_string_lossy()
                .into_owned(),
            user: user.map_or_else(|| uid.to_string(), |u| u.to_string_lossy().into_owned()),
            program: dirs.program.clone(),
            runtime: dirs.runtime.clone(),
            ping,
            removed: broadcast::Sender::new(64),
            starting: Mutex::new(()),
        }
    }

    /// A code for a link.
    pub fn code(&self) -> String {
        self.gate.codes.issue(std::time::Instant::now())
    }

    /// How many are logged in.
    pub fn pages(&self) -> usize {
        MAX_ONLINE - self.online.available_permits()
    }

    /// The server's socket, if one of this user's is there.
    pub async fn connect(&self) -> Option<UnixStream> {
        let runtime = match &self.runtime {
            Some(dir) => dir.clone(),
            // Looked up each time: enabling linger moves it.
            None => spawn_blocking(paths::runtime_dir).await.ok()?.ok()?,
        };
        let stream = UnixStream::connect(paths::socket(&runtime)).await.ok()?;
        let peer = stream.peer_cred().ok()?.uid();
        (peer == rustix::process::getuid().as_raw()).then_some(stream)
    }

    /// Starts a server, if there is none, and connects to it. An error says
    /// why not, safe to show.
    async fn start(self: &Arc<Self>) -> Result<UnixStream, String> {
        let host = self.clone();
        // A task of its own, which a page that goes away does not cut short.
        let started = tokio::spawn(async move {
            let _one = host.starting.lock().await;
            if let Some(stream) = host.connect().await {
                return Ok(stream);
            }
            let run = Command::new(&host.program)
                .args(["server", "start"])
                .stdin(Stdio::null())
                .kill_on_drop(true)
                .output();
            let out = timeout(START_TIMEOUT, run)
                .await
                .map_err(|_| "the server took too long to start".to_owned())?
                .map_err(|e| format!("cannot run {}: {e}", host.program.display()))?;
            if !out.status.success() {
                let said = String::from_utf8_lossy(&out.stderr);
                let why = said.trim().trim_start_matches("foo: ");
                return Err(match why {
                    "" => format!("the server did not start ({})", out.status),
                    why => why.to_owned(),
                });
            }
            let none = || "the server started, but cannot be reached".to_owned();
            host.connect().await.ok_or_else(none)
        });
        let result = started.await.unwrap_or_else(|e| Err(e.to_string()));
        result.map_err(|why| clean(&why, MAX_WHY))
    }

    /// Ends the login `id`, or every login, and closes their connections.
    pub async fn logout(self: &Arc<Self>, id: Option<String>) -> io::Result<usize> {
        let host = self.clone();
        spawn_blocking(move || {
            let ended = host.gate.store.remove(id.as_deref())?;
            // Nobody may be listening.
            let _ = host.removed.send(id.map(Into::into));
            Ok(ended)
        })
        .await
        .map_err(io::Error::other)?
    }
}

/// What the host tells a page.
#[derive(Serialize)]
#[serde(tag = "t", rename_all = "lowercase")]
enum Reply<'a> {
    Challenge {
        challenge: &'a str,
        host_id: &'a str,
        password: bool,
    },
    In {
        key: &'a str,
        name: &'a str,
        user: &'a str,
        version: &'a str,
    },
    Out {
        reason: &'a str,
        #[serde(skip_serializing_if = "Option::is_none")]
        wait_s: Option<u64>,
    },
    Server {
        up: bool,
    },
    #[serde(rename = "start_failed")]
    StartFailed {
        message: &'a str,
    },
}

/// What a logged-in page says in text.
#[derive(Deserialize)]
#[serde(tag = "t", rename_all = "lowercase")]
enum Said {
    Connect,
    Start,
    Logout,
}

enum Heard {
    Bytes(Bytes),
    Said(Said),
}

/// Answers `GET /ws` for a `Host` that is ours.
pub(crate) async fn upgrade(host: Arc<Host>, access: &Access, mut parts: Parts) -> Response<Body> {
    let refuse = |status: StatusCode| status.into_response();
    let mut origins = parts.headers.get_all(header::ORIGIN).iter();
    let origin = match (origins.next(), origins.next()) {
        (Some(origin), None) => origin.to_str().ok(),
        _ => None,
    };
    let Some(origin) = origin.filter(|o| access.origin_ok(o)).map(String::from) else {
        return refuse(StatusCode::FORBIDDEN);
    };
    // No use in logging in when there is no room afterwards.
    let full = host.online.available_permits() == 0;
    let (false, Ok(slot)) = (full, host.waiting.clone().try_acquire_owned()) else {
        return refuse(StatusCode::SERVICE_UNAVAILABLE);
    };
    // From now: an upgrade that never completes gives the slot back too.
    let deadline = Instant::now() + host.login_timeout;
    let waiting = hold_until(slot, deadline);
    let agent = parts.headers.get(header::USER_AGENT);
    let label = label(agent.and_then(|v| v.to_str().ok()).unwrap_or(""));
    match WebSocketUpgrade::from_request_parts(&mut parts, &()).await {
        Ok(upgrade) => upgrade
            .read_buffer_size(MAX_MESSAGE)
            // Until it is logged in, `log_in` takes less.
            .max_message_size(MAX_INPUT)
            .max_frame_size(MAX_INPUT)
            .on_upgrade(move |socket| serve(socket, host, origin, label, deadline, waiting)),
        Err(rejected) => rejected.into_response(),
    }
}

/// Holds `slot` until the sender is dropped, or `deadline`.
fn hold_until(slot: OwnedSemaphorePermit, deadline: Instant) -> oneshot::Sender<()> {
    let (done, finished) = oneshot::channel();
    tokio::spawn(async move {
        let _ = timeout_at(deadline, finished).await;
        drop(slot);
    });
    done
}

async fn serve(
    mut socket: WebSocket,
    host: Arc<Host>,
    origin: String,
    label: String,
    deadline: Instant,
    waiting: oneshot::Sender<()>,
) {
    // Too late: its slot is another's by now.
    if Instant::now() >= deadline {
        return;
    }
    // From before the key is looked up, so that no logout is missed.
    let removed = host.removed.subscribe();
    let login = log_in(&mut socket, &host, origin, label);
    let Ok(Some((key, online))) = timeout_at(deadline, login).await else {
        return;
    };
    drop(waiting);
    session(socket, &host, key, removed).await;
    drop(online);
}

/// The one attempt a connection gets. Returns the key and its place among the
/// logged in, or `None` once there is nothing more to do.
async fn log_in(
    socket: &mut WebSocket,
    host: &Host,
    origin: String,
    label: String,
) -> Option<(Key, OwnedSemaphorePermit)> {
    let challenge = b64(&random::<32>());
    let store = &host.gate.store;
    say(
        socket,
        &Reply::Challenge {
            challenge: &challenge,
            host_id: store.host_id(),
            password: store.has_password(),
        },
    )
    .await?;
    let text = loop {
        match socket.recv().await?.ok()? {
            Message::Text(text) if text.len() <= MAX_MESSAGE => break text,
            Message::Ping(_) | Message::Pong(_) => {}
            _ => return None,
        }
    };
    // What is wrong with it is not said: the error may quote it.
    let attempt: Attempt = serde_json::from_str(&text).ok()?;
    let visit = Visit {
        origin,
        challenge,
        label,
    };
    // Its place first: a full house must not use up a code.
    let Ok(online) = host.online.clone().try_acquire_owned() else {
        let full = CloseFrame {
            code: close_code::AGAIN,
            reason: Utf8Bytes::default(),
        };
        socket.send(Message::Close(Some(full))).await.ok()?;
        while socket.recv().await?.is_ok() {}
        return None;
    };
    match host.gate.admit(attempt, visit).await {
        Ok(key) => {
            say(
                socket,
                &Reply::In {
                    key: &key.id,
                    name: &host.name,
                    user: &host.user,
                    version: PAGE_VERSION,
                },
            )
            .await?;
            Some((key, online))
        }
        Err(refusal) => {
            // Now: the page may take its time to close.
            drop(online);
            let (reason, wait_s) = match refusal {
                Refusal::Key => ("key", None),
                Refusal::Code => ("code", None),
                Refusal::Password => ("password", None),
                Refusal::Wait(seconds) => ("wait", Some(seconds)),
            };
            say(socket, &Reply::Out { reason, wait_s }).await?;
            socket.send(Message::Close(None)).await.ok()?;
            // Closing with something unread would reset the connection, and
            // the page might never see why.
            while socket.recv().await?.is_ok() {}
            None
        }
    }
}

async fn say(socket: &mut (impl Sink<Message> + Unpin), reply: &Reply<'_>) -> Option<()> {
    let text = serde_json::to_string(reply).ok()?;
    socket.send(Message::text(text)).await.ok()
}

type Out = SplitSink<WebSocket, Message>;
type In = SplitStream<WebSocket>;

/// A logged-in connection of `key`, until it closes or the login ends.
async fn session(
    socket: WebSocket,
    host: &Arc<Host>,
    key: Key,
    mut removed: broadcast::Receiver<Option<Arc<str>>>,
) {
    let (mut tx, mut rx) = socket.split();
    let ended = async {
        // Having missed some ends it too.
        while let Ok(id) = removed.recv().await {
            if id.is_none_or(|id| *id == *key.id) {
                break;
            }
        }
    };
    // Apart from the relay, which may be waiting for a browser that does not
    // read.
    tokio::select! {
        _ = relay(&mut tx, &mut rx, host, &key) => {}
        () = ended => {}
    }
    let _ = timeout(CLOSE_TIMEOUT, async {
        tx.send(Message::Close(None)).await.ok()?;
        while rx.next().await?.is_ok() {}
        Some(())
    })
    .await;
}

/// Between the page and the server, which may come and go. `None` once the
/// page has gone or logged out.
async fn relay(tx: &mut Out, rx: &mut In, host: &Arc<Host>, key: &Key) -> Option<()> {
    let mut ping = host.ping.map(|every| {
        let mut ping = interval_at(Instant::now() + every, every);
        ping.set_missed_tick_behavior(MissedTickBehavior::Delay);
        ping
    });
    let mut server = host.connect().await;
    let mut said = None;
    loop {
        let up = server.is_some();
        if said != Some(up) {
            say(tx, &Reply::Server { up }).await?;
            said = Some(up);
        }
        let Some(stream) = server.take() else {
            server = down(tx, rx, host, &mut ping).await?;
            if server.is_none() {
                break;
            }
            continue;
        };
        let (from, to) = stream.into_split();
        tokio::select! {
            gone = download(from, tx, &mut ping) => gone?,
            logout = upload(rx, to) => {
                logout?;
                break;
            }
        }
    }
    if let Err(e) = host.logout(Some(key.id.clone())).await {
        log(format_args!("cannot end a login: {e}"));
    }
    None
}

/// While there is no server: waits for the page to ask for one, and keeps
/// hearing it while one starts. `Some(None)` once it logs out, `None` once it
/// has gone.
async fn down(
    tx: &mut Out,
    rx: &mut In,
    host: &Arc<Host>,
    ping: &mut Option<Interval>,
) -> Option<Option<UnixStream>> {
    let mut starting = None;
    loop {
        tokio::select! {
            heard = hear(rx) => match heard? {
                Heard::Bytes(_) => {}
                Heard::Said(Said::Connect) => {
                    if let Some(stream) = host.connect().await {
                        return Some(Some(stream));
                    }
                }
                Heard::Said(Said::Start) => {
                    starting.get_or_insert_with(|| Box::pin(host.start()));
                }
                Heard::Said(Said::Logout) => return Some(None),
            },
            started = async {
                match &mut starting {
                    Some(start) => start.await,
                    None => std::future::pending().await,
                }
            } => {
                starting = None;
                match started {
                    Ok(stream) => return Some(Some(stream)),
                    Err(message) => say(tx, &Reply::StartFailed { message: &message }).await?,
                }
            }
            () = tick(ping) => tx.send(Message::Ping(Bytes::new())).await.ok()?,
        }
    }
}

/// The next message that means something, or `None` once closed.
async fn hear(rx: &mut In) -> Option<Heard> {
    loop {
        match rx.next().await?.ok()? {
            Message::Binary(bytes) => return Some(Heard::Bytes(bytes)),
            Message::Text(text) if text.len() <= MAX_MESSAGE => {
                if let Ok(said) = serde_json::from_str(&text) {
                    return Some(Heard::Said(said));
                }
            }
            Message::Text(_) => return None,
            // The close is answered by reading on.
            Message::Ping(_) | Message::Pong(_) | Message::Close(_) => {}
        }
    }
}

/// The page's bytes to the server. Returns once it logs out, or `None` once it
/// has gone. While a write waits, the page is still heard, until it sends more
/// bytes: one message is held, and no more.
async fn upload(rx: &mut In, mut to: OwnedWriteHalf) -> Option<()> {
    let mut open = true;
    let mut held = None;
    loop {
        let bytes = match held.take() {
            Some(bytes) => bytes,
            None => match hear(rx).await? {
                Heard::Bytes(bytes) => bytes,
                Heard::Said(Said::Logout) => return Some(()),
                // It is connected already.
                Heard::Said(Said::Connect | Said::Start) => continue,
            },
        };
        // A server that takes no more is noticed by `download`.
        if !open {
            continue;
        }
        let write = to.write_all(&bytes);
        tokio::pin!(write);
        loop {
            tokio::select! {
                // The write first: what is already read must not beat it.
                biased;
                written = &mut write => {
                    open = written.is_ok();
                    break;
                }
                heard = hear(rx), if held.is_none() => match heard? {
                    Heard::Bytes(bytes) => held = Some(bytes),
                    Heard::Said(Said::Logout) => return Some(()),
                    Heard::Said(Said::Connect | Said::Start) => {}
                },
            }
        }
    }
}

/// The server's bytes to the page. Returns once the server has gone, or `None`
/// once the page has.
async fn download(
    mut from: OwnedReadHalf,
    tx: &mut Out,
    ping: &mut Option<Interval>,
) -> Option<()> {
    let mut buf = BytesMut::new();
    loop {
        // The same memory again, once what was sent is gone.
        buf.reserve(CHUNK);
        let mut chunk = (&mut buf).limit(CHUNK);
        let message = tokio::select! {
            read = from.read_buf(&mut chunk) => match read {
                Ok(0) | Err(_) => return Some(()),
                Ok(_) => Message::Binary(buf.split().freeze()),
            },
            () = tick(ping) => Message::Ping(Bytes::new()),
        };
        tx.send(message).await.ok()?;
    }
}

/// The next ping's time; never, where there are none.
async fn tick(ping: &mut Option<Interval>) {
    match ping {
        Some(ping) => {
            ping.tick().await;
        }
        None => std::future::pending().await,
    }
}

/// "Firefox on macOS", for a person to tell logins apart.
fn label(agent: &str) -> String {
    let has = |words: &[&str]| words.iter().any(|w| agent.contains(w));
    // Most name others too, so the order matters.
    let browsers: [(&[&str], &str); 5] = [
        (&["Edg/", "EdgA/", "EdgiOS/"], "Edge"),
        (&["OPR/"], "Opera"),
        (&["Firefox/", "FxiOS/"], "Firefox"),
        (&["Chrome/", "CriOS/"], "Chrome"),
        (&["Safari/"], "Safari"),
    ];
    let systems: [(&[&str], &str); 7] = [
        (&["iPhone"], "iPhone"),
        (&["iPad"], "iPad"),
        (&["Android"], "Android"),
        (&["Windows"], "Windows"),
        (&["Macintosh"], "macOS"),
        (&["CrOS"], "ChromeOS"),
        (&["Linux"], "Linux"),
    ];
    let browser = browsers.iter().find(|(words, _)| has(words));
    let browser = match browser {
        Some((_, name)) => name,
        // Its own first word, such as "curl/8.5.0".
        None => agent
            .split(' ')
            .next()
            .filter(|w| !w.is_empty())
            .unwrap_or("Browser"),
    };
    match systems.iter().find(|(words, _)| has(words)) {
        Some((_, system)) => format!("{browser} on {system}"),
        None => browser.to_string(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn a_slot_is_given_back_at_the_deadline() {
        let slots = Arc::new(Semaphore::new(1));
        let taken = slots.clone().try_acquire_owned().unwrap();
        // Kept, as by an upgrade that never completes.
        let _held = hold_until(taken, Instant::now() + Duration::from_millis(50));
        assert_eq!(slots.available_permits(), 0);
        let freed = tokio::time::timeout(Duration::from_secs(5), slots.acquire()).await;
        assert!(freed.is_ok());
    }

    #[test]
    fn a_label_names_the_browser_and_system() {
        let table = [
            (
                "Mozilla/5.0 (X11; Linux x86_64; rv:140.0) Gecko/20100101 Firefox/140.0",
                "Firefox on Linux",
            ),
            (
                "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) \
                 Chrome/140.0 Safari/537.36 Edg/140.0",
                "Edge on Windows",
            ),
            (
                "Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) \
                 Chrome/140.0 Mobile Safari/537.36",
                "Chrome on Android",
            ),
            (
                "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 \
                 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1",
                "Safari on iPhone",
            ),
            ("curl/8.5.0", "curl/8.5.0"),
            ("", "Browser"),
        ];
        for (agent, expected) in table {
            assert_eq!(label(agent), expected, "{agent}");
        }
    }
}
