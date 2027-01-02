use foo_proto::{Frame, Kind, pb};
use prost::Message;

#[test]
fn control_frames_carry_messages() {
    let sent = pb::ClientMessage {
        id: 7,
        body: Some(pb::client_message::Body::Attach(pb::Attach {
            pane: 3,
            have_seq: Some(0),
            ..Default::default()
        })),
    };
    let frame = Frame::control(&sent);
    assert_eq!((frame.kind, frame.channel), (Kind::Control, 0));
    assert_eq!(pb::ClientMessage::decode(frame.payload).unwrap(), sent);
}

#[test]
fn unknown_fields_are_ignored() {
    let known = pb::ServerMessage {
        id: 1,
        body: Some(pb::server_message::Body::Error(pb::Error {
            code: "nope".into(),
            message: "no".into(),
        })),
    };
    let mut wire = known.encode_to_vec();
    // Field 1000 as a varint, then field 1001 as bytes.
    wire.extend([0xc0, 0x3e, 0x05, 0xca, 0x3e, 0x02, 0x68, 0x69]);
    assert_eq!(pb::ServerMessage::decode(&wire[..]).unwrap(), known);
}

#[test]
fn debug_never_shows_a_secret() {
    let message = pb::ClientMessage {
        id: 1,
        body: Some(pb::client_message::Body::SendSecret(pb::SendSecret {
            pane: 7,
            value: b"hunter2".to_vec(),
        })),
    };
    let shown = format!("{message:?} {message:#?}");
    assert!(shown.contains("pane: 7"), "{shown}");
    assert!(
        !shown.contains("hunter2") && !shown.contains("104, 117"),
        "{shown}"
    );
}
