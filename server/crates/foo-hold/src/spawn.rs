//! Starting a holder from the server.

use std::fmt;
use std::io::{self, Read, Write};
use std::os::fd::AsFd;
use std::path::PathBuf;
use std::process::{Child, Command, Stdio};
use std::time::{Duration, Instant};

use rustix::event::{PollFd, PollFlags, Timespec, poll};

use crate::{Client, HoldSpec, Scope, paths, socket_path, spec};

/// A started holder.
#[derive(Debug, Clone)]
pub struct HoldHandle {
    pub pane: String,
    pub socket: PathBuf,
    pub holder_pid: u32,
    pub child_pid: u32,
    /// The transient unit the holder runs in, if a user manager started one.
    pub scope_unit: Option<String>,
}

impl HoldHandle {
    pub fn connect(&self) -> io::Result<Client> {
        Client::connect(&self.socket)
    }
}

#[derive(Debug)]
pub enum SpawnError {
    /// The pane ID is not usable.
    BadPane,
    /// The holder could not be started.
    Start(String),
    /// The holder ran and reported why it could not hold the pane.
    Holder(String),
}

impl fmt::Display for SpawnError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            SpawnError::BadPane => f.write_str("invalid pane ID"),
            SpawnError::Start(e) => write!(f, "cannot start the holder: {e}"),
            SpawnError::Holder(e) => f.write_str(e),
        }
    }
}

impl std::error::Error for SpawnError {}

const REPORT_TIMEOUT: Duration = Duration::from_secs(10);
const REPORT_LIMIT: u64 = 16 * 1024;

fn user_manager_reachable() -> bool {
    std::env::var_os("XDG_RUNTIME_DIR")
        .is_some_and(|d| PathBuf::from(d).join("systemd/private").exists())
}

/// Without linger the user manager stops at logout and takes its scopes with
/// it, so the holder is better off outside.
fn use_scope(scope: Scope, manager: bool, linger: bool) -> bool {
    scope == Scope::Auto && manager && linger
}

/// `OOMPolicy=continue` keeps the pane when the kernel kills one program in it.
fn scope_command(unit: &str, holder: &[std::ffi::OsString], oom_policy: bool) -> Command {
    let mut cmd = Command::new("systemd-run");
    cmd.args(["--user", "--scope", "--quiet", "--collect"])
        .arg(format!("--unit={unit}"));
    if oom_policy {
        cmd.args(["-p", "OOMPolicy=continue"]);
    }
    cmd.arg("--").args(holder);
    cmd
}

fn with_oom_fallback<T>(
    mut attempt: impl FnMut(bool) -> Result<T, SpawnError>,
) -> Result<T, SpawnError> {
    match attempt(true) {
        // Older systemd does not allow the property on scopes.
        Err(SpawnError::Start(e)) if e.contains("OOMPolicy") => attempt(false),
        result => result,
    }
}

pub fn spawn(spec: &HoldSpec) -> Result<HoldHandle, SpawnError> {
    if !spec::valid_pane(&spec.pane) {
        return Err(SpawnError::BadPane);
    }
    // The holder moves to `/`, so a relative directory would change meaning.
    if !spec.runtime_dir.is_absolute() {
        return Err(SpawnError::Start(
            "runtime directory must be absolute".into(),
        ));
    }
    let input = spec::encode(spec).map_err(|e| SpawnError::Start(e.to_string()))?;
    let Some((program, args)) = spec.holder.split_first() else {
        return Err(SpawnError::Start("no holder command".into()));
    };

    if use_scope(spec.scope, user_manager_reachable(), paths::has_linger()) {
        let nonce = std::time::UNIX_EPOCH.elapsed().map_or(0, |d| d.as_nanos());
        let unit = format!(
            "foo-pane-{}-{}-{nonce:x}.scope",
            spec.pane,
            std::process::id()
        );
        match with_oom_fallback(|oom| launch(scope_command(&unit, &spec.holder, oom), &input, spec))
        {
            Ok(mut handle) => {
                handle.scope_unit = Some(unit);
                return Ok(handle);
            }
            // The holder never ran, so try without the user manager.
            Err(SpawnError::Start(_)) => {}
            Err(e) => return Err(e),
        }
    }
    let mut cmd = Command::new(program);
    cmd.args(args);
    launch(cmd, &input, spec)
}

/// Reads until end of file, giving up at `end`.
fn read_report(mut from: impl Read + AsFd, end: Instant) -> Option<Vec<u8>> {
    let mut out = Vec::new();
    let mut buf = [0; 1024];
    loop {
        let left = end.saturating_duration_since(Instant::now());
        let timeout = Timespec::try_from(left).expect("timeout");
        let mut fds = [PollFd::new(&from, PollFlags::IN)];
        match poll(&mut fds, Some(&timeout)) {
            Ok(0) => return None,
            Ok(_) => {}
            Err(rustix::io::Errno::INTR) => continue,
            Err(_) => return None,
        }
        match from.read(&mut buf) {
            Ok(0) => return Some(out),
            Ok(n) if (out.len() as u64) < REPORT_LIMIT => out.extend_from_slice(&buf[..n]),
            Ok(_) => {}
            Err(e) if e.kind() == io::ErrorKind::Interrupted => {}
            Err(_) => return None,
        }
    }
}

fn launch(mut cmd: Command, input: &[u8], spec: &HoldSpec) -> Result<HoldHandle, SpawnError> {
    let start = |e: io::Error| SpawnError::Start(format!("{}: {e}", cmd_name(&spec.holder[0])));
    let mut child: Child = cmd
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(start)?;
    let end = Instant::now() + REPORT_TIMEOUT;
    // A holder that exits early closes the pipe; its report explains why.
    let _ = child.stdin.take().expect("piped").write_all(input);
    let report = read_report(child.stdout.take().expect("piped"), end);
    let result = match report.as_deref() {
        Some([0, ids @ ..]) if ids.len() == 8 => Ok(HoldHandle {
            pane: spec.pane.clone(),
            socket: socket_path(&spec.runtime_dir, &spec.pane),
            holder_pid: u32::from_le_bytes(ids[..4].try_into().expect("length")),
            child_pid: u32::from_le_bytes(ids[4..].try_into().expect("length")),
            scope_unit: None,
        }),
        Some([1, message @ ..]) => Err(SpawnError::Holder(
            String::from_utf8_lossy(message).into_owned(),
        )),
        Some(_) => {
            let err = child
                .stderr
                .take()
                .and_then(|e| read_report(e, end))
                .unwrap_or_default();
            Err(SpawnError::Start(format!(
                "no report: {}",
                String::from_utf8_lossy(&err).trim()
            )))
        }
        None => {
            let _ = child.kill();
            Err(SpawnError::Start("timed out".into()))
        }
    };
    // The process started here exits once the holder has detached itself.
    let _ = child.wait();
    result
}

fn cmd_name(program: &std::ffi::OsStr) -> String {
    program.to_string_lossy().into_owned()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn scope_only_with_linger() {
        assert!(use_scope(Scope::Auto, true, true));
        assert!(!use_scope(Scope::Auto, true, false), "logout would kill it");
        assert!(!use_scope(Scope::Auto, false, true));
        assert!(!use_scope(Scope::Never, true, true));
    }

    #[test]
    fn scope_survives_an_oom_kill_inside_it() {
        let holder = ["foo".into(), "hold".into()];
        let args = |oom| {
            scope_command("u.scope", &holder, oom)
                .get_args()
                .map(|a| a.to_string_lossy().into_owned())
                .collect::<Vec<_>>()
                .join(" ")
        };
        let base = "--user --scope --quiet --collect --unit=u.scope";
        assert_eq!(
            args(true),
            format!("{base} -p OOMPolicy=continue -- foo hold")
        );
        assert_eq!(args(false), format!("{base} -- foo hold"));
    }

    #[test]
    fn a_rejected_oom_policy_is_dropped() {
        let run = |first: &str| {
            let mut tried = Vec::new();
            let result = with_oom_fallback(|oom| {
                tried.push(oom);
                if oom && !first.is_empty() {
                    Err(SpawnError::Start(first.into()))
                } else {
                    Ok(())
                }
            });
            (tried, result.is_ok())
        };
        assert_eq!(run(""), (vec![true], true));
        for rejected in [
            "no report: Unknown assignment: OOMPolicy=continue",
            "no report: Failed to start transient scope unit: Cannot set property OOMPolicy, or unknown property.",
        ] {
            assert_eq!(run(rejected), (vec![true, false], true), "{rejected}");
        }
        assert_eq!(run("no report: no bus"), (vec![true], false));
    }
}
