//! One server connection: bounded input, and output framed straight from the
//! ring.

use std::io::{self, IoSlice, Read};
use std::mem::MaybeUninit;
use std::os::unix::net::UnixStream;

use rustix::net::{SendAncillaryBuffer, SendFlags, sendmsg};

use crate::proto::{self, Status};
use crate::ring::Ring;

/// Control replies a server may leave unread before it is dropped.
const REPLY_LIMIT: usize = 4096;

pub(crate) struct Conn {
    pub stream: UnixStream,
    pub incoming: Vec<u8>,
    /// Bytes going out now; `head[sent..]` remains.
    head: Vec<u8>,
    sent: usize,
    /// Ring bytes that follow `head`: next sequence number and how many.
    body: Option<(u64, usize)>,
    /// The rest of `body`, copied out because the ring was about to reuse it.
    tail: Vec<u8>,
    tail_sent: usize,
    /// Control replies waiting for the current message to finish.
    pub replies: Vec<u8>,
    /// Position of the next Data message; `None` before the first Read.
    pub cursor: Option<u64>,
    pub exit_sent: bool,
    /// Set when a Gone is framed; the holder then waits for this server again.
    pub gone: bool,
    /// Input bytes to report with Taken.
    pub taken: usize,
    /// The length of the Write at the front of `incoming`, if it did not fit.
    pub held: Option<usize>,
    /// The protocol version agreed with Hello.
    pub version: u16,
}

impl Conn {
    pub fn new(stream: UnixStream) -> Self {
        Conn {
            stream,
            incoming: Vec::new(),
            head: Vec::new(),
            sent: 0,
            body: None,
            tail: Vec::new(),
            tail_sent: 0,
            replies: Vec::new(),
            cursor: None,
            exit_sent: false,
            gone: false,
            taken: 0,
            held: None,
            version: 0,
        }
    }

    /// Appends what the socket has. `Ok(false)` means it closed.
    pub fn receive(&mut self, limit: usize) -> io::Result<bool> {
        let have = self.incoming.len();
        self.incoming.resize(have + limit, 0);
        let got = self.stream.read(&mut self.incoming[have..]);
        self.incoming.truncate(have + *got.as_ref().unwrap_or(&0));
        match got {
            Ok(n) => Ok(n > 0),
            Err(e) if e.kind() == io::ErrorKind::WouldBlock => Ok(true),
            Err(e) => Err(e),
        }
    }

    /// Queues Secret, which version 1 does not know.
    pub fn secret(&mut self, asking: bool) {
        if self.version >= 2 {
            proto::encode_secret(&mut self.replies, asking);
        }
    }

    /// The oldest byte that has not reached the socket.
    pub fn pin(&self) -> Option<u64> {
        self.body.map(|(seq, _)| seq).or(self.cursor)
    }

    /// Called before the ring overwrites everything below `new_first`.
    pub fn preserve(&mut self, ring: &Ring, new_first: u64) {
        if let Some((seq, len)) = self.body
            && seq < new_first
        {
            let (a, b) = ring.slices(seq, len);
            self.tail.clear();
            self.tail.extend_from_slice(a);
            self.tail.extend_from_slice(b);
            self.tail_sent = 0;
            self.body = None;
        }
    }

    pub fn wants_write(&self) -> bool {
        self.sent < self.head.len() || self.body.is_some() || self.tail_sent < self.tail.len()
    }

    /// Picks the next message once the previous one has gone.
    fn frame(&mut self, ring: &Ring, exit: Option<Status>) -> bool {
        self.head.clear();
        self.tail.clear();
        self.sent = 0;
        self.tail_sent = 0;
        if !self.replies.is_empty() {
            std::mem::swap(&mut self.head, &mut self.replies);
            return true;
        }
        if self.taken > 0 {
            proto::encode_taken(&mut self.head, self.taken as u32);
            self.taken = 0;
            return true;
        }
        let Some(cursor) = self.cursor else {
            return false;
        };
        if cursor < ring.first() {
            proto::encode_gone(&mut self.head, ring.first());
            self.cursor = Some(ring.first());
            self.gone = true;
        } else if cursor < ring.next() {
            let len = (ring.next() - cursor).min(proto::MAX_CHUNK as u64) as usize;
            proto::encode_data_header(&mut self.head, cursor, len);
            self.body = Some((cursor, len));
            self.cursor = Some(cursor + len as u64);
        } else if let Some(status) = exit
            && !self.exit_sent
        {
            proto::encode_exited(&mut self.head, status, ring.next());
            self.exit_sent = true;
        } else {
            return false;
        }
        true
    }

    /// Sends until the socket is full or there is nothing left. `exit` is set
    /// only once all output is in the ring. An error means drop the server.
    pub fn flush(&mut self, ring: &Ring, exit: Option<Status>) -> io::Result<()> {
        if self.replies.len() > REPLY_LIMIT {
            return Err(io::Error::other("server is not reading replies"));
        }
        while self.wants_write() || self.frame(ring, exit) {
            let head = &self.head[self.sent..];
            let (a, b) = match self.body {
                Some((seq, len)) => ring.slices(seq, len),
                None => (&self.tail[self.tail_sent..], [].as_slice()),
            };
            let parts = [IoSlice::new(head), IoSlice::new(a), IoSlice::new(b)];
            let mut space: [MaybeUninit<u8>; 0] = [];
            let mut ancillary = SendAncillaryBuffer::new(&mut space);
            let flags = SendFlags::NOSIGNAL | SendFlags::DONTWAIT;
            let mut n = match sendmsg(&self.stream, &parts, &mut ancillary, flags) {
                Ok(n) => n,
                Err(rustix::io::Errno::AGAIN) => return Ok(()),
                Err(rustix::io::Errno::INTR) => continue,
                Err(e) => return Err(e.into()),
            };
            let from_head = n.min(head.len());
            self.sent += from_head;
            n -= from_head;
            match &mut self.body {
                Some((seq, len)) => {
                    *seq += n as u64;
                    *len -= n;
                    if *len == 0 {
                        self.body = None;
                    }
                }
                None => self.tail_sent += n,
            }
        }
        Ok(())
    }
}
