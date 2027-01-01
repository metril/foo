//! The screen process: a terminal behind a socket on standard input.

use std::io::{self, Write};
use std::mem::ManuallyDrop;
use std::os::fd::FromRawFd;
use std::os::unix::net::UnixStream;
use std::process::ExitCode;
use std::time::Duration;

use foo_vt::{Error, Terminal};

use crate::{Size, sys, wire};

/// For test builds: sees output before the terminal does, and may return extra
/// replies.
pub type Hook = fn(&[u8]) -> Option<Vec<u8>>;

/// Output that shares one CPU budget.
const WINDOW: usize = 64 << 10;
/// Budgets for work that covers the whole history, as multiples of the one for
/// a window of output.
const WHOLE: u32 = 5;

/// The body of `foo screen`. Call it before anything opens a file or starts a
/// thread: standard input must be the server's socket.
pub fn run() -> ExitCode {
    run_with(|_| None)
}

#[doc(hidden)]
pub fn run_with(hook: Hook) -> ExitCode {
    sys::close_inherited();
    #[allow(unsafe_code)]
    // SAFETY: descriptor 0 is the socket the server passed, and lives as long
    // as the process.
    let socket = ManuallyDrop::new(unsafe { UnixStream::from_raw_fd(0) });
    match serve(&socket, hook) {
        Ok(()) => ExitCode::SUCCESS,
        Err(_) => ExitCode::FAILURE,
    }
}

struct Init {
    size: Size,
    cpu: Duration,
    address_space: u64,
    max_snapshot: usize,
    limits: foo_vt::Limits,
}

fn init(f: &mut wire::Fields) -> Option<Init> {
    Some(Init {
        size: wire::size(f)?,
        cpu: Duration::from_millis(f.u64()?),
        address_space: f.u64()?,
        max_snapshot: (f.u64()? as usize).min(wire::MAX_MESSAGE - 16),
        limits: wire::limits(f)?,
    })
}

fn invalid() -> io::Error {
    io::ErrorKind::InvalidData.into()
}

fn send(mut socket: &UnixStream, kind: u8, parts: &[&[u8]]) -> io::Result<()> {
    let len = parts.iter().map(|p| p.len()).sum();
    socket.write_all(&wire::header(kind, len))?;
    parts.iter().try_for_each(|p| socket.write_all(p))
}

/// The screen and at least `lines` of history as text that redraws them: when
/// a full-screen program runs, the screen behind it first.
fn draw(term: &mut Terminal, lines: usize, limits: foo_vt::Limits) -> Result<Vec<u8>, Error> {
    let full_screen = term.alternate_screen();
    if !full_screen && lines == 0 {
        return term.screen_vt();
    }
    // A copy holding only that much history.
    let mut copy = Terminal::from_snapshot(&term.snapshot(lines)?, limits)?;
    if !full_screen {
        return copy.vt_text();
    }
    // Cancel any unfinished sequence, then leave the program's screen.
    copy.write(b"\x18\x1b[?1049l");
    let mut text = copy.behind_vt(lines > 0)?;
    // 1049 saves the cursor just drawn, for the program's own 1049l.
    text.extend_from_slice(b"\x1b[?1049h\x1b[0m");
    text.extend(term.screen_vt()?);
    Ok(text)
}

/// [`draw`] within `max_snapshot`, giving up first the history, then the screen
/// behind, the styles and at last everything. A screen that cannot be copied is
/// drawn alone.
fn text(term: &mut Terminal, lines: usize, init: &Init) -> Vec<u8> {
    let fits = |text: Result<Vec<u8>, Error>| text.ok().filter(|t| t.len() <= init.max_snapshot);
    (lines > 0)
        .then(|| draw(term, lines, init.limits))
        .and_then(fits)
        .or_else(|| fits(draw(term, 0, init.limits)))
        .or_else(|| fits(term.screen_vt()))
        .or_else(|| fits(term.screen_plain()))
        .unwrap_or_default()
}

fn serve(mut socket: &UnixStream, hook: Hook) -> io::Result<()> {
    let mut body = Vec::new();
    if wire::read(&mut socket, &mut body)? != wire::INIT {
        return Err(invalid());
    }
    let mut fields = wire::Fields(&body);
    let init = init(&mut fields).ok_or_else(invalid)?;
    let snapshot = fields.0;

    sys::exit_on_hangup()?;
    sys::limit_resources(init.address_space);
    let sandboxed = sys::sandbox();

    let whole = init.cpu * WHOLE;
    let restored = (!snapshot.is_empty())
        .then(|| sys::with_cpu_budget(whole, || Terminal::from_snapshot(snapshot, init.limits)).0)
        .and_then(Result::ok);
    let was_restored = restored.is_some();
    let size = init.size;
    let mut term = match restored {
        Some(term) => term,
        None => Terminal::new(size.cols, size.rows, init.limits).map_err(io::Error::other)?,
    };
    term.resize(size.cols, size.rows, (size.cell_width, size.cell_height))
        .map_err(io::Error::other)?;
    // A restore or the first resize owes the program nothing.
    term.drain_replies(&mut Vec::new());
    term.drain_events();
    body = Vec::new();
    send(
        socket,
        wire::READY,
        &[&[
            u8::from(sandboxed),
            u8::from(was_restored),
            u8::from(term.alternate_screen()),
        ]],
    )?;

    let (mut budget, mut window) = (init.cpu, 0);
    let (mut replies, mut events) = (Vec::new(), Vec::new());
    loop {
        let kind = wire::read(&mut socket, &mut body)?;
        match kind {
            wire::LIMIT => {
                let bytes = wire::Fields(&body).u64().ok_or_else(invalid)?;
                // A screen without history keeps none.
                if init.limits.scrollback_lines > 0 {
                    term.set_scrollback_bytes(bytes as usize)
                        .map_err(io::Error::other)?;
                }
                let none = 0u32.to_le_bytes();
                send(socket, wire::DONE, &[&none, &none])?;
            }
            wire::OUTPUT | wire::RESIZE => {
                replies.clear();
                if kind == wire::OUTPUT {
                    if window >= WINDOW {
                        (budget, window) = (init.cpu, 0);
                    }
                    window += body.len();
                    let (extra, left) = sys::with_cpu_budget(budget, || {
                        let extra = hook(&body);
                        term.write(&body);
                        extra
                    });
                    budget = left;
                    replies.extend(extra.into_iter().flatten());
                } else {
                    let size = wire::size(&mut wire::Fields(&body)).ok_or_else(invalid)?;
                    let cell = (size.cell_width, size.cell_height);
                    // The server only sends sizes it has checked.
                    sys::with_cpu_budget(whole, || term.resize(size.cols, size.rows, cell))
                        .0
                        .map_err(io::Error::other)?;
                }
                term.drain_replies(&mut replies);
                events.clear();
                let drained = term.drain_events();
                events.extend((drained.len() as u32).to_le_bytes());
                for event in drained {
                    wire::put_event(&mut events, &event);
                }
                let len = (replies.len() as u32).to_le_bytes();
                send(socket, wire::DONE, &[&len, &replies, &events])?;
            }
            wire::SNAPSHOT => {
                let lines = wire::Fields(&body).u64().ok_or_else(invalid)? as usize;
                match sys::with_cpu_budget(whole, || term.snapshot(lines)).0 {
                    Ok(data) if data.len() <= init.max_snapshot => {
                        send(socket, wire::DATA, &[&[wire::DATA_OK], &data])?;
                    }
                    Ok(_) => send(socket, wire::DATA, &[&[wire::DATA_TOO_LARGE]])?,
                    Err(Error::InvalidValue) => {
                        send(socket, wire::DATA, &[&[wire::DATA_UNAVAILABLE]])?;
                    }
                    Err(e) => return Err(io::Error::other(e)),
                }
            }
            wire::TEXT => {
                let lines = wire::Fields(&body).u64().ok_or_else(invalid)? as usize;
                let text = sys::with_cpu_budget(whole, || text(&mut term, lines, &init)).0;
                send(socket, wire::DATA, &[&[wire::DATA_OK], &text])?;
            }
            _ => return Err(invalid()),
        }
        // Compress history while nothing is waiting; then block.
        sys::with_cpu_budget(whole, || while !sys::input_pending() && term.compress() {});
    }
}
