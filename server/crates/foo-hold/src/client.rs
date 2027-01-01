//! The server's blocking connection to one holder. An asynchronous server can
//! instead use [`crate::proto`] on its own stream.

use std::io::{self, Read, Write};
use std::os::fd::{AsFd, BorrowedFd};
use std::os::unix::net::UnixStream;
use std::path::Path;
use std::time::Duration;

use crate::proto::{self, Hello, Reply, Status, WinSize};

/// Something the holder reported.
#[derive(Debug, PartialEq, Eq)]
pub enum Event<'a> {
    Data {
        seq: u64,
        bytes: &'a [u8],
    },
    Gone {
        first_seq: u64,
    },
    Exited {
        status: Status,
        end_seq: u64,
    },
    Pong,
    /// That much input has left the holder's queue; see [`Client::writable`].
    Taken {
        bytes: u32,
    },
    /// The program started or stopped asking for a password.
    Secret {
        asking: bool,
    },
    /// Whether the last [`Client::write_secret`] reached the program.
    SecretResult {
        written: bool,
    },
}

pub struct Client {
    stream: UnixStream,
    hello: Hello,
    incoming: Vec<u8>,
    outgoing: Vec<u8>,
    /// Input sent and not yet taken.
    queued: usize,
}

fn invalid(what: impl Into<String>) -> io::Error {
    io::Error::new(io::ErrorKind::InvalidData, what.into())
}

/// Reads one message body into `into`.
fn receive(stream: &mut UnixStream, into: &mut Vec<u8>) -> io::Result<()> {
    let mut len = [0; 4];
    stream.read_exact(&mut len)?;
    let len = u32::from_le_bytes(len) as usize;
    if len == 0 || len > proto::MAX_MESSAGE {
        return Err(invalid("bad message length"));
    }
    into.resize(len, 0);
    stream.read_exact(into)
}

impl Client {
    /// Connects and becomes the holder's server, replacing any earlier one.
    pub fn connect(socket: &Path) -> io::Result<Self> {
        let mut stream = UnixStream::connect(socket)?;
        let peer = rustix::net::sockopt::socket_peercred(&stream)?;
        if peer.uid != rustix::process::getuid() {
            return Err(io::Error::from(io::ErrorKind::PermissionDenied));
        }
        stream.set_read_timeout(Some(Duration::from_secs(5)))?;
        let mut outgoing = Vec::new();
        proto::encode_hello(&mut outgoing, proto::MIN_VERSION, proto::VERSION);
        stream.write_all(&outgoing)?;
        let mut incoming = Vec::new();
        receive(&mut stream, &mut incoming)?;
        let hello = match proto::decode_reply(&incoming) {
            Some(Reply::Hello(h)) => h,
            Some(Reply::Error(e)) => return Err(invalid(e)),
            _ => return Err(invalid("expected Hello")),
        };
        stream.set_read_timeout(None)?;
        Ok(Client {
            stream,
            hello,
            incoming,
            outgoing,
            queued: 0,
        })
    }

    /// What the holder said when this connection was made.
    pub fn hello(&self) -> Hello {
        self.hello
    }

    /// Limits each blocking read and write. After a timeout the connection
    /// must be dropped, since a message may be half transferred.
    pub fn set_timeout(&self, timeout: Option<Duration>) -> io::Result<()> {
        self.stream.set_read_timeout(timeout)?;
        self.stream.set_write_timeout(timeout)
    }

    fn send(&mut self, encode: impl FnOnce(&mut Vec<u8>)) -> io::Result<()> {
        self.outgoing.clear();
        encode(&mut self.outgoing);
        self.stream.write_all(&self.outgoing)
    }

    pub fn read_from(&mut self, from_seq: u64) -> io::Result<()> {
        self.send(|b| proto::encode_read(b, from_seq))
    }

    /// How much input [`Client::write`] will accept now.
    pub fn writable(&self) -> usize {
        proto::INPUT_WINDOW.saturating_sub(self.queued)
    }

    /// Sends as much input as the window allows and returns how much that was,
    /// so that control messages never queue behind input. Send the rest after
    /// [`Event::Taken`].
    pub fn write(&mut self, bytes: &[u8]) -> io::Result<usize> {
        let n = bytes.len().min(self.writable());
        for chunk in bytes[..n].chunks(proto::MAX_CHUNK) {
            self.send(|b| proto::encode_write(b, chunk))?;
            self.queued += chunk.len();
        }
        Ok(n)
    }

    /// Answers a password prompt with `value` and Return. The holder writes
    /// nothing unless it is still asked; see [`Event::SecretResult`]. Fails
    /// with `Unsupported` on a version 1 holder.
    pub fn write_secret(&mut self, value: &[u8]) -> io::Result<()> {
        if self.hello.version < 2 {
            return Err(io::ErrorKind::Unsupported.into());
        }
        if value.len() > proto::MAX_SECRET {
            return Err(io::ErrorKind::InvalidInput.into());
        }
        self.send(|b| proto::encode_write_secret(b, value))
    }

    pub fn resize(&mut self, size: WinSize) -> io::Result<()> {
        self.send(|b| proto::encode_resize(b, size))
    }

    pub fn signal(&mut self, signal: i32) -> io::Result<()> {
        self.send(|b| proto::encode_signal(b, signal))
    }

    /// Ends the pane, as closing a terminal would.
    pub fn terminate(&mut self) -> io::Result<()> {
        self.send(proto::encode_terminate)
    }

    pub fn ack_exit(&mut self) -> io::Result<()> {
        self.send(proto::encode_ack_exit)
    }

    pub fn ping(&mut self) -> io::Result<()> {
        self.send(proto::encode_ping)
    }

    /// Blocks for the next message.
    pub fn next_event(&mut self) -> io::Result<Event<'_>> {
        receive(&mut self.stream, &mut self.incoming)?;
        Ok(match proto::decode_reply(&self.incoming) {
            Some(Reply::Data { seq, bytes }) => Event::Data { seq, bytes },
            Some(Reply::Gone { first_seq }) => Event::Gone { first_seq },
            Some(Reply::Exited { status, end_seq }) => Event::Exited { status, end_seq },
            Some(Reply::Pong) => Event::Pong,
            Some(Reply::Taken { bytes }) => {
                self.queued = self.queued.saturating_sub(bytes as usize);
                Event::Taken { bytes }
            }
            Some(Reply::Secret { asking }) => Event::Secret { asking },
            Some(Reply::SecretResult { written }) => Event::SecretResult { written },
            Some(Reply::Error(e)) => return Err(invalid(e)),
            _ => return Err(invalid("unexpected message")),
        })
    }
}

impl AsFd for Client {
    fn as_fd(&self) -> BorrowedFd<'_> {
        self.stream.as_fd()
    }
}
