//! The processes of a pane's session, for Terminate. The caller keeps the
//! session leader unreaped, so the session ID cannot be reused meanwhile.

use std::fs;
use std::os::fd::OwnedFd;

use rustix::process::{Pid, PidfdFlags, Signal, pidfd_open, pidfd_send_signal};

/// Whether `pid` is a running member of `session`.
fn in_session(pid: u32, session: u32) -> bool {
    let Ok(stat) = fs::read_to_string(format!("/proc/{pid}/stat")) else {
        return false;
    };
    // After the command name: state, parent, process group, session.
    let mut fields = stat
        .rsplit(')')
        .next()
        .unwrap_or_default()
        .split_whitespace();
    let running = !matches!(fields.next(), Some("Z" | "X") | None);
    running && fields.nth(2).and_then(|s| s.parse().ok()) == Some(session)
}

fn ignores_hangup(pid: u32) -> bool {
    let status = fs::read_to_string(format!("/proc/{pid}/status")).unwrap_or_default();
    status
        .lines()
        .find_map(|l| l.strip_prefix("SigIgn:"))
        .and_then(|v| u64::from_str_radix(v.trim(), 16).ok())
        .is_some_and(|mask| mask & (1 << (libc::SIGHUP - 1)) != 0)
}

/// Handles to the members, each checked after it was opened: a handle keeps
/// naming the same process, whatever happens to the number.
fn members(session: u32) -> impl Iterator<Item = (u32, OwnedFd)> {
    fs::read_dir("/proc")
        .into_iter()
        .flatten()
        .filter_map(|e| e.ok()?.file_name().to_str()?.parse::<u32>().ok())
        .filter(move |&pid| in_session(pid, session))
        .filter_map(move |pid| {
            let fd = pidfd_open(Pid::from_raw(pid as i32)?, PidfdFlags::empty()).ok()?;
            in_session(pid, session).then_some((pid, fd))
        })
}

/// What will be killed: the leader, and members that did not opt out.
fn doomed(session: u32) -> impl Iterator<Item = (u32, OwnedFd)> {
    members(session).filter(move |&(pid, _)| pid == session || !ignores_hangup(pid))
}

pub(crate) fn hang_up(session: u32) {
    for (_, fd) in members(session) {
        let _ = pidfd_send_signal(&fd, Signal::HUP);
        let _ = pidfd_send_signal(&fd, Signal::CONT);
    }
}

pub(crate) fn one_doomed(session: u32) -> Option<OwnedFd> {
    doomed(session).next().map(|(_, fd)| fd)
}

pub(crate) fn kill(session: u32) {
    // Again while something is found, for processes forked during a pass.
    for _ in 0..8 {
        let mut found = false;
        for (_, fd) in doomed(session) {
            found |= pidfd_send_signal(&fd, Signal::KILL).is_ok();
        }
        if !found {
            break;
        }
    }
}
