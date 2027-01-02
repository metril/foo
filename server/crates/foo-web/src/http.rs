//! Listeners, TLS and what is answered.

use std::fs;
use std::future::poll_fn;
use std::io;
use std::net::SocketAddr;
use std::os::unix::fs::MetadataExt;
use std::path::{Path, PathBuf};
use std::process::ExitCode;
use std::sync::{Arc, Mutex, PoisonError};
use std::task::Poll;
use std::time::Duration;

use axum::Router;
use axum::body::Body;
use axum::extract::{Request, State};
use axum::http::{HeaderMap, HeaderValue, Method, Response, StatusCode, Uri, header};
use hyper::server::conn::http1;
use hyper_util::rt::{TokioIo, TokioTimer};
use hyper_util::service::TowerToHyperService;
use rustix::io::Errno;
use rustix::net::sockopt;
use rustls::ServerConfig;
use rustls::crypto::CryptoProvider;
use rustls::pki_types::pem::PemObject;
use rustls::pki_types::{CertificateDer, PrivateKeyDer};
use rustls::server::{ClientHello, ResolvesServerCert};
use rustls::sign::CertifiedKey;
use tokio::io::{AsyncRead, AsyncWrite};
use tokio::net::{TcpListener, TcpStream};
use tokio::signal::unix::{SignalKind, signal};
use tokio::sync::Semaphore;
use tokio::time::{sleep, timeout};
use tokio_rustls::TlsAcceptor;

use crate::assets::{ASSETS, Asset};
use crate::control::{self, Control};
use crate::login::Gate;
use crate::socket::{self, Host, LOGIN_TIMEOUT};
use crate::{Access, Codes, Config, Dirs, Store, log};

const MAX_CONNECTIONS: usize = 256;
/// For a TLS handshake, and for the head of each request.
const HEADER_TIMEOUT: Duration = Duration::from_secs(10);
const MAX_HEAD: usize = 16 << 10;
const ACCEPT_RETRY: Duration = Duration::from_secs(1);
/// Proxies drop connections that say nothing for long.
const PING: Duration = Duration::from_secs(45);

/// The deadlines of a connection.
#[doc(hidden)]
#[derive(Clone, Copy, Debug)]
pub struct Times {
    /// From the upgrade until it is logged in.
    pub login: Duration,
    /// Between pings, where there are any.
    pub ping: Duration,
}

impl Default for Times {
    fn default() -> Self {
        Times {
            login: LOGIN_TIMEOUT,
            ping: PING,
        }
    }
}

const POLICY: [(&str, &str); 5] = [
    (
        "content-security-policy",
        // xterm.js writes style elements.
        "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; \
         connect-src 'self'; img-src 'self' data:; font-src 'self'; manifest-src 'self'; \
         base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
    ),
    ("x-frame-options", "DENY"),
    ("x-content-type-options", "nosniff"),
    ("referrer-policy", "no-referrer"),
    ("cross-origin-opener-policy", "same-origin"),
];

/// Serves until SIGTERM, SIGINT or `stop` on the control socket, as the one
/// `foo web` of its state directory. `ready` is called once, with the
/// addresses listened on or why there are none.
pub fn serve(
    config: Config,
    dirs: Dirs,
    ready: impl FnOnce(Result<Vec<SocketAddr>, String>),
) -> ExitCode {
    run(config, dirs, Arc::default(), Times::default(), true, ready)
}

/// [`serve`] without the control socket, with the codes to accept and the
/// deadlines.
#[doc(hidden)]
pub fn serve_with(
    config: Config,
    dirs: Dirs,
    codes: Arc<Codes>,
    times: Times,
    ready: impl FnOnce(Result<Vec<SocketAddr>, String>),
) -> ExitCode {
    run(config, dirs, codes, times, false, ready)
}

fn run(
    config: Config,
    dirs: Dirs,
    codes: Arc<Codes>,
    times: Times,
    controlled: bool,
    ready: impl FnOnce(Result<Vec<SocketAddr>, String>),
) -> ExitCode {
    let runtime = tokio::runtime::Builder::new_current_thread()
        .enable_io()
        .enable_time()
        .build();
    let started = runtime.map_err(|e| e.to_string()).and_then(|runtime| {
        Ok((
            runtime.block_on(start(config, &dirs, codes, times, controlled))?,
            runtime,
        ))
    });
    match started {
        Ok((mut started, runtime)) => {
            ready(Ok(started.bound));
            runtime.block_on(async {
                let stopped = async {
                    match &mut started.control {
                        Some(control) => control.stopped().await,
                        None => std::future::pending().await,
                    }
                };
                tokio::select! {
                    _ = started.terminate.recv() => {}
                    _ = started.interrupt.recv() => {}
                    () = stopped => {}
                }
            });
            ExitCode::SUCCESS
        }
        Err(e) => {
            ready(Err(e));
            ExitCode::FAILURE
        }
    }
}

type Signal = tokio::signal::unix::Signal;

struct Started {
    bound: Vec<SocketAddr>,
    terminate: Signal,
    interrupt: Signal,
    /// Dropped last: it holds the lock that says this one is running.
    control: Option<Control>,
}

/// Listens on every address, or on none.
async fn start(
    mut config: Config,
    dirs: &Dirs,
    codes: Arc<Codes>,
    times: Times,
    controlled: bool,
) -> Result<Started, String> {
    config.access()?;
    let store = Store::open(&dirs.state).map_err(|e| format!("cannot keep logins: {e}"))?;
    // Before the addresses, so that a second one is told why.
    let lock = controlled.then(|| control::lock(&dirs.state)).transpose()?;
    let tls = config.tls.as_ref().map(acceptor).transpose()?;
    let watch = |kind| signal(kind).map_err(|e| format!("cannot watch for signals: {e}"));
    let terminate = watch(SignalKind::terminate())?;
    let interrupt = watch(SignalKind::interrupt())?;
    let mut listeners = Vec::new();
    for addr in &mut config.listen {
        let error = |e| format!("cannot listen on {addr}: {e}");
        let listener = TcpListener::bind(*addr).await.map_err(error)?;
        *addr = listener.local_addr().map_err(error)?;
        listeners.push(listener);
    }
    // Proxies are what drop a quiet connection: with a certificate there is
    // usually none in front.
    let proxied = config.url.is_some() && config.tls.is_none();
    let ping = proxied.then_some(times.ping);
    let host = Arc::new(Host::new(Gate::new(store, codes), dirs, times.login, ping));
    let control = match lock {
        Some(lock) => Some(Control::open(lock, dirs, &config, host.clone())?),
        None => None,
    };
    // Again, for the ports that port 0 turned into.
    let served = Arc::new(Served {
        access: config.access()?,
        host,
    });
    let app = Router::new().fallback(page).with_state(served);
    tokio::spawn(accept(listeners, tls, app));
    Ok(Started {
        bound: config.listen,
        terminate,
        interrupt,
        control,
    })
}

/// One wait over all the listeners, so that an idle one holds no slot.
async fn accept(listeners: Vec<TcpListener>, tls: Option<TlsAcceptor>, app: Router) {
    let slots = Arc::new(Semaphore::new(MAX_CONNECTIONS));
    let mut first = 0;
    loop {
        // Past the limit, connections wait in the kernel.
        let Ok(slot) = slots.clone().acquire_owned().await else {
            return;
        };
        let accepted = poll_fn(|cx| {
            // Starting after the last one served, so none starves the others.
            for turn in 0..listeners.len() {
                let at = (first + turn) % listeners.len();
                if let Poll::Ready(accepted) = listeners[at].poll_accept(cx) {
                    first = at + 1;
                    return Poll::Ready(accepted);
                }
            }
            Poll::Pending
        });
        match accepted.await {
            Ok((stream, _)) => {
                tune(&stream);
                let (tls, app) = (tls.clone(), app.clone());
                tokio::spawn(async move {
                    connection(stream, tls, app).await;
                    drop(slot);
                });
            }
            Err(e) => {
                log(format_args!("cannot accept a connection: {e}"));
                // Do not spin until something is free again.
                if exhausted(&e) {
                    sleep(ACCEPT_RETRY).await;
                }
            }
        }
    }
}

/// Whether `accept` failed for want of descriptors or memory. Other errors are
/// one connection's, and the next may be accepted at once.
fn exhausted(error: &io::Error) -> bool {
    matches!(
        Errno::from_io_error(error),
        Some(Errno::MFILE | Errno::NFILE | Errno::NOBUFS | Errno::NOMEM)
    )
}

/// Drops peers that have gone away. A failure leaves the system's defaults.
fn tune(stream: &TcpStream) {
    let _ = stream.set_nodelay(true);
    let _ = sockopt::set_socket_keepalive(stream, true);
    let _ = sockopt::set_tcp_keepidle(stream, Duration::from_secs(60));
    let _ = sockopt::set_tcp_keepintvl(stream, Duration::from_secs(10));
    let _ = sockopt::set_tcp_user_timeout(stream, 30_000);
}

async fn connection(stream: TcpStream, tls: Option<TlsAcceptor>, app: Router) {
    match tls {
        None => http(stream, app).await,
        Some(tls) => {
            if let Ok(Ok(stream)) = timeout(HEADER_TIMEOUT, tls.accept(stream)).await {
                http(stream, app).await;
            }
        }
    }
}

async fn http(stream: impl AsyncRead + AsyncWrite + Unpin + Send + 'static, app: Router) {
    // What goes wrong here is the client's doing: nothing to report.
    let _ = http1::Builder::new()
        .timer(TokioTimer::new())
        .header_read_timeout(HEADER_TIMEOUT)
        .max_buf_size(MAX_HEAD)
        .serve_connection(TokioIo::new(stream), TowerToHyperService::new(app))
        .with_upgrades()
        .await;
}

struct Served {
    access: Access,
    host: Arc<Host>,
}

async fn page(State(served): State<Arc<Served>>, request: Request) -> Response<Body> {
    let (head, _) = request.into_parts();
    let access = &served.access;
    if head.uri.path() == "/ws"
        && named_us(access, &head.uri, &head.headers)
        && head.method == Method::GET
    {
        let mut response = socket::upgrade(served.host.clone(), access, head).await;
        protect(&mut response);
        return response;
    }
    answer(access, ASSETS, &head.method, &head.uri, &head.headers)
}

fn protect(response: &mut Response<Body>) {
    for (name, value) in POLICY {
        response
            .headers_mut()
            .insert(name, HeaderValue::from_static(value));
    }
}

/// Whether the request is for a host of ours, by its header and its line.
fn named_us(access: &Access, uri: &Uri, headers: &HeaderMap) -> bool {
    let mut hosts = headers.get_all(header::HOST).iter();
    let host = match (hosts.next(), hosts.next()) {
        (Some(host), None) => host.to_str().ok(),
        _ => None,
    };
    // A request line may name a host too.
    let line = uri.authority().map(|a| a.as_str());
    host.is_some_and(|h| access.host_ok(h)) && line.is_none_or(|h| access.host_ok(h))
}

fn answer(
    access: &Access,
    assets: &'static [Asset],
    method: &Method,
    uri: &Uri,
    headers: &HeaderMap,
) -> Response<Body> {
    let mut response = Response::new(Body::empty());
    protect(&mut response);
    if !named_us(access, uri, headers) {
        *response.status_mut() = StatusCode::MISDIRECTED_REQUEST;
        return response;
    }
    if method != Method::GET && method != Method::HEAD {
        *response.status_mut() = StatusCode::METHOD_NOT_ALLOWED;
        response
            .headers_mut()
            .insert(header::ALLOW, HeaderValue::from_static("GET, HEAD"));
        return response;
    }
    let path = match uri.path() {
        "/" => "/index.html",
        path => path,
    };
    let Some(asset) = assets.iter().find(|a| a.path == path) else {
        *response.status_mut() = StatusCode::NOT_FOUND;
        return response;
    };
    let mut set = |name, value| {
        response
            .headers_mut()
            .insert(name, HeaderValue::from_static(value));
    };
    // The build puts the names with a hash of their content in `assets`.
    set(
        header::CACHE_CONTROL,
        match asset.path.starts_with("/assets/") {
            true => "public, max-age=31536000, immutable",
            false => "no-cache",
        },
    );
    set(header::ETAG, asset.etag);
    set(header::VARY, "accept-encoding");
    let known = headers
        .get(header::IF_NONE_MATCH)
        .and_then(|v| v.to_str().ok())
        .is_some_and(|v| v.split(',').any(|tag| tag.trim() == asset.etag));
    if known {
        *response.status_mut() = StatusCode::NOT_MODIFIED;
        return response;
    }
    set(header::CONTENT_TYPE, asset.kind);
    let accepted = headers
        .get(header::ACCEPT_ENCODING)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("");
    let body = match (asset.br, asset.gzip) {
        (Some(br), _) if accepts(accepted, "br") => {
            set(header::CONTENT_ENCODING, "br");
            br
        }
        (_, Some(gzip)) if accepts(accepted, "gzip") => {
            set(header::CONTENT_ENCODING, "gzip");
            gzip
        }
        _ => asset.body,
    };
    *response.body_mut() = Body::from(body);
    response
}

/// Whether `Accept-Encoding` lists `encoding` with a quality above zero.
fn accepts(list: &str, encoding: &str) -> bool {
    list.split(',').any(|item| {
        let (name, quality) = item.split_once(';').unwrap_or((item, ""));
        let refused = quality
            .trim()
            .strip_prefix("q=")
            .is_some_and(|q| q.parse::<f32>().is_ok_and(|q| q == 0.0));
        name.trim().eq_ignore_ascii_case(encoding) && !refused
    })
}

fn acceptor((cert, key): &(PathBuf, PathBuf)) -> Result<TlsAcceptor, String> {
    // Deprecated for want of post-quantum key exchange, which only aws-lc has.
    #[allow(deprecated)]
    let provider = Arc::new(rustls::crypto::ring::default_provider());
    let stamp = stamp(cert, key);
    let certified = load(cert, key, &provider)?;
    let certificate = Arc::new(Certificate {
        cert: cert.clone(),
        key: key.clone(),
        provider: provider.clone(),
        loaded: Mutex::new((stamp, certified)),
    });
    let mut config = ServerConfig::builder_with_provider(provider)
        .with_safe_default_protocol_versions()
        .map_err(|e| e.to_string())?
        .with_no_client_auth()
        .with_cert_resolver(certificate);
    config.alpn_protocols = vec![b"http/1.1".to_vec()];
    Ok(TlsAcceptor::from(Arc::new(config)))
}

/// When the certificate and key files were last changed: their contents, and
/// their owner or mode, which decides whether they can be read.
type Stamp = [Option<[i64; 4]>; 2];

fn stamp(cert: &Path, key: &Path) -> Stamp {
    [cert, key].map(|file| {
        let meta = fs::metadata(file).ok()?;
        Some([
            meta.mtime(),
            meta.mtime_nsec(),
            meta.ctime(),
            meta.ctime_nsec(),
        ])
    })
}

fn load(cert: &Path, key: &Path, provider: &CryptoProvider) -> Result<Arc<CertifiedKey>, String> {
    let at = |file: &Path| {
        let file = file.display().to_string();
        move |e: &dyn std::fmt::Display| format!("{file}: {e}")
    };
    let chain = CertificateDer::pem_file_iter(cert)
        .and_then(Iterator::collect::<Result<Vec<_>, _>>)
        .map_err(|e| at(cert)(&e))?;
    let private = PrivateKeyDer::from_pem_file(key).map_err(|e| at(key)(&e))?;
    CertifiedKey::from_der(chain, private, provider)
        .map(Arc::new)
        .map_err(|e| at(cert)(&e))
}

/// The certificate, read again when its files have changed.
#[derive(Debug)]
struct Certificate {
    cert: PathBuf,
    key: PathBuf,
    provider: Arc<CryptoProvider>,
    loaded: Mutex<(Stamp, Arc<CertifiedKey>)>,
}

impl ResolvesServerCert for Certificate {
    fn resolve(&self, _hello: ClientHello<'_>) -> Option<Arc<CertifiedKey>> {
        let mut loaded = self.loaded.lock().unwrap_or_else(PoisonError::into_inner);
        let now = stamp(&self.cert, &self.key);
        if now != loaded.0 {
            loaded.0 = now;
            // A renewal may be half written: the old one serves until both fit.
            match load(&self.cert, &self.key, &self.provider) {
                Ok(certified) => loaded.1 = certified,
                Err(e) => log(e),
            }
        }
        Some(loaded.1.clone())
    }
}

#[cfg(test)]
mod tests {
    use axum::http::header;
    use rustix::io::Errno;

    use super::*;

    static PAGE: [Asset; 2] = [
        Asset {
            path: "/index.html",
            kind: "text/html; charset=utf-8",
            etag: "W/\"1\"",
            body: b"plain",
            br: Some(b"br"),
            gzip: Some(b"gz"),
        },
        Asset {
            path: "/assets/app-1a2b3c4d.js",
            kind: "text/javascript; charset=utf-8",
            etag: "W/\"2\"",
            body: b"script",
            br: None,
            gzip: Some(b"gz"),
        },
    ];

    async fn ask(path: &str, accept: &str) -> (Response<()>, Vec<u8>) {
        let access = Config::default().access().unwrap();
        let mut headers = HeaderMap::new();
        headers.insert(header::HOST, "localhost".parse().unwrap());
        if !accept.is_empty() {
            headers.insert(header::ACCEPT_ENCODING, accept.parse().unwrap());
        }
        let uri = path.parse().unwrap();
        let (head, body) = answer(&access, &PAGE, &Method::GET, &uri, &headers).into_parts();
        let body = axum::body::to_bytes(body, 1024).await.unwrap();
        (Response::from_parts(head, ()), body.to_vec())
    }

    #[test]
    fn only_exhaustion_pauses_the_listeners() {
        let of = |e: Errno| exhausted(&io::Error::from(e));
        for e in [Errno::MFILE, Errno::NFILE, Errno::NOBUFS, Errno::NOMEM] {
            assert!(of(e), "{e:?}");
        }
        for e in [
            Errno::CONNABORTED,
            Errno::PROTO,
            Errno::PERM,
            Errno::NETDOWN,
        ] {
            assert!(!of(e), "{e:?}");
        }
    }

    #[tokio::test]
    async fn the_best_encoding_is_chosen() {
        for (accept, encoding, body) in [
            ("gzip, deflate, br, zstd", Some("br"), "br"),
            ("BR;q=0.5", Some("br"), "br"),
            ("gzip", Some("gzip"), "gz"),
            ("br;q=0, gzip", Some("gzip"), "gz"),
            ("br; q=0.000, gzip;q=0", None, "plain"),
            ("deflate", None, "plain"),
            ("", None, "plain"),
        ] {
            let (response, got) = ask("/", accept).await;
            let sent = response.headers().get(header::CONTENT_ENCODING);
            assert_eq!(sent.map(|v| v.to_str().unwrap()), encoding, "{accept}");
            assert_eq!(got, body.as_bytes(), "{accept}");
            assert_eq!(response.headers()[header::VARY], "accept-encoding");
        }
        // No copy in the asked-for encoding.
        let (_, got) = ask("/assets/app-1a2b3c4d.js", "br").await;
        assert_eq!(got, b"script");
    }

    #[tokio::test]
    async fn a_hashed_name_is_cached_for_good() {
        let (script, _) = ask("/assets/app-1a2b3c4d.js", "").await;
        assert_eq!(
            script.headers()[header::CACHE_CONTROL],
            "public, max-age=31536000, immutable"
        );
        assert_eq!(
            script.headers()[header::CONTENT_TYPE],
            "text/javascript; charset=utf-8"
        );
        let (page, _) = ask("/index.html", "").await;
        assert_eq!(page.headers()[header::CACHE_CONTROL], "no-cache");
    }
}
