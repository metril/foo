use bytes::{BufMut, Bytes, BytesMut};
use foo_proto::*;
use proptest::prelude::*;
use proptest::test_runner::RngSeed;

fn frame(kind: Kind, channel: u32, payload: impl Into<Bytes>) -> Frame {
    Frame {
        kind,
        channel,
        payload: payload.into(),
    }
}

fn encode(compression: bool, frame: &Frame) -> Result<BytesMut, ProtocolError> {
    let mut out = BytesMut::new();
    Encoder::new(compression).encode(frame, &mut out)?;
    Ok(out)
}

fn drain(decoder: &mut Decoder) -> Result<Vec<Frame>, ProtocolError> {
    std::iter::from_fn(|| decoder.next().transpose()).collect()
}

fn decode(wire: &[u8]) -> Result<Vec<Frame>, ProtocolError> {
    let mut decoder = Decoder::new();
    decoder.push(wire);
    drain(&mut decoder)
}

fn varint(out: &mut BytesMut, mut value: u64) {
    while value >= 0x80 {
        out.put_u8(value as u8 | 0x80);
        value >>= 7;
    }
    out.put_u8(value as u8);
}

/// Builds a frame by hand, so tests can send what the encoder never would.
fn raw(kind: u8, channel: u32, payload: &[u8]) -> Vec<u8> {
    let mut body = BytesMut::new();
    body.put_u8(kind);
    varint(&mut body, channel.into());
    body.put_slice(payload);
    let mut out = BytesMut::new();
    varint(&mut out, body.len() as u64);
    out.put_slice(&body);
    out.to_vec()
}

/// Bytes zstd cannot shrink.
fn noise(len: usize) -> Vec<u8> {
    let mut x = 0x9e37_79b9_7f4a_7c15_u64;
    (0..len)
        .map(|_| {
            x ^= x << 13;
            x ^= x >> 7;
            x ^= x << 17;
            (x >> 32) as u8
        })
        .collect()
}

#[test]
fn layout_is_length_type_channel_payload() {
    let wire = encode(true, &frame(Kind::Input, 300, "a")).unwrap();
    assert_eq!(&wire[..], [4, 3, 0xac, 2, b'a']);
}

#[test]
fn round_trips_every_kind() {
    for kind in [Kind::Control, Kind::Output, Kind::Input, Kind::Snapshot] {
        for channel in [0, 1, 127, 128, u32::MAX] {
            for len in [0, 1, 512, 513, 70_000] {
                for payload in [vec![b'x'; len], noise(len)] {
                    let sent = frame(kind, channel, payload);
                    let wire = encode(true, &sent).unwrap();
                    assert_eq!(decode(&wire).unwrap(), [sent]);
                }
            }
        }
    }
}

#[test]
fn compresses_only_when_it_pays() {
    let compressed = |on: bool, payload: Vec<u8>| {
        let wire = encode(on, &frame(Kind::Output, 1, payload)).unwrap();
        // The type byte follows the length varint.
        let type_at = wire.iter().position(|b| b & 0x80 == 0).unwrap() + 1;
        wire[type_at] & 0x80 != 0
    };
    assert!(compressed(true, vec![0; 513]));
    assert!(!compressed(true, vec![0; 512]));
    assert!(!compressed(false, vec![0; 4096]));
    assert!(!compressed(true, noise(4096)));
    // About 5% saved, which is under the 10% needed.
    let mut slightly = noise(4096);
    slightly[..220].fill(0);
    assert!(!compressed(true, slightly));
}

#[test]
fn frames_split_at_every_byte() {
    let sent = [
        frame(Kind::Input, 200, "hello"),
        frame(Kind::Output, 1, vec![7; 2000]),
        frame(Kind::Snapshot, 1, Bytes::new()),
    ];
    let mut encoder = Encoder::new(true);
    let mut wire = BytesMut::new();
    for f in &sent {
        encoder.encode(f, &mut wire).unwrap();
    }
    for split in 0..=wire.len() {
        let mut decoder = Decoder::new();
        decoder.push(&wire[..split]);
        let mut got = drain(&mut decoder).unwrap();
        decoder.push(&wire[split..]);
        got.extend(drain(&mut decoder).unwrap());
        assert_eq!(got, sent, "split at {split}");
    }
    let mut decoder = Decoder::new();
    let mut got = Vec::new();
    for byte in wire.iter() {
        decoder.push(&[*byte]);
        got.extend(drain(&mut decoder).unwrap());
    }
    assert_eq!(got, sent);
}

#[test]
fn payload_is_a_slice_of_the_read_buffer() {
    let mut decoder = Decoder::new();
    decoder.read_buf().extend_from_slice(&raw(2, 1, b"output"));
    let start = decoder.read_buf().as_ptr() as usize;
    let got = decoder.next().unwrap().unwrap();
    assert_eq!(got.payload.as_ptr() as usize, start + 3);
}

#[test]
fn frame_limit_is_one_mebibyte() {
    // Type and channel take two bytes of the length.
    let full = frame(Kind::Output, 1, noise(MAX_FRAME_LEN - 2));
    let wire = encode(false, &full).unwrap();
    assert_eq!(decode(&wire).unwrap(), [full]);

    let over = frame(Kind::Output, 1, noise(MAX_FRAME_LEN - 1));
    assert_eq!(encode(true, &over), Err(ProtocolError::FrameTooLarge));

    // Rejected from the length alone.
    let mut header = BytesMut::new();
    varint(&mut header, MAX_FRAME_LEN as u64 + 1);
    assert_eq!(decode(&header), Err(ProtocolError::FrameTooLarge));
}

#[test]
fn large_payload_fits_when_compressed() {
    let sent = frame(Kind::Snapshot, 1, vec![b'a'; MAX_PAYLOAD_LEN]);
    let wire = encode(true, &sent).unwrap();
    assert_eq!(decode(&wire).unwrap(), [sent]);
    assert_eq!(
        encode(
            true,
            &frame(Kind::Snapshot, 1, vec![b'a'; MAX_PAYLOAD_LEN + 1])
        ),
        Err(ProtocolError::PayloadTooLarge)
    );
}

#[test]
fn a_length_does_not_allocate() {
    let mut decoder = Decoder::new();
    let mut header = BytesMut::new();
    varint(&mut header, MAX_FRAME_LEN as u64);
    decoder.push(&header);
    assert_eq!(decoder.next(), Ok(None));
    assert!(decoder.read_buf().capacity() < 4096);
}

#[test]
fn zstd_bombs_are_rejected() {
    // With and without the content size in the zstd header.
    let zeros = vec![0; 64 << 20];
    let sized = zstd::bulk::compress(&zeros, 3).unwrap();
    let unsized_ = zstd::stream::encode_all(&zeros[..MAX_PAYLOAD_LEN + 1], 3).unwrap();
    for bomb in [sized, unsized_] {
        let got = decode(&raw(0x84, 1, &bomb));
        assert_eq!(got, Err(ProtocolError::PayloadTooLarge));
    }
}

#[test]
fn zstd_payload_must_be_exactly_one_frame() {
    let one = zstd::bulk::compress(b"abc", 3).unwrap();
    let skippable = [0x50, 0x2a, 0x4d, 0x18, 0, 0, 0, 0];
    for bad in [
        Vec::new(),
        b"not zstd".to_vec(),
        one[..one.len() - 1].to_vec(),
        [&one[..], &one[..]].concat(),
        [&one[..], b"x"].concat(),
        skippable.to_vec(),
    ] {
        let got = decode(&raw(0x82, 1, &bad));
        assert_eq!(got, Err(ProtocolError::BadZstd), "{bad:02x?}");
    }
    assert_eq!(
        decode(&raw(0x82, 1, &one)).unwrap(),
        [frame(Kind::Output, 1, "abc")]
    );
}

#[test]
fn a_decoder_recovers_nothing_after_an_error() {
    let mut decoder = Decoder::new();
    decoder.push(&[0]);
    assert_eq!(decoder.next(), Err(ProtocolError::BadHeader));
    decoder.push(&raw(2, 1, b"x"));
    assert_eq!(decoder.next(), Err(ProtocolError::BadHeader));
    assert!(decoder.read_buf().is_empty());
}

#[test]
fn bad_headers_are_rejected() {
    use ProtocolError::*;
    for (wire, error) in [
        (&[0x00][..], BadHeader),
        (&[0x01, 0x02], BadHeader),
        (&[0x02, 0x02, 0x80], BadHeader),
        // Overlong length, then overlong channel.
        (&[0x82, 0x00], BadVarint),
        (&[0x03, 0x02, 0x80, 0x00], BadVarint),
        // 2^32 and an endless varint.
        (&[0x80, 0x80, 0x80, 0x80, 0x10], BadVarint),
        (&[0xff, 0xff, 0xff, 0xff, 0xff], BadVarint),
        (&[0x06, 0x02, 0x80, 0x80, 0x80, 0x80, 0x10], BadVarint),
    ] {
        assert_eq!(decode(wire), Err(error), "{wire:02x?}");
    }
}

#[test]
fn unknown_types_are_skipped() {
    let mut wire = raw(0x05, 9, b"future");
    wire.extend(raw(0x7f, 0, b""));
    // Compressed bit set: skipped without looking at the payload.
    wire.extend(raw(0x85, 1, b"not zstd"));
    wire.extend(raw(0x00, 0, b""));
    wire.extend(raw(3, 1, b"k"));
    assert_eq!(decode(&wire).unwrap(), [frame(Kind::Input, 1, "k")]);
}

fn config() -> ProptestConfig {
    ProptestConfig {
        cases: 256,
        rng_seed: RngSeed::Fixed(1),
        failure_persistence: None,
        ..ProptestConfig::default()
    }
}

/// Feeds `wire` in chunks and stops at the first error.
fn feed(wire: &[u8], chunk: usize) -> (Vec<Frame>, Option<ProtocolError>) {
    let mut decoder = Decoder::new();
    let mut got = Vec::new();
    for part in wire.chunks(chunk) {
        decoder.push(part);
        loop {
            match decoder.next() {
                Ok(Some(f)) => got.push(f),
                Ok(None) => break,
                Err(e) => return (got, Some(e)),
            }
        }
    }
    (got, None)
}

proptest! {
    #![proptest_config(config())]

    #[test]
    fn random_bytes_never_panic(
        wire in prop::collection::vec(any::<u8>(), 0..2048),
        chunk in 1..64_usize,
    ) {
        prop_assert_eq!(feed(&wire, chunk), feed(&wire, usize::MAX));
    }

    #[test]
    fn random_frames_never_panic(
        kind in any::<u8>(),
        channel in any::<u32>(),
        zstd_magic in any::<bool>(),
        body in prop::collection::vec(any::<u8>(), 0..256),
    ) {
        let mut payload = if zstd_magic { vec![0x28, 0xb5, 0x2f, 0xfd] } else { Vec::new() };
        payload.extend(body);
        let _ = decode(&raw(kind, channel, &payload));
    }

    #[test]
    fn corrupted_zstd_never_panics(
        at in any::<prop::sample::Index>(),
        value in any::<u8>(),
    ) {
        let text = b"the quick brown fox jumps over the lazy dog ".repeat(40);
        let mut payload = zstd::bulk::compress(&text, 3).unwrap();
        let at = at.index(payload.len());
        payload[at] = value;
        let _ = decode(&raw(0x82, 1, &payload));
    }

    #[test]
    fn random_messages_never_panic(body in prop::collection::vec(any::<u8>(), 0..512)) {
        use prost::Message;
        let _ = pb::ClientMessage::decode(&body[..]);
        let _ = pb::ServerMessage::decode(&body[..]);
    }
}
