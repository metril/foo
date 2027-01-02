//! Parsing and running everything but the helpers. With `--json`, results go
//! to standard output and errors to standard error, as `docs/protocol.md`
//! describes.

use std::ffi::OsString;
use std::fs::File;
use std::io::{self, Read, Write};
use std::net::Shutdown;
use std::os::fd::AsFd;
use std::path::Path;
use std::process::ExitCode;

use foo_proto::{VERSION as PROTOCOL, pb};
use foo_server::text::{MAX_PATH, clean};
use foo_server::{GHOSTTY_COMMIT, VERSION, paths};
use pb::client_message::Body as Request;
use pb::server_message::Body as Reply;
use serde_json::{Value, json};

use crate::conn::{self, Conn};
use crate::{agent, daemon, install, web};

const USAGE: &str = "\
usage: foo server start [--scrollback-lines N] | stop | status
       foo server install [--service] | uninstall
       foo web start | stop | status | link
       foo web logout [ID | --all]
       foo web passwd [--remove | --stdin]
       foo web install [--service]
       foo new [NAME] [--cwd DIR] [-- COMMAND...]
       foo ls
       foo kill PANE
       foo agent working | waiting [TEXT] | done [--stdin]
       foo name [TEXT]
       foo connect
       foo version
All commands accept --json. A TEXT that starts with - goes after --.
";

/// No server is running.
pub const NO_SERVER: u8 = 3;

pub struct Failure {
    pub code: u8,
    pub name: &'static str,
    pub message: String,
}

impl From<io::Error> for Failure {
    fn from(e: io::Error) -> Self {
        Failure {
            code: 1,
            name: "failed",
            message: e.to_string(),
        }
    }
}

pub fn usage(message: &str) -> Failure {
    Failure {
        code: 2,
        name: "usage",
        message: message.to_owned(),
    }
}

fn no_server() -> Failure {
    Failure {
        code: NO_SERVER,
        name: "no_server",
        message: "no server is running; start one with: foo server start".into(),
    }
}

/// Safe to show on a terminal, whatever a program put in it.
pub fn shown(text: &str) -> String {
    clean(text, MAX_PATH)
}

/// Text to print, or the same as JSON.
pub struct Output {
    pub text: String,
    pub json: Value,
    pub code: u8,
}

pub fn done(text: impl Into<String>, json: Value) -> Result<Output, Failure> {
    Ok(Output {
        text: text.into(),
        json,
        code: 0,
    })
}

pub struct Args {
    words: Vec<String>,
    /// Everything after `--`.
    command: Vec<String>,
    json: bool,
    pub service: bool,
    report: bool,
    pub all: bool,
    pub remove: bool,
    pub stdin: bool,
    cwd: Option<String>,
    scrollback: Option<usize>,
}

fn parse(args: Vec<OsString>) -> Result<Args, Failure> {
    let mut out = Args {
        words: Vec::new(),
        command: Vec::new(),
        json: false,
        service: false,
        report: false,
        all: false,
        remove: false,
        stdin: false,
        cwd: None,
        scrollback: None,
    };
    let mut args = args.into_iter().map(|a| {
        a.into_string()
            .map_err(|_| usage("arguments must be UTF-8"))
    });
    while let Some(arg) = args.next() {
        let arg = arg?;
        let mut value = || {
            args.next()
                .unwrap_or_else(|| Err(usage(&format!("{arg} needs a value"))))
        };
        match arg.as_str() {
            "--" => {
                let rest: Vec<String> = args.by_ref().collect::<Result<_, _>>()?;
                // For an agent's words they are only text, dash or not.
                match out.words.first().map(String::as_str) {
                    Some("agent" | "name") => out.words.extend(rest),
                    _ => out.command = rest,
                }
            }
            "--json" => out.json = true,
            "--service" => out.service = true,
            "--report" => out.report = true,
            "--all" => out.all = true,
            "--remove" => out.remove = true,
            "--stdin" => out.stdin = true,
            "--cwd" => out.cwd = Some(value()?),
            "--scrollback-lines" => {
                out.scrollback = Some(
                    value()?
                        .parse()
                        .map_err(|_| usage("not a number of lines"))?,
                );
            }
            "--help" | "-h" => out.words.insert(0, "help".into()),
            other if other.starts_with('-') => {
                return Err(usage(&format!("unknown option {}", shown(other))));
            }
            _ => out.words.push(arg),
        }
    }
    Ok(out)
}

pub fn run(mut args: Vec<OsString>) -> ExitCode {
    let json = args
        .iter()
        .take_while(|a| *a != "--")
        .any(|a| a == "--json");
    // An agent's words are not to be trusted, and no reason to fail.
    let first = args
        .iter()
        .find(|a| !a.as_encoded_bytes().starts_with(b"-"));
    if first.is_some_and(|a| a == "agent" || a == "name") {
        for arg in &mut args {
            *arg = arg.to_string_lossy().into_owned().into();
        }
    }
    let result = parse(args).and_then(|args| {
        let words: Vec<&str> = args.words.iter().map(String::as_str).collect();
        if !args.command.is_empty() && words.first() != Some(&"new") {
            return Err(usage("only `new` takes a command"));
        }
        match words.as_slice() {
            ["server", "run"] => std::process::exit(match daemon::run(args.report) {
                c if c == ExitCode::SUCCESS => 0,
                _ => 1,
            }),
            ["server", "start"] => start(&args),
            ["server", "stop"] => stop(),
            ["server", "status"] => status(),
            ["server", "install"] => install::install(install::What::Server, args.service)
                .map_err(Failure::from)
                .and_then(|r| done(r.text, r.json)),
            ["server", "uninstall"] => install::uninstall()
                .map_err(Failure::from)
                .and_then(|r| done(r.text, r.json)),
            ["web", "run"] => std::process::exit(web::run(args.report).into()),
            ["web", "start"] => web::start(),
            ["web", "stop"] => web::stop(),
            ["web", "status"] => web::status(),
            ["web", "link"] => web::link(),
            ["web", "logout", rest @ ..] if rest.len() <= 1 => {
                web::logout(&args, rest.first().copied())
            }
            ["web", "passwd"] => web::passwd(&args),
            ["web", "install"] => install::install(install::What::Web, args.service)
                .map_err(Failure::from)
                .and_then(|r| done(r.text, r.json)),
            ["connect"] => connect(),
            ["ls"] => list(),
            ["new", rest @ ..] if rest.len() <= 1 => new(&args, rest.first().copied()),
            ["kill", pane] => kill(pane),
            ["agent", "working"] => report(&args, pb::agent::State::Working, ""),
            ["agent", "waiting"] => report(&args, pb::agent::State::Waiting, ""),
            ["agent", "waiting", text] => report(&args, pb::agent::State::Waiting, text),
            ["agent", "done"] => report(&args, pb::agent::State::Done, ""),
            ["name", rest @ ..] if rest.len() <= 1 && !args.stdin => {
                let name = rest.first().copied().unwrap_or_default();
                agent::report(pb::report::What::Name(name.into()), false)
            }
            ["version"] => done(
                format!("foo {VERSION} (protocol {PROTOCOL}, ghostty {GHOSTTY_COMMIT})"),
                json!({"version": VERSION, "protocol": PROTOCOL, "ghostty_commit": GHOSTTY_COMMIT}),
            ),
            ["help"] => done(USAGE.trim_end(), json!({"usage": USAGE})),
            _ => Err(usage(USAGE.trim_end())),
        }
    });
    match result {
        Ok(result) => {
            // Null: there is nothing to say, not even in JSON.
            let text = if json && !result.json.is_null() {
                result.json.to_string()
            } else {
                result.text
            };
            // A closed pipe is not an error worth reporting.
            if !text.is_empty() {
                let _ = writeln!(io::stdout(), "{text}");
            }
            ExitCode::from(result.code)
        }
        Err(e) => {
            let text = if json {
                json!({"error": {"code": e.name, "message": e.message}}).to_string()
            } else {
                format!("foo: {}", e.message)
            };
            let _ = writeln!(io::stderr(), "{text}");
            ExitCode::from(e.code)
        }
    }
}

fn report(args: &Args, state: pb::agent::State, text: &str) -> Result<Output, Failure> {
    let agent = pb::Agent {
        state: state.into(),
        text: text.into(),
        at_ms: 0,
    };
    agent::report(pb::report::What::Agent(agent), args.stdin)
}

fn open() -> Result<Conn, Failure> {
    let socket = paths::socket(&paths::runtime_dir()?);
    Conn::connect(&socket).map_err(|e| match e.kind() {
        io::ErrorKind::NotFound | io::ErrorKind::ConnectionRefused => no_server(),
        _ => e.into(),
    })
}

fn start(args: &Args) -> Result<Output, Failure> {
    let started = daemon::start(args.scrollback)?;
    let text = if started.already {
        format!("already running (pid {})", started.pid)
    } else {
        format!("started (pid {})", started.pid)
    };
    done(
        text,
        json!({"running": true, "pid": started.pid, "already_running": started.already}),
    )
}

fn stop() -> Result<Output, Failure> {
    match daemon::stop()? {
        None => done("not running", json!({"stopped": false, "panes_left": 0})),
        Some(panes) => done(
            match panes {
                Some(n) => format!("server stopped; programs in {n} pane(s) keep running"),
                None => "server stopped; programs in panes keep running".to_owned(),
            },
            json!({"stopped": true, "panes_left": panes}),
        ),
    }
}

fn status() -> Result<Output, Failure> {
    let dir = paths::runtime_dir()?;
    let linger = daemon::has_linger();
    let reason = if std::env::var_os("FOO_RUNTIME_DIR").is_some_and(|v| !v.is_empty()) {
        "set by FOO_RUNTIME_DIR"
    } else if dir.starts_with("/tmp") {
        "in /tmp, which logout leaves alone"
    } else {
        "in XDG_RUNTIME_DIR, which linger keeps"
    };
    let kills = daemon::kills_user_processes(Path::new("/"));
    let mut warnings = Vec::new();
    if kills {
        warnings.push(if linger {
            "logind kills user processes at logout; panes survive only in their own user scopes"
        } else {
            "logind kills user processes at logout, and linger is off: logging out ends every pane"
        });
    }
    let socket = paths::socket(&dir);
    let pid = daemon::server_pid(&socket)?;
    // A server that is there but does not answer is still running.
    let answer = pid.map(|_| {
        Conn::connect(&socket).and_then(|mut server| {
            let panes = server.list()?.panes.len();
            Ok((server.server_version, panes))
        })
    });
    let (version, panes) = match &answer {
        Some(Ok((version, panes))) => (Some(version), Some(*panes)),
        _ => (None, None),
    };
    // Written by the server as it answers `list`.
    let sandboxed = panes
        .and_then(|_| std::fs::read_to_string(dir.join(paths::SANDBOX)).ok())
        .map(|state| state == "on");
    if sandboxed == Some(false) {
        warnings.push("this kernel does not confine screen processes");
    }
    let mut text = match (pid, &answer) {
        (Some(pid), Some(Ok((version, panes)))) => format!(
            "running: pid {pid}, version {}, {panes} pane(s)",
            shown(version)
        ),
        (Some(pid), Some(Err(e))) => format!(
            "running: pid {pid}, but not answering: {}",
            shown(&e.to_string())
        ),
        _ => "not running".to_owned(),
    };
    let code = match &answer {
        Some(Ok(_)) => 0,
        Some(Err(_)) => 1,
        None => NO_SERVER,
    };
    match sandboxed {
        Some(true) => text += "\nsandbox: on",
        Some(false) => text += "\nsandbox: off",
        None => {}
    }
    text += &format!(
        "\nruntime directory: {} ({reason})\nlinger: {}",
        shown(&dir.to_string_lossy()),
        if linger { "on" } else { "off" }
    );
    for warning in &warnings {
        text += &format!("\nwarning: {warning}");
    }
    Ok(Output {
        text,
        code,
        json: json!({
            "running": pid.is_some(),
            "pid": pid,
            "version": version,
            "panes": panes,
            "sandboxed": sandboxed,
            "runtime_dir": dir.to_string_lossy(),
            "runtime_dir_reason": reason,
            "linger": linger,
            "kill_user_processes": kills,
            "warnings": warnings,
        }),
    })
}

fn pane_json(p: &pb::PaneInfo, sessions: &[pb::Session]) -> Value {
    let session = sessions.iter().find(|s| s.session == p.session);
    let tab = session.and_then(|s| s.tabs.iter().find(|t| t.tab == p.tab));
    json!({
        "pane": p.pane, "session": p.session, "tab": p.tab, "name": p.name,
        "title": p.title, "cwd": p.cwd, "cols": p.cols, "rows": p.rows,
        "session_name": session.and_then(|s| known(&s.name)),
        "tab_name": tab.and_then(|t| known(&t.name)),
        "status": p.status.as_ref().map(status_json),
    })
}

/// An empty string is one that is not known.
fn known(text: &str) -> Option<&str> {
    Some(text).filter(|t| !t.is_empty())
}

fn status_json(status: &pb::PaneStatus) -> Value {
    use pb::agent::State;
    use pb::attention::Kind;
    let command = status.command.as_ref();
    let attention = status.attention.as_ref().map(|a| {
        let kind = match a.kind() {
            Kind::Bell => Some("bell"),
            Kind::Notification => Some("notification"),
            Kind::Unspecified => None,
        };
        json!({"kind": kind, "text": a.text, "at_ms": a.at_ms})
    });
    let agent = status.agent.as_ref().map(|a| {
        let state = match a.state() {
            State::Working => Some("working"),
            State::Waiting => Some("waiting"),
            State::Done => Some("done"),
            State::Unspecified => None,
        };
        json!({"state": state, "text": a.text, "at_ms": a.at_ms})
    });
    json!({
        "program": known(&status.program),
        "full_screen": status.full_screen,
        "running": command.map(|c| c.ended_ms.is_none()),
        "exit": command.and_then(|c| c.exit),
        "attention": attention,
        "agent": agent,
        "agent_name": known(&status.agent_name),
    })
}

fn list() -> Result<Output, Failure> {
    let list = open()?.list()?;
    let panes = &list.panes;
    let json = json!({
        "panes": panes.iter().map(|p| pane_json(p, &list.sessions)).collect::<Vec<_>>()
    });
    let text = panes
        .iter()
        .map(|p| {
            format!(
                "{}\t{}\t{}x{}\t{}\t{}",
                p.pane,
                shown(&p.name),
                p.cols,
                p.rows,
                shown(&p.cwd),
                shown(&p.title)
            )
        })
        .collect::<Vec<_>>()
        .join("\n");
    done(text, json)
}

fn new(args: &Args, name: Option<&str>) -> Result<Output, Failure> {
    // Typing this is the explicit request to have a server.
    daemon::start(args.scrollback)?;
    let size = rustix::termios::tcgetwinsize(io::stdin()).ok();
    let cwd = match &args.cwd {
        Some(dir) => std::path::absolute(dir)?,
        None => std::env::current_dir()?,
    };
    let create = pb::Create {
        name: name.unwrap_or_default().into(),
        cwd: cwd.to_string_lossy().into_owned(),
        argv: args.command.clone(),
        cols: size.map_or(0, |s| s.ws_col.into()),
        rows: size.map_or(0, |s| s.ws_row.into()),
        target: None,
    };
    match open()?.request(Request::Create(create))? {
        Reply::CreateReply(reply) => done(
            format!("created pane {}", reply.pane),
            json!({"pane": reply.pane}),
        ),
        _ => Err(io::Error::other("unexpected answer").into()),
    }
}

/// `pane` is a number, or a name that means exactly one pane: its own, or the
/// one typed for its session. A session that has its one pane's name, as `foo
/// new` makes them, still means that pane.
fn kill(pane: &str) -> Result<Output, Failure> {
    let mut conn = open()?;
    let id = match pane.parse::<u32>() {
        Ok(id) => id,
        Err(_) => {
            let list = conn.list()?;
            let sessions: Vec<u32> = list
                .sessions
                .iter()
                .filter(|s| s.name == pane)
                .map(|s| s.session)
                .collect();
            let own: Vec<_> = list.panes.iter().filter(|p| p.name == pane).collect();
            let mut named: Vec<u32> = list
                .panes
                .iter()
                .filter(|p| p.name == pane || sessions.contains(&p.session))
                .map(|p| p.pane)
                .collect();
            if let [only] = own[..]
                && list
                    .panes
                    .iter()
                    .all(|p| !sessions.contains(&p.session) || p.session == only.session)
            {
                named = vec![only.pane];
            }
            match named.as_slice() {
                // An empty name is no name.
                [id] if !pane.is_empty() => *id,
                [_, _, ..] if !pane.is_empty() => {
                    return Err(usage(
                        "that name means several panes, or a session of several panes; give a number",
                    ));
                }
                _ => return Err(io::Error::other(format!("no pane {}", shown(pane))).into()),
            }
        }
    };
    conn.request(Request::Kill(pb::Kill { pane: id }))?;
    done(format!("killing pane {id}"), json!({"killed": id}))
}

/// Copy until end of file. Not `io::copy`, which would `splice` the socket into
/// a pipe: that holds the pipe's lock while it waits for the socket, so whoever
/// reads the pipe (here sshd) can stall with data already in it.
fn relay(from: &mut impl Read, to: &mut impl Write) -> io::Result<()> {
    let mut buf = vec![0; 64 << 10];
    loop {
        match from.read(&mut buf) {
            Ok(0) => return Ok(()),
            Ok(n) => to.write_all(&buf[..n])?,
            Err(e) if e.kind() == io::ErrorKind::Interrupted => {}
            Err(e) => return Err(e),
        }
    }
}

/// Bridge standard input and output to the server. Never starts one.
fn connect() -> Result<Output, Failure> {
    let socket = paths::socket(&paths::runtime_dir()?);
    let (server, _) = conn::socket(&socket).map_err(|_| no_server())?;
    // The descriptors themselves: the standard handles would buffer by lines.
    let mut input = File::from(io::stdin().as_fd().try_clone_to_owned()?);
    let mut output = File::from(io::stdout().as_fd().try_clone_to_owned()?);
    output.write_all(b"FOO1\n")?;
    let mut to_server = server.try_clone()?;
    std::thread::spawn(move || {
        let _ = relay(&mut input, &mut to_server);
        let _ = to_server.shutdown(Shutdown::Write);
    });
    let mut from_server = server;
    let _ = relay(&mut from_server, &mut output);
    // The other thread may be waiting for input that will never matter.
    done("", Value::Null)
}
