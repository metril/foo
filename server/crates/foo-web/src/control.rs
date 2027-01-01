//! The control socket of a running `foo web`, for the commands: one JSON line
//! each way, from this user only.

use std::fs::{self, File, OpenOptions, Permissions};
use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

use foo_server::{VERSION, paths};
use rustix::fs::{FlockOperation, flock};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::net::{UnixListener, UnixStream};
use tokio::sync::mpsc;
use tokio::time::{sleep, timeout};

use crate::socket::Host;
use crate::{Config, Dirs, log};

/// The socket's name in the runtime directory.
pub const SOCKET: &str = "web.sock";
const MAX_REQUEST: u64 = 4 << 10;
const REQUEST_TIMEOUT: Duration = Duration::from_secs(5);

/// What a command asks.
#[derive(Debug, Serialize, Deserialize)]
#[serde(tag = "t", rename_all = "lowercase")]
pub enum Request {
    /// A new link: `{"url":S}`.
    Link,
    Status,
    Stop,
    /// Ends the login `id`, or every login: `{"ended":N}`.
    Logout {
        id: Option<String>,
    },
}

/// Held while `foo web` runs, so that there is one.
pub(crate) fn lock(state: &Path) -> Result<File, String> {
    let path = state.join("web/running.lock");
    let file = OpenOptions::new()
        .write(true)
        .create(true)
        .truncate(false)
        .mode(0o600)
        .open(&path)
        .map_err(|e| format!("{}: {e}", path.display()))?;
    flock(&file, FlockOperation::NonBlockingLockExclusive)
        .map_err(|_| "foo web is already running".to_owned())?;
    Ok(file)
}

pub(crate) struct Control {
    stop: mpsc::Receiver<()>,
    socket: PathBuf,
    _lock: File,
}

/// What the answers are made of.
struct About {
    host: Arc<Host>,
    /// A link is this and a code.
    base: String,
    addresses: Vec<String>,
    stop: mpsc::Sender<()>,
}

impl Control {
    /// Listens in the runtime directory. `config` has the bound addresses.
    pub fn open(
        lock: File,
        dirs: &Dirs,
        config: &Config,
        host: Arc<Host>,
    ) -> Result<Control, String> {
        let error = |e| format!("cannot open the control socket: {e}");
        let runtime = match &dirs.runtime {
            Some(dir) => dir.clone(),
            None => paths::runtime_dir().map_err(error)?,
        };
        paths::private_dir(&runtime).map_err(error)?;
        let socket = runtime.join(SOCKET);
        // Left by one that was killed: ours is the lock.
        let _ = fs::remove_file(&socket);
        let listener = UnixListener::bind(&socket).map_err(error)?;
        fs::set_permissions(&socket, Permissions::from_mode(0o600)).map_err(error)?;
        let scheme = if config.tls.is_some() {
            "https"
        } else {
            "http"
        };
        let base = match &config.url {
            Some(url) => url.trim_end_matches('/').to_owned(),
            None => format!("{scheme}://{}", config.listen[0]),
        };
        let (tx, stop) = mpsc::channel(1);
        let about = Arc::new(About {
            host,
            base,
            addresses: config.listen.iter().map(ToString::to_string).collect(),
            stop: tx,
        });
        tokio::spawn(accept(listener, about));
        Ok(Control {
            stop,
            socket,
            _lock: lock,
        })
    }

    /// Returns once `stop` has been asked for.
    pub async fn stopped(&mut self) {
        self.stop.recv().await;
    }
}

impl Drop for Control {
    fn drop(&mut self) {
        let _ = fs::remove_file(&self.socket);
    }
}

async fn accept(listener: UnixListener, about: Arc<About>) {
    loop {
        match listener.accept().await {
            Ok((stream, _)) => {
                let about = about.clone();
                tokio::spawn(async move {
                    let _ = timeout(REQUEST_TIMEOUT, answer(stream, &about)).await;
                });
            }
            Err(e) => {
                log(format_args!("cannot accept a command: {e}"));
                sleep(Duration::from_secs(1)).await;
            }
        }
    }
}

async fn answer(mut stream: UnixStream, about: &About) -> Option<()> {
    if stream.peer_cred().ok()?.uid() != rustix::process::getuid().as_raw() {
        return None;
    }
    let mut line = String::new();
    BufReader::new((&mut stream).take(MAX_REQUEST))
        .read_line(&mut line)
        .await
        .ok()?;
    let request = serde_json::from_str(&line).ok()?;
    let stop = matches!(request, Request::Stop);
    let reply = reply(request, about).await;
    stream
        .write_all(format!("{reply}\n").as_bytes())
        .await
        .ok()?;
    // Only once the answer is on its way.
    if stop {
        let _ = about.stop.send(()).await;
    }
    Some(())
}

async fn reply(request: Request, about: &About) -> Value {
    let host = &about.host;
    match request {
        Request::Link => json!({"url": format!("{}/#code={}", about.base, host.code())}),
        Request::Status => json!({
            "pid": std::process::id(),
            "version": VERSION,
            "addresses": about.addresses,
            "pages": host.pages(),
            "server": host.connect().await.is_some(),
        }),
        Request::Stop => json!({"stopped": true}),
        Request::Logout { id } => match host.logout(id).await {
            Ok(ended) => json!({"ended": ended}),
            Err(e) => json!({"error": e.to_string()}),
        },
    }
}
