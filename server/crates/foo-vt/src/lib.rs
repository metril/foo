//! A safe wrapper around libghostty-vt: feed it a program's output, read the
//! replies the program is owed and the events the host must decide on. The
//! replies are those of xterm.js, which is what draws the screen.
//!
//! Nothing calls back into the caller. Replies and events pile up, bounded,
//! until drained.

#![deny(unsafe_code)]

#[allow(unsafe_code)]
mod ffi;
mod replies;
mod trim;

use std::fmt;

/// Largest grid accepted: what the Mac's snapshot import takes.
pub const MAX_COLUMNS: u16 = 2048;
pub const MAX_ROWS: u16 = 1024;
/// Replies kept until drained; later ones are dropped.
pub const MAX_PENDING_REPLY_BYTES: usize = 256 * 1024;
/// Events kept until drained; later ones are dropped.
pub const MAX_PENDING_EVENTS: usize = 256;

/// Bounds on what one terminal keeps.
#[derive(Clone, Copy, Debug)]
pub struct Limits {
    /// Lines of history. The library prunes whole pages (several hundred
    /// lines), so it keeps up to a page fewer or more. 0 turns history off.
    pub scrollback_lines: usize,
    /// Bytes of history, also pruned by page. First limit reached wins.
    pub scrollback_bytes: usize,
    /// Kitty image storage per screen. 0 turns images off.
    pub image_bytes: u64,
    /// Longest title, working directory, notification title or body. The
    /// library itself cuts titles at 1 KiB and ignores sequences over 2 KiB.
    pub title_bytes: usize,
    /// Clipboard data held in undrained events.
    pub clipboard_bytes: usize,
    /// Longest APC sequence (image transfers) buffered.
    pub apc_bytes: usize,
    /// Longest unfinished sequence a snapshot can carry.
    pub continuation_bytes: usize,
}

impl Default for Limits {
    fn default() -> Self {
        Self {
            scrollback_lines: 100_000,
            scrollback_bytes: 256 << 20,
            image_bytes: 32 << 20,
            title_bytes: 1024,
            clipboard_bytes: 1 << 20,
            apc_bytes: 4 << 20,
            continuation_bytes: 1 << 20,
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Error {
    OutOfMemory,
    /// A bad argument, a corrupt snapshot, or an unfinished sequence longer
    /// than `Limits::continuation_bytes`.
    InvalidValue,
    /// Any other library result code.
    Library(i32),
}

impl fmt::Display for Error {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::OutOfMemory => f.write_str("terminal: out of memory"),
            Self::InvalidValue => f.write_str("terminal: invalid value"),
            Self::Library(code) => write!(f, "terminal: library error {code}"),
        }
    }
}

impl std::error::Error for Error {}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Clipboard {
    Standard,
    Selection,
    Primary,
}

/// What the shell's marks since the last drain come to. A command is open from
/// its output's start to its end, or else to the next prompt.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Marks {
    /// A command started.
    pub started: bool,
    /// One is open after the last mark.
    pub open: bool,
    /// How the latest to end did, if it said.
    pub exit: Option<i32>,
}

/// Something the program asked of the host. Nothing here has been applied.
/// `Title`, `Pwd`, `AlternateScreen` and `Command` are state: each comes once,
/// after the others, with the latest value, however many those are.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Event {
    /// The title changed; control characters are already removed. Whether a
    /// command was open when it was set, if a mark since the last drain says.
    Title(String, Option<bool>),
    /// The program moved to the alternate screen, or left it.
    AlternateScreen(bool),
    /// The reported working directory (usually a `file://` URL) changed.
    Pwd(String),
    Bell,
    /// MIME type and data of each representation. Empty means clear.
    ClipboardWrite {
        location: Clipboard,
        contents: Vec<(String, Vec<u8>)>,
    },
    Notification {
        title: String,
        body: String,
    },
    Command(Marks),
}

/// Colours reported to programs that ask.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Colors {
    pub foreground: [u8; 3],
    pub background: [u8; 3],
    pub cursor: [u8; 3],
    pub dark: bool,
}

impl Default for Colors {
    fn default() -> Self {
        Self {
            foreground: [0xff; 3],
            background: [0x28, 0x2c, 0x34],
            cursor: [0xff; 3],
            dark: true,
        }
    }
}

/// One terminal screen with its history. `Send`, not `Sync`: the library does
/// no locking, and even reads may unpack compressed history.
pub struct Terminal {
    raw: ffi::Raw,
}

impl Terminal {
    pub fn new(cols: u16, rows: u16, limits: Limits) -> Result<Self, Error> {
        check_size(cols, rows)?;
        Ok(Self {
            raw: ffi::Raw::new(cols, rows, limits)?,
        })
    }

    /// Restore a snapshot made by [`Terminal::snapshot`] with the same
    /// library version.
    pub fn from_snapshot(snapshot: &[u8], limits: Limits) -> Result<Self, Error> {
        Ok(Self {
            raw: ffi::Raw::restore(snapshot, limits)?,
        })
    }

    /// Feed program output. Never fails: bad input is ignored.
    pub fn write(&mut self, data: &[u8]) {
        self.raw.write(data);
    }

    pub fn resize(&mut self, cols: u16, rows: u16, cell_px: (u32, u32)) -> Result<(), Error> {
        check_size(cols, rows)?;
        self.raw.resize(cols, rows, cell_px)
    }

    /// The screen, modes, unfinished input and at least the newest
    /// `history_lines` of history (whole pages, so often somewhat more).
    pub fn snapshot(&mut self, history_lines: usize) -> Result<Vec<u8>, Error> {
        self.raw.snapshot(history_lines)
    }

    /// Append the pending replies for the PTY to `out`.
    pub fn drain_replies(&mut self, out: &mut Vec<u8>) {
        let replies = &mut self.raw.sink_mut().replies;
        out.extend_from_slice(replies);
        replies.clear();
    }

    pub fn drain_events(&mut self) -> std::vec::Drain<'_, Event> {
        let sink = self.raw.sink_mut();
        sink.clipboard_bytes = 0;
        sink.marks = None;
        sink.events.drain(..)
    }

    /// Without control characters, at most `Limits::title_bytes`.
    pub fn title(&self) -> String {
        self.raw.title()
    }

    pub fn pwd(&self) -> String {
        self.raw.pwd()
    }

    pub fn set_colors(&mut self, colors: Colors) {
        self.raw.set_colors(colors);
    }

    pub fn size(&self) -> (u16, u16) {
        self.raw.size()
    }

    /// Column and row, from 0.
    pub fn cursor(&self) -> (u16, u16) {
        self.raw.cursor()
    }

    pub fn alternate_screen(&self) -> bool {
        self.raw.alternate_screen()
    }

    pub fn scrollback_rows(&self) -> usize {
        self.raw.scrollback_rows()
    }

    /// History and screen as plain text, trailing blanks trimmed.
    pub fn text(&mut self) -> Result<Vec<u8>, Error> {
        self.raw.format(false)
    }

    /// The same with styles, cursor and modes as escape sequences.
    pub fn vt_text(&mut self) -> Result<Vec<u8>, Error> {
        self.raw.format(true)
    }

    /// The visible screen alone, without history, as [`Terminal::vt_text`].
    pub fn screen_vt(&mut self) -> Result<Vec<u8>, Error> {
        self.raw.screen_vt()
    }

    /// The screen to draw before another one: its text, cursor and style,
    /// and none of the state the whole terminal shares. With history or not.
    pub fn behind_vt(&mut self, history: bool) -> Result<Vec<u8>, Error> {
        self.raw.behind_vt(history)
    }

    /// The visible screen as unstyled output that draws it on a reset
    /// terminal.
    pub fn screen_plain(&mut self) -> Result<Vec<u8>, Error> {
        self.raw.screen_plain()
    }

    /// Change `Limits::scrollback_bytes`. Older pages go as output arrives.
    pub fn set_scrollback_bytes(&mut self, bytes: usize) -> Result<(), Error> {
        self.raw.set_scrollback_bytes(bytes)
    }

    /// Do one bounded step of history compression, for idle time. True while
    /// more remains.
    pub fn compress(&mut self) -> bool {
        self.raw.compress()
    }

    /// Bytes of memory held by screens, history and images.
    pub fn memory_bytes(&self) -> u64 {
        self.raw.memory_bytes()
    }
}

/// Cut a finished snapshot down to at least the newest `history_lines` of
/// history. `None` if it is not a complete snapshot.
pub fn trim_snapshot(snapshot: &[u8], history_lines: usize) -> Option<Vec<u8>> {
    let mut trim = trim::Trim::new(history_lines);
    trim.push(snapshot);
    trim.finish()
}

fn check_size(cols: u16, rows: u16) -> Result<(), Error> {
    if (1..=MAX_COLUMNS).contains(&cols) && (1..=MAX_ROWS).contains(&rows) {
        Ok(())
    } else {
        Err(Error::InvalidValue)
    }
}

/// Drop control characters and cut at a character boundary.
fn sanitize(bytes: &[u8], max: usize) -> String {
    let bytes = &bytes[..bytes.len().min(max.saturating_add(4))];
    let mut out = String::new();
    for c in String::from_utf8_lossy(bytes).chars() {
        if out.len() + c.len_utf8() > max {
            break;
        }
        if !c.is_control() {
            out.push(c);
        }
    }
    out
}
