//! `serve` as a browser sees it.

use std::fs::Permissions;
use std::io::{BufRead, BufReader, ErrorKind, Read, Write};
use std::net::{SocketAddr, TcpListener, TcpStream};
use std::os::unix::fs::PermissionsExt;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, ExitCode, Stdio};
use std::sync::Arc;
use std::sync::mpsc::channel;
use std::thread;
use std::time::{Duration, Instant, SystemTime};

use foo_web::{Config, Dirs, Times, serve_with};
use rustix::process::{Pid, Signal, kill_process};
use rustls::pki_types::CertificateDer;
use rustls::{ClientConfig, ClientConnection, RootCertStore, StreamOwned};

fn scratch(name: &str) -> PathBuf {
    let dir = Path::new(env!("CARGO_TARGET_TMPDIR")).join(format!("{name}-{}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    // Whatever the umask: logins are not kept where others can write.
    std::fs::set_permissions(&dir, Permissions::from_mode(0o700)).unwrap();
    dir
}

/// `foo_web::serve` without the control socket, which is the command's tests'.
fn serve(
    config: Config,
    dirs: Dirs,
    ready: impl FnOnce(Result<Vec<SocketAddr>, String>),
) -> ExitCode {
    serve_with(config, dirs, Default::default(), Times::default(), ready)
}

fn dirs() -> Dirs {
    let dir = scratch("dirs");
    Dirs {
        config: dir.clone(),
        state: dir,
        program: "/bin/false".into(),
        runtime: Some("/nonexistent".into()),
    }
}

fn config(tls: Option<(PathBuf, PathBuf)>) -> Config {
    Config {
        listen: vec!["127.0.0.1:0".parse().unwrap()],
        tls,
        ..Config::default()
    }
}

/// Serves on a thread that lasts as long as the test's process.
fn start(config: Config) -> SocketAddr {
    let (tx, rx) = channel();
    thread::spawn(move || serve(config, dirs(), move |ready| tx.send(ready).unwrap()));
    rx.recv().unwrap().unwrap()[0]
}

fn connect(addr: SocketAddr) -> TcpStream {
    let stream = TcpStream::connect(addr).unwrap();
    stream
        .set_read_timeout(Some(Duration::from_secs(20)))
        .unwrap();
    stream
}

struct Response {
    status: u16,
    headers: Vec<(String, String)>,
    body: Vec<u8>,
}

impl Response {
    fn header(&self, name: &str) -> Option<&str> {
        self.headers
            .iter()
            .find(|(n, _)| n.eq_ignore_ascii_case(name))
            .map(|(_, v)| v.as_str())
    }
}

/// One request on `stream`, which is closed afterwards.
fn ask(mut stream: impl Read + Write, line: &str, headers: &[(&str, &str)]) -> Response {
    let mut request = format!("{line} HTTP/1.1\r\nConnection: close\r\n");
    for (name, value) in headers {
        request += &format!("{name}: {value}\r\n");
    }
    request += "\r\n";
    stream.write_all(request.as_bytes()).unwrap();
    let mut data = Vec::new();
    stream.read_to_end(&mut data).unwrap();
    let end = data.windows(4).position(|w| w == b"\r\n\r\n").unwrap();
    let head = std::str::from_utf8(&data[..end]).unwrap();
    let mut lines = head.split("\r\n");
    let status = lines.next().unwrap()[9..12].parse().unwrap();
    let headers = lines
        .map(|l| l.split_once(": ").unwrap())
        .map(|(n, v)| (n.into(), v.into()))
        .collect();
    Response {
        status,
        headers,
        body: data[end + 4..].to_vec(),
    }
}

fn get(addr: SocketAddr, path: &str, headers: &[(&str, &str)]) -> Response {
    ask(connect(addr), &format!("GET {path}"), headers)
}

const POLICY: [(&str, &str); 5] = [
    (
        "content-security-policy",
        "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; \
         connect-src 'self'; img-src 'self' data:; font-src 'self'; manifest-src 'self'; \
         base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
    ),
    ("x-frame-options", "DENY"),
    ("x-content-type-options", "nosniff"),
    ("referrer-policy", "no-referrer"),
    ("cross-origin-opener-policy", "same-origin"),
];

fn has_policy(response: &Response) {
    for (name, value) in POLICY {
        assert_eq!(
            response.header(name),
            Some(value),
            "{name} on {}",
            response.status
        );
    }
    assert_eq!(response.header("server"), None);
}

#[test]
fn the_page_is_served_with_its_policy() {
    let addr = start(config(None));
    let host = [("Host", "localhost")];
    for path in ["/", "/index.html", "/?x=1"] {
        let page = get(addr, path, &host);
        assert_eq!(page.status, 200, "{path}");
        assert_eq!(
            page.header("content-type"),
            Some("text/html; charset=utf-8")
        );
        assert_eq!(page.header("cache-control"), Some("no-cache"));
        assert!(page.header("etag").is_some());
        assert!(page.body.starts_with(b"<!doctype html>"));
        has_policy(&page);
    }
    for path in ["/nothing", "/version", "/../Cargo.toml", "//index.html"] {
        let missing = get(addr, path, &host);
        assert_eq!(missing.status, 404, "{path}");
        assert!(missing.body.is_empty());
        has_policy(&missing);
    }
    let head = ask(connect(addr), "HEAD /", &host);
    assert_eq!(head.status, 200);
    assert!(head.body.is_empty());
    assert!(head.header("content-length").unwrap() != "0");
    has_policy(&head);
    for method in ["POST", "PUT", "DELETE", "OPTIONS"] {
        let refused = ask(connect(addr), &format!("{method} /"), &host);
        assert_eq!(refused.status, 405, "{method}");
        assert_eq!(refused.header("allow"), Some("GET, HEAD"));
        has_policy(&refused);
    }
}

#[test]
fn an_unknown_host_gets_421() {
    let addr = start(config(None));
    for headers in [
        &[("Host", "evil.example")][..],
        &[("Host", "127.0.0.1.evil.example")],
        &[("Host", "localhost"), ("Host", "evil.example")],
        &[],
    ] {
        let refused = get(addr, "/", headers);
        assert_eq!(refused.status, 421, "{headers:?}");
        assert!(refused.body.is_empty());
        has_policy(&refused);
    }
    let absolute = get(addr, "http://evil.example/", &[("Host", "localhost")]);
    assert_eq!(absolute.status, 421);
}

#[test]
fn a_tunnel_on_another_port_works() {
    let addr = start(config(None));
    assert_eq!(get(addr, "/", &[("Host", "localhost:9999")]).status, 200);
}

#[test]
fn a_cached_page_costs_a_304() {
    let addr = start(config(None));
    let etag = get(addr, "/", &[("Host", "localhost")])
        .header("etag")
        .unwrap()
        .to_string();
    let listed = format!("\"other\", {etag}");
    for known in [etag.as_str(), &listed] {
        let cached = get(
            addr,
            "/",
            &[("Host", "localhost"), ("If-None-Match", known)],
        );
        assert_eq!(cached.status, 304, "{known}");
        assert!(cached.body.is_empty());
        assert_eq!(cached.header("etag"), Some(etag.as_str()));
        has_policy(&cached);
    }
    let stale = get(
        addr,
        "/",
        &[("Host", "localhost"), ("If-None-Match", "\"other\"")],
    );
    assert_eq!(stale.status, 200);
}

/// A self-signed certificate for `localhost`, as DER and the two PEM files.
fn certificate() -> (CertificateDer<'static>, String, String) {
    let made = rcgen::generate_simple_self_signed(vec!["localhost".to_string()]).unwrap();
    (
        made.cert.der().clone(),
        made.cert.pem(),
        made.signing_key.serialize_pem(),
    )
}

/// Writes `pem` with a modification time `after` seconds from now.
fn write_at(file: &Path, pem: &str, after: u64) {
    std::fs::write(file, pem).unwrap();
    let time = SystemTime::now() + Duration::from_secs(after);
    let file = std::fs::File::options().write(true).open(file).unwrap();
    file.set_modified(time).unwrap();
}

/// Connects over TLS, asks for the page and returns the certificate shown.
fn shown(addr: SocketAddr, roots: &[&CertificateDer<'static>]) -> CertificateDer<'static> {
    let mut store = RootCertStore::empty();
    for root in roots {
        store.add((*root).clone()).unwrap();
    }
    #[allow(deprecated)] // As in the server: ring only.
    let provider = Arc::new(rustls::crypto::ring::default_provider());
    let client = ClientConfig::builder_with_provider(provider)
        .with_safe_default_protocol_versions()
        .unwrap()
        .with_root_certificates(store)
        .with_no_client_auth();
    let client = ClientConnection::new(Arc::new(client), "localhost".try_into().unwrap()).unwrap();
    let mut stream = StreamOwned::new(client, connect(addr));
    assert_eq!(
        ask(&mut stream, "GET /", &[("Host", "localhost")]).status,
        200
    );
    stream.conn.peer_certificates().unwrap()[0].clone()
}

#[test]
fn a_renewed_certificate_is_used_without_restart() {
    let dir = scratch("tls");
    let (cert, key) = (dir.join("cert.pem"), dir.join("key.pem"));
    let (old, old_cert, old_key) = certificate();
    let (new, new_cert, new_key) = certificate();
    write_at(&cert, &old_cert, 0);
    write_at(&key, &old_key, 0);
    let addr = start(config(Some((cert.clone(), key.clone()))));
    assert_eq!(shown(addr, &[&old, &new]), old);

    // Half renewed: the pair does not match, so the old one stays.
    write_at(&cert, &new_cert, 10);
    assert_eq!(shown(addr, &[&old, &new]), old);

    write_at(&key, &new_key, 10);
    assert_eq!(shown(addr, &[&old, &new]), new);

    // Renewed but not yet readable: a later chmod changes no content time.
    let mode = |mode| std::fs::set_permissions(&key, Permissions::from_mode(mode)).unwrap();
    write_at(&cert, &old_cert, 20);
    write_at(&key, &old_key, 20);
    mode(0);
    // Root reads it all the same, and then there is nothing to see.
    if std::fs::read(&key).is_err() {
        assert_eq!(shown(addr, &[&old, &new]), new);
        thread::sleep(Duration::from_millis(20));
        mode(0o600);
        assert_eq!(shown(addr, &[&old, &new]), old);
    }
    std::fs::remove_dir_all(dir).unwrap();
}

#[test]
fn a_certificate_that_cannot_be_read_stops_the_start() {
    let missing = (
        "/nonexistent/cert.pem".into(),
        "/nonexistent/key.pem".into(),
    );
    let mut said = None;
    let code = serve(config(Some(missing)), dirs(), |ready| said = Some(ready));
    assert_eq!(code, ExitCode::FAILURE);
    let error = said.unwrap().unwrap_err();
    assert!(error.contains("/nonexistent/cert.pem"), "{error}");
}

#[test]
fn a_refused_address_is_not_listened_on() {
    let mut config = config(None);
    config.listen = vec!["0.0.0.0:0".parse().unwrap()];
    let mut said = None;
    let code = serve(config, dirs(), |ready| said = Some(ready));
    assert_eq!(code, ExitCode::FAILURE);
    assert!(said.unwrap().is_err());
}

#[test]
fn a_port_in_use_says_so() {
    let taken = TcpListener::bind("127.0.0.1:0").unwrap();
    let addr = taken.local_addr().unwrap();
    let mut config = config(None);
    config.listen = vec![addr];
    let mut said = None;
    let code = serve(config, dirs(), |ready| said = Some(ready));
    assert_eq!(code, ExitCode::FAILURE);
    let error = said.unwrap().unwrap_err();
    assert!(error.contains(&addr.to_string()), "{error}");
}

/// Reads until the server closes, and returns what came.
fn until_closed(mut stream: TcpStream) -> Vec<u8> {
    let mut data = Vec::new();
    match stream.read_to_end(&mut data) {
        Ok(_) => {}
        Err(e) if e.kind() == ErrorKind::ConnectionReset => {}
        Err(e) => panic!("still open: {e}"),
    }
    data
}

#[test]
fn slow_and_oversized_requests_are_dropped() {
    let addr = start(config(None));
    let dir = scratch("slow");
    let (cert, key) = (dir.join("cert.pem"), dir.join("key.pem"));
    let (_, cert_pem, key_pem) = certificate();
    std::fs::write(&cert, cert_pem).unwrap();
    std::fs::write(&key, key_pem).unwrap();
    let tls = start(config(Some((cert, key))));

    let large = "a".repeat(15 << 10);
    let fits = get(addr, "/", &[("Host", "localhost"), ("X", &large)]);
    assert_eq!(fits.status, 200);

    // Complete, so only its size is against it.
    let sent = Instant::now();
    let mut oversized = connect(addr);
    // The server may close before all of it is written.
    let _ = write!(
        oversized,
        "GET / HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\nX: {}\r\n\r\n",
        "a".repeat(64 << 10)
    );
    let answer = until_closed(oversized);
    assert!(
        answer.is_empty() || answer.starts_with(b"HTTP/1.1 431"),
        "{}",
        String::from_utf8_lossy(&answer[..answer.len().min(20)])
    );
    assert!(sent.elapsed() < Duration::from_secs(5));

    let start = Instant::now();
    let silent = connect(addr);
    let mut partial = connect(addr);
    partial.write_all(b"GET / HTTP/1.1\r\nHost: ").unwrap();
    let no_handshake = connect(tls);
    let waiting = [silent, partial, no_handshake].map(|s| thread::spawn(|| until_closed(s)));
    for each in waiting {
        each.join().unwrap();
        let after = start.elapsed();
        assert!(
            after > Duration::from_secs(9) && after < Duration::from_secs(15),
            "{after:?}"
        );
    }
    std::fs::remove_dir_all(dir).unwrap();
}

#[test]
fn a_connection_past_the_limit_waits() {
    let addr = start(config(None));
    let mut open: Vec<TcpStream> = (0..256).map(|_| connect(addr)).collect();
    let mut last = connect(addr);
    write!(last, "GET / HTTP/1.1\r\nHost: localhost\r\n\r\n").unwrap();
    last.set_read_timeout(Some(Duration::from_millis(500)))
        .unwrap();
    let mut byte = [0];
    let early = last.read(&mut byte).unwrap_err();
    assert_eq!(early.kind(), ErrorKind::WouldBlock);
    open.pop();
    last.set_read_timeout(Some(Duration::from_secs(5))).unwrap();
    assert_eq!(last.read(&mut byte).unwrap(), 1);
}

#[test]
fn an_idle_listener_takes_none_of_the_limit() {
    let mut config = config(None);
    config.listen.push(config.listen[0]);
    let (tx, rx) = channel();
    thread::spawn(move || serve(config, dirs(), move |ready| tx.send(ready).unwrap()));
    let bound = rx.recv().unwrap().unwrap();
    for (busy, idle) in [(bound[0], bound[1]), (bound[1], bound[0])] {
        let open: Vec<TcpStream> = (0..255).map(|_| connect(busy)).collect();
        // Both answers must come before the silent ones are timed out.
        let asked = Instant::now();
        assert_eq!(get(busy, "/", &[("Host", "localhost")]).status, 200);
        assert_eq!(get(idle, "/", &[("Host", "localhost")]).status, 200);
        assert!(
            asked.elapsed() < Duration::from_secs(5),
            "{:?}",
            asked.elapsed()
        );
        drop(open);
    }
}

const SERVE_HERE: &str = "FOO_WEB_TEST_SERVE";

/// Not a test of its own: a server in its own process. `SERVE_HERE` is empty,
/// or the directory of its certificate.
#[test]
fn serve_until_signalled() {
    let Some(dir) = std::env::var_os(SERVE_HERE).map(PathBuf::from) else {
        return;
    };
    let tls = (!dir.as_os_str().is_empty()).then(|| (dir.join("cert.pem"), dir.join("key.pem")));
    let code = serve(config(tls), dirs(), |ready| {
        println!("ready {}", ready.unwrap()[0]);
    });
    assert_eq!(code, ExitCode::SUCCESS);
}

/// Starts that process, and returns it with its address.
fn server_process(certificate: &Path, stderr: Stdio) -> (Child, SocketAddr, impl FnOnce()) {
    let mut child = Command::new(std::env::current_exe().unwrap())
        .args(["--exact", "serve_until_signalled", "--nocapture"])
        .env(SERVE_HERE, certificate)
        .stdout(Stdio::piped())
        .stderr(stderr)
        .spawn()
        .unwrap();
    let mut lines = BufReader::new(child.stdout.take().unwrap()).lines();
    let addr = lines
        .find_map(|l| Some(l.unwrap().split_once("ready ")?.1.parse().unwrap()))
        .unwrap();
    // Drained, so the child is not stopped by a full or closed pipe.
    (child, addr, move || lines.for_each(drop))
}

#[test]
fn a_signal_stops_it_at_once() {
    for signal in [Signal::TERM, Signal::INT] {
        let (mut child, addr, drain) = server_process(Path::new(""), Stdio::inherit());
        let open = connect(addr);
        let sent = Instant::now();
        kill_process(Pid::from_child(&child), signal).unwrap();
        until_closed(open);
        drain();
        let status = child.wait().unwrap();
        assert!(status.success(), "{signal:?}: {status}");
        assert!(sent.elapsed() < Duration::from_secs(5), "{signal:?}");
    }
}

#[test]
fn a_closed_stderr_stops_nothing() {
    let dir = scratch("stderr");
    let (cert, key) = (dir.join("cert.pem"), dir.join("key.pem"));
    let (made, cert_pem, key_pem) = certificate();
    write_at(&cert, &cert_pem, 0);
    write_at(&key, &key_pem, 0);
    let (mut child, addr, drain) = server_process(&dir, Stdio::piped());
    drop(child.stderr.take());
    // The server has something to say about this, and nowhere to say it.
    write_at(&cert, "not a certificate", 10);
    let shown = std::panic::catch_unwind(|| shown(addr, &[&made]));
    kill_process(Pid::from_child(&child), Signal::TERM).unwrap();
    drain();
    child.wait().unwrap();
    assert_eq!(shown.unwrap(), made);
    std::fs::remove_dir_all(dir).unwrap();
}
