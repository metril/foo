//! `proto/vectors/frames.json` is read by every implementation of the protocol.
//! It is generated here; run with `FOO_UPDATE_VECTORS=1` to rewrite it.

use bytes::{Bytes, BytesMut};
use foo_proto::*;
use prost::Message;
use prost_reflect::{DescriptorPool, DynamicMessage};
use serde_json::{Value, json};

const PATH: &str = concat!(
    env!("CARGO_MANIFEST_DIR"),
    "/../../../proto/vectors/frames.json"
);

const DESCRIPTION: &str = "Feed `hex` to a new decoder. It must yield `frames` in order, \
then fail with `error` if present, and otherwise wait for more bytes. Payloads are \
decompressed. `message` is the CONTROL payload in proto3 JSON. When `canonical` is true, \
encoding `frames` without compression must give exactly `hex`.";

fn kind_name(kind: Kind) -> &'static str {
    match kind {
        Kind::Control => "control",
        Kind::Output => "output",
        Kind::Input => "input",
        Kind::Snapshot => "snapshot",
    }
}

fn message_json(pool: &DescriptorPool, name: &str, payload: &[u8]) -> Value {
    let descriptor = pool.get_message_by_name(name).unwrap();
    serde_json::to_value(DynamicMessage::decode(descriptor, payload).unwrap()).unwrap()
}

fn encode(compression: bool, frames: &[Frame]) -> Vec<u8> {
    let mut encoder = Encoder::new(compression);
    let mut out = BytesMut::new();
    for frame in frames {
        encoder.encode(frame, &mut out).unwrap();
    }
    out.to_vec()
}

struct Cases {
    pool: DescriptorPool,
    list: Vec<Value>,
}

impl Cases {
    fn frames(&self, frames: &[Frame], message: Option<&str>) -> Vec<Value> {
        frames
            .iter()
            .map(|f| {
                let mut value = json!({
                    "kind": kind_name(f.kind),
                    "channel": f.channel,
                    "payload": hex::encode(&f.payload),
                });
                if let Some(name) = message {
                    value["message"] =
                        json!({"type": name, "json": message_json(&self.pool, name, &f.payload)});
                }
                value
            })
            .collect()
    }

    fn add(&mut self, name: &str, wire: &[u8], frames: Vec<Value>, error: Option<ProtocolError>) {
        let mut case = json!({"name": name, "hex": hex::encode(wire), "frames": frames});
        if let Some(error) = error {
            case["error"] = error.code().into();
        }
        self.list.push(case);
    }

    fn valid(&mut self, name: &str, compression: bool, frames: &[Frame]) {
        let wire = encode(compression, frames);
        let decoded = self.frames(frames, None);
        self.add(name, &wire, decoded, None);
        if wire == encode(false, frames) {
            self.list.last_mut().unwrap()["canonical"] = true.into();
        }
    }

    fn control(&mut self, name: &str, message: &str, value: impl Message) {
        let frames = [Frame::control(&value)];
        let decoded = self.frames(&frames, Some(message));
        self.add(name, &encode(false, &frames), decoded, None);
        self.list.last_mut().unwrap()["canonical"] = true.into();
    }

    fn invalid(&mut self, name: &str, wire: &[u8], error: ProtocolError) {
        self.add(name, wire, Vec::new(), Some(error));
    }
}

fn frame(kind: Kind, channel: u32, payload: impl Into<Bytes>) -> Frame {
    Frame {
        kind,
        channel,
        payload: payload.into(),
    }
}

/// A frame around a payload marked as compressed.
fn compressed(payload: &[u8]) -> Vec<u8> {
    let mut wire = encode(false, &[frame(Kind::Output, 1, payload.to_vec())]);
    let type_at = wire.iter().position(|b| b & 0x80 == 0).unwrap() + 1;
    wire[type_at] |= 0x80;
    wire
}

fn client(id: u32, body: pb::client_message::Body) -> pb::ClientMessage {
    pb::ClientMessage {
        id,
        body: Some(body),
    }
}

fn server(id: u32, body: pb::server_message::Body) -> pb::ServerMessage {
    pb::ServerMessage {
        id,
        body: Some(body),
    }
}

fn controls(cases: &mut Cases) {
    use pb::client_message::Body as C;
    use pb::server_message::Body as S;
    const CLIENT: &str = "foo.v1.ClientMessage";
    const SERVER: &str = "foo.v1.ServerMessage";

    cases.control(
        "control hello",
        CLIENT,
        client(
            1,
            C::Hello(pb::Hello {
                min_version: 1,
                max_version: 1,
                client_id: "test-client".into(),
                compression: true,
                ghostty_commit: "0123abcd".into(),
            }),
        ),
    );
    cases.control(
        "control hello reply",
        SERVER,
        server(
            1,
            S::HelloReply(pb::HelloReply {
                version: 1,
                server_version: "0.1.0".into(),
                ghostty_commit: "0123abcd".into(),
                instance: String::new(),
                home: String::new(),
            }),
        ),
    );
    cases.control(
        "control attach with position zero",
        CLIENT,
        client(
            2,
            C::Attach(pb::Attach {
                pane: 3,
                cols: 80,
                rows: 24,
                width_px: 1280,
                height_px: 768,
                have_seq: Some(0),
                read_only: false,
                history_lines: 10_000,
            }),
        ),
    );
    cases.control(
        "control attached",
        SERVER,
        server(
            2,
            S::Attached(pb::Attached {
                pane: 3,
                end_seq: None,
                start_seq: 1 << 40,
                mode: pb::attached::Mode::Replay.into(),
                cols: 80,
                rows: 24,
            }),
        ),
    );
    version_3(cases);
    cases.control(
        "control create",
        CLIENT,
        client(
            3,
            C::Create(pb::Create {
                name: "build".into(),
                cwd: "/srv".into(),
                argv: vec!["make".into(), "-j3".into()],
                cols: 80,
                rows: 24,
                target: None,
            }),
        ),
    );
    cases.control(
        "control ack",
        CLIENT,
        client(
            0,
            C::Ack(pb::Ack {
                pane: 3,
                seq: 262_144,
            }),
        ),
    );
    cases.control(
        "control event exited",
        SERVER,
        server(
            0,
            S::Event(pb::Event {
                pane: 3,
                kind: Some(pb::event::Kind::Exited(-1)),
            }),
        ),
    );
    cases.control(
        "control event resized",
        SERVER,
        server(
            0,
            S::Event(pb::Event {
                pane: 3,
                kind: Some(pb::event::Kind::Resized(pb::Size {
                    cols: 120,
                    rows: 40,
                })),
            }),
        ),
    );
    cases.control(
        "control send secret",
        CLIENT,
        client(
            6,
            C::SendSecret(pb::SendSecret {
                pane: 3,
                value: b"not a real password".to_vec(),
            }),
        ),
    );
    cases.control(
        "control event asks secret",
        SERVER,
        server(
            0,
            S::Event(pb::Event {
                pane: 3,
                kind: Some(pb::event::Kind::AsksSecret(true)),
            }),
        ),
    );
    cases.control(
        "control list reply",
        SERVER,
        server(
            7,
            S::ListReply(pb::ListReply {
                panes: vec![pb::PaneInfo {
                    pane: 3,
                    session: 3,
                    tab: 3,
                    name: "build".into(),
                    cols: 80,
                    rows: 24,
                    asks_secret: true,
                    can_check_secret: true,
                    ..Default::default()
                }],
                sessions: Vec::new(),
                now_ms: 0,
            }),
        ),
    );
    cases.control("control done", SERVER, server(5, S::Done(pb::Done {})));
    cases.control(
        "control error",
        SERVER,
        server(
            4,
            S::Error(pb::Error {
                code: "no_such_pane".into(),
                message: "pane 9 does not exist".into(),
            }),
        ),
    );
}

/// What version 3 adds: sessions, tabs and splits.
fn version_3(cases: &mut Cases) {
    use pb::client_message::Body as C;
    use pb::event::Kind as E;
    use pb::server_message::Body as S;
    use pb::target::To;
    const CLIENT: &str = "foo.v1.ClientMessage";
    const SERVER: &str = "foo.v1.ServerMessage";

    let target = |to| Some(pb::Target { to: Some(to) });
    let pane = |pane, weight| pb::Node {
        kind: Some(pb::node::Kind::Pane(pane)),
        weight,
    };
    let split = pb::Split {
        split: 9,
        down: true,
        children: vec![pane(3, 2500), pane(8, 7500)],
    };
    let session = pb::Session {
        session: 3,
        name: "web".into(),
        tabs: vec![
            pb::Tab {
                tab: 3,
                name: "logs".into(),
                root: Some(pb::Node {
                    kind: Some(pb::node::Kind::Split(split)),
                    weight: 10_000,
                }),
            },
            pb::Tab {
                tab: 10,
                name: String::new(),
                root: Some(pane(10, 10_000)),
            },
        ],
    };
    let event = |kind| {
        server(
            0,
            S::Event(pb::Event {
                pane: 0,
                kind: Some(kind),
            }),
        )
    };

    let create = |to| {
        C::Create(pb::Create {
            cols: 80,
            rows: 24,
            target: target(to),
            ..Default::default()
        })
    };
    cases.control(
        "control create beside a pane",
        CLIENT,
        client(
            8,
            create(To::Beside(pb::Beside {
                pane: 3,
                down: true,
                before: true,
            })),
        ),
    );
    cases.control(
        "control create in a session",
        CLIENT,
        client(9, create(To::Session(3))),
    );
    cases.control(
        "control place pane in a new session",
        CLIENT,
        client(
            10,
            C::Place(pb::Place {
                what: Some(pb::place::What::Pane(8)),
                target: target(To::NewSession(true)),
            }),
        ),
    );
    cases.control(
        "control place tab",
        CLIENT,
        client(
            11,
            C::Place(pb::Place {
                what: Some(pb::place::What::Tab(10)),
                target: target(To::TabAt(pb::TabAt {
                    session: 3,
                    index: 0,
                })),
            }),
        ),
    );
    cases.control(
        "control set weights",
        CLIENT,
        client(
            12,
            C::SetWeights(pb::SetWeights {
                split: 9,
                weights: vec![4000, 6000],
            }),
        ),
    );
    cases.control(
        "control rename",
        CLIENT,
        client(
            13,
            C::Rename(pb::Rename {
                what: Some(pb::rename::What::Tab(10)),
                name: "tests".into(),
            }),
        ),
    );
    cases.control(
        "control move session",
        CLIENT,
        client(
            14,
            C::MoveSession(pb::MoveSession {
                session: 3,
                index: 2,
            }),
        ),
    );
    cases.control(
        "control close",
        CLIENT,
        client(15, C::Close(pb::Close { pane: 8 })),
    );
    cases.control(
        "control close reply",
        SERVER,
        server(
            15,
            S::CloseReply(pb::CloseReply {
                result: pb::close_reply::Result::Kept.into(),
                session: 11,
            }),
        ),
    );
    cases.control(
        "control hello reply with an instance",
        SERVER,
        server(
            1,
            S::HelloReply(pb::HelloReply {
                version: 3,
                server_version: "0.1.0".into(),
                ghostty_commit: "0123abcd".into(),
                instance: "00112233445566778899aabbccddeeff".into(),
                home: String::new(),
            }),
        ),
    );
    cases.control(
        "control list reply with sessions",
        SERVER,
        server(
            15,
            S::ListReply(pb::ListReply {
                panes: Vec::new(),
                sessions: vec![session.clone()],
                now_ms: 1_798_761_600_000,
            }),
        ),
    );
    cases.control("control event session", SERVER, event(E::Session(session)));
    cases.control(
        "control event session closed",
        SERVER,
        event(E::SessionClosed(3)),
    );
    cases.control(
        "control event session order",
        SERVER,
        event(E::Order(pb::SessionOrder {
            sessions: vec![8, 3],
        })),
    );
    let status = pb::PaneStatus {
        program: "claude".into(),
        full_screen: true,
        title_by_program: true,
        command: Some(pb::Command {
            started_ms: 1_798_761_600_000,
            ended_ms: Some(1_798_761_601_000),
            exit: Some(1),
            number: 2,
        }),
        attention: Some(pb::Attention {
            kind: pb::attention::Kind::Notification.into(),
            text: "build: done".into(),
            at_ms: 1_798_761_601_000,
        }),
        agent: Some(pb::Agent {
            state: pb::agent::State::Waiting.into(),
            text: "allow this?".into(),
            at_ms: 1_798_761_601_000,
        }),
        agent_name: "review".into(),
    };
    cases.control("control event status", SERVER, event(E::Status(status)));
    cases.control(
        "control report agent",
        CLIENT,
        client(
            16,
            C::Report(pb::Report {
                pane: 8,
                what: Some(pb::report::What::Agent(pb::Agent {
                    state: pb::agent::State::Working.into(),
                    text: "reading".into(),
                    at_ms: 0,
                })),
            }),
        ),
    );
    cases.control(
        "control report name",
        CLIENT,
        client(
            17,
            C::Report(pb::Report {
                pane: 8,
                what: Some(pb::report::What::Name("review".into())),
            }),
        ),
    );
}

fn build() -> Value {
    use ProtocolError::*;
    let descriptors = protox::compile(
        ["foo.proto"],
        [concat!(env!("CARGO_MANIFEST_DIR"), "/../../../proto")],
    )
    .unwrap();
    let mut cases = Cases {
        pool: DescriptorPool::from_file_descriptor_set(descriptors).unwrap(),
        list: Vec::new(),
    };

    cases.valid("input keystroke", true, &[frame(Kind::Input, 1, "k")]);
    cases.valid(
        "output with escape sequences",
        true,
        &[frame(Kind::Output, 1, "\x1b[31mred\x1b[0m\r\n")],
    );
    cases.valid(
        "two byte channel and length",
        true,
        &[frame(Kind::Output, 300, vec![b'x'; 200])],
    );
    cases.valid("largest channel", true, &[frame(Kind::Input, u32::MAX, "")]);
    cases.valid(
        "snapshot and its end",
        true,
        &[
            frame(Kind::Snapshot, 2, "not a real snapshot"),
            frame(Kind::Snapshot, 2, ""),
        ],
    );
    cases.valid(
        "compressed output",
        true,
        &[frame(Kind::Output, 1, "line\r\n".repeat(100))],
    );
    controls(&mut cases);

    let key = encode(false, &[frame(Kind::Input, 1, "k")]);
    let mut wire = vec![3, 0x05, 9, 0xaa, 2, 0x85, 0xff];
    wire.extend(&key);
    let decoded = cases.frames(&[frame(Kind::Input, 1, "k")], None);
    cases.add("unknown types are skipped", &wire, decoded.clone(), None);
    cases.add("incomplete frame", &key[..key.len() - 1], Vec::new(), None);
    let mut wire = key.clone();
    wire.push(0);
    cases.add("error after a good frame", &wire, decoded, Some(BadHeader));

    cases.invalid("zero length", &[0x00], BadHeader);
    cases.invalid("no room for a channel", &[0x01, 0x02], BadHeader);
    cases.invalid("channel cut by the length", &[0x02, 0x02, 0x80], BadHeader);
    cases.invalid("overlong length", &[0x82, 0x00], BadVarint);
    cases.invalid("overlong channel", &[0x03, 0x02, 0x80, 0x00], BadVarint);
    cases.invalid(
        "length over 32 bits",
        &[0x80, 0x80, 0x80, 0x80, 0x10],
        BadVarint,
    );
    cases.invalid("length over 1 MiB", &[0x81, 0x80, 0x40], FrameTooLarge);

    let abc = zstd::bulk::compress(b"abc", 3).unwrap();
    cases.invalid("not zstd", &compressed(b"not zstd"), BadZstd);
    cases.invalid(
        "truncated zstd",
        &compressed(&abc[..abc.len() - 1]),
        BadZstd,
    );
    cases.invalid(
        "two zstd frames",
        &compressed(&[&abc[..], &abc[..]].concat()),
        BadZstd,
    );
    cases.invalid(
        "skippable zstd frame",
        &compressed(&[0x50, 0x2a, 0x4d, 0x18, 0, 0, 0, 0]),
        BadZstd,
    );
    let zeros = vec![0; MAX_PAYLOAD_LEN + 1];
    cases.invalid(
        "zstd bomb declaring its size",
        &compressed(&zstd::bulk::compress(&zeros, 3).unwrap()),
        PayloadTooLarge,
    );
    cases.invalid(
        "zstd bomb without a size",
        &compressed(&zstd::stream::encode_all(&zeros[..], 3).unwrap()),
        PayloadTooLarge,
    );

    json!({"description": DESCRIPTION, "cases": cases.list})
}

#[test]
fn vectors_are_current() {
    let built = build();
    if std::env::var_os("FOO_UPDATE_VECTORS").is_some() {
        let text = serde_json::to_string_pretty(&built).unwrap() + "\n";
        std::fs::write(PATH, text).unwrap();
    }
    let stored: Value = serde_json::from_str(&std::fs::read_to_string(PATH).unwrap()).unwrap();
    assert_eq!(stored, built, "rerun with FOO_UPDATE_VECTORS=1");
}

/// Runs the file the way another implementation does, split at every byte.
#[test]
fn vectors_decode() {
    let file: Value = serde_json::from_str(&std::fs::read_to_string(PATH).unwrap()).unwrap();
    for case in file["cases"].as_array().unwrap() {
        let name = case["name"].as_str().unwrap();
        let wire = hex::decode(case["hex"].as_str().unwrap()).unwrap();
        for split in 0..=wire.len() {
            let mut decoder = Decoder::new();
            let mut got = Vec::new();
            let mut error = None;
            for part in [&wire[..split], &wire[split..]] {
                decoder.push(part);
                loop {
                    match decoder.next() {
                        Ok(Some(f)) => got.push(json!({
                            "kind": kind_name(f.kind),
                            "channel": f.channel,
                            "payload": hex::encode(&f.payload),
                        })),
                        Ok(None) => break,
                        Err(e) => {
                            error = Some(e.code());
                            break;
                        }
                    }
                }
            }
            let mut want = case["frames"].as_array().unwrap().clone();
            for frame in &mut want {
                frame.as_object_mut().unwrap().remove("message");
            }
            assert_eq!(got, want, "{name}, split at {split}");
            assert_eq!(error, case["error"].as_str(), "{name}, split at {split}");
        }
    }
}
