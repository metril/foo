//! Logging in as a browser does it.

use std::fs::Permissions;
use std::io::{Read, Write};
use std::net::{SocketAddr, TcpStream};
use std::os::unix::fs::PermissionsExt;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::sync::mpsc::channel;
use std::thread;
use std::time::{Duration, Instant, SystemTime};

use base64ct::{Base64UrlUnpadded as B64, Encoding};
use foo_web::{Codes, Config, Dirs, PAGE_VERSION, Store, Times, serve_with};
use ring::rand::SystemRandom;
use ring::signature::{ECDSA_P256_SHA256_FIXED_SIGNING, EcdsaKeyPair, KeyPair};
use rustix::fs::{FlockOperation, flock};
use serde_json::{Value, json};
use tungstenite::client::IntoClientRequest;
use tungstenite::{Message, WebSocket};

const DAY: u64 = 86_400;
const PASSWORD: &str = "correct horse battery";

/// An empty state directory of this test's own.
fn scratch(name: &str) -> PathBuf {
    let dir =
        Path::new(env!("CARGO_TARGET_TMPDIR")).join(format!("login-{name}-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    // Whatever the umask: the store refuses what others can write.
    set_mode(&dir, 0o700);
    dir
}

fn set_mode(path: &Path, mode: u32) {
    std::fs::set_permissions(path, Permissions::from_mode(mode)).unwrap();
}

struct Server {
    addr: SocketAddr,
    state: PathBuf,
    codes: Arc<Codes>,
}

impl Server {
    fn start(name: &str) -> Server {
        Server::on(scratch(name))
    }

    fn on(state: PathBuf) -> Server {
        Server::timed(state, Duration::from_secs(10))
    }

    /// Serves on a thread that lasts as long as the test's process.
    fn timed(state: PathBuf, login_timeout: Duration) -> Server {
        let config = Config {
            listen: vec!["127.0.0.1:0".parse().unwrap()],
            ..Config::default()
        };
        let times = Times {
            login: login_timeout,
            ..Times::default()
        };
        Server::configured(state, config, times)
    }

    fn configured(state: PathBuf, config: Config, times: Times) -> Server {
        let dirs = Dirs {
            config: state.clone(),
            state: state.clone(),
            program: "/bin/false".into(),
            // No server is there, and the user's own is never looked for.
            runtime: Some(state.clone()),
        };
        let codes = Arc::new(Codes::default());
        let (tx, rx) = channel();
        let shared = codes.clone();
        thread::spawn(move || {
            serve_with(config, dirs, shared, times, move |ready| {
                tx.send(ready).unwrap()
            })
        });
        let addr = rx.recv().unwrap().unwrap()[0];
        Server { addr, state, codes }
    }

    fn store(&self) -> Store {
        Store::open(&self.state).unwrap()
    }

    /// A store whose clock is `ago` seconds behind.
    fn store_at(&self, ago: u64) -> Store {
        Store::open_with_clock(&self.state, move || {
            SystemTime::now() - Duration::from_secs(ago)
        })
        .unwrap()
    }

    fn origin(&self) -> String {
        format!("http://localhost:{}", self.addr.port())
    }

    fn code(&self) -> String {
        self.codes.issue(Instant::now())
    }

    fn connect(&self) -> Page {
        self.open(&self.origin())
    }

    fn open(&self, origin: &str) -> Page {
        let socket = upgrade(self.addr, Some(origin)).unwrap();
        let mut page = Page {
            socket,
            origin: origin.into(),
            heard: Vec::new(),
            challenge: Value::Null,
        };
        page.challenge = page.hear().unwrap();
        page
    }
}

/// The WebSocket, or the status that refused it.
fn upgrade(addr: SocketAddr, origin: Option<&str>) -> Result<WebSocket<TcpStream>, u16> {
    let stream = TcpStream::connect(addr).unwrap();
    stream
        .set_read_timeout(Some(Duration::from_secs(30)))
        .unwrap();
    let mut request = format!("ws://localhost:{}/ws", addr.port())
        .into_client_request()
        .unwrap();
    request
        .headers_mut()
        .insert("user-agent", FIREFOX.parse().unwrap());
    if let Some(origin) = origin {
        request
            .headers_mut()
            .insert("origin", origin.parse().unwrap());
    }
    match tungstenite::client(request, stream) {
        Ok((socket, _)) => Ok(socket),
        Err(tungstenite::HandshakeError::Failure(tungstenite::Error::Http(response))) => {
            Err(response.status().as_u16())
        }
        Err(e) => panic!("{e}"),
    }
}

const FIREFOX: &str =
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10.15; rv:140.0) Gecko/20100101 Firefox/140.0";

struct Page {
    socket: WebSocket<TcpStream>,
    origin: String,
    /// Every message from the host, as sent.
    heard: Vec<String>,
    challenge: Value,
}

impl Page {
    /// The next message, or `None` once closed.
    fn hear(&mut self) -> Option<Value> {
        loop {
            match self.socket.read() {
                Ok(Message::Text(text)) => {
                    self.heard.push(text.to_string());
                    return Some(serde_json::from_str(&text).unwrap());
                }
                Ok(Message::Close(_)) => {}
                Ok(other) => panic!("{other:?}"),
                Err(tungstenite::Error::Io(e)) if e.kind() == std::io::ErrorKind::WouldBlock => {
                    panic!("still open")
                }
                Err(_) => return None,
            }
        }
    }

    fn text(&self, host_id: &str) -> String {
        let challenge = self.challenge["challenge"].as_str().unwrap();
        format!("foo-web-login-1\n{host_id}\n{}\n{challenge}", self.origin)
    }

    fn sign(&self, key: &Browser) -> String {
        key.sign(&self.text(self.challenge["host_id"].as_str().unwrap()))
    }

    fn say(&mut self, message: &Value) -> Value {
        self.socket
            .send(Message::text(message.to_string()))
            .unwrap();
        self.hear().expect("an answer")
    }

    fn with_key(&mut self, key: &Browser) -> Value {
        let sig = self.sign(key);
        self.say(&json!({"t": "key", "key": key.id(), "sig": sig}))
    }

    fn code_message(&self, code: &str, key: &Browser) -> Value {
        let sig = self.sign(key);
        json!({"t": "code", "code": code, "public_key": key.public(), "sig": sig})
    }

    fn with_code(&mut self, code: &str, key: &Browser) -> Value {
        let message = self.code_message(code, key);
        self.say(&message)
    }

    fn with_password(&mut self, password: &str, key: &Browser) -> Value {
        let sig = self.sign(key);
        self.say(
            &json!({"t": "password", "password": password, "public_key": key.public(), "sig": sig}),
        )
    }

    /// The host closes after `out`.
    fn closed(mut self) {
        assert_eq!(self.hear(), None);
    }
}

/// What a browser keeps.
struct Browser {
    pair: EcdsaKeyPair,
}

impl Browser {
    fn new() -> Browser {
        let random = SystemRandom::new();
        let alg = &ECDSA_P256_SHA256_FIXED_SIGNING;
        let pkcs8 = EcdsaKeyPair::generate_pkcs8(alg, &random).unwrap();
        Browser {
            pair: EcdsaKeyPair::from_pkcs8(alg, pkcs8.as_ref(), &random).unwrap(),
        }
    }

    fn public_bytes(&self) -> [u8; 65] {
        self.pair.public_key().as_ref().try_into().unwrap()
    }

    fn public(&self) -> String {
        B64::encode_string(&self.public_bytes())
    }

    fn id(&self) -> String {
        let digest = ring::digest::digest(&ring::digest::SHA256, &self.public_bytes());
        digest.as_ref()[..16]
            .iter()
            .map(|b| format!("{b:02x}"))
            .collect()
    }

    fn sign(&self, text: &str) -> String {
        let signature = self
            .pair
            .sign(&SystemRandom::new(), text.as_bytes())
            .unwrap();
        B64::encode_string(signature.as_ref())
    }
}

fn out(reason: &str) -> Value {
    json!({"t": "out", "reason": reason})
}

fn assert_in(answer: &Value, key: &Browser) {
    assert_eq!(answer["t"], "in", "{answer}");
    assert_eq!(answer["key"], key.id());
    assert_eq!(answer["version"], PAGE_VERSION);
    assert!(!answer["name"].as_str().unwrap().is_empty());
    assert!(!answer["user"].as_str().unwrap().is_empty());
}

/// Logs a new browser in with a link.
fn enrolled(server: &Server) -> Browser {
    let key = Browser::new();
    assert_in(&server.connect().with_code(&server.code(), &key), &key);
    key
}

fn refused(mut page: Page, answer: Value, reason: &str) {
    assert_eq!(answer, out(reason));
    assert_eq!(page.hear(), None);
}

#[test]
fn a_link_works_once() {
    let server = Server::start("once");
    let code = server.code();
    let key = Browser::new();
    assert_in(&server.connect().with_code(&code, &key), &key);
    let listed = server.store().keys();
    assert_eq!(listed.len(), 1);
    assert_eq!(listed[0].id, key.id());
    assert_eq!(listed[0].id.len(), 32);
    assert_eq!(listed[0].origin, server.origin());
    assert_eq!(listed[0].label, "Firefox on macOS");
    let mut page = server.connect();
    let answer = page.with_code(&code, &Browser::new());
    refused(page, answer, "code");
    assert_eq!(server.store().keys().len(), 1);
}

#[test]
fn a_link_expires_after_ten_minutes() {
    let server = Server::start("expiry");
    let ago = |seconds| Instant::now() - Duration::from_secs(seconds);
    let mut page = server.connect();
    let answer = page.with_code(&server.codes.issue(ago(600)), &Browser::new());
    refused(page, answer, "code");
    let key = Browser::new();
    let code = server.codes.issue(ago(590));
    assert_in(&server.connect().with_code(&code, &key), &key);
}

#[test]
fn a_malformed_request_does_not_burn_the_code() {
    let server = Server::start("burn");
    let code = server.code();
    let key = Browser::new();
    // Signed by another key than the one offered.
    let mut page = server.connect();
    let mut message = page.code_message(&code, &key);
    message["public_key"] = Browser::new().public().into();
    let answer = page.say(&message);
    refused(page, answer, "code");
    // Not a point of the curve.
    let mut page = server.connect();
    let mut message = page.code_message(&code, &key);
    let mut point = [1; 65];
    point[0] = 4;
    message["public_key"] = B64::encode_string(&point).into();
    let answer = page.say(&message);
    refused(page, answer, "code");
    assert_in(&server.connect().with_code(&code, &key), &key);
}

#[test]
fn a_key_logs_in_again() {
    let server = Server::start("again");
    let key = enrolled(&server);
    for _ in 0..2 {
        assert_in(&server.connect().with_key(&key), &key);
    }
    let mut page = server.connect();
    let answer = page.with_key(&Browser::new());
    refused(page, answer, "key");
    // The ID alone is not enough.
    let mut page = server.connect();
    let sig = page.sign(&Browser::new());
    let answer = page.say(&json!({"t": "key", "key": key.id(), "sig": sig}));
    refused(page, answer, "key");

    assert_eq!(server.store().remove(Some(&key.id())).unwrap(), 1);
    let mut page = server.connect();
    let answer = page.with_key(&key);
    refused(page, answer, "key");
}

#[test]
fn a_key_expires_30_days_after_its_last_use() {
    let server = Server::start("key-expiry");
    let origin = server.origin();
    let (old, used) = (Browser::new(), Browser::new());
    server
        .store_at(31 * DAY)
        .add_key(&old.public_bytes(), &origin, "old")
        .unwrap();
    server
        .store_at(40 * DAY)
        .add_key(&used.public_bytes(), &origin, "used")
        .unwrap();
    assert!(
        server
            .store_at(20 * DAY)
            .use_key(&used.id(), &origin)
            .is_some()
    );
    assert_eq!(server.store().keys().len(), 1);

    let mut page = server.connect();
    let answer = page.with_key(&old);
    refused(page, answer, "key");
    assert_in(&server.connect().with_key(&used), &used);
    let now = SystemTime::now()
        .duration_since(SystemTime::UNIX_EPOCH)
        .unwrap()
        .as_secs();
    let keys = server.store().keys();
    assert!(now - keys[0].used < 60, "{}", keys[0].used);
}

#[test]
fn last_used_is_saved_at_most_daily() {
    let state = scratch("daily");
    let at = |ago: u64| {
        Store::open_with_clock(&state, move || {
            SystemTime::UNIX_EPOCH + Duration::from_secs(1_000_000_000 - ago)
        })
        .unwrap()
    };
    let key = Browser::new();
    let added = at(2 * DAY)
        .add_key(&key.public_bytes(), "http://localhost", "x")
        .unwrap();
    let file = state.join("web/keys.json");
    let written = std::fs::read(&file).unwrap();
    let soon = at(DAY + 1).use_key(&added.id, "http://localhost").unwrap();
    assert_eq!(soon.used, added.used);
    assert_eq!(std::fs::read(&file).unwrap(), written);
    let later = at(0).use_key(&added.id, "http://localhost").unwrap();
    assert_eq!(later.used, 1_000_000_000);
    assert_ne!(std::fs::read(&file).unwrap(), written);
    assert!(at(0).use_key(&added.id, "http://localhost:1").is_none());
}

#[test]
fn at_most_100_keys_are_kept() {
    let state = scratch("many");
    let at = |second: u64| {
        Store::open_with_clock(&state, move || {
            SystemTime::UNIX_EPOCH + Duration::from_secs(1_000_000 + second)
        })
        .unwrap()
    };
    let public = |n: u8| {
        let mut public = [n; 65];
        public[0] = 4;
        public
    };
    let label = format!("bad\u{1b}\n{}", "x".repeat(100));
    let ids: Vec<String> = (0..101)
        .map(|n| at(n.into()).add_key(&public(n), "o", &label).unwrap().id)
        .collect();
    let keys = at(200).keys();
    assert_eq!(keys.len(), 100);
    assert!(!keys.iter().any(|k| k.id == ids[0]));
    assert!(keys.iter().any(|k| k.id == ids[100]));
    assert_eq!(keys[0].label, format!("bad{}", "x".repeat(61)));
    assert_eq!(at(200).remove(None).unwrap(), 100);
    assert!(at(200).keys().is_empty());
}

#[test]
fn a_signature_cannot_be_replayed() {
    let server = Server::start("replay");
    let key = enrolled(&server);
    let mut first = server.connect();
    let sig = first.sign(&key);
    let message = json!({"t": "key", "key": key.id(), "sig": sig});
    assert_in(&first.say(&message), &key);
    let mut second = server.connect();
    assert_ne!(first.challenge["challenge"], second.challenge["challenge"]);
    let answer = second.say(&message);
    refused(second, answer, "key");

    let code = server.code();
    let message = server.connect().code_message(&code, &key);
    let mut other = server.connect();
    let answer = other.say(&message);
    refused(other, answer, "code");
}

#[test]
fn a_key_from_another_port_is_refused() {
    let server = Server::start("port");
    let key = enrolled(&server);
    // A tunnel or another program's page on this host.
    for origin in [
        "http://localhost:3000".to_string(),
        format!("http://127.0.0.1:{}", server.addr.port()),
    ] {
        let mut page = server.open(&origin);
        let answer = page.with_key(&key);
        refused(page, answer, "key");
    }
    // Nor does a signature made for one origin serve at another.
    let sig = server.connect().sign(&key);
    let mut page = server.open("http://localhost:3000");
    let answer = page.say(&json!({"t": "key", "key": key.id(), "sig": sig}));
    refused(page, answer, "key");
    assert_in(&server.connect().with_key(&key), &key);
}

#[test]
fn a_signature_for_another_host_is_refused() {
    let server = Server::start("host");
    let other = Server::start("host-other");
    let key = enrolled(&server);
    let host_id = other.store().host_id().to_string();
    assert_ne!(host_id, server.store().host_id());
    let mut page = server.connect();
    let sig = key.sign(&page.text(&host_id));
    let answer = page.say(&json!({"t": "key", "key": key.id(), "sig": sig}));
    refused(page, answer, "key");
}

#[test]
fn a_bad_or_missing_origin_gets_403() {
    let server = Server::start("origin");
    let port = server.addr.port();
    for origin in [
        None,
        Some("null".to_string()),
        Some("http://evil.example".to_string()),
        Some(format!("https://localhost:{port}")),
        Some(format!("http://localhost:{port}/")),
    ] {
        let got = upgrade(server.addr, origin.as_deref()).map(drop);
        assert_eq!(got, Err(403), "{origin:?}");
    }
    let plain = |headers: &str| {
        let mut stream = TcpStream::connect(server.addr).unwrap();
        stream
            .set_read_timeout(Some(Duration::from_secs(20)))
            .unwrap();
        write!(
            stream,
            "GET /ws HTTP/1.1\r\nConnection: close\r\n{headers}\r\n"
        )
        .unwrap();
        let mut answer = String::new();
        stream.read_to_string(&mut answer).unwrap();
        answer
    };
    let local = "Host: localhost\r\nOrigin: http://localhost\r\n";
    let twice = format!("{local}Origin: http://evil.example\r\n");
    assert!(plain(&twice).starts_with("HTTP/1.1 403"));
    assert!(
        plain("Host: evil.example\r\nOrigin: http://localhost\r\n").starts_with("HTTP/1.1 421")
    );
    // Not a WebSocket.
    let answer = plain(local);
    assert!(answer.starts_with("HTTP/1.1 4"), "{answer}");
    assert!(answer.contains("content-security-policy"), "{answer}");
}

#[test]
fn a_password_logs_in_and_is_slowed_down() {
    let server = Server::start("password");
    let key = enrolled(&server);

    let mut page = server.connect();
    assert_eq!(page.challenge["password"], false);
    let answer = page.with_password(PASSWORD, &Browser::new());
    refused(page, answer, "password");

    // Set while the server runs, as `foo web passwd` does.
    server.store().set_password(Some(PASSWORD)).unwrap();
    let mut page = server.connect();
    assert_eq!(page.challenge["password"], true);
    let browser = Browser::new();
    assert_in(&page.with_password(PASSWORD, &browser), &browser);
    assert_in(&server.connect().with_key(&browser), &browser);

    for _ in 0..5 {
        let mut page = server.connect();
        let answer = page.with_password("wrong", &Browser::new());
        refused(page, answer, "password");
    }
    // Even the right one has to wait.
    let mut page = server.connect();
    let answer = page.with_password(PASSWORD, &Browser::new());
    assert_eq!(answer, json!({"t": "out", "reason": "wait", "wait_s": 1}));
    page.closed();
    assert_in(&server.connect().with_key(&key), &key);
    let last = enrolled(&server);

    server.store().set_password(None).unwrap();
    assert_eq!(server.connect().challenge["password"], false);
    assert_eq!(server.store().keys().len(), 3, "{}", last.id());
}

#[test]
fn nothing_is_told_before_login() {
    let server = Server::start("silent");
    server.store().set_password(Some(PASSWORD)).unwrap();
    for attempt in 0..3 {
        let mut page = server.connect();
        let key = Browser::new();
        let answer = match attempt {
            0 => page.with_key(&key),
            1 => page.with_code("x", &key),
            _ => page.with_password("wrong", &key),
        };
        let fields: Vec<&String> = page.challenge.as_object().unwrap().keys().collect();
        assert_eq!(fields, ["challenge", "host_id", "password", "t"]);
        assert_eq!(page.challenge["t"], "challenge");
        let bytes = B64::decode_vec(page.challenge["challenge"].as_str().unwrap()).unwrap();
        assert_eq!(bytes.len(), 32);
        let host_id = page.challenge["host_id"].as_str().unwrap();
        assert_eq!(host_id.len(), 32);
        assert!(host_id.bytes().all(|b| b.is_ascii_hexdigit()));
        assert_eq!(answer.as_object().unwrap().len(), 2, "{answer}");
        assert_eq!(page.heard.len(), 2);
    }
}

#[test]
fn only_one_short_text_message_is_listened_to() {
    let server = Server::start("limits");
    let code = server.code();
    let key = Browser::new();
    for message in [
        Message::text("x".repeat(4097)),
        Message::binary(b"{}".to_vec()),
        Message::text("{}"),
        Message::text("not json"),
    ] {
        let mut page = server.connect();
        page.socket.send(message).unwrap();
        assert_eq!(page.hear(), None);
    }
    // A second message gets no second try.
    let mut page = server.connect();
    let good = page.code_message(&code, &key);
    let sig = page.sign(&Browser::new());
    page.socket
        .send(Message::text(
            json!({"t": "key", "key": key.id(), "sig": sig}).to_string(),
        ))
        .unwrap();
    page.socket.send(Message::text(good.to_string())).unwrap();
    assert_eq!(page.hear(), Some(out("key")));
    assert_eq!(page.hear(), None);
    assert!(server.store().keys().is_empty());
}

#[test]
fn few_and_brief_are_the_logins_that_wait() {
    let limit = Duration::from_secs(2);
    let server = Server::timed(scratch("waiting"), limit);
    let key = enrolled(&server);
    let mut logged_in = server.connect();
    assert_in(&logged_in.with_key(&key), &key);

    let start = Instant::now();
    let waiting: Vec<Page> = (0..32).map(|_| server.connect()).collect();
    let more = upgrade(server.addr, Some(&server.origin())).map(drop);
    assert_eq!(more, Err(503));
    for page in waiting {
        page.closed();
    }
    let after = start.elapsed();
    assert!(
        after >= limit && after < Duration::from_secs(8),
        "{after:?}"
    );
    assert_in(&server.connect().with_key(&key), &key);

    // One that is logged in stays, and what it says that is unknown is ignored.
    assert_eq!(logged_in.hear(), Some(json!({"t": "server", "up": false})));
    logged_in.socket.send(Message::text("{}")).unwrap();
    logged_in.socket.send(Message::Ping("here".into())).unwrap();
    assert!(matches!(logged_in.socket.read().unwrap(), Message::Pong(p) if p == "here"));
}

#[test]
fn a_corrupt_keys_file_locks_out_not_opens() {
    let state = scratch("corrupt");
    std::fs::create_dir(state.join("web")).unwrap();
    set_mode(&state.join("web"), 0o700);
    let keys = state.join("web/keys.json");
    for junk in ["not json", "{}", "[{\"id\": 1}]"] {
        std::fs::write(&keys, junk).unwrap();
        let store = Store::open(&state).unwrap();
        assert!(store.keys().is_empty(), "{junk}");
    }
    std::fs::write(&keys, "not json").unwrap();
    std::fs::write(state.join("web/password"), "junk").unwrap();
    let server = Server::on(state.clone());
    let key = Browser::new();
    let mut page = server.connect();
    assert_eq!(page.challenge["password"], false);
    let answer = page.with_key(&key);
    refused(page, answer, "key");
    for junk in ["junk", "", "$argon2id$v=19$m=19456,t=2,p=1$c29tZXNhbHQ"] {
        std::fs::write(state.join("web/password"), junk).unwrap();
        for tried in ["junk", ""] {
            assert!(!server.store().check_password(tried), "{junk:?}");
        }
    }
    // Reading leaves it; the next write moves it aside.
    assert_eq!(std::fs::read(&keys).unwrap(), b"not json");
    assert_in(&server.connect().with_code(&server.code(), &key), &key);
    assert_eq!(
        std::fs::read(state.join("web/keys.json.bad")).unwrap(),
        b"not json"
    );
    assert_eq!(server.store().keys().len(), 1);
}

#[test]
fn files_are_private_and_hold_no_secret() {
    let server = Server::start("private");
    server.store().set_password(Some(PASSWORD)).unwrap();
    let code = server.code();
    let key = Browser::new();
    assert_in(&server.connect().with_code(&code, &key), &key);
    let browser = Browser::new();
    assert_in(
        &server.connect().with_password(PASSWORD, &browser),
        &browser,
    );

    let web = server.state.join("web");
    let mode = |path: &Path| path.metadata().unwrap().permissions().mode() & 0o777;
    assert_eq!(mode(&web), 0o700);
    let mut names = Vec::new();
    for entry in std::fs::read_dir(&web).unwrap() {
        let path = entry.unwrap().path();
        assert_eq!(mode(&path), 0o600, "{path:?}");
        let text = String::from_utf8(std::fs::read(&path).unwrap()).unwrap();
        for secret in [code.as_str(), PASSWORD] {
            assert!(!text.contains(secret), "{path:?}");
        }
        names.push(path.file_name().unwrap().to_str().unwrap().to_string());
    }
    names.sort();
    assert_eq!(names, ["host_id", "keys.json", "lock", "password"]);
    let hash = std::fs::read_to_string(web.join("password")).unwrap();
    assert!(
        hash.starts_with("$argon2id$v=19$m=19456,t=2,p=1$"),
        "{hash}"
    );
}

#[test]
fn a_state_directory_must_be_ours_and_real() {
    let state = scratch("real");
    std::os::unix::fs::symlink(scratch("real-target"), state.join("web")).unwrap();
    assert!(Store::open(&state).is_err());
    // `/` belongs to root.
    if !rustix::process::getuid().is_root() {
        assert!(Store::open(Path::new("/")).is_err());
    }
}

#[test]
fn a_held_lock_stops_no_other_request() {
    let server = Server::start("locked");
    let key = Browser::new();
    // Old enough that logging in saves it.
    server
        .store_at(2 * DAY)
        .add_key(&key.public_bytes(), &server.origin(), "x")
        .unwrap();
    let new = Browser::new();
    let (mut by_key, mut by_code) = (server.connect(), server.connect());
    let sig = by_key.sign(&key);
    let code = by_code.code_message(&server.code(), &new);

    let lock = std::fs::File::open(server.state.join("web/lock")).unwrap();
    flock(&lock, FlockOperation::LockExclusive).unwrap();
    let message = json!({"t": "key", "key": key.id(), "sig": sig});
    by_key
        .socket
        .send(Message::text(message.to_string()))
        .unwrap();
    by_code
        .socket
        .send(Message::text(code.to_string()))
        .unwrap();
    // For the server to get there; nothing says when it has.
    thread::sleep(Duration::from_millis(200));
    let mut page = TcpStream::connect(server.addr).unwrap();
    page.set_read_timeout(Some(Duration::from_secs(5))).unwrap();
    write!(
        page,
        "GET / HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n"
    )
    .unwrap();
    let mut answer = String::new();
    page.read_to_string(&mut answer).unwrap();
    assert!(answer.starts_with("HTTP/1.1 200"), "{answer}");

    drop(lock);
    assert_in(&by_key.hear().unwrap(), &key);
    assert_in(&by_code.hear().unwrap(), &new);
}

#[test]
fn a_key_used_in_the_future_counts_from_now() {
    let state = scratch("future");
    let at = |days: i64| {
        Store::open_with_clock(&state, move || {
            let by = Duration::from_secs(days.unsigned_abs() * DAY);
            match days < 0 {
                true => SystemTime::now() - by,
                false => SystemTime::now() + by,
            }
        })
        .unwrap()
    };
    let key = Browser::new();
    at(100)
        .add_key(&key.public_bytes(), "http://localhost", "x")
        .unwrap();
    let now = SystemTime::now()
        .duration_since(SystemTime::UNIX_EPOCH)
        .unwrap()
        .as_secs();
    let used = at(0).keys()[0].used;
    assert!(used <= now + 60, "{used}");
    // Saved, not only read so.
    assert_eq!(at(29).keys()[0].used, used);
    assert!(at(31).keys().is_empty());
}

#[test]
fn an_empty_password_is_refused() {
    let state = scratch("empty");
    let store = Store::open(&state).unwrap();
    store.set_password(Some(PASSWORD)).unwrap();
    assert!(store.set_password(Some("")).is_err());
    assert!(store.check_password(PASSWORD));
    assert!(!store.check_password(""));
}

#[test]
fn a_directory_others_can_write_is_refused() {
    for (name, mode) in [("group", 0o720), ("others", 0o702)] {
        let state = scratch(name);
        set_mode(&state, mode);
        let refused = Store::open(&state).err().unwrap().to_string();
        assert!(refused.contains("write"), "{refused}");
        set_mode(&state, 0o755);
        Store::open(&state).unwrap();
        set_mode(&state.join("web"), mode);
        let refused = Store::open(&state).err().unwrap().to_string();
        assert!(
            refused.contains("web") && refused.contains("write"),
            "{refused}"
        );
    }
}

#[test]
fn at_most_64_are_logged_in() {
    let server = Server::start("online");
    let key = enrolled(&server);
    let login = || {
        let mut page = server.connect();
        assert_in(&page.with_key(&key), &key);
        page
    };
    // The one `enrolled` made has gone.
    let mut online: Vec<Page> = (0..63).map(|_| login()).collect();
    let (mut last, mut late) = (server.connect(), server.connect());
    assert_in(&last.with_key(&key), &key);
    // It was let in to try, but there is no room left: the code is not used up.
    let (code, new) = (server.code(), Browser::new());
    let message = late.code_message(&code, &new);
    late.socket
        .send(Message::text(message.to_string()))
        .unwrap();
    assert_eq!(late.hear(), None);
    let more = upgrade(server.addr, Some(&server.origin())).map(drop);
    assert_eq!(more, Err(503));

    let mut gone = online.pop().unwrap();
    gone.socket.close(None).unwrap();
    while gone.socket.read().is_ok() {}
    assert_in(&server.connect().with_code(&code, &new), &new);
}

/// Proxies drop quiet connections: behind a `url` without a certificate of our
/// own, there is a ping, and otherwise nothing at all.
#[test]
fn only_a_proxied_page_is_pinged() {
    for proxied in [true, false] {
        let state = scratch(if proxied { "ping" } else { "quiet" });
        let config = Config {
            listen: vec!["127.0.0.1:0".parse().unwrap()],
            url: proxied.then(|| "https://box.example".into()),
            ..Config::default()
        };
        let times = Times {
            ping: Duration::from_millis(20),
            ..Times::default()
        };
        let server = Server::configured(state, config, times);
        let key = Browser::new();
        let mut page = server.connect();
        assert_in(&page.with_code(&server.code(), &key), &key);
        assert_eq!(page.hear(), Some(json!({"t": "server", "up": false})));
        let limit = Duration::from_millis(if proxied { 30_000 } else { 200 });
        page.socket.get_ref().set_read_timeout(Some(limit)).unwrap();
        let heard = page.socket.read();
        match proxied {
            true => assert!(matches!(heard, Ok(Message::Ping(_))), "{heard:?}"),
            false => assert!(heard.is_err(), "{heard:?}"),
        }
    }
}

#[test]
fn a_refused_login_holds_no_place() {
    let server = Server::start("refused-place");
    let key = enrolled(&server);
    let login = || {
        let mut page = server.connect();
        assert_in(&page.with_key(&key), &key);
        page
    };
    let _online: Vec<Page> = (0..63).map(|_| login()).collect();
    // Refused, and it does not close its end.
    let mut refused = server.connect();
    assert_eq!(refused.with_key(&Browser::new()), out("key"));
    login();
}

#[test]
fn a_password_over_1024_bytes_is_not_kept() {
    let store = Store::open(&scratch("long")).unwrap();
    store.set_password(Some(&"x".repeat(1024))).unwrap();
    let refused = store.set_password(Some(&"x".repeat(1025))).unwrap_err();
    assert!(refused.to_string().contains("1024"), "{refused}");
    assert!(store.check_password(&"x".repeat(1024)));
}
