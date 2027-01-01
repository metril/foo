//! The `foo web` commands.

use std::fs::{self, File};
use std::io::{self, BufRead, BufReader, Read, Write};
use std::os::fd::{AsFd, FromRawFd, OwnedFd};
use std::os::linux::net::SocketAddrExt;
use std::os::unix::ffi::OsStrExt;
use std::os::unix::fs::OpenOptionsExt;
use std::os::unix::net::{SocketAddr, UnixDatagram, UnixStream};
use std::path::Path;
use std::process::ExitCode;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use foo_server::paths;
use foo_web::{Config, Dirs, MAX_PASSWORD, Request, Store};
use rustix::event::{PollFd, PollFlags, poll};
use rustix::fs::{FlockOperation, flock};
use rustix::termios::{LocalModes, OptionalActions, SpecialCodeIndex, Termios};
use serde_json::{Value, json};

use crate::commands::{Args, Failure, NO_SERVER, Output, done, shown, usage};
use crate::{conn, daemon};

const MIN_PASSWORD: usize = 8;
const CTRL_C: u8 = 3;
/// `EX_CONFIG`: the status of `web run` for settings it cannot serve, which its
/// unit does not try again.
pub const BAD_SETTINGS: u8 = 78;

fn dirs() -> io::Result<Dirs> {
    Ok(Dirs {
        config: foo_web::config_dir()?,
        state: paths::state_dir()?,
        program: daemon::exe(),
        runtime: None,
    })
}

/// Tells a service manager that waits for it (`Type=notify`) that this is
/// ready. Its socket is not passed on to what is started here.
fn ready_notice() -> impl FnOnce() {
    let to = std::env::var_os("NOTIFY_SOCKET");
    // SAFETY: the process has one thread here.
    unsafe { std::env::remove_var("NOTIFY_SOCKET") };
    move || {
        let Some(to) = to else { return };
        // A leading `@` names a socket that has no file.
        let address = match to.as_bytes().strip_prefix(b"@") {
            Some(name) => SocketAddr::from_abstract_name(name),
            None => SocketAddr::from_pathname(&to),
        };
        let sent =
            address.and_then(|address| UnixDatagram::unbound()?.send_to_addr(b"READY=1", &address));
        if let Err(e) = sent {
            eprintln!("foo web: cannot say that it is ready: {e}");
        }
    }
}

/// `foo web run`: `foo web` itself.
pub fn run(report: bool) -> u8 {
    let ready = ready_notice();
    let tell = daemon::teller(report);
    let dirs = match dirs() {
        Ok(dirs) => dirs,
        Err(e) => {
            tell(Err(e.to_string()));
            return 1;
        }
    };
    match settings(&dirs) {
        Ok(config) => {
            let ended = foo_web::serve(config, dirs, |started| {
                if started.is_ok() {
                    ready();
                }
                tell(started.map(drop))
            });
            u8::from(ended != ExitCode::SUCCESS)
        }
        Err(e) => {
            tell(Err(e));
            BAD_SETTINGS
        }
    }
}

/// The settings, if they can be served.
fn settings(dirs: &Dirs) -> Result<Config, String> {
    let config = Config::load(&dirs.config.join("config.toml"))?;
    config.access()?;
    Ok(config)
}

/// The control socket of the running `foo web`, and its process, wherever it
/// put it.
pub fn find() -> io::Result<Option<(UnixStream, i32)>> {
    for dir in paths::runtime_dirs()? {
        match conn::socket(&dir.join(foo_web::SOCKET)) {
            Ok(found) => return Ok(Some(found)),
            Err(e)
                if matches!(
                    e.kind(),
                    io::ErrorKind::NotFound | io::ErrorKind::ConnectionRefused
                ) => {}
            Err(e) => return Err(e),
        }
    }
    Ok(None)
}

fn not_running() -> Failure {
    Failure {
        code: NO_SERVER,
        name: "not_running",
        message: "foo web is not running; start it with: foo web start".into(),
    }
}

fn ask(mut stream: &UnixStream, request: &Request) -> io::Result<Value> {
    stream.set_read_timeout(Some(Duration::from_secs(30)))?;
    let request = serde_json::to_string(request)?;
    stream.write_all(format!("{request}\n").as_bytes())?;
    let mut line = String::new();
    BufReader::new(stream.take(64 << 10)).read_line(&mut line)?;
    let reply: Value = serde_json::from_str(&line)
        .map_err(|_| io::Error::other("foo web gave no answer; try again"))?;
    match reply["error"].as_str() {
        Some(e) => Err(io::Error::other(shown(e))),
        None => Ok(reply),
    }
}

/// Whether a `foo web` answers on its control socket.
pub fn answers() -> bool {
    find()
        .ok()
        .flatten()
        .is_some_and(|(stream, _)| ask(&stream, &Request::Status).is_ok())
}

/// What keeps `foo web` from serving its settings, if anything does.
pub fn config_error() -> Option<String> {
    settings(&dirs().ok()?).err()
}

fn running() -> Result<(UnixStream, i32), Failure> {
    find()?.ok_or_else(not_running)
}

fn new_link(stream: &UnixStream) -> io::Result<String> {
    let reply = ask(stream, &Request::Link)?;
    let url = reply["url"].as_str().ok_or(io::ErrorKind::InvalidData)?;
    Ok(url.to_owned())
}

fn link_text(url: &str) -> String {
    format!("Open {}\nWorks once, for 10 minutes.", shown(url))
}

/// Starts `foo web` unless it runs, and says where to log in.
pub fn start() -> Result<Output, Failure> {
    let mut started = false;
    if find()?.is_none() {
        let runtime = paths::runtime_dir()?;
        paths::private_dir(&runtime)?;
        // One starter at a time.
        let lock = File::options()
            .write(true)
            .create(true)
            .truncate(false)
            .mode(0o600)
            .open(runtime.join("web.start.lock"))?;
        flock(&lock, FlockOperation::LockExclusive).map_err(io::Error::from)?;
        if find()?.is_none() {
            detach()?;
            started = true;
        }
    }
    let (stream, pid) = running()?;
    let url = new_link(&stream)?;
    done(
        link_text(&url),
        json!({"running": true, "pid": pid, "already_running": !started, "url": url}),
    )
}

fn detach() -> io::Result<()> {
    let state = paths::state_dir()?;
    fs::create_dir_all(state.parent().unwrap_or(Path::new("/")))?;
    paths::private_dir(&state)?;
    // It runs in "/", so what was named must be named in full. What was not is
    // left for it to look up: enabling linger moves the runtime directory.
    let mut named = Vec::new();
    for name in ["FOO_RUNTIME_DIR", "FOO_STATE_DIR", "FOO_CONFIG_DIR"] {
        if let Some(value) = std::env::var_os(name).filter(|v| !v.is_empty()) {
            named.push((name, std::path::absolute(value)?));
        }
    }
    let envs: Vec<(&str, &Path)> = named.iter().map(|(n, v)| (*n, v.as_path())).collect();
    daemon::detach(&["web", "run", "--report"], &state.join("web.log"), &envs)?;
    Ok(())
}

pub fn link() -> Result<Output, Failure> {
    let url = new_link(&running()?.0)?;
    done(link_text(&url), json!({"url": url}))
}

pub fn stop() -> Result<Output, Failure> {
    let (stream, pid) = running()?;
    // Held from before it is asked, so that its number is still its own.
    let process = daemon::watch(pid)?;
    ask(&stream, &Request::Stop)?;
    if !daemon::exited(&process) {
        return Err(io::Error::other("foo web did not stop").into());
    }
    done("foo web stopped", json!({"stopped": true}))
}

pub fn status() -> Result<Output, Failure> {
    let Some((stream, _)) = find()? else {
        return Ok(Output {
            text: "not running".into(),
            json: json!({
                "running": false, "pid": null, "version": null,
                "addresses": [], "pages": null, "server": null,
            }),
            code: NO_SERVER,
        });
    };
    let mut status = ask(&stream, &Request::Status)?;
    let addresses: Vec<String> = status["addresses"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|a| a.as_str().map(shown))
        .collect();
    let text = format!(
        "running: pid {}, version {}\nlistening on: {}\nopen pages: {}\nFoo server: {}",
        status["pid"],
        shown(status["version"].as_str().unwrap_or_default()),
        addresses.join(", "),
        status["pages"],
        if status["server"] == true {
            "running"
        } else {
            "not running"
        }
    );
    status["running"] = true.into();
    done(text, status)
}

fn store() -> io::Result<Store> {
    Store::open(&paths::state_dir()?)
}

/// "today", or how many days ago.
fn ago(then: u64) -> String {
    let now = SystemTime::now().duration_since(UNIX_EPOCH);
    match now.map_or(0, |d| d.as_secs()).saturating_sub(then) / 86_400 {
        0 => "today".into(),
        1 => "1 day ago".into(),
        days => format!("{days} days ago"),
    }
}

/// Lists the logins, or ends the one named, or all.
pub fn logout(args: &Args, id: Option<&str>) -> Result<Output, Failure> {
    if id.is_some() && args.all {
        return Err(usage("give an ID or --all, not both"));
    }
    if id.is_none() && !args.all {
        let keys = store()?.keys();
        let text = keys
            .iter()
            .map(|k| format!("{}\t{}\t{}", shown(&k.id), shown(&k.label), ago(k.used)))
            .collect::<Vec<_>>()
            .join("\n");
        let logins: Vec<Value> = keys
            .iter()
            .map(|k| json!({"id": k.id, "browser": k.label, "origin": k.origin, "used": k.used}))
            .collect();
        return done(text, json!({"logins": logins}));
    }
    // Through a running one, which closes their pages too.
    let ended = match find()? {
        Some((stream, _)) => {
            let id = id.map(str::to_owned);
            ask(&stream, &Request::Logout { id })?["ended"]
                .as_u64()
                .unwrap_or(0)
        }
        None => store()?.remove(id)? as u64,
    };
    match id {
        Some(id) if ended == 0 => Err(io::Error::other(format!("no login {}", shown(id))).into()),
        _ => done(format!("ended {ended} login(s)"), json!({"ended": ended})),
    }
}

/// Signals that would end the process with the terminal still quiet.
const FATAL: [libc::c_int; 4] = [libc::SIGINT, libc::SIGTERM, libc::SIGHUP, libc::SIGQUIT];

/// Holds back signals while the terminal is quiet: the fatal ones are read
/// from `fd`, and a stop waits until they are let through again.
struct Held {
    fd: File,
    before: libc::sigset_t,
}

impl Held {
    fn new() -> io::Result<Held> {
        // SAFETY: the sets are initialised by `sigemptyset` before use, and
        // every pointer is to a local. The process has one thread here.
        unsafe {
            let mut read: libc::sigset_t = std::mem::zeroed();
            libc::sigemptyset(&mut read);
            for signal in FATAL {
                libc::sigaddset(&mut read, signal);
            }
            let mut held = read;
            libc::sigaddset(&mut held, libc::SIGTSTP);
            let fd = libc::signalfd(-1, &read, libc::SFD_CLOEXEC);
            if fd < 0 {
                return Err(io::Error::last_os_error());
            }
            let fd = File::from(OwnedFd::from_raw_fd(fd));
            let mut before = std::mem::zeroed();
            libc::sigprocmask(libc::SIG_BLOCK, &held, &mut before);
            Ok(Held { fd, before })
        }
    }
}

impl Drop for Held {
    fn drop(&mut self) {
        // SAFETY: `before` is the mask that `sigprocmask` gave.
        unsafe { libc::sigprocmask(libc::SIG_SETMASK, &self.before, std::ptr::null_mut()) };
    }
}

/// A terminal that does not echo, put back when dropped.
struct Quiet {
    saved: Termios,
    /// Dropped after the terminal is back: fields go after `drop`.
    signals: Held,
}

impl Quiet {
    fn new() -> io::Result<Quiet> {
        let saved = rustix::termios::tcgetattr(io::stdin())?;
        let mut quiet = saved.clone();
        // No signals from keys: Ctrl-C ends the line instead, and is seen.
        quiet
            .local_modes
            .remove(LocalModes::ECHO | LocalModes::ECHONL | LocalModes::ISIG);
        quiet.local_modes.insert(LocalModes::ICANON);
        quiet.special_codes[SpecialCodeIndex::VEOL] = CTRL_C;
        let terminal = Quiet {
            saved,
            signals: Held::new()?,
        };
        rustix::termios::tcsetattr(io::stdin(), OptionalActions::Flush, &quiet)?;
        Ok(terminal)
    }

    /// Waits for input; a fatal signal puts the terminal back and ends the
    /// process by it.
    fn wait(&mut self) -> io::Result<()> {
        loop {
            let stdin = io::stdin();
            let mut ready = [
                PollFd::new(&stdin, PollFlags::IN),
                PollFd::new(&self.signals.fd, PollFlags::IN),
            ];
            match poll(&mut ready, None) {
                Err(rustix::io::Errno::INTR) => continue,
                other => other?,
            };
            if ready[1].revents().is_empty() {
                return Ok(());
            }
            let mut info = [0; size_of::<libc::signalfd_siginfo>()];
            self.signals.fd.read_exact(&mut info)?;
            let signal = i32::from_ne_bytes([info[0], info[1], info[2], info[3]]);
            let _ = rustix::termios::tcsetattr(stdin, OptionalActions::Now, &self.saved);
            // SAFETY: restores the default, lets the signal through and sends
            // it to this process, which has one thread here.
            unsafe {
                libc::signal(signal, libc::SIG_DFL);
                libc::sigprocmask(
                    libc::SIG_SETMASK,
                    &self.signals.before,
                    std::ptr::null_mut(),
                );
                libc::raise(signal);
                libc::_exit(128 + signal);
            }
        }
    }

    /// One line, ended by Return; Ctrl-C gives up.
    fn typed(&mut self, input: &mut File, prompt: &str) -> io::Result<String> {
        say(prompt);
        let mut line = Vec::new();
        let mut buf = [0; 1024];
        loop {
            self.wait()?;
            let n = input.read(&mut buf)?;
            line.extend_from_slice(&buf[..n]);
            if n == 0 || line.last() == Some(&CTRL_C) {
                say("\n");
                return Err(io::Error::other("interrupted"));
            }
            if line.last() == Some(&b'\n') {
                say("\n");
                line.pop();
                return password(line);
            }
        }
    }
}

impl Drop for Quiet {
    fn drop(&mut self) {
        let _ = rustix::termios::tcsetattr(io::stdin(), OptionalActions::Now, &self.saved);
    }
}

/// To standard error. A terminal that has gone is not worth a panic.
fn say(text: &str) {
    let _ = io::stderr().write_all(text.as_bytes());
}

/// What was typed or piped, refused rather than cut if it is too long.
fn password(bytes: Vec<u8>) -> io::Result<String> {
    if bytes.len() > MAX_PASSWORD {
        let long = format!("a password has at most {MAX_PASSWORD} bytes");
        return Err(io::Error::other(long));
    }
    String::from_utf8(bytes).map_err(|_| io::Error::other("the password is not UTF-8"))
}

/// Asks twice, without echo.
fn twice() -> Result<String, Failure> {
    let mut terminal = Quiet::new()?;
    // The descriptor itself: the standard handle would read ahead.
    let mut input = File::from(io::stdin().as_fd().try_clone_to_owned()?);
    let password = terminal.typed(&mut input, "New password: ")?;
    if terminal.typed(&mut input, "Again: ")? != password {
        return Err(io::Error::other("the two passwords differ").into());
    }
    Ok(password)
}

/// The first line of standard input.
fn piped() -> io::Result<String> {
    let mut line = Vec::new();
    // Room for the line's end, and one more to see that it is too long.
    let most = MAX_PASSWORD as u64 + 3;
    io::stdin().lock().take(most).read_until(b'\n', &mut line)?;
    while matches!(line.last(), Some(b'\r' | b'\n')) {
        line.pop();
    }
    password(line)
}

pub fn passwd(args: &Args) -> Result<Output, Failure> {
    if args.remove {
        store()?.set_password(None)?;
        return done("Password removed.", json!({"password": false}));
    }
    let password = if args.stdin {
        piped()?
    } else if rustix::termios::isatty(io::stdin()) {
        twice()?
    } else {
        return Err(usage("standard input is not a terminal; use --stdin"));
    };
    if password.chars().count() < MIN_PASSWORD {
        let short = format!("a password has at least {MIN_PASSWORD} characters");
        return Err(io::Error::other(short).into());
    }
    store()?.set_password(Some(&password))?;
    done("Password set.", json!({"password": true}))
}
