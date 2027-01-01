//! Starting, stopping and describing the server.

use std::ffi::CStr;
use std::fs::{self, File};
use std::io::{self, Read, Write};
use std::os::fd::{AsFd, OwnedFd};
use std::os::unix::fs::OpenOptionsExt;
use std::os::unix::process::CommandExt;
use std::path::{Path, PathBuf};
use std::process::{Command, ExitCode, Stdio};
use std::time::{Duration, Instant};

use foo_server::{Config, paths};
use rustix::event::{PollFd, PollFlags, Timespec, poll};
use rustix::fs::{FlockOperation, flock};
use rustix::process::{Pid, PidfdFlags, Signal, pidfd_open, pidfd_send_signal};

use crate::conn::{self, Conn};

const DEADLINE: Duration = Duration::from_secs(15);

/// What a detached process says once it is ready, or not. With `report`, on
/// standard output, which it then lets go of.
pub fn teller(report: bool) -> impl FnOnce(Result<(), String>) {
    move |result| {
        let mut out = io::stdout();
        let line = match result {
            Ok(()) => "ready\n".to_owned(),
            Err(e) => format!("error: {e}\n"),
        };
        if report {
            let _ = out.write_all(line.as_bytes()).and_then(|()| out.flush());
            if let Ok(null) = File::options().write(true).open("/dev/null") {
                let _ = rustix::stdio::dup2_stdout(null);
            }
        } else if line != "ready\n" {
            eprint!("{line}");
        }
    }
}

/// `foo server run`: the server itself.
pub fn run(report: bool) -> ExitCode {
    let tell = teller(report);
    match Config::from_env() {
        Ok(config) => foo_server::serve(config, tell),
        Err(e) => {
            tell(Err(e.to_string()));
            ExitCode::FAILURE
        }
    }
}

/// Wait until `fd` is readable, at most until `end`.
fn readable(fd: impl AsFd, end: Instant) -> bool {
    loop {
        let left = end.saturating_duration_since(Instant::now());
        let timeout = Timespec::try_from(left).expect("timeout");
        match poll(&mut [PollFd::new(&fd, PollFlags::IN)], Some(&timeout)) {
            Ok(n) => return n > 0,
            Err(rustix::io::Errno::INTR) => {}
            Err(_) => return false,
        }
    }
}

pub struct Started {
    pub pid: i32,
    pub already: bool,
}

/// Start a server unless one is running. It outlives this process and its
/// terminal.
pub fn start(scrollback: Option<usize>) -> io::Result<Started> {
    let runtime = paths::runtime_dir()?;
    let state = paths::state_dir()?;
    paths::private_dir(&runtime)?;
    fs::create_dir_all(state.parent().unwrap_or(Path::new("/")))?;
    paths::private_dir(&state)?;
    // One starter at a time, so that two never race to run a server.
    let lock = File::options()
        .write(true)
        .create(true)
        .truncate(false)
        .mode(0o600)
        .open(runtime.join("start.lock"))?;
    flock(&lock, FlockOperation::LockExclusive)?;
    let socket = paths::socket(&runtime);
    if let Ok(conn) = Conn::connect(&socket) {
        return Ok(Started {
            pid: conn.server_pid,
            already: true,
        });
    }
    let lines = scrollback.map(|lines| lines.to_string());
    let mut envs = vec![
        ("FOO_RUNTIME_DIR", runtime.as_path()),
        ("FOO_STATE_DIR", state.as_path()),
    ];
    if let Some(lines) = &lines {
        envs.push(("FOO_SCROLLBACK_LINES", Path::new(lines)));
    }
    let words = ["server", "run", "--report"];
    let pid = detach(&words, &state.join("server.log"), &envs)?;
    Ok(Started {
        pid,
        already: false,
    })
}

/// This binary, to run again.
pub fn exe() -> PathBuf {
    std::env::current_exe()
        .ok()
        .filter(|p| p.exists())
        .unwrap_or_else(|| PathBuf::from("/proc/self/exe"))
}

/// Runs `foo words...` outliving this process and its terminal, with standard
/// error in `log`, and waits for it to say that it is ready, or why not.
pub fn detach(words: &[&str], log: &Path, envs: &[(&str, &Path)]) -> io::Result<i32> {
    let errors = File::options()
        .write(true)
        .create(true)
        .truncate(true)
        .mode(0o600)
        .open(log)?;
    let mut command = Command::new(exe());
    command
        .args(words)
        .envs(envs.iter().copied())
        .current_dir("/")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::from(errors));
    // SAFETY: only async-signal-safe calls run between fork and exec.
    unsafe {
        command.pre_exec(|| {
            // Its own session, so a closing terminal does not reach it, and
            // nothing of the caller's held open.
            libc::setsid();
            const CLOEXEC: libc::c_uint = 1 << 2;
            libc::syscall(libc::SYS_close_range, 3u32, u32::MAX, CLOEXEC);
            Ok(())
        });
    }
    let mut child = command.spawn()?;
    let mut out = child.stdout.take().expect("piped");
    let end = Instant::now() + DEADLINE;
    let mut report = Vec::new();
    let mut buf = [0; 512];
    while !report.contains(&b'\n') && report.len() < 4096 && readable(&out, end) {
        match out.read(&mut buf) {
            Ok(0) | Err(_) => break,
            Ok(n) => report.extend_from_slice(&buf[..n]),
        }
    }
    let report = String::from_utf8_lossy(&report);
    if report.trim_end() == "ready" {
        return Ok(child.id() as i32);
    }
    let _ = child.kill();
    let _ = child.wait();
    let why = match report.trim_end().strip_prefix("error: ") {
        Some(why) => why.to_owned(),
        None => {
            let said = fs::read_to_string(log).unwrap_or_default();
            format!(
                "no answer from it; see {}: {}",
                log.display(),
                said.lines().last().unwrap_or_default()
            )
        }
    };
    Err(io::Error::other(why))
}

/// The process listening on `socket`, whatever state it is in. `None` only if
/// there certainly is none.
pub fn server_pid(socket: &Path) -> io::Result<Option<i32>> {
    match conn::socket(socket) {
        Ok((_, pid)) => Ok(Some(pid)),
        Err(e)
            if matches!(
                e.kind(),
                io::ErrorKind::NotFound | io::ErrorKind::ConnectionRefused
            ) =>
        {
            Ok(None)
        }
        Err(e) => Err(e),
    }
}

/// Stop the server, leaving programs running. `None` if no server was running,
/// else the number of panes it left, if it could still say.
pub fn stop() -> io::Result<Option<Option<usize>>> {
    let socket = paths::socket(&paths::runtime_dir()?);
    let Some(pid) = server_pid(&socket)? else {
        return Ok(None);
    };
    let panes = Conn::connect(&socket)
        .and_then(|mut c| c.list())
        .ok()
        .map(|p| p.len());
    let handle = watch(pid)?;
    pidfd_send_signal(&handle, Signal::TERM)?;
    if !exited(&handle) {
        return Err(io::Error::other("the server did not stop"));
    }
    Ok(Some(panes))
}

/// A handle on the process `pid`.
pub fn watch(pid: i32) -> io::Result<OwnedFd> {
    let pid = Pid::from_raw(pid).ok_or_else(|| io::Error::other("no such process"))?;
    Ok(pidfd_open(pid, PidfdFlags::empty())?)
}

/// Waits for the process to end, if not for ever.
pub fn exited(process: &OwnedFd) -> bool {
    readable(process, Instant::now() + DEADLINE)
}

pub fn user_name() -> Option<String> {
    let mut buf = vec![0; 16 * 1024];
    // SAFETY: all pointers are valid for the lengths given, and `pw_name`
    // points into `buf`, which outlives its use.
    unsafe {
        let mut entry: libc::passwd = std::mem::zeroed();
        let mut found = std::ptr::null_mut();
        let uid = libc::getuid();
        let failed = libc::getpwuid_r(uid, &mut entry, buf.as_mut_ptr(), buf.len(), &mut found);
        (failed == 0 && !found.is_null())
            .then(|| CStr::from_ptr(entry.pw_name).to_string_lossy().into_owned())
    }
}

pub fn has_linger() -> bool {
    user_name().is_some_and(|n| Path::new("/var/lib/systemd/linger").join(n).exists())
}

/// Whether logind kills a user's processes at logout, from its configuration
/// under `root`.
pub fn kills_user_processes(root: &Path) -> bool {
    let mut files = vec![root.join("etc/systemd/logind.conf")];
    let mut drop_ins: Vec<PathBuf> = ["usr/lib", "run", "etc"]
        .iter()
        .filter_map(|d| fs::read_dir(root.join(d).join("systemd/logind.conf.d")).ok())
        .flatten()
        .filter_map(|e| Some(e.ok()?.path()))
        .filter(|p| p.extension().is_some_and(|e| e == "conf"))
        .collect();
    drop_ins.sort_by_key(|p| p.file_name().map(ToOwned::to_owned));
    files.extend(drop_ins);
    let mut kills = false;
    for text in files.iter().filter_map(|f| fs::read_to_string(f).ok()) {
        for line in text.lines() {
            if let Some((key, value)) = line.split_once('=')
                && key.trim() == "KillUserProcesses"
            {
                kills = matches!(value.trim(), "yes" | "true" | "1" | "on");
            }
        }
    }
    kills
}

#[cfg(test)]
mod tests {
    #[test]
    fn the_last_setting_of_kill_user_processes_wins() {
        let root = std::env::temp_dir().join(format!("foo-logind-{}", std::process::id()));
        let drop_ins = root.join("etc/systemd/logind.conf.d");
        std::fs::create_dir_all(&drop_ins).unwrap();
        let main = root.join("etc/systemd/logind.conf");
        std::fs::write(&main, "[Login]\n#KillUserProcesses=yes\n").unwrap();
        let commented = super::kills_user_processes(&root);
        std::fs::write(&main, "[Login]\nKillUserProcesses=yes\n").unwrap();
        let set = super::kills_user_processes(&root);
        std::fs::write(drop_ins.join("a.conf"), "KillUserProcesses=no\n").unwrap();
        let overridden = super::kills_user_processes(&root);
        std::fs::remove_dir_all(&root).unwrap();
        assert_eq!((commented, set, overridden), (false, true, false));
    }
}
