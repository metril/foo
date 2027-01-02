//! A blocking client of the server's socket, for the commands.

use std::io::{self, Read, Write};
use std::os::unix::net::UnixStream;
use std::path::Path;
use std::time::Duration;

use bytes::BytesMut;
use foo_proto::{Decoder, Encoder, Frame, Kind, MIN_VERSION, VERSION, pb};
use pb::client_message::Body as Request;
use pb::server_message::Body as Reply;
use prost::Message;

pub struct Conn {
    stream: UnixStream,
    decoder: Decoder,
    encoder: Encoder,
    next_id: u32,
    /// The protocol version agreed on.
    pub version: u32,
    pub server_version: String,
    pub server_pid: i32,
}

fn invalid(what: &str) -> io::Error {
    io::Error::new(io::ErrorKind::InvalidData, what.to_owned())
}

/// Connect to the server's socket, which must be this user's.
pub fn socket(path: &Path) -> io::Result<(UnixStream, i32)> {
    let stream = UnixStream::connect(path)?;
    let peer = rustix::net::sockopt::socket_peercred(&stream)?;
    if peer.uid != rustix::process::getuid() {
        return Err(io::ErrorKind::PermissionDenied.into());
    }
    Ok((stream, peer.pid.as_raw_nonzero().get()))
}

impl Conn {
    pub fn connect(path: &Path) -> io::Result<Self> {
        let (stream, server_pid) = socket(path)?;
        stream.set_read_timeout(Some(Duration::from_secs(30)))?;
        let mut conn = Conn {
            stream,
            decoder: Decoder::new(),
            encoder: Encoder::new(false),
            next_id: 0,
            version: 0,
            server_version: String::new(),
            server_pid,
        };
        let hello = pb::Hello {
            min_version: MIN_VERSION,
            max_version: VERSION,
            client_id: "foo-cli".into(),
            compression: false,
            ghostty_commit: foo_server::GHOSTTY_COMMIT.into(),
        };
        match conn.request(Request::Hello(hello))? {
            Reply::HelloReply(reply) if (MIN_VERSION..=VERSION).contains(&reply.version) => {
                conn.version = reply.version;
                conn.server_version = reply.server_version;
                Ok(conn)
            }
            Reply::HelloReply(reply) => Err(invalid(&format!(
                "the server is version {} and speaks another protocol",
                reply.server_version
            ))),
            _ => Err(invalid("unexpected answer")),
        }
    }

    /// Send a request and wait for its reply, passing over events.
    pub fn request(&mut self, body: Request) -> io::Result<Reply> {
        self.next_id += 1;
        let message = pb::ClientMessage {
            id: self.next_id,
            body: Some(body),
        };
        let mut out = BytesMut::new();
        self.encoder
            .encode(&Frame::control(&message), &mut out)
            .map_err(io::Error::other)?;
        self.stream.write_all(&out)?;
        let mut buf = [0; 16 * 1024];
        loop {
            while let Some(frame) = self.decoder.next().map_err(io::Error::other)? {
                if frame.kind != Kind::Control {
                    continue;
                }
                let message = pb::ServerMessage::decode(frame.payload)?;
                if message.id != self.next_id {
                    continue;
                }
                return match message.body {
                    Some(Reply::Error(e)) => Err(io::Error::other(e.message)),
                    Some(body) => Ok(body),
                    None => Err(invalid("empty reply")),
                };
            }
            match self.stream.read(&mut buf)? {
                0 => return Err(io::ErrorKind::UnexpectedEof.into()),
                n => self.decoder.push(&buf[..n]),
            }
        }
    }

    pub fn list(&mut self) -> io::Result<pb::ListReply> {
        match self.request(Request::List(pb::List {}))? {
            Reply::ListReply(reply) => Ok(reply),
            _ => Err(invalid("unexpected answer")),
        }
    }
}
