//! One WebSocket: login, then (to come) the relay to `foo server`.

use std::sync::Arc;
use std::time::Duration;

use axum::body::Body;
use axum::extract::FromRequestParts;
use axum::extract::ws::{CloseFrame, Message, Utf8Bytes, WebSocket, WebSocketUpgrade, close_code};
use axum::http::request::Parts;
use axum::http::{Response, StatusCode, header};
use axum::response::IntoResponse;
use serde::Serialize;
use tokio::sync::{OwnedSemaphorePermit, Semaphore, oneshot};
use tokio::time::{Instant, timeout_at};

use crate::login::{Attempt, Gate, Refusal, Visit};
use crate::store::Key;
use crate::{Access, PAGE_VERSION, b64, random};

const MAX_WAITING: usize = 32;
/// Logged in at once: as many as `foo server` takes.
const MAX_ONLINE: usize = 64;
/// From taking a waiting slot until the socket is logged in, or closed.
pub(crate) const LOGIN_TIMEOUT: Duration = Duration::from_secs(10);
const MAX_MESSAGE: usize = 4 << 10;

/// What every socket shares.
pub(crate) struct Host {
    pub gate: Arc<Gate>,
    login_timeout: Duration,
    /// Connections that have yet to log in.
    waiting: Arc<Semaphore>,
    online: Arc<Semaphore>,
    name: String,
    user: String,
}

impl Host {
    pub fn new(gate: Gate, login_timeout: Duration) -> Host {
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
        }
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
            .max_message_size(MAX_MESSAGE)
            .max_frame_size(MAX_MESSAGE)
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
    let login = log_in(&mut socket, &host, origin, label);
    let Ok(Some((key, online))) = timeout_at(deadline, login).await else {
        return;
    };
    drop(waiting);
    session(socket, key).await;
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
            Message::Text(text) => break text,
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
    match host.gate.admit(attempt, visit).await {
        Ok(key) => {
            // The last places may have gone while this one was logging in.
            let Ok(online) = host.online.clone().try_acquire_owned() else {
                let full = CloseFrame {
                    code: close_code::AGAIN,
                    reason: Utf8Bytes::default(),
                };
                socket.send(Message::Close(Some(full))).await.ok()?;
                while socket.recv().await?.is_ok() {}
                return None;
            };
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

async fn say(socket: &mut WebSocket, reply: &Reply<'_>) -> Option<()> {
    let text = serde_json::to_string(reply).ok()?;
    socket.send(Message::text(text)).await.ok()
}

/// A logged-in connection of `key`, until it closes. What it sends is ignored
/// until there is a relay.
async fn session(mut socket: WebSocket, _key: Key) {
    while let Some(Ok(_)) = socket.recv().await {}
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
