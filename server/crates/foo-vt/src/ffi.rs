//! The C ABI of `include/ghostty/vt/`, and every `unsafe` in this crate.
//!
//! Invariants the blocks rely on:
//! - `Raw` owns `term` and `sink`; both live until `Drop`, which frees the
//!   terminal first.
//! - The library only runs callbacks inside `vt_write` and `resize`, on the
//!   calling thread. Callbacks get the `Sink`, never the terminal, so they
//!   cannot re-enter it, and no Rust reference to the sink is held across
//!   those calls.
//! - Every callback body runs under `catch_unwind`, so no panic reaches C.

#![deny(clippy::undocumented_unsafe_blocks)]

use std::ffi::{c_int, c_void};
use std::panic::{AssertUnwindSafe, catch_unwind};
use std::ptr::{self, NonNull};

use crate::replies::as_xterm;
use crate::trim::Trim;
use crate::{
    Clipboard, Colors, Error, Event, Limits, MAX_PENDING_EVENTS, MAX_PENDING_REPLY_BYTES, Marks,
    sanitize,
};

type Handle = *mut c_void;

#[repr(C)]
#[derive(Clone, Copy)]
struct Str {
    ptr: *const u8,
    len: usize,
}

#[repr(C)]
struct Writer {
    write: extern "C" fn(*mut c_void, *const u8, usize) -> bool,
    userdata: *mut c_void,
}

#[repr(C)]
struct SizeReport {
    rows: u16,
    columns: u16,
    cell_width: u32,
    cell_height: u32,
}

#[repr(C)]
struct DeviceAttributes {
    conformance_level: u16,
    features: [u16; 64],
    num_features: usize,
    device_type: u16,
    firmware_version: u16,
    rom_cartridge: u16,
    unit_id: u32,
}

#[repr(C)]
struct ClipboardContent {
    mime: Str,
    data: Str,
}

/// Leading fields of `GhosttyClipboardWrite`; the rest is never read.
#[repr(C)]
struct ClipboardWrite {
    size: usize,
    location: c_int,
    contents: *const ClipboardContent,
    contents_len: usize,
}

#[repr(C)]
struct Notification {
    size: usize,
    title: Str,
    body: Str,
}

/// Leading fields of `GhosttyTerminalSemanticPrompt`.
#[repr(C)]
struct SemanticPrompt {
    size: usize,
    kind: c_int,
    prompt_kind: c_int,
    has_exit_code: bool,
    exit_code: i32,
}

#[repr(C)]
#[derive(Clone, Copy)]
struct ScreenExtra {
    size: usize,
    cursor: bool,
    style: bool,
    hyperlink: bool,
    protection: bool,
    kitty_keyboard: bool,
    charsets: bool,
}

#[repr(C)]
#[derive(Clone, Copy)]
struct TerminalExtra {
    size: usize,
    palette: bool,
    modes: bool,
    scrolling_region: bool,
    tabstops: bool,
    pwd: bool,
    keyboard: bool,
    screen: ScreenExtra,
}

#[repr(C)]
struct FormatOptions {
    size: usize,
    emit: c_int,
    unwrap: bool,
    trim: bool,
    extra: TerminalExtra,
    selection: *const c_void,
}

/// `GhosttyPoint`: the union is padded to two words.
#[repr(C)]
#[derive(Clone, Copy)]
struct Point {
    tag: c_int,
    /// The union is 8-byte aligned.
    gap: u32,
    x: u16,
    y: u32,
    padding: u64,
}

#[repr(C)]
#[derive(Clone, Copy)]
struct GridRef {
    size: usize,
    node: *mut c_void,
    x: u16,
    y: u16,
}

#[repr(C)]
struct Selection {
    size: usize,
    start: GridRef,
    end: GridRef,
    rectangle: bool,
}

#[repr(C)]
struct MemoryUsage {
    size: usize,
    compression_supported: bool,
    /// Six counters for the primary screen, then six for the alternate:
    /// pages, virtual, resident, compressed pages, compressed, image bytes.
    counters: [u64; 12],
}

unsafe extern "C" {
    fn ghostty_terminal_new(a: *const c_void, t: *mut Handle, cols: u16, rows: u16) -> c_int;
    fn ghostty_terminal_free(t: Handle);
    fn ghostty_terminal_set(t: Handle, option: c_int, value: *const c_void) -> c_int;
    fn ghostty_terminal_get(t: Handle, data: c_int, out: *mut c_void) -> c_int;
    fn ghostty_terminal_vt_write(t: Handle, data: *const u8, len: usize);
    fn ghostty_terminal_resize(t: Handle, cols: u16, rows: u16, cw: u32, ch: u32) -> c_int;
    fn ghostty_terminal_compress(t: Handle, mode: c_int, result: *mut c_int) -> c_int;
    fn ghostty_snapshot_encode(t: Handle, writer: Writer) -> c_int;
    fn ghostty_snapshot_decoder_new_buf(
        a: *const c_void,
        decoder: *mut Handle,
        ptr: *const u8,
        len: usize,
    ) -> c_int;
    fn ghostty_snapshot_decoder_set(d: Handle, option: c_int, value: *const c_void) -> c_int;
    fn ghostty_snapshot_decoder_decode(d: Handle, t: *mut Handle) -> c_int;
    fn ghostty_snapshot_decoder_free(d: Handle);
    fn ghostty_terminal_grid_ref(t: Handle, point: Point, out: *mut GridRef) -> c_int;
    fn ghostty_formatter_terminal_new(
        a: *const c_void,
        f: *mut Handle,
        t: Handle,
        options: FormatOptions,
    ) -> c_int;
    fn ghostty_formatter_format_alloc(
        f: Handle,
        a: *const c_void,
        ptr: *mut *mut u8,
        len: *mut usize,
    ) -> c_int;
    fn ghostty_formatter_free(f: Handle);
    fn ghostty_free(a: *const c_void, ptr: *mut u8, len: usize);
}

mod opt {
    use std::ffi::c_int;
    pub const USERDATA: c_int = 0;
    pub const WRITE_PTY: c_int = 1;
    pub const BELL: c_int = 2;
    pub const TITLE_CHANGED: c_int = 5;
    pub const SIZE: c_int = 6;
    pub const COLOR_SCHEME: c_int = 7;
    pub const DEVICE_ATTRIBUTES: c_int = 8;
    pub const COLOR_FOREGROUND: c_int = 11;
    pub const COLOR_BACKGROUND: c_int = 12;
    pub const COLOR_CURSOR: c_int = 13;
    pub const KITTY_IMAGE_STORAGE_LIMIT: c_int = 15;
    pub const KITTY_IMAGE_MEDIUM_FILE: c_int = 16;
    pub const KITTY_IMAGE_MEDIUM_TEMP_FILE: c_int = 17;
    pub const KITTY_IMAGE_MEDIUM_SHARED_MEM: c_int = 18;
    pub const APC_MAX_BYTES: c_int = 19;
    pub const APC_MAX_BYTES_KITTY: c_int = 20;
    pub const GLYPH_PROTOCOL: c_int = 24;
    pub const PWD_CHANGED: c_int = 25;
    pub const CLIPBOARD_WRITE: c_int = 26;
    pub const SCROLLBACK_MAX_BYTES: c_int = 27;
    pub const SCROLLBACK_MAX_LINES: c_int = 28;
    pub const DESKTOP_NOTIFICATION: c_int = 29;
    pub const CONTINUATION_MAX_BYTES: c_int = 31;
    pub const TITLE_REPORT: c_int = 32;
    pub const CLIPBOARD_WRITE_MAX_BYTES: c_int = 39;
    pub const SEMANTIC_PROMPT: c_int = 42;
}

mod data {
    use std::ffi::c_int;
    pub const COLS: c_int = 1;
    pub const ROWS: c_int = 2;
    pub const CURSOR_X: c_int = 3;
    pub const CURSOR_Y: c_int = 4;
    pub const ACTIVE_SCREEN: c_int = 6;
    pub const TITLE: c_int = 12;
    pub const PWD: c_int = 13;
    pub const SCROLLBACK_ROWS: c_int = 15;
    pub const COLOR_FOREGROUND: c_int = 18;
    pub const COLOR_BACKGROUND: c_int = 19;
    pub const COLOR_CURSOR: c_int = 20;
    pub const COLOR_PALETTE: c_int = 21;
    pub const COLOR_FOREGROUND_DEFAULT: c_int = 22;
    pub const COLOR_BACKGROUND_DEFAULT: c_int = 23;
    pub const COLOR_CURSOR_DEFAULT: c_int = 24;
    pub const COLOR_PALETTE_DEFAULT: c_int = 25;
    pub const MEMORY_USAGE: c_int = 42;
}

/// What the callbacks fill in.
pub struct Sink {
    pub replies: Vec<u8>,
    pub events: Vec<Event>,
    pub clipboard_bytes: usize,
    limits: Limits,
    size: (u16, u16),
    cell_px: (u32, u32),
    dark: bool,
    bell: bool,
    title: bool,
    /// `Marks::open` as it was when the title was last set.
    title_running: Option<bool>,
    pub marks: Option<Marks>,
    pwd: bool,
    /// The screen as last reported.
    alternate: bool,
}

impl Sink {
    fn push(&mut self, event: Event) {
        if self.events.len() < MAX_PENDING_EVENTS {
            self.events.push(event);
        }
    }
}

pub struct Raw {
    term: NonNull<c_void>,
    sink: NonNull<Sink>,
}

// SAFETY: the terminal and sink are owned by one `Raw` and tied to no thread:
// the library keeps no thread-local state per terminal and allocates with the
// thread-safe C allocator. `Raw` stays `!Sync` through its pointers.
unsafe impl Send for Raw {}

impl Drop for Raw {
    fn drop(&mut self) {
        // SAFETY: both were created by us and are freed exactly once, the
        // terminal first so nothing can still refer to the sink.
        unsafe {
            ghostty_terminal_free(self.term.as_ptr());
            drop(Box::from_raw(self.sink.as_ptr()));
        }
    }
}

fn check(code: c_int) -> Result<(), Error> {
    match code {
        0 => Ok(()),
        -1 => Err(Error::OutOfMemory),
        -2 => Err(Error::InvalidValue),
        other => Err(Error::Library(other)),
    }
}

impl Raw {
    pub fn new(cols: u16, rows: u16, limits: Limits) -> Result<Self, Error> {
        let mut term = ptr::null_mut();
        // SAFETY: `term` is a valid out pointer; NULL selects the allocator.
        check(unsafe { ghostty_terminal_new(ptr::null(), &mut term, cols, rows) })?;
        Self::adopt(term, limits)
    }

    pub fn restore(snapshot: &[u8], limits: Limits) -> Result<Self, Error> {
        let mut decoder = ptr::null_mut();
        // SAFETY: `snapshot` outlives the decoder, which is freed below.
        check(unsafe {
            ghostty_snapshot_decoder_new_buf(
                ptr::null(),
                &mut decoder,
                snapshot.as_ptr(),
                snapshot.len(),
            )
        })?;
        let yes = true;
        let options: [(c_int, *const c_void); 4] = [
            (0, ptr::from_ref(&limits.continuation_bytes).cast()),
            (1, ptr::from_ref(&yes).cast()),
            (2, ptr::from_ref(&yes).cast()),
            (3, ptr::from_ref(&limits.image_bytes).cast()),
        ];
        let mut term = ptr::null_mut();
        // SAFETY: each value has the type its option documents and lives
        // through the call; `term` is a valid out pointer.
        let result = unsafe {
            options
                .iter()
                .try_for_each(|&(o, v)| check(ghostty_snapshot_decoder_set(decoder, o, v)))
                .and_then(|()| check(ghostty_snapshot_decoder_decode(decoder, &mut term)))
        };
        // SAFETY: the decoder is not used again.
        unsafe { ghostty_snapshot_decoder_free(decoder) };
        result?;
        Self::adopt(term, limits)
    }

    /// Take ownership of a new terminal and apply every setting to it.
    fn adopt(term: Handle, limits: Limits) -> Result<Self, Error> {
        let term = NonNull::new(term).ok_or(Error::OutOfMemory)?;
        let sink = Box::new(Sink {
            replies: Vec::new(),
            events: Vec::new(),
            clipboard_bytes: 0,
            limits,
            size: (0, 0),
            cell_px: (8, 16),
            dark: true,
            bell: false,
            title: false,
            title_running: None,
            marks: None,
            pwd: false,
            alternate: false,
        });
        let mut raw = Self {
            term,
            // Boxes are never null.
            sink: NonNull::from(Box::leak(sink)),
        };
        raw.sink_mut().size = raw.size();
        raw.sink_mut().alternate = raw.alternate_screen();

        let sink = raw.sink.as_ptr().cast_const().cast::<c_void>();
        raw.set_pointer(opt::USERDATA, sink)?;
        // Function options take the function pointer itself as the value.
        type WritePty = extern "C" fn(Handle, *mut Sink, *const u8, usize);
        type Notify = extern "C" fn(Handle, *mut Sink);
        type Size = extern "C" fn(Handle, *mut Sink, *mut SizeReport) -> bool;
        type Scheme = extern "C" fn(Handle, *mut Sink, *mut c_int) -> bool;
        type Attributes = extern "C" fn(Handle, *mut Sink, *mut DeviceAttributes) -> bool;
        type Clip = extern "C" fn(Handle, *mut Sink, *const ClipboardWrite);
        type Desktop = extern "C" fn(Handle, *mut Sink, *const Notification);
        type Prompt = extern "C" fn(Handle, *mut Sink, *const SemanticPrompt);
        for (option, function) in [
            (opt::WRITE_PTY, on_write_pty as WritePty as *const c_void),
            (opt::BELL, on_bell as Notify as *const c_void),
            (opt::TITLE_CHANGED, on_title as Notify as *const c_void),
            (opt::PWD_CHANGED, on_pwd as Notify as *const c_void),
            (opt::SIZE, on_size as Size as *const c_void),
            (
                opt::COLOR_SCHEME,
                on_color_scheme as Scheme as *const c_void,
            ),
            (
                opt::DEVICE_ATTRIBUTES,
                on_device_attributes as Attributes as *const c_void,
            ),
            (opt::CLIPBOARD_WRITE, on_clipboard as Clip as *const c_void),
            (
                opt::DESKTOP_NOTIFICATION,
                on_notification as Desktop as *const c_void,
            ),
            (opt::SEMANTIC_PROMPT, on_prompt as Prompt as *const c_void),
        ] {
            raw.set_pointer(option, function)?;
        }
        // No clipboard-read, enquiry or XTVERSION callback: the library then
        // answers neither of the first two, and `replies` drops the third.
        // Output must never name host files or shared memory.
        raw.set(opt::KITTY_IMAGE_STORAGE_LIMIT, &limits.image_bytes)?;
        raw.set(opt::KITTY_IMAGE_MEDIUM_FILE, &false)?;
        raw.set_pointer(opt::KITTY_IMAGE_MEDIUM_TEMP_FILE, ptr::null())?;
        raw.set(opt::KITTY_IMAGE_MEDIUM_SHARED_MEM, &false)?;
        raw.set(opt::TITLE_REPORT, &false)?;
        raw.set(opt::GLYPH_PROTOCOL, &false)?;
        raw.set(opt::APC_MAX_BYTES, &limits.apc_bytes)?;
        raw.set(opt::APC_MAX_BYTES_KITTY, &limits.apc_bytes)?;
        raw.set(opt::CLIPBOARD_WRITE_MAX_BYTES, &limits.clipboard_bytes)?;
        raw.set(opt::CONTINUATION_MAX_BYTES, &limits.continuation_bytes)?;
        // A zero line limit alone still keeps a page; zero bytes keeps none.
        let bytes = if limits.scrollback_lines == 0 {
            0
        } else {
            limits.scrollback_bytes
        };
        raw.set(opt::SCROLLBACK_MAX_BYTES, &bytes)?;
        raw.set(opt::SCROLLBACK_MAX_LINES, &limits.scrollback_lines)?;
        raw.set_colors(Colors::default());
        Ok(raw)
    }

    fn set<T>(&mut self, option: c_int, value: &T) -> Result<(), Error> {
        self.set_pointer(option, ptr::from_ref(value).cast())
    }

    fn set_pointer(&mut self, option: c_int, value: *const c_void) -> Result<(), Error> {
        // SAFETY: callers pass the type `terminal.h` documents for `option`;
        // the library copies values and keeps only the userdata and function
        // pointers, which outlive the terminal.
        check(unsafe { ghostty_terminal_set(self.term.as_ptr(), option, value) })
    }

    /// Read one value; `T` must be the output type of `kind`.
    fn get<T: Default>(&self, kind: c_int) -> T {
        let mut out = T::default();
        // SAFETY: `out` has the type documented for `kind` (see callers).
        let code = unsafe {
            ghostty_terminal_get(self.term.as_ptr(), kind, ptr::from_mut(&mut out).cast())
        };
        if code == 0 { out } else { T::default() }
    }

    fn string(&self, kind: c_int) -> String {
        let mut out = Str {
            ptr: ptr::null(),
            len: 0,
        };
        // SAFETY: title and pwd are `GhosttyString`, borrowed until the next
        // write; it is copied before returning, and `&self` blocks writes.
        unsafe {
            let code =
                ghostty_terminal_get(self.term.as_ptr(), kind, ptr::from_mut(&mut out).cast());
            let bytes = if code == 0 {
                slice(out.ptr, out.len)
            } else {
                &[]
            };
            sanitize(bytes, self.sink.as_ref().limits.title_bytes)
        }
    }

    pub fn sink_mut(&mut self) -> &mut Sink {
        // SAFETY: `&mut self` means no call into the library, hence no
        // callback, is running.
        unsafe { self.sink.as_mut() }
    }

    pub fn write(&mut self, data: &[u8]) {
        // SAFETY: `data` is valid for its length for the whole call.
        unsafe { ghostty_terminal_vt_write(self.term.as_ptr(), data.as_ptr(), data.len()) };
        self.collect();
    }

    /// Turn the flags set by callbacks into events, outside any callback.
    fn collect(&mut self) {
        let sink = self.sink_mut();
        let title = std::mem::take(&mut sink.title);
        let pwd = std::mem::take(&mut sink.pwd);
        sink.bell = false;
        // Only the latest is kept, even past the queue limit.
        if title {
            let title = self.title();
            let running = self.sink_mut().title_running;
            let events = &mut self.sink_mut().events;
            events.retain(|e| !matches!(e, Event::Title(..)));
            events.push(Event::Title(title, running));
        }
        if pwd {
            let pwd = self.pwd();
            let events = &mut self.sink_mut().events;
            events.retain(|e| !matches!(e, Event::Pwd(_)));
            events.push(Event::Pwd(pwd));
        }
        let alternate = self.alternate_screen();
        let sink = self.sink_mut();
        if std::mem::replace(&mut sink.alternate, alternate) != alternate {
            let events = &mut sink.events;
            events.retain(|e| !matches!(e, Event::AlternateScreen(_)));
            events.push(Event::AlternateScreen(alternate));
        }
        if let Some(marks) = sink.marks {
            sink.events.retain(|e| !matches!(e, Event::Command(_)));
            sink.events.push(Event::Command(marks));
        }
    }

    pub fn resize(&mut self, cols: u16, rows: u16, cell_px: (u32, u32)) -> Result<(), Error> {
        let sink = self.sink_mut();
        let old = (sink.size, sink.cell_px);
        (sink.size, sink.cell_px) = ((cols, rows), cell_px);
        // SAFETY: the handle is live; callbacks may run and only see the sink.
        let result = check(unsafe {
            ghostty_terminal_resize(self.term.as_ptr(), cols, rows, cell_px.0, cell_px.1)
        });
        if result.is_err() {
            let sink = self.sink_mut();
            (sink.size, sink.cell_px) = old;
        }
        self.collect();
        result
    }

    pub fn snapshot(&mut self, history_lines: usize) -> Result<Vec<u8>, Error> {
        let mut trim = Trim::new(history_lines);
        let writer = Writer {
            write: on_snapshot,
            userdata: ptr::from_mut(&mut trim).cast(),
        };
        // SAFETY: `trim` outlives this synchronous call and is not touched
        // while it runs; the writer does not use the terminal.
        check(unsafe { ghostty_snapshot_encode(self.term.as_ptr(), writer) })?;
        trim.finish().ok_or(Error::InvalidValue)
    }

    /// A reference to a cell of the active area, valid until the next write.
    fn active_ref(&self, x: u16, y: u16) -> Result<GridRef, Error> {
        let point = Point {
            tag: 0,
            gap: 0,
            x,
            y: u32::from(y),
            padding: 0,
        };
        let mut out = GridRef {
            size: size_of::<GridRef>(),
            node: ptr::null_mut(),
            x: 0,
            y: 0,
        };
        // SAFETY: the sized out struct matches `GhosttyGridRef`.
        check(unsafe { ghostty_terminal_grid_ref(self.term.as_ptr(), point, &mut out) })?;
        Ok(out)
    }

    /// The visible screen, valid until the next write.
    fn active_selection(&self) -> Result<Selection, Error> {
        let (cols, rows) = self.size();
        Ok(Selection {
            size: size_of::<Selection>(),
            start: self.active_ref(0, 0)?,
            end: self.active_ref(cols.saturating_sub(1), rows.saturating_sub(1))?,
            rectangle: false,
        })
    }

    pub fn screen_vt(&mut self) -> Result<Vec<u8>, Error> {
        let selection = self.active_selection()?;
        let mut text = self.changed_colors();
        text.extend(self.format_selection(true, extra(true), ptr::from_ref(&selection).cast())?);
        Ok(text)
    }

    pub fn screen_plain(&mut self) -> Result<Vec<u8>, Error> {
        let selection = self.active_selection()?;
        let text = self.format_selection(false, extra(false), ptr::from_ref(&selection).cast())?;
        // A terminal needs the carriage return too.
        let rows: Vec<&[u8]> = text.split(|&b| b == b'\n').collect();
        Ok(rows.join(&b"\r\n"[..]))
    }

    pub fn behind_vt(&mut self, history: bool) -> Result<Vec<u8>, Error> {
        let mut only = extra(false);
        (only.screen.cursor, only.screen.style) = (true, true);
        if history {
            return self.format_with_history(only);
        }
        let selection = self.active_selection()?;
        self.format_selection(true, only, ptr::from_ref(&selection).cast())
    }

    pub fn format(&mut self, vt: bool) -> Result<Vec<u8>, Error> {
        if vt {
            let mut text = self.changed_colors();
            text.extend(self.format_with_history(extra(true))?);
            return Ok(text);
        }
        self.format_selection(false, extra(false), ptr::null())
    }

    /// OSC 4, 10, 11 and 12 for the colours a program changed. The library
    /// would write the whole palette, over the colours of whoever draws this.
    fn changed_colors(&self) -> Vec<u8> {
        let mut text = Vec::new();
        let mut set = |which: &str, [r, g, b]: [u8; 3]| {
            let sequence = format!("\x1b]{which};rgb:{r:02x}/{g:02x}/{b:02x}\x1b\\");
            text.extend(sequence.into_bytes());
        };
        let palette = self.palette(data::COLOR_PALETTE);
        let defaults = self.palette(data::COLOR_PALETTE_DEFAULT);
        for (index, (now, default)) in palette.into_iter().zip(defaults).enumerate() {
            if now != default {
                set(&format!("4;{index}"), now);
            }
        }
        for (which, now, default) in [
            ("10", data::COLOR_FOREGROUND, data::COLOR_FOREGROUND_DEFAULT),
            ("11", data::COLOR_BACKGROUND, data::COLOR_BACKGROUND_DEFAULT),
            ("12", data::COLOR_CURSOR, data::COLOR_CURSOR_DEFAULT),
        ] {
            let now = self.color(now);
            if let Some(rgb) = now.filter(|_| now != self.color(default)) {
                set(which, rgb);
            }
        }
        text
    }

    /// `None` where no colour is configured.
    fn color(&self, kind: c_int) -> Option<[u8; 3]> {
        let mut rgb = [0; 3];
        // SAFETY: `[u8; 3]` matches `GhosttyColorRgb`, the type of `kind`.
        let code = unsafe {
            ghostty_terminal_get(self.term.as_ptr(), kind, ptr::from_mut(&mut rgb).cast())
        };
        (code == 0).then_some(rgb)
    }

    fn palette(&self, kind: c_int) -> [[u8; 3]; 256] {
        let mut palette = [[0; 3]; 256];
        // SAFETY: the array matches `GhosttyColorRgb[256]`, the type of `kind`.
        let code = unsafe {
            ghostty_terminal_get(self.term.as_ptr(), kind, ptr::from_mut(&mut palette).cast())
        };
        debug_assert_eq!(code, 0);
        palette
    }

    /// History and screen as VT text. The library leaves out blank rows at the
    /// end, which would leave a redraw looking higher up than this terminal
    /// does, with the cursor on an earlier line: they are put back.
    fn format_with_history(&mut self, extra: TerminalExtra) -> Result<Vec<u8>, Error> {
        let mut text = self.format_selection(true, extra, ptr::null())?;
        let history = self.scrollback_rows();
        if history == 0 {
            return Ok(text);
        }
        // The same up to the end of the screen's contents.
        let before = TerminalExtra {
            scrolling_region: false,
            pwd: false,
            keyboard: false,
            screen: screen_extra(false),
            ..extra
        };
        let drawn = self.format_selection(true, before, ptr::null())?;
        let lines = 1 + drawn.iter().filter(|&&b| b == b'\n').count();
        let missing = (history + usize::from(self.size().1)).saturating_sub(lines);
        text.splice(drawn.len()..drawn.len(), b"\r\n".repeat(missing));
        Ok(text)
    }

    /// `selection` is null or a `Selection` that outlives the call.
    fn format_selection(
        &mut self,
        vt: bool,
        extra: TerminalExtra,
        selection: *const c_void,
    ) -> Result<Vec<u8>, Error> {
        let options = FormatOptions {
            size: size_of::<FormatOptions>(),
            emit: c_int::from(vt),
            unwrap: false,
            trim: true,
            extra,
            selection,
        };
        let mut formatter = ptr::null_mut();
        // SAFETY: the formatter borrows the terminal and is freed before
        // `&mut self` ends.
        check(unsafe {
            ghostty_formatter_terminal_new(ptr::null(), &mut formatter, self.term.as_ptr(), options)
        })?;
        let (mut out, mut len) = (ptr::null_mut(), 0);
        // SAFETY: on success `out` holds `len` bytes from the default
        // allocator, copied and then freed with it.
        unsafe {
            let code = ghostty_formatter_format_alloc(formatter, ptr::null(), &mut out, &mut len);
            ghostty_formatter_free(formatter);
            check(code)?;
            let copy = slice(out, len).to_vec();
            ghostty_free(ptr::null(), out, len);
            Ok(copy)
        }
    }

    pub fn title(&self) -> String {
        self.string(data::TITLE)
    }

    pub fn pwd(&self) -> String {
        self.string(data::PWD)
    }

    pub fn size(&self) -> (u16, u16) {
        (self.get(data::COLS), self.get(data::ROWS))
    }

    pub fn cursor(&self) -> (u16, u16) {
        (self.get(data::CURSOR_X), self.get(data::CURSOR_Y))
    }

    pub fn alternate_screen(&self) -> bool {
        self.get::<c_int>(data::ACTIVE_SCREEN) == 1
    }

    pub fn scrollback_rows(&self) -> usize {
        self.get(data::SCROLLBACK_ROWS)
    }

    pub fn set_colors(&mut self, colors: Colors) {
        self.sink_mut().dark = colors.dark;
        for (option, rgb) in [
            (opt::COLOR_FOREGROUND, colors.foreground),
            (opt::COLOR_BACKGROUND, colors.background),
            (opt::COLOR_CURSOR, colors.cursor),
        ] {
            // `[u8; 3]` matches `GhosttyColorRgb`. Cannot fail for these.
            let _ = self.set(option, &rgb);
        }
    }

    pub fn set_scrollback_bytes(&mut self, bytes: usize) -> Result<(), Error> {
        self.set(opt::SCROLLBACK_MAX_BYTES, &bytes)
    }

    pub fn compress(&mut self) -> bool {
        let mut result = 0;
        // SAFETY: the handle is live and `result` is a valid out pointer.
        // 0 is the incremental mode, 1 the "pending" result.
        let code = unsafe { ghostty_terminal_compress(self.term.as_ptr(), 0, &mut result) };
        code == 0 && result == 1
    }

    pub fn memory_bytes(&self) -> u64 {
        let mut usage = MemoryUsage {
            size: size_of::<MemoryUsage>(),
            compression_supported: false,
            counters: [0; 12],
        };
        // SAFETY: the sized struct matches `GhosttyTerminalMemoryUsage`.
        let code = unsafe {
            ghostty_terminal_get(
                self.term.as_ptr(),
                data::MEMORY_USAGE,
                ptr::from_mut(&mut usage).cast(),
            )
        };
        if code != 0 {
            return 0;
        }
        let c = usage.counters;
        // Resident pages, compressed data and images of both screens.
        [2, 4, 5, 8, 10, 11].iter().map(|&i| c[i]).sum()
    }
}

/// All the state a redraw needs, or none of it.
fn extra(all: bool) -> TerminalExtra {
    TerminalExtra {
        size: size_of::<TerminalExtra>(),
        // `changed_colors` writes what of it is wanted.
        palette: false,
        modes: all,
        scrolling_region: all,
        tabstops: all,
        pwd: all,
        keyboard: all,
        screen: screen_extra(all),
    }
}

fn screen_extra(all: bool) -> ScreenExtra {
    ScreenExtra {
        size: size_of::<ScreenExtra>(),
        cursor: all,
        style: all,
        hyperlink: all,
        protection: all,
        // The page cannot do it, so it is never told to.
        kitty_keyboard: false,
        charsets: all,
    }
}

/// A borrowed C string; empty ones may have a null pointer.
///
/// # Safety
/// A non-null `ptr` must be valid for `len` bytes for `'a`.
unsafe fn slice<'a>(ptr: *const u8, len: usize) -> &'a [u8] {
    if ptr.is_null() || len == 0 {
        &[]
    } else {
        // SAFETY: the caller's promise.
        unsafe { std::slice::from_raw_parts(ptr, len) }
    }
}

/// Run a callback body with the sink, keeping panics on this side.
fn with_sink(sink: *mut Sink, body: impl FnOnce(&mut Sink)) -> bool {
    // SAFETY: the userdata is our live sink, and nothing else refers to it
    // while the library is running callbacks.
    let Some(sink) = (unsafe { sink.as_mut() }) else {
        return false;
    };
    catch_unwind(AssertUnwindSafe(|| body(sink))).is_ok()
}

extern "C" fn on_write_pty(_: Handle, sink: *mut Sink, data: *const u8, len: usize) {
    with_sink(sink, |s| {
        // SAFETY: the library lends `len` bytes for this callback.
        let data = unsafe { slice(data, len) };
        if let Some(reply) = as_xterm(data)
            && s.replies.len() + reply.len() <= MAX_PENDING_REPLY_BYTES
        {
            s.replies.extend_from_slice(&reply);
        }
    });
}

extern "C" fn on_bell(_: Handle, sink: *mut Sink) {
    // One event per write, however many bells it holds.
    with_sink(sink, |s| {
        if !std::mem::replace(&mut s.bell, true) {
            s.push(Event::Bell);
        }
    });
}

extern "C" fn on_title(_: Handle, sink: *mut Sink) {
    with_sink(sink, |s| {
        s.title = true;
        s.title_running = s.marks.map(|m| m.open);
    });
}

extern "C" fn on_pwd(_: Handle, sink: *mut Sink) {
    with_sink(sink, |s| s.pwd = true);
}

extern "C" fn on_size(_: Handle, sink: *mut Sink, out: *mut SizeReport) -> bool {
    with_sink(sink, |s| {
        let report = SizeReport {
            rows: s.size.1,
            columns: s.size.0,
            cell_width: s.cell_px.0,
            cell_height: s.cell_px.1,
        };
        // SAFETY: `out` is the library's struct to fill.
        unsafe { out.write(report) };
    })
}

extern "C" fn on_color_scheme(_: Handle, sink: *mut Sink, out: *mut c_int) -> bool {
    // SAFETY: `out` is the library's value to fill; 0 is light, 1 dark.
    with_sink(sink, |s| unsafe { out.write(c_int::from(s.dark)) })
}

extern "C" fn on_device_attributes(_: Handle, sink: *mut Sink, out: *mut DeviceAttributes) -> bool {
    with_sink(sink, |_| {
        // `?1;2c` and `>0;276;0c`, as xterm.js answers.
        let mut features = [0; 64];
        features[0] = 2;
        let attributes = DeviceAttributes {
            conformance_level: 1,
            features,
            num_features: 1,
            device_type: 0,
            firmware_version: 276,
            rom_cartridge: 0,
            unit_id: 0,
        };
        // SAFETY: `out` is the library's struct to fill.
        unsafe { out.write(attributes) };
    })
}

extern "C" fn on_clipboard(_: Handle, sink: *mut Sink, write: *const ClipboardWrite) {
    // No reply is made, so the library treats the write as denied: it is only
    // ever an event.
    with_sink(sink, |s| {
        // SAFETY: the request, its array and strings are lent for this call.
        unsafe {
            let write = &*write;
            let contents = if write.contents_len == 0 {
                &[]
            } else {
                std::slice::from_raw_parts(write.contents, write.contents_len)
            };
            let size = contents
                .iter()
                .fold(0usize, |n, c| n.saturating_add(c.mime.len + c.data.len));
            if s.events.len() >= MAX_PENDING_EVENTS
                || size > s.limits.clipboard_bytes.saturating_sub(s.clipboard_bytes)
            {
                return;
            }
            s.clipboard_bytes += size;
            let contents = contents
                .iter()
                .map(|c| {
                    let mime = sanitize(slice(c.mime.ptr, c.mime.len), 256);
                    (mime, slice(c.data.ptr, c.data.len).to_vec())
                })
                .collect();
            let location = match write.location {
                1 => Clipboard::Selection,
                2 => Clipboard::Primary,
                _ => Clipboard::Standard,
            };
            s.push(Event::ClipboardWrite { location, contents });
        }
    });
}

extern "C" fn on_notification(_: Handle, sink: *mut Sink, note: *const Notification) {
    with_sink(sink, |s| {
        let max = s.limits.title_bytes;
        // SAFETY: the struct and its strings are lent for this call.
        let (title, body) = unsafe {
            let n = &*note;
            (
                sanitize(slice(n.title.ptr, n.title.len), max),
                sanitize(slice(n.body.ptr, n.body.len), max),
            )
        };
        s.push(Event::Notification { title, body });
    });
}

extern "C" fn on_prompt(_: Handle, sink: *mut Sink, prompt: *const SemanticPrompt) {
    with_sink(sink, |s| {
        // SAFETY: the struct is lent for this call.
        let p = unsafe { &*prompt };
        // A prompt, input, output or the command's end.
        let exit = match p.kind {
            3 => {
                s.marks = Some(Marks {
                    started: true,
                    open: true,
                    exit: None,
                });
                return;
            }
            1 => None,
            4 => p.has_exit_code.then_some(p.exit_code),
            _ => return,
        };
        let marks = s.marks.get_or_insert(Marks {
            started: false,
            open: true,
            exit: None,
        });
        // Only an open command ends.
        if std::mem::replace(&mut marks.open, false) {
            marks.exit = exit;
        }
    });
}

extern "C" fn on_snapshot(trim: *mut c_void, data: *const u8, len: usize) -> bool {
    catch_unwind(AssertUnwindSafe(|| {
        // SAFETY: the userdata is the `Trim` borrowed by `snapshot`, and the
        // library lends `len` bytes for this call.
        unsafe { (*trim.cast::<Trim>()).push(slice(data, len)) };
    }))
    .is_ok()
}
