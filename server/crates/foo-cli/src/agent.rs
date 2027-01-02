//! `foo agent` and `foo name`: what an agent's hooks run. Whatever is wrong,
//! they say nothing and succeed, and they are over within a second.

use std::io::{self, Read};
use std::sync::mpsc;
use std::time::Duration;

use foo_proto::pb;
use foo_server::paths;
use pb::client_message::Body as Request;
use pb::report::What;
use serde_json::{Value, json};

use crate::commands::{Failure, Output, done};
use crate::conn::Conn;

/// For the whole call, less what starting the process takes.
const LIMIT: Duration = Duration::from_millis(900);
/// Of that, for standard input to end. The report goes without it then.
const INPUT_LIMIT: Duration = Duration::from_millis(500);
/// Longer input has no message.
const MAX_INPUT: u64 = 64 << 10;

/// Tell the server about the pane this runs in, if there is one to tell. With
/// `stdin`, a hook's message takes the place of the agent's text.
pub fn report(what: What, stdin: bool) -> Result<Output, Failure> {
    let nothing = done("", Value::Null);
    // Inside tmux, FOO_PANE is the pane around tmux, not this one.
    if std::env::var_os("TMUX").is_some_and(|v| !v.is_empty()) {
        return nothing;
    }
    let pane = std::env::var("FOO_PANE").ok().and_then(|p| p.parse().ok());
    let Some(pane) = pane else { return nothing };
    let (sent, answer) = mpsc::channel();
    // Left behind if late: any of connecting, reading and waiting may hang.
    std::thread::spawn(move || sent.send(send(pane, what, stdin).is_ok()));
    match answer.recv_timeout(LIMIT) {
        Ok(true) => done("", json!({"pane": pane})),
        _ => nothing,
    }
}

fn send(pane: u32, mut what: What, stdin: bool) -> io::Result<()> {
    if stdin
        && let Some(message) = message()
        && let What::Agent(agent) = &mut what
    {
        agent.text = message;
    }
    let mut server = Conn::connect(&paths::socket(&paths::runtime_dir()?))?;
    // Reports came with version 3.
    if server.version >= 3 {
        server.request(Request::Report(pb::Report {
            pane,
            what: Some(what),
        }))?;
        return Ok(());
    }
    Err(io::ErrorKind::Unsupported.into())
}

/// The `message` of the JSON object on standard input.
fn message() -> Option<String> {
    let (read, input) = mpsc::channel();
    std::thread::spawn(move || {
        let mut stdin = io::stdin().lock();
        let mut data = Vec::new();
        let all = (&mut stdin)
            .take(MAX_INPUT + 1)
            .read_to_end(&mut data)
            .is_ok();
        // Take the rest too, so that whoever writes it sees no broken pipe.
        if data.len() as u64 > MAX_INPUT {
            let _ = io::copy(&mut stdin, &mut io::sink());
        } else if all {
            let _ = read.send(data);
        }
    });
    let data = input.recv_timeout(INPUT_LIMIT).ok()?;
    let json: Value = serde_json::from_str(&String::from_utf8_lossy(&data)).ok()?;
    Some(json.get("message")?.as_str()?.to_owned())
}
