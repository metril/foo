//! The holder process: one thread, one `poll`, one PTY.

use std::ffi::OsString;
use std::io::{self, IoSlice, Write};
use std::os::fd::{AsFd, OwnedFd};
use std::os::unix::process::CommandExt;
use std::path::PathBuf;
use std::process::{Child, Command, ExitCode, Stdio};
use std::time::{Duration, Instant};

use rustix::event::{PollFd, PollFlags, Timespec, poll};
use rustix::fs::{Mode, OFlags};
use rustix::process::{Pid, PidfdFlags, WaitId, WaitIdOptions, pidfd_open, waitid};
use rustix::pty::OpenptFlags;
use rustix::termios::{
    InputModes, LocalModes, OptionalActions, SpecialCodeIndex, Termios, Winsize,
};

use crate::conn::Conn;
use crate::endpoint::Endpoint;
use crate::proto::{self, Hello, INPUT_WINDOW, Request, Status, WinSize};
use crate::ring::{CAPACITY, Ring};
use crate::session;
use crate::{HoldSpec, spec};

/// How long output waits for a server that is not keeping up.
const SERVER_PATIENCE: Duration = Duration::from_secs(1);
/// From hanging up a terminated pane to killing what is left.
const HANGUP_GRACE: Duration = Duration::from_secs(3);
/// After the program ends, its terminal is read until everyone has closed it,
/// or it has been quiet this long, or for this long altogether.
const DRAIN_QUIET: Duration = Duration::from_millis(100);
const DRAIN_LIMIT: Duration = Duration::from_secs(2);
/// How long the terminal is left to settle before looking for a password prompt.
const PROMPT_QUIET: Duration = Duration::from_millis(50);

/// The body of `foo hold`. It reads its instructions from standard input, so it
/// is only useful when started by [`crate::spawn`]. It must be called before
/// any thread is started, because it forks.
pub fn run() -> ExitCode {
    match start() {
        Ok(mut holder) => {
            holder.serve();
            ExitCode::SUCCESS
        }
        Err(e) => {
            let mut report = vec![1];
            report.extend_from_slice(e.to_string().as_bytes());
            let _ = io::stdout().write_all(&report);
            ExitCode::FAILURE
        }
    }
}

/// Default dispositions and an empty mask. Async-signal-safe.
fn reset_signals() {
    unsafe {
        let mut action: libc::sigaction = std::mem::zeroed();
        action.sa_sigaction = libc::SIG_DFL;
        for signal in 1..=libc::SIGRTMAX() {
            // Fails harmlessly for the ones that cannot be changed.
            libc::sigaction(signal, &action, std::ptr::null_mut());
        }
        let mut none: libc::sigset_t = std::mem::zeroed();
        libc::sigemptyset(&mut none);
        libc::sigprocmask(libc::SIG_SETMASK, &none, std::ptr::null_mut());
    }
}

fn close_inherited() -> io::Result<()> {
    if unsafe { libc::syscall(libc::SYS_close_range, 3u32, u32::MAX, 0u32) } == 0 {
        return Ok(());
    }
    // Kernels before 5.9.
    let open: Vec<i32> = std::fs::read_dir("/proc/self/fd")?
        .filter_map(|e| e.ok()?.file_name().to_str()?.parse().ok())
        .filter(|&fd| fd > 2)
        .collect();
    for fd in open {
        unsafe { libc::close(fd) };
    }
    Ok(())
}

/// Fork, `setsid`, fork: the caller's process exits, and what continues has no
/// parent to wait for it and can never gain a controlling terminal.
fn detach() -> io::Result<()> {
    if std::fs::read_dir("/proc/self/task")?.count() != 1 {
        return Err(io::Error::other("the holder must start single-threaded"));
    }
    for first in [true, false] {
        // SAFETY: there is only this thread, so the child is a full copy.
        match unsafe { libc::fork() } {
            -1 => return Err(io::Error::last_os_error()),
            0 => {}
            _ => unsafe { libc::_exit(0) },
        }
        if first {
            rustix::process::setsid()?;
        }
    }
    Ok(())
}

fn winsize(s: WinSize) -> Winsize {
    Winsize {
        ws_col: s.cols,
        ws_row: s.rows,
        ws_xpixel: s.width_px,
        ws_ypixel: s.height_px,
    }
}

fn open_pty(size: WinSize) -> io::Result<(OwnedFd, OwnedFd)> {
    let flags = OpenptFlags::RDWR | OpenptFlags::NOCTTY | OpenptFlags::CLOEXEC;
    let master = rustix::pty::openpt(flags)?;
    rustix::pty::grantpt(&master)?;
    rustix::pty::unlockpt(&master)?;
    let name = rustix::pty::ptsname(&master, Vec::new())?;
    let slave = rustix::fs::open(
        name.as_c_str(),
        OFlags::RDWR | OFlags::NOCTTY | OFlags::CLOEXEC,
        Mode::empty(),
    )?;
    let mut modes = rustix::termios::tcgetattr(&slave)?;
    modes.input_modes |= InputModes::IUTF8;
    rustix::termios::tcsetattr(&slave, OptionalActions::Now, &modes)?;
    rustix::termios::tcsetwinsize(&master, winsize(size))?;
    rustix::io::ioctl_fionbio(&master, true)?;
    Ok((master, slave))
}

/// What the terminal or multiplexer around the server says of itself, none of
/// which is true in a pane. One started in a pane says it again.
const OUTER: &[&str] = &[
    // The size, and the description, of another terminal.
    "COLUMNS",
    "LINES",
    "TERMCAP",
    // Make programs talk to that multiplexer, as `foo agent` does by doing
    // nothing.
    "TMUX",
    "TMUX_PANE",
    "STY",
    "ZELLIJ",
    "ZELLIJ_PANE_ID",
    "ZELLIJ_SESSION_NAME",
    // Name that terminal, so programs send escapes that only it knows.
    "TERM_PROGRAM",
    "TERM_PROGRAM_VERSION",
    "VTE_VERSION",
    // Its window, which is not where the pane is drawn.
    "WINDOWID",
    // Its window, process and remote control, which tools would drive.
    "KITTY_WINDOW_ID",
    "KITTY_PID",
    "KITTY_LISTEN_ON",
    "KITTY_PUBLIC_KEY",
    "WEZTERM_PANE",
    "WEZTERM_UNIX_SOCKET",
    // Its installation, by which programs and shells take themselves to be
    // inside it.
    "KITTY_INSTALLATION_DIR",
    "WEZTERM_EXECUTABLE",
    "WEZTERM_EXECUTABLE_DIR",
    "GHOSTTY_RESOURCES_DIR",
    "GHOSTTY_BIN_DIR",
    "GHOSTTY_SHELL_FEATURES",
];

/// Starts the pane's program in its own session with `slave` as its terminal.
fn start_program(spec: &HoldSpec, slave: &OwnedFd) -> io::Result<Child> {
    let (program, mut command) = match spec.argv.split_first() {
        Some((program, args)) => {
            let mut c = Command::new(program);
            c.args(args);
            (program.clone(), c)
        }
        None => {
            let shell = std::env::var_os("SHELL").unwrap_or_else(|| "/bin/sh".into());
            let mut c = Command::new(&shell);
            // A leading dash asks for a login shell.
            let mut arg0 = OsString::from("-");
            arg0.push(PathBuf::from(&shell).file_name().unwrap_or_default());
            c.arg0(arg0).args(&spec.login_args);
            (shell, c)
        }
    };
    let home = std::env::var_os("HOME").map(PathBuf::from);
    if let Some(cwd) = spec.cwd.as_ref().or(home.as_ref()) {
        if !cwd.is_dir() {
            return Err(io::Error::other(format!(
                "{}: no such directory",
                cwd.display()
            )));
        }
        command.current_dir(cwd);
    }
    for name in OUTER {
        command.env_remove(name);
    }
    command
        .env("TERM", &spec.term)
        .env("FOO_PANE", &spec.pane)
        .envs(spec.env.iter().map(|(k, v)| (k, v)))
        .stdin(Stdio::from(slave.try_clone()?))
        .stdout(Stdio::from(slave.try_clone()?))
        .stderr(Stdio::from(slave.try_clone()?));
    // SAFETY: only async-signal-safe calls run between fork and exec.
    unsafe {
        command.pre_exec(|| {
            reset_signals();
            if libc::setsid() < 0 || libc::ioctl(0, libc::TIOCSCTTY, 0) < 0 {
                return Err(io::Error::last_os_error());
            }
            Ok(())
        });
    }
    command
        .spawn()
        .map_err(|e| io::Error::other(format!("cannot run {}: {e}", program.to_string_lossy())))
}

fn null_stdio() -> io::Result<()> {
    let null = rustix::fs::open("/dev/null", OFlags::RDWR, Mode::empty())?;
    rustix::stdio::dup2_stdin(&null)?;
    rustix::stdio::dup2_stdout(&null)?;
    rustix::stdio::dup2_stderr(&null)?;
    Ok(())
}

fn start() -> io::Result<Holder> {
    reset_signals();
    // A closed pipe to the starter must not kill the holder.
    unsafe { libc::signal(libc::SIGPIPE, libc::SIG_IGN) };
    close_inherited()?;
    let spec = spec::decode(&mut io::stdin().lock())?;
    if !spec::valid_pane(&spec.pane) || !spec.runtime_dir.is_absolute() {
        return Err(io::Error::other("invalid pane ID or runtime directory"));
    }
    detach()?;
    let endpoint = Endpoint::bind(&spec.runtime_dir, &spec.pane)?;
    let (master, slave) = open_pty(spec.size)?;
    let child = start_program(&spec, &slave)?;
    let pid = Pid::from_child(&child);
    let pidfd = pidfd_open(pid, PidfdFlags::empty())?;

    let mut report = vec![0];
    report.extend_from_slice(&std::process::id().to_le_bytes());
    report.extend_from_slice(&child.id().to_le_bytes());
    let mut out = io::stdout();
    out.write_all(&report)?;
    out.flush()?;
    null_stdio()?;
    // Do not pin whatever filesystem the server was started on.
    std::env::set_current_dir("/")?;

    Ok(Holder {
        endpoint,
        ring: Ring::new(),
        master: Some(master),
        slave: Some(slave),
        child,
        pidfd: Some(pidfd),
        input: Vec::new(),
        input_sent: 0,
        asking: false,
        look_at: None,
        answered: false,
        pending: None,
        server: None,
        wait_for_server: true,
        stalled_until: None,
        status: None,
        drain: None,
        leave_at: None,
        linger: spec.exit_linger,
        acknowledged: false,
        ending: None,
    })
}

struct Drain {
    quiet_at: Instant,
    end_at: Instant,
}

/// A Terminate in progress.
struct Ending {
    kill_at: Instant,
    /// One process still to go; when it does, look again.
    watch: Option<OwnedFd>,
}

struct Holder {
    endpoint: Endpoint,
    ring: Ring,
    master: Option<OwnedFd>,
    /// Kept open while the program runs, so that the master never reports a
    /// hangup, which `poll` would repeat for ever.
    slave: Option<OwnedFd>,
    /// Never reaped while the holder lives, so that its process ID, which is
    /// also the session ID, cannot be given to anyone else.
    child: Child,
    pidfd: Option<OwnedFd>,
    input: Vec<u8>,
    input_sent: usize,
    /// Whether a password was being asked for at the last look.
    asking: bool,
    look_at: Option<Instant>,
    /// A secret was written and `look_at` has not come due since.
    answered: bool,
    /// A connection that has not said Hello. A newer one replaces it.
    pending: Option<Conn>,
    server: Option<Conn>,
    /// Cleared when the server used up its patience, until it catches up or is
    /// told what it lost.
    wait_for_server: bool,
    stalled_until: Option<Instant>,
    status: Option<Status>,
    drain: Option<Drain>,
    leave_at: Option<Instant>,
    linger: Duration,
    acknowledged: bool,
    ending: Option<Ending>,
}

#[derive(Clone, Copy)]
enum Source {
    Listener,
    Child,
    Master,
    Pending,
    Server,
    Ending,
}

impl Holder {
    /// The exit status, once all output has been read and any Terminate is over.
    fn final_status(&self) -> Option<Status> {
        self.status
            .filter(|_| self.master.is_none() && self.ending.is_none())
    }

    /// How much output may be read without overwriting what the server is owed.
    fn room(&self) -> usize {
        match self.server.as_ref().and_then(Conn::pin) {
            Some(pin) if self.wait_for_server => {
                let owed = self.ring.next() - pin.max(self.ring.first());
                CAPACITY - owed as usize
            }
            _ => CAPACITY,
        }
    }

    /// The terminal's settings, while there is one.
    fn modes(&self) -> Option<Termios> {
        rustix::termios::tcgetattr(self.master.as_ref()?).ok()
    }

    /// Looks at the settings, and returns the answer to whether a password is
    /// being asked for if it has changed: no echo, but reading lines or
    /// echoing their ends.
    fn look(&mut self, modes: Option<&Termios>) -> Option<bool> {
        let asking = modes.is_some_and(|modes| {
            let local = modes.local_modes;
            !local.contains(LocalModes::ECHO)
                && local.intersects(LocalModes::ICANON | LocalModes::ECHONL)
        });
        (std::mem::replace(&mut self.asking, asking) != asking).then_some(asking)
    }

    /// Looks, and tells the server of a change.
    fn look_and_tell(&mut self) {
        if let Some(asking) = self.look(self.modes().as_ref())
            && let Some(server) = &mut self.server
        {
            server.secret(asking);
        }
    }

    fn look_soon(&mut self) {
        self.look_at = Some(Instant::now() + PROMPT_QUIET);
    }

    fn update_patience(&mut self, now: Instant) {
        let pin = self.server.as_ref().and_then(Conn::pin);
        if pin.is_none_or(|p| p == self.ring.next()) {
            self.wait_for_server = true;
        }
        let room = self.room();
        if room >= proto::MAX_CHUNK {
            self.stalled_until = None;
        } else if self.stalled_until.is_some_and(|t| now >= t) {
            self.wait_for_server = room > 0;
            self.stalled_until = None;
        } else if room == 0 && self.stalled_until.is_none() {
            self.stalled_until = Some(now + SERVER_PATIENCE);
        }
    }

    fn serve(&mut self) {
        loop {
            let now = Instant::now();
            // With the ring full, output is not being read, and the program may
            // be in the middle of it.
            if self.look_at.is_some_and(|t| now >= t) && self.room() > 0 {
                self.look_at = None;
                self.answered = false;
                self.look_and_tell();
            }
            self.flush();
            self.update_patience(now);
            if self.ending.as_ref().is_some_and(|e| now >= e.kill_at) {
                self.kill_session();
                continue;
            }
            let expired = self.ending.is_none() && self.leave_at.is_some_and(|t| now >= t);
            if self.acknowledged || expired {
                return;
            }
            let full = self.room() == 0;
            let ready = self.wait(now);
            // Whatever made room, the output that was held back is read first.
            if full && self.look_at.is_some() {
                self.look_soon();
            }
            for (source, events) in ready.into_iter().flatten() {
                let readable = events.intersects(PollFlags::IN | PollFlags::HUP | PollFlags::ERR);
                match source {
                    Source::Listener => self.accept(),
                    Source::Child => self.reap(),
                    Source::Master => {
                        if events.contains(PollFlags::OUT) {
                            self.write_input();
                            if self.held_write_fits() {
                                self.handle_requests();
                            }
                        }
                        if readable {
                            self.read_output();
                        }
                    }
                    Source::Pending if readable => self.greet(),
                    Source::Server if readable => self.listen_to_server(events),
                    Source::Ending if readable => self.watch_session(),
                    Source::Pending | Source::Server | Source::Ending => {}
                }
            }
            self.finish_drain(Instant::now());
        }
    }

    /// Sleeps until something happens. With nothing timed pending there is no
    /// timeout, so an idle holder never wakes.
    fn wait(&self, now: Instant) -> [Option<(Source, PollFlags)>; 6] {
        let room = self.room();
        let mut sources = [None; 6];
        let mut fds = Vec::with_capacity(6);
        let mut add = |source, fd, flags| {
            sources[fds.len()] = Some(source);
            fds.push(PollFd::from_borrowed_fd(fd, flags));
        };
        add(
            Source::Listener,
            self.endpoint.listener.as_fd(),
            PollFlags::IN,
        );
        if let Some(pidfd) = &self.pidfd {
            add(Source::Child, pidfd.as_fd(), PollFlags::IN);
        }
        if let Some(master) = &self.master {
            let mut flags = PollFlags::empty();
            flags.set(PollFlags::IN, room > 0);
            flags.set(PollFlags::OUT, self.queued_input() > 0);
            if !flags.is_empty() {
                add(Source::Master, master.as_fd(), flags);
            }
        }
        if let Some(pending) = &self.pending {
            add(Source::Pending, pending.stream.as_fd(), PollFlags::IN);
        }
        if let Some(server) = &self.server {
            let mut flags = PollFlags::empty();
            flags.set(PollFlags::IN, server.held.is_none());
            flags.set(PollFlags::OUT, server.wants_write());
            add(Source::Server, server.stream.as_fd(), flags);
        }

        if let Some(watch) = self.ending.as_ref().and_then(|e| e.watch.as_ref()) {
            add(Source::Ending, watch.as_fd(), PollFlags::IN);
        }

        let drain = self.drain.as_ref().filter(|_| self.master.is_some());
        let deadline = [
            self.stalled_until,
            self.look_at.filter(|_| room > 0),
            self.ending.as_ref().map(|e| e.kill_at),
            self.leave_at
                .filter(|_| self.master.is_none() && self.ending.is_none()),
            drain.map(|d| d.end_at),
            drain.filter(|_| room > 0).map(|d| d.quiet_at),
        ]
        .into_iter()
        .flatten()
        .min();
        let timeout = deadline
            .map(|t| Timespec::try_from(t.saturating_duration_since(now)).expect("timeout"));

        let mut ready = [None; 6];
        if poll(&mut fds, timeout.as_ref()).is_ok() {
            for (i, fd) in fds.iter().enumerate() {
                if !fd.revents().is_empty() {
                    ready[i] = sources[i].map(|s| (s, fd.revents()));
                }
            }
        }
        ready
    }

    fn flush(&mut self) {
        let status = self.final_status();
        let Some(server) = &mut self.server else {
            return;
        };
        if server.flush(&self.ring, status).is_err() {
            self.server = None;
        } else if std::mem::take(&mut server.gone) {
            // It has been told what it lost; do not let it lose more at once.
            self.wait_for_server = true;
            self.stalled_until = None;
        }
    }

    /// Reads what the terminal has, straight into the ring.
    fn read_output(&mut self) {
        let mut total = 0;
        while total < proto::MAX_CHUNK {
            let max = self.room().min(proto::MAX_CHUNK - total);
            let Some(master) = &self.master else { return };
            if max == 0 {
                return;
            }
            let len = self.ring.space(max).len();
            if let Some(server) = &mut self.server {
                let new_first = (self.ring.next() + len as u64).saturating_sub(CAPACITY as u64);
                server.preserve(&self.ring, new_first);
            }
            match rustix::io::read(master, self.ring.space(max)) {
                Ok(n) if n > 0 => {
                    self.ring.commit(n);
                    total += n;
                    self.look_soon();
                    if let Some(drain) = &mut self.drain {
                        drain.quiet_at = Instant::now() + DRAIN_QUIET;
                    }
                }
                Err(rustix::io::Errno::AGAIN | rustix::io::Errno::INTR) => return,
                // Every holder of the other side has closed it.
                _ => return self.close_terminal(),
            }
        }
    }

    fn close_terminal(&mut self) {
        self.master = None;
        self.take_input(self.queued_input());
        self.input = Vec::new();
        self.input_sent = 0;
        self.look_at = None;
        self.look_and_tell();
    }

    fn queued_input(&self) -> usize {
        self.input.len() - self.input_sent
    }

    /// Removes input from the queue and tells the server there is room.
    fn take_input(&mut self, n: usize) {
        self.input_sent += n;
        if let Some(server) = &mut self.server {
            server.taken += n;
        }
    }

    fn write_input(&mut self) {
        let Some(master) = &self.master else { return };
        match rustix::io::write(master, &self.input[self.input_sent..]) {
            Ok(n) => {
                self.take_input(n);
                // Input may end a prompt, but never starts one.
                if self.asking {
                    self.look_soon();
                }
            }
            Err(rustix::io::Errno::AGAIN | rustix::io::Errno::INTR) => {}
            Err(_) => self.take_input(self.queued_input()),
        }
        // Compact rarely, so a large backlog is not moved on every write.
        if self.input_sent == self.input.len() || self.input_sent >= INPUT_WINDOW {
            self.input.drain(..self.input_sent);
            self.input_sent = 0;
        }
    }

    /// Whether a secret may be written: one is asked for, and no input or
    /// earlier secret is on its way to the program.
    fn takes_secret(&self) -> bool {
        // In line mode only whole lines count, which a secret always is.
        let unread = || {
            let slave = self.slave.as_ref()?;
            rustix::io::ioctl_fionread(slave).ok()
        };
        self.asking && !self.answered && self.queued_input() == 0 && unread() == Some(0)
    }

    /// Writes a password and the Return that ends it, and returns whether all
    /// of it went at once. In line mode a kill character goes first, so that
    /// a line typed only in part is not part of the password. The rest of a
    /// short write is dropped, because a secret is never queued.
    fn write_secret(&mut self, value: &[u8], modes: &Termios) -> bool {
        let Some(master) = &self.master else {
            return false;
        };
        // Zero is `_POSIX_VDISABLE`.
        let kill = Some(modes.special_codes[SpecialCodeIndex::VKILL])
            .filter(|&c| c != 0 && modes.local_modes.contains(LocalModes::ICANON));
        let kill = kill.as_slice();
        let parts = [kill, value, b"\r"].map(IoSlice::new);
        let result = rustix::io::retry_on_intr(|| rustix::io::writev(master, &parts));
        // A newline the terminal echoes is not the program answering, so only
        // the look that follows allows another secret.
        self.answered = true;
        self.look_soon();
        line_written(result, kill.len() + value.len() + 1)
    }

    fn reap(&mut self) {
        let options = WaitIdOptions::EXITED | WaitIdOptions::NOHANG | WaitIdOptions::NOWAIT;
        let Ok(Some(status)) = waitid(WaitId::Pid(Pid::from_child(&self.child)), options) else {
            return;
        };
        self.status = Some(match status.exit_status() {
            Some(code) => Status::Code(code),
            None => Status::Signal(status.terminating_signal().unwrap_or(0)),
        });
        self.pidfd = None;
        self.slave = None;
        let now = Instant::now();
        self.drain = Some(Drain {
            quiet_at: now + DRAIN_QUIET,
            end_at: now + DRAIN_LIMIT,
        });
        self.leave_at = now.checked_add(self.linger);
    }

    fn finish_drain(&mut self, now: Instant) {
        let Some(drain) = &self.drain else { return };
        let quiet = now >= drain.quiet_at && self.room() > 0;
        if self.master.is_some() && (quiet || now >= drain.end_at) {
            if quiet {
                // Anything that arrived since the last look.
                self.read_output();
            }
            self.close_terminal();
        }
    }

    fn accept(&mut self) {
        let Ok((stream, _)) = self.endpoint.listener.accept() else {
            return;
        };
        let same_user = rustix::net::sockopt::socket_peercred(&stream)
            .is_ok_and(|c| peer_allowed(c.uid.as_raw(), rustix::process::getuid().as_raw()));
        if same_user && stream.set_nonblocking(true).is_ok() {
            self.pending = Some(Conn::new(stream));
        }
    }

    /// Waits for Hello, and on success makes the connection the server.
    fn greet(&mut self) {
        let Some(mut conn) = self.pending.take() else {
            return;
        };
        if !matches!(conn.receive(256), Ok(true)) {
            return;
        }
        let (min, max, used) = match proto::split(&conn.incoming) {
            Ok(None) if conn.incoming.len() < 256 => {
                self.pending = Some(conn);
                return;
            }
            Ok(Some((body, used))) => match proto::decode_request(body) {
                Some(Request::Hello { min, max }) => (min, max, used),
                _ => return,
            },
            _ => return,
        };
        conn.incoming.drain(..used);
        let version = max.min(proto::VERSION);
        if version < min.max(proto::MIN_VERSION) {
            let mut out = Vec::new();
            proto::encode_error(
                &mut out,
                &format!(
                    "no common holder protocol version: this holder speaks {} to {}",
                    proto::MIN_VERSION,
                    proto::VERSION
                ),
            );
            // The socket buffer is empty, so this short write does not block.
            let _ = conn.stream.write_all(&out);
            return;
        }
        proto::encode_holder_hello(
            &mut conn.replies,
            Hello {
                version,
                pid: self.child.id(),
                first_seq: self.ring.first(),
                next_seq: self.ring.next(),
            },
        );
        conn.version = version;
        self.server = Some(conn);
        // What an earlier server queued and the program has not taken.
        self.input = Vec::new();
        self.input_sent = 0;
        self.wait_for_server = true;
        self.stalled_until = None;
        self.handle_requests();
    }

    fn listen_to_server(&mut self, events: PollFlags) {
        let Some(server) = &mut self.server else {
            return;
        };
        if server.held.is_some() {
            if events.intersects(PollFlags::HUP | PollFlags::ERR) {
                self.server = None;
            }
            return;
        }
        let open = matches!(server.receive(proto::MAX_CHUNK), Ok(true));
        // Requests sent just before closing still count.
        self.handle_requests();
        if !open {
            self.server = None;
        }
    }

    fn held_write_fits(&self) -> bool {
        let held = self.server.as_ref().and_then(|s| s.held);
        held.is_some_and(|len| self.queued_input() + len <= INPUT_WINDOW)
    }

    fn handle_requests(&mut self) {
        loop {
            self.process_requests();
            if self.queued_input() > 0 {
                self.write_input();
            }
            if !self.held_write_fits() {
                return;
            }
        }
    }

    /// Acts on everything received, up to a Write that does not fit.
    fn process_requests(&mut self) {
        let Some(mut server) = self.server.take() else {
            return;
        };
        let incoming = std::mem::take(&mut server.incoming);
        let mut at = 0;
        server.held = None;
        loop {
            let (body, used) = match proto::split(&incoming[at..]) {
                Ok(Some(m)) => m,
                Ok(None) => break,
                Err(()) => return,
            };
            match proto::decode_request(body) {
                Some(Request::Read { from_seq }) if from_seq <= self.ring.next() => {
                    server.cursor = Some(from_seq);
                    server.exit_sent = false;
                    if self.asking {
                        server.secret(true);
                    }
                }
                Some(Request::Write(bytes)) => {
                    if self.master.is_none() {
                        server.taken += bytes.len();
                    } else if self.queued_input() + bytes.len() > INPUT_WINDOW {
                        server.held = Some(bytes.len());
                        break;
                    } else {
                        self.input.extend_from_slice(bytes);
                    }
                }
                Some(Request::Resize(size)) => {
                    if let Some(master) = &self.master {
                        // The kernel tells the program with SIGWINCH.
                        let _ = rustix::termios::tcsetwinsize(master, winsize(size));
                    }
                }
                Some(Request::Signal(signal)) => self.signal(signal),
                Some(Request::Terminate) => self.terminate(),
                Some(Request::AckExit) => self.acknowledged = self.final_status().is_some(),
                Some(Request::Ping) => proto::encode_pong(&mut server.replies),
                Some(Request::WriteSecret(value)) if server.version >= 2 => {
                    let modes = self.modes();
                    if let Some(asking) = self.look(modes.as_ref()) {
                        server.secret(asking);
                    }
                    let written = self.takes_secret()
                        && modes.is_some_and(|modes| self.write_secret(value, &modes));
                    proto::encode_secret_result(&mut server.replies, written);
                }
                _ => return,
            }
            at += used;
        }
        server.incoming = incoming;
        server.incoming.drain(..at);
        self.server = Some(server);
    }

    fn session(&self) -> u32 {
        self.child.id()
    }

    fn terminate(&mut self) {
        if self.ending.is_some() {
            return;
        }
        session::hang_up(self.session());
        self.ending = Some(Ending {
            kill_at: Instant::now() + HANGUP_GRACE,
            watch: None,
        });
        self.watch_session();
    }

    /// Ends a Terminate early once nothing is left to kill.
    fn watch_session(&mut self) {
        let session = self.session();
        if let Some(ending) = &mut self.ending {
            ending.watch = session::one_doomed(session);
            if ending.watch.is_none() {
                self.ending = None;
            }
        }
    }

    fn kill_session(&mut self) {
        session::kill(self.session());
        self.ending = None;
    }

    fn signal(&self, signal: i32) {
        let Some(master) = &self.master else { return };
        if self.status.is_some() || !(1..=libc::SIGRTMAX()).contains(&signal) {
            return;
        }
        let group = rustix::termios::tcgetpgrp(master.as_fd())
            .map_or(self.child.id() as i32, |p| p.as_raw_nonzero().get());
        // SAFETY: kill has no memory effects.
        unsafe { libc::kill(-group, signal) };
    }
}

/// A secret counts as written only when its whole line of `len` bytes was.
fn line_written(result: rustix::io::Result<usize>, len: usize) -> bool {
    result == Ok(len)
}

/// Only the user who owns the holder may talk to it.
fn peer_allowed(peer: u32, me: u32) -> bool {
    peer == me
}

#[cfg(test)]
mod tests {
    use rustix::io::Errno;

    #[test]
    fn only_a_whole_line_counts_as_written() {
        assert!(super::line_written(Ok(8), 8));
        assert!(!super::line_written(Ok(7), 8));
        assert!(!super::line_written(Ok(0), 8));
        assert!(!super::line_written(Err(Errno::AGAIN), 8));
        assert!(!super::line_written(Err(Errno::IO), 8));
    }

    #[test]
    fn only_the_same_user_is_allowed() {
        assert!(super::peer_allowed(1000, 1000));
        assert!(!super::peer_allowed(0, 1000));
        assert!(!super::peer_allowed(1001, 1000));
    }
}
