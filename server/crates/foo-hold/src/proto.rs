//! The holder's socket protocol, version 2.
//!
//! It belongs to the holder alone, because a holder outlives server upgrades:
//! a newer server must keep speaking every version a running holder may use.
//!
//! A message is `u32 length | u8 type | payload`, all integers little endian,
//! where `length` counts the type and payload and is at most [`MAX_MESSAGE`].
//! Anything longer, shorter than the type needs, or unknown closes the
//! connection.
//!
//! | type | from   | name    | payload |
//! |------|--------|---------|---------|
//! | 0x01 | server | Hello   | `"FOOH"`, `u16 min_version`, `u16 max_version` |
//! | 0x02 | server | Read    | `u64 from_seq` |
//! | 0x03 | server | Write   | bytes for the program, at most [`MAX_CHUNK`] |
//! | 0x04 | server | Resize  | `u16 cols, rows, width_px, height_px` |
//! | 0x05 | server | Signal  | `i32` signal number, sent to the foreground process group |
//! | 0x06 | server | AckExit | empty; the exit status has been recorded |
//! | 0x07 | server | Ping    | empty |
//! | 0x08 | server | Terminate | empty; end the pane |
//! | 0x09 | server | WriteSecret | at most [`MAX_SECRET`] bytes (version 2) |
//! | 0x81 | holder | Hello   | `u16 version`, `u32 pid`, `u64 first_seq`, `u64 next_seq` |
//! | 0x82 | holder | Data    | `u64 seq`, output bytes starting at `seq` |
//! | 0x83 | holder | Gone    | `u64 first_seq`; older output was overwritten |
//! | 0x84 | holder | Exited  | `u8 kind` (0 code, 1 signal), `i32 value`, `u64 end_seq` |
//! | 0x85 | holder | Error   | UTF-8 text; the connection closes |
//! | 0x86 | holder | Pong    | empty |
//! | 0x87 | holder | Taken   | `u32` count of Write bytes no longer queued |
//! | 0x88 | holder | Secret  | `u8` 1 if a password is being asked for, else 0 (version 2) |
//! | 0x89 | holder | SecretResult | `u8` 1 if the WriteSecret was written, else 0 (version 2) |
//!
//! The first message must be Hello. The holder answers with the highest common
//! version, and only then does the connection replace the previous server.
//!
//! `seq` counts output bytes since the program started. Read sets the position;
//! the holder then sends everything from there, and new output as it arrives,
//! until the connection closes. If bytes at the position are gone it sends Gone
//! and continues from `first_seq`. A Data message already being sent may still
//! arrive after a new Read. `from_seq` beyond `next_seq` is an error.
//!
//! Exited follows the last Data byte (`end_seq`), after Read. It repeats on
//! every new Read until AckExit, after which the holder leaves.
//!
//! # Input
//!
//! A server may have at most [`INPUT_WINDOW`] bytes of Write not yet counted
//! by Taken. Within that, the holder never stops reading, so Signal, Resize,
//! Ping and Terminate get through even when the program reads nothing. A Write
//! that does not fit pauses the connection there until it does.
//!
//! A new server discards all input not yet given to the program, so a stuck
//! paste does not outlive a reconnect. When a server disconnects and none
//! replaces it, what the holder had accepted is still delivered; a Write it
//! was paused at is lost.
//!
//! # Password prompts
//!
//! The program is asking for a password while its terminal does not echo and is
//! either reading lines or echoing newlines (`ICANON` or `ECHONL`). The holder
//! looks once, 50 ms after the newest output; input makes it look again only
//! while the answer is yes, so input can end a prompt but not start one. Secret
//! is sent when the answer changes, and after Read while it is yes.
//!
//! WriteSecret looks again, and writes the bytes and a carriage return only if
//! the answer is yes, no input is queued and the terminal holds none the program
//! has yet to read. While the terminal reads lines (`ICANON`) and has a kill
//! character, that goes first, so that a line typed only in part is discarded
//! rather than joined to the secret. Otherwise nothing is added: bytes typed
//! earlier are either unread, which refuses the secret, or already the
//! program's. So at a line-mode prompt with the kill character disabled
//! (`VKILL` undef) a partly typed line does join the secret.
//!
//! After writing one the holder refuses the next until it has looked again on
//! its own, so that one prompt takes one secret. A program that has read its
//! line but keeps echo off beyond that look cannot be told from a new prompt,
//! and can be given another.
//!
//! WriteSecret is not counted by Taken, and is answered with SecretResult. The
//! secret is never queued: if the terminal does not take all of it at once the
//! rest is dropped and the answer is no, which in that case alone can leave
//! part of a line in the terminal.
//!
//! # Terminate
//!
//! Every process in the program's session (the program, its foreground and
//! background jobs) gets SIGHUP and SIGCONT. After 3 s the program itself, and
//! every process still in the session that does not ignore SIGHUP, gets
//! SIGKILL. So `nohup`ed processes survive, and processes that left the session
//! (`setsid`, daemons) are never signalled. Exited follows once the program has
//! ended and this is over.

use std::fmt;

/// The newest version this build speaks.
pub const VERSION: u16 = 2;
/// The oldest version this build speaks.
pub const MIN_VERSION: u16 = 1;
/// Largest Data or Write payload.
pub const MAX_CHUNK: usize = 64 * 1024;
/// Input a server may have sent and not yet seen taken.
pub const INPUT_WINDOW: usize = 256 * 1024;
/// Largest WriteSecret payload.
pub const MAX_SECRET: usize = 1024;
/// Largest `length` field.
pub const MAX_MESSAGE: usize = MAX_CHUNK + 9;

const MAGIC: &[u8; 4] = b"FOOH";

/// Terminal size.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct WinSize {
    pub cols: u16,
    pub rows: u16,
    pub width_px: u16,
    pub height_px: u16,
}

/// How the program ended.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Status {
    Code(i32),
    Signal(i32),
}

/// The holder's answer to Hello.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Hello {
    pub version: u16,
    /// Process ID of the program in the pane.
    pub pid: u32,
    pub first_seq: u64,
    pub next_seq: u64,
}

/// A message from the server.
#[derive(PartialEq, Eq)]
pub enum Request<'a> {
    Hello { min: u16, max: u16 },
    Read { from_seq: u64 },
    Write(&'a [u8]),
    Resize(WinSize),
    Signal(i32),
    AckExit,
    Ping,
    Terminate,
    WriteSecret(&'a [u8]),
}

/// By hand, so that a secret cannot reach a log.
impl fmt::Debug for Request<'_> {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Request::Hello { min, max } => write!(f, "Hello {{ min: {min}, max: {max} }}"),
            Request::Read { from_seq } => write!(f, "Read {{ from_seq: {from_seq} }}"),
            Request::Write(bytes) => f.debug_tuple("Write").field(bytes).finish(),
            Request::Resize(size) => f.debug_tuple("Resize").field(size).finish(),
            Request::Signal(signal) => f.debug_tuple("Signal").field(signal).finish(),
            Request::AckExit => f.write_str("AckExit"),
            Request::Ping => f.write_str("Ping"),
            Request::Terminate => f.write_str("Terminate"),
            Request::WriteSecret(_) => f.write_str("WriteSecret(..)"),
        }
    }
}

/// A message from the holder.
#[derive(Debug, PartialEq, Eq)]
pub enum Reply<'a> {
    Hello(Hello),
    Data { seq: u64, bytes: &'a [u8] },
    Gone { first_seq: u64 },
    Exited { status: Status, end_seq: u64 },
    Error(&'a str),
    Pong,
    Taken { bytes: u32 },
    Secret { asking: bool },
    SecretResult { written: bool },
}

fn header(out: &mut Vec<u8>, kind: u8, payload_len: usize) {
    out.extend_from_slice(&(payload_len as u32 + 1).to_le_bytes());
    out.push(kind);
}

fn message(out: &mut Vec<u8>, kind: u8, parts: &[&[u8]]) {
    header(out, kind, parts.iter().map(|p| p.len()).sum());
    for part in parts {
        out.extend_from_slice(part);
    }
}

pub fn encode_hello(out: &mut Vec<u8>, min: u16, max: u16) {
    message(out, 0x01, &[MAGIC, &min.to_le_bytes(), &max.to_le_bytes()]);
}

pub fn encode_read(out: &mut Vec<u8>, from_seq: u64) {
    message(out, 0x02, &[&from_seq.to_le_bytes()]);
}

/// `bytes` must not exceed [`MAX_CHUNK`].
pub fn encode_write(out: &mut Vec<u8>, bytes: &[u8]) {
    debug_assert!(bytes.len() <= MAX_CHUNK);
    message(out, 0x03, &[bytes]);
}

pub fn encode_resize(out: &mut Vec<u8>, s: WinSize) {
    let f = [s.cols, s.rows, s.width_px, s.height_px].map(u16::to_le_bytes);
    message(out, 0x04, &[f.as_flattened()]);
}

pub fn encode_signal(out: &mut Vec<u8>, signal: i32) {
    message(out, 0x05, &[&signal.to_le_bytes()]);
}

pub fn encode_ack_exit(out: &mut Vec<u8>) {
    message(out, 0x06, &[]);
}

pub fn encode_ping(out: &mut Vec<u8>) {
    message(out, 0x07, &[]);
}

pub fn encode_terminate(out: &mut Vec<u8>) {
    message(out, 0x08, &[]);
}

/// `value` must not exceed [`MAX_SECRET`].
pub fn encode_write_secret(out: &mut Vec<u8>, value: &[u8]) {
    debug_assert!(value.len() <= MAX_SECRET);
    message(out, 0x09, &[value]);
}

pub(crate) fn encode_secret(out: &mut Vec<u8>, asking: bool) {
    message(out, 0x88, &[&[asking.into()]]);
}

pub(crate) fn encode_secret_result(out: &mut Vec<u8>, written: bool) {
    message(out, 0x89, &[&[written.into()]]);
}

pub(crate) fn encode_taken(out: &mut Vec<u8>, bytes: u32) {
    message(out, 0x87, &[&bytes.to_le_bytes()]);
}

pub(crate) fn encode_holder_hello(out: &mut Vec<u8>, h: Hello) {
    message(
        out,
        0x81,
        &[
            &h.version.to_le_bytes(),
            &h.pid.to_le_bytes(),
            &h.first_seq.to_le_bytes(),
            &h.next_seq.to_le_bytes(),
        ],
    );
}

/// Only the header and `seq`; `len` bytes of output must follow.
pub(crate) fn encode_data_header(out: &mut Vec<u8>, seq: u64, len: usize) {
    header(out, 0x82, 8 + len);
    out.extend_from_slice(&seq.to_le_bytes());
}

pub(crate) fn encode_gone(out: &mut Vec<u8>, first_seq: u64) {
    message(out, 0x83, &[&first_seq.to_le_bytes()]);
}

pub(crate) fn encode_exited(out: &mut Vec<u8>, status: Status, end_seq: u64) {
    let (kind, value) = match status {
        Status::Code(v) => (0u8, v),
        Status::Signal(v) => (1, v),
    };
    message(
        out,
        0x84,
        &[&[kind], &value.to_le_bytes(), &end_seq.to_le_bytes()],
    );
}

pub(crate) fn encode_error(out: &mut Vec<u8>, text: &str) {
    message(out, 0x85, &[text.as_bytes()]);
}

pub(crate) fn encode_pong(out: &mut Vec<u8>) {
    message(out, 0x86, &[]);
}

/// Splits the first complete message off `buf`, returning its type and payload
/// with the number of bytes used. `Err` means the stream is broken.
#[allow(clippy::result_unit_err)]
pub fn split(buf: &[u8]) -> Result<Option<(&[u8], usize)>, ()> {
    let Some(len) = buf.first_chunk::<4>() else {
        return Ok(None);
    };
    let len = u32::from_le_bytes(*len) as usize;
    if len == 0 || len > MAX_MESSAGE {
        return Err(());
    }
    Ok(buf.get(4..4 + len).map(|body| (body, 4 + len)))
}

struct Fields<'a>(&'a [u8]);

impl<'a> Fields<'a> {
    fn take<const N: usize>(&mut self) -> Option<[u8; N]> {
        let (head, rest) = self.0.split_first_chunk::<N>()?;
        self.0 = rest;
        Some(*head)
    }
    fn bool(&mut self) -> Option<bool> {
        match self.take()? {
            [0] => Some(false),
            [1] => Some(true),
            _ => None,
        }
    }
    fn u16(&mut self) -> Option<u16> {
        self.take().map(u16::from_le_bytes)
    }
    fn u32(&mut self) -> Option<u32> {
        self.take().map(u32::from_le_bytes)
    }
    fn u64(&mut self) -> Option<u64> {
        self.take().map(u64::from_le_bytes)
    }
    fn i32(&mut self) -> Option<i32> {
        self.take().map(i32::from_le_bytes)
    }
    fn rest(&mut self) -> &'a [u8] {
        std::mem::take(&mut self.0)
    }
}

/// Decodes a message body (type and payload) sent by a server.
pub fn decode_request(body: &[u8]) -> Option<Request<'_>> {
    let (&kind, payload) = body.split_first()?;
    let mut f = Fields(payload);
    let request = match kind {
        0x01 => {
            if f.take::<4>()? != *MAGIC {
                return None;
            }
            Request::Hello {
                min: f.u16()?,
                max: f.u16()?,
            }
        }
        0x02 => Request::Read { from_seq: f.u64()? },
        0x03 => Request::Write(f.rest()),
        0x04 => Request::Resize(WinSize {
            cols: f.u16()?,
            rows: f.u16()?,
            width_px: f.u16()?,
            height_px: f.u16()?,
        }),
        0x05 => Request::Signal(f.i32()?),
        0x06 => Request::AckExit,
        0x07 => Request::Ping,
        0x08 => Request::Terminate,
        0x09 if payload.len() <= MAX_SECRET => Request::WriteSecret(f.rest()),
        _ => return None,
    };
    f.0.is_empty().then_some(request)
}

/// Decodes a message body (type and payload) sent by a holder.
pub fn decode_reply(body: &[u8]) -> Option<Reply<'_>> {
    let (&kind, payload) = body.split_first()?;
    let mut f = Fields(payload);
    let reply = match kind {
        0x81 => Reply::Hello(Hello {
            version: f.u16()?,
            pid: f.u32()?,
            first_seq: f.u64()?,
            next_seq: f.u64()?,
        }),
        0x82 => Reply::Data {
            seq: f.u64()?,
            bytes: f.rest(),
        },
        0x83 => Reply::Gone {
            first_seq: f.u64()?,
        },
        0x84 => {
            let [kind] = f.take()?;
            let value = f.i32()?;
            let status = match kind {
                0 => Status::Code(value),
                1 => Status::Signal(value),
                _ => return None,
            };
            Reply::Exited {
                status,
                end_seq: f.u64()?,
            }
        }
        0x85 => Reply::Error(std::str::from_utf8(f.rest()).ok()?),
        0x86 => Reply::Pong,
        0x87 => Reply::Taken { bytes: f.u32()? },
        0x88 => Reply::Secret { asking: f.bool()? },
        0x89 => Reply::SecretResult { written: f.bool()? },
        _ => return None,
    };
    f.0.is_empty().then_some(reply)
}

#[cfg(test)]
mod tests {
    use super::Request;

    #[test]
    fn debug_never_shows_a_secret() {
        let shown = format!("{:?}", Request::WriteSecret(b"hunter2"));
        assert_eq!(shown, "WriteSecret(..)");
    }
}
