//! Messages between the server and a screen process: `u32 length | u8 type |
//! payload`, little endian. Requests are answered one each, in order, so
//! nothing carries an id. Both ends are the same binary: no versioning.

use std::io::{self, Read};

use foo_vt::{Clipboard, Event, Limits, PromptKind};

/// Largest message: a snapshot at the import limit, with room for the header.
pub const MAX_MESSAGE: usize = (64 << 20) + 1024;

pub const INIT: u8 = 1;
/// Payload: output bytes. Answered by `DONE`.
pub const OUTPUT: u8 = 2;
/// Payload: a size. Answered by `DONE`.
pub const RESIZE: u8 = 3;
/// Payload: `u64` history lines. Answered by `DATA`.
pub const SNAPSHOT: u8 = 4;
/// Payload: `u64` history lines. Answered by `DATA` holding text that redraws
/// the screen, after that much history.
pub const TEXT: u8 = 5;
/// Payload: `u64` history bytes allowed. Answered by `DONE`.
pub const LIMIT: u8 = 6;

/// Payload: `u8` sandboxed, `u8` restored.
pub const READY: u8 = 0x81;
pub const DONE: u8 = 0x82;
/// Payload: `u8` status, then bytes.
pub const DATA: u8 = 0x83;

pub const DATA_OK: u8 = 0;
/// The library cannot snapshot now: an over-long unfinished sequence.
pub const DATA_UNAVAILABLE: u8 = 1;
pub const DATA_TOO_LARGE: u8 = 2;

pub fn header(kind: u8, len: usize) -> [u8; 5] {
    let [a, b, c, d] = (len as u32 + 1).to_le_bytes();
    [a, b, c, d, kind]
}

/// Read one message into `body`, returning its type.
pub fn read(from: &mut impl Read, body: &mut Vec<u8>) -> io::Result<u8> {
    let mut head = [0; 5];
    from.read_exact(&mut head)?;
    let len = payload_len(&head)?;
    body.clear();
    body.resize(len, 0);
    from.read_exact(body)?;
    Ok(head[4])
}

pub fn payload_len(head: &[u8; 5]) -> io::Result<usize> {
    let len = u32::from_le_bytes([head[0], head[1], head[2], head[3]]) as usize;
    if len == 0 || len > MAX_MESSAGE {
        return Err(io::ErrorKind::InvalidData.into());
    }
    Ok(len - 1)
}

/// Fields of a payload; `None` once it runs short.
pub struct Fields<'a>(pub &'a [u8]);

impl<'a> Fields<'a> {
    fn array<const N: usize>(&mut self) -> Option<[u8; N]> {
        let (head, rest) = self.0.split_first_chunk::<N>()?;
        self.0 = rest;
        Some(*head)
    }
    pub fn u8(&mut self) -> Option<u8> {
        self.array::<1>().map(|a| a[0])
    }
    pub fn u16(&mut self) -> Option<u16> {
        self.array().map(u16::from_le_bytes)
    }
    pub fn u32(&mut self) -> Option<u32> {
        self.array().map(u32::from_le_bytes)
    }
    pub fn u64(&mut self) -> Option<u64> {
        self.array().map(u64::from_le_bytes)
    }
    pub fn bytes(&mut self) -> Option<&'a [u8]> {
        let len = self.u32()? as usize;
        let (head, rest) = self.0.split_at_checked(len)?;
        self.0 = rest;
        Some(head)
    }
    fn string(&mut self) -> Option<String> {
        String::from_utf8(self.bytes()?.to_vec()).ok()
    }
}

pub fn put_bytes(out: &mut Vec<u8>, bytes: &[u8]) {
    out.extend((bytes.len() as u32).to_le_bytes());
    out.extend_from_slice(bytes);
}

pub fn put_size(out: &mut Vec<u8>, size: super::Size) {
    out.extend(size.cols.to_le_bytes());
    out.extend(size.rows.to_le_bytes());
    out.extend(size.cell_width.to_le_bytes());
    out.extend(size.cell_height.to_le_bytes());
}

pub fn size(f: &mut Fields) -> Option<super::Size> {
    Some(super::Size {
        cols: f.u16()?,
        rows: f.u16()?,
        cell_width: f.u32()?,
        cell_height: f.u32()?,
    })
}

pub fn put_limits(out: &mut Vec<u8>, l: &Limits) {
    for v in [
        l.scrollback_lines as u64,
        l.scrollback_bytes as u64,
        l.image_bytes,
        l.title_bytes as u64,
        l.clipboard_bytes as u64,
        l.apc_bytes as u64,
        l.continuation_bytes as u64,
    ] {
        out.extend(v.to_le_bytes());
    }
}

pub fn limits(f: &mut Fields) -> Option<Limits> {
    Some(Limits {
        scrollback_lines: f.u64()? as usize,
        scrollback_bytes: f.u64()? as usize,
        image_bytes: f.u64()?,
        title_bytes: f.u64()? as usize,
        clipboard_bytes: f.u64()? as usize,
        apc_bytes: f.u64()? as usize,
        continuation_bytes: f.u64()? as usize,
    })
}

pub fn put_event(out: &mut Vec<u8>, event: &Event) {
    match event {
        Event::Title(s) => {
            out.push(0);
            put_bytes(out, s.as_bytes());
        }
        Event::Pwd(s) => {
            out.push(1);
            put_bytes(out, s.as_bytes());
        }
        Event::Bell => out.push(2),
        Event::AlternateScreen(on) => out.extend([6, u8::from(*on)]),
        Event::ClipboardWrite { location, contents } => {
            out.push(3);
            out.push(match location {
                Clipboard::Standard => 0,
                Clipboard::Selection => 1,
                Clipboard::Primary => 2,
            });
            out.extend((contents.len() as u32).to_le_bytes());
            for (mime, data) in contents {
                put_bytes(out, mime.as_bytes());
                put_bytes(out, data);
            }
        }
        Event::Notification { title, body } => {
            out.push(4);
            put_bytes(out, title.as_bytes());
            put_bytes(out, body.as_bytes());
        }
        Event::Prompt { kind, exit_code } => {
            out.push(5);
            out.push(match kind {
                PromptKind::PromptStart => 0,
                PromptKind::InputStart => 1,
                PromptKind::OutputStart => 2,
                PromptKind::CommandEnd => 3,
            });
            out.push(u8::from(exit_code.is_some()));
            out.extend(exit_code.unwrap_or(0).to_le_bytes());
        }
    }
}

pub fn event(f: &mut Fields) -> Option<Event> {
    Some(match f.u8()? {
        0 => Event::Title(f.string()?),
        1 => Event::Pwd(f.string()?),
        2 => Event::Bell,
        3 => {
            let location = match f.u8()? {
                0 => Clipboard::Standard,
                1 => Clipboard::Selection,
                _ => Clipboard::Primary,
            };
            let count = f.u32()?;
            let contents = (0..count)
                .map(|_| Some((f.string()?, f.bytes()?.to_vec())))
                .collect::<Option<_>>()?;
            Event::ClipboardWrite { location, contents }
        }
        4 => Event::Notification {
            title: f.string()?,
            body: f.string()?,
        },
        5 => {
            let kind = match f.u8()? {
                0 => PromptKind::PromptStart,
                1 => PromptKind::InputStart,
                2 => PromptKind::OutputStart,
                _ => PromptKind::CommandEnd,
            };
            let some = f.u8()? != 0;
            let code = f.u32()? as i32;
            Event::Prompt {
                kind,
                exit_code: some.then_some(code),
            }
        }
        6 => Event::AlternateScreen(f.u8()? != 0),
        _ => return None,
    })
}
