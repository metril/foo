use bytes::{Buf, BufMut, Bytes, BytesMut};
use zstd::stream::raw::{DParameter, Operation};
use zstd::zstd_safe::{self, InBuffer, OutBuffer};

/// The oldest version this build speaks.
pub const MIN_VERSION: u32 = 1;
/// The newest version of the protocol this build speaks.
pub const VERSION: u32 = 3;
/// Largest value of a frame's length field.
pub const MAX_FRAME_LEN: usize = 1 << 20;
/// Largest payload after decompression.
pub const MAX_PAYLOAD_LEN: usize = 4 << 20;
/// Payloads longer than this are candidates for compression.
pub const COMPRESS_THRESHOLD: usize = 512;

const COMPRESSED: u8 = 0x80;
const ZSTD_LEVEL: i32 = 3;
const ZSTD_MAGIC: [u8; 4] = [0x28, 0xb5, 0x2f, 0xfd];
/// log2 of the largest zstd window a decoder accepts, which is 4 MiB.
const WINDOW_LOG_MAX: u32 = 22;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[repr(u8)]
pub enum Kind {
    Control = 1,
    Output = 2,
    Input = 3,
    Snapshot = 4,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Frame {
    pub kind: Kind,
    pub channel: u32,
    pub payload: Bytes,
}

impl Frame {
    pub fn control(message: &impl prost::Message) -> Self {
        Self {
            kind: Kind::Control,
            channel: 0,
            payload: message.encode_to_vec().into(),
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, thiserror::Error)]
pub enum ProtocolError {
    #[error("varint is overlong or does not fit 32 bits")]
    BadVarint,
    #[error("frame is longer than 1 MiB")]
    FrameTooLarge,
    #[error("frame is too short for its header")]
    BadHeader,
    #[error("payload is not one valid zstd frame")]
    BadZstd,
    #[error("payload is longer than 4 MiB")]
    PayloadTooLarge,
}

impl ProtocolError {
    /// Stable name used by the shared test vectors.
    pub fn code(self) -> &'static str {
        match self {
            Self::BadVarint => "bad_varint",
            Self::FrameTooLarge => "frame_too_large",
            Self::BadHeader => "bad_header",
            Self::BadZstd => "bad_zstd",
            Self::PayloadTooLarge => "payload_too_large",
        }
    }
}

/// Turns frames into wire bytes. Keep one per connection: it reuses the zstd
/// context and scratch space.
pub struct Encoder {
    zstd: Option<zstd::bulk::Compressor<'static>>,
    scratch: Vec<u8>,
}

impl Encoder {
    /// `compression` is `Hello.compression`.
    pub fn new(compression: bool) -> Self {
        Self {
            zstd: compression
                .then(|| zstd::bulk::Compressor::new(ZSTD_LEVEL).expect("zstd context allocation")),
            scratch: Vec::new(),
        }
    }

    /// For a frame whose payload is `chunks` end to end, written without
    /// copying: appends the header to `out` and returns `None`, and the caller
    /// sends the chunks after it. When compression pays, appends nothing but
    /// the header and returns the compressed payload to send instead.
    pub fn encode_header(
        &mut self,
        kind: Kind,
        channel: u32,
        chunks: &[Bytes],
        out: &mut BytesMut,
    ) -> Result<Option<Bytes>, ProtocolError> {
        let total: usize = chunks.iter().map(Bytes::len).sum();
        if total > MAX_PAYLOAD_LEN {
            return Err(ProtocolError::PayloadTooLarge);
        }
        let mut compressed = None;
        if let Some(zstd) = &mut self.zstd
            && total > COMPRESS_THRESHOLD
        {
            let joined;
            let body: &[u8] = match chunks {
                [one] => one,
                _ => {
                    joined = chunks.concat();
                    &joined
                }
            };
            let limit = total * 9 / 10;
            self.scratch.clear();
            self.scratch.reserve(limit);
            if let Ok(n) = zstd.compress_to_buffer(body, &mut self.scratch)
                && n <= limit
            {
                compressed = Some(Bytes::copy_from_slice(&self.scratch));
            }
        }
        let body = compressed.as_ref().map_or(total, Bytes::len);
        let len = 1 + varint_len(channel) + body;
        if len > MAX_FRAME_LEN {
            return Err(ProtocolError::FrameTooLarge);
        }
        put_varint(out, len as u32);
        let flag = if compressed.is_some() { COMPRESSED } else { 0 };
        out.put_u8(kind as u8 | flag);
        put_varint(out, channel);
        Ok(compressed)
    }

    /// Appends one frame to `out`, which is left untouched on error.
    pub fn encode(&mut self, frame: &Frame, out: &mut BytesMut) -> Result<(), ProtocolError> {
        let mut body = &frame.payload[..];
        let mut kind = frame.kind as u8;
        if body.len() > MAX_PAYLOAD_LEN {
            return Err(ProtocolError::PayloadTooLarge);
        }
        if let Some(zstd) = &mut self.zstd
            && body.len() > COMPRESS_THRESHOLD
        {
            // Compression has to save at least 10%.
            let limit = body.len() * 9 / 10;
            self.scratch.clear();
            self.scratch.reserve(limit);
            // Fails when the result does not fit, which also means "send raw".
            if let Ok(n) = zstd.compress_to_buffer(body, &mut self.scratch)
                && n <= limit
            {
                body = &self.scratch;
                kind |= COMPRESSED;
            }
        }
        let len = 1 + varint_len(frame.channel) + body.len();
        if len > MAX_FRAME_LEN {
            return Err(ProtocolError::FrameTooLarge);
        }
        out.reserve(varint_len(len as u32) + len);
        put_varint(out, len as u32);
        out.put_u8(kind);
        put_varint(out, frame.channel);
        out.put_slice(body);
        Ok(())
    }
}

/// Splits a byte stream into frames. An error is permanent: the connection has
/// to be closed.
///
/// Call [`Decoder::next`] until it returns `None` after each read. The buffer
/// then holds at most one incomplete frame.
#[derive(Default)]
pub struct Decoder {
    buf: BytesMut,
    zstd: Option<zstd::stream::raw::Decoder<'static>>,
    failed: Option<ProtocolError>,
}

impl Decoder {
    pub fn new() -> Self {
        Self::default()
    }

    /// Copies `data` in. [`Decoder::read_buf`] avoids the copy.
    pub fn push(&mut self, data: &[u8]) {
        if self.failed.is_none() {
            self.buf.extend_from_slice(data);
        }
    }

    /// The receive buffer, for reading from a socket straight into it. Only
    /// append to it.
    pub fn read_buf(&mut self) -> &mut BytesMut {
        &mut self.buf
    }

    /// The next complete frame, or `None` until more bytes arrive. Frames of
    /// unknown type are skipped. Uncompressed payloads are slices of the
    /// receive buffer.
    #[allow(clippy::should_implement_trait)]
    pub fn next(&mut self) -> Result<Option<Frame>, ProtocolError> {
        let result = match self.failed {
            Some(error) => Err(error),
            None => self.parse(),
        };
        if let Err(error) = result {
            self.failed = Some(error);
            self.buf = BytesMut::new();
        }
        result
    }

    fn parse(&mut self) -> Result<Option<Frame>, ProtocolError> {
        loop {
            let Some((len, prefix)) = get_varint(&self.buf)? else {
                return Ok(None);
            };
            let len = len as usize;
            if len > MAX_FRAME_LEN {
                return Err(ProtocolError::FrameTooLarge);
            }
            if len == 0 {
                return Err(ProtocolError::BadHeader);
            }
            if self.buf.len() - prefix < len {
                return Ok(None);
            }
            self.buf.advance(prefix);
            let mut body = self.buf.split_to(len);
            let byte = body.get_u8();
            let kind = match byte & !COMPRESSED {
                1 => Kind::Control,
                2 => Kind::Output,
                3 => Kind::Input,
                4 => Kind::Snapshot,
                _ => continue,
            };
            let (channel, n) = get_varint(&body)?.ok_or(ProtocolError::BadHeader)?;
            body.advance(n);
            let payload = if byte & COMPRESSED == 0 {
                body.freeze()
            } else {
                self.decompress(&body)?
            };
            return Ok(Some(Frame {
                kind,
                channel,
                payload,
            }));
        }
    }

    /// Decompresses exactly one zstd frame, stopping as soon as the output
    /// passes the limit.
    fn decompress(&mut self, src: &[u8]) -> Result<Bytes, ProtocolError> {
        use ProtocolError::{BadZstd, PayloadTooLarge};
        // Rules out skippable frames, which zstd would silently accept.
        if !src.starts_with(&ZSTD_MAGIC) {
            return Err(BadZstd);
        }
        let declared = zstd_safe::get_frame_content_size(src).map_err(|_| BadZstd)?;
        if declared.is_some_and(|n| n > MAX_PAYLOAD_LEN as u64) {
            return Err(PayloadTooLarge);
        }
        let zstd = match &mut self.zstd {
            Some(zstd) => {
                zstd.reinit().map_err(|_| BadZstd)?;
                zstd
            }
            none => {
                let mut zstd = zstd::stream::raw::Decoder::new().expect("zstd context allocation");
                zstd.set_parameter(DParameter::WindowLogMax(WINDOW_LOG_MAX))
                    .expect("valid zstd parameter");
                none.insert(zstd)
            }
        };
        // Sized from the bytes received, never from the declared size.
        let mut out = Vec::with_capacity((src.len() * 4).clamp(1024, MAX_PAYLOAD_LEN + 1));
        let mut input = InBuffer::around(src);
        loop {
            let filled = out.len();
            let hint = zstd
                .run(&mut input, &mut OutBuffer::around_pos(&mut out, filled))
                .map_err(|_| BadZstd)?;
            if out.len() > MAX_PAYLOAD_LEN {
                return Err(PayloadTooLarge);
            }
            if hint == 0 {
                break;
            }
            if out.len() == out.capacity() {
                out.reserve_exact(out.len().min(MAX_PAYLOAD_LEN + 1 - out.len()));
            } else if input.pos == src.len() {
                return Err(BadZstd);
            }
        }
        if input.pos != src.len() {
            return Err(BadZstd);
        }
        Ok(out.into())
    }
}

fn varint_len(value: u32) -> usize {
    (32 - (value | 1).leading_zeros()).div_ceil(7) as usize
}

fn put_varint(out: &mut BytesMut, mut value: u32) {
    while value >= 0x80 {
        out.put_u8(value as u8 | 0x80);
        value >>= 7;
    }
    out.put_u8(value as u8);
}

/// Reads a minimal LEB128 `u32`, returning it and its size, or `None` when the
/// bytes end inside it.
fn get_varint(buf: &[u8]) -> Result<Option<(u32, usize)>, ProtocolError> {
    let mut value = 0;
    for (i, &byte) in buf.iter().enumerate().take(5) {
        // The fifth byte has four bits left and cannot continue.
        if i == 4 && byte > 0x0f {
            return Err(ProtocolError::BadVarint);
        }
        value |= u32::from(byte & 0x7f) << (7 * i);
        if byte < 0x80 {
            if byte == 0 && i > 0 {
                return Err(ProtocolError::BadVarint);
            }
            return Ok(Some((value, i + 1)));
        }
    }
    Ok(None)
}
