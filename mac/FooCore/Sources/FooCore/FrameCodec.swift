import Foundation

public enum FrameKind: UInt8, Sendable {
    case control = 1
    case output = 2
    case input = 3
    case snapshot = 4
}

public struct Frame: Equatable, Sendable {
    public var kind: FrameKind
    public var channel: UInt32
    public var payload: Data

    public init(kind: FrameKind, channel: UInt32, payload: Data) {
        self.kind = kind
        self.channel = channel
        self.payload = payload
    }
}

/// The raw value is the stable name used by the shared test vectors.
public enum ProtocolError: String, Error, Sendable {
    case badVarint = "bad_varint"
    case frameTooLarge = "frame_too_large"
    case badHeader = "bad_header"
    case badZstd = "bad_zstd"
    case payloadTooLarge = "payload_too_large"
}

/// Wire protocol, version 1. Mirrors `server/crates/foo-proto`.
public enum FrameCodec {
    public static let version: UInt32 = 1
    /// Largest value of a frame's length field.
    public static let maxFrameLength = 1 << 20
    /// Largest payload after decompression.
    public static let maxPayloadLength = 4 << 20
    /// Payloads longer than this are candidates for compression.
    public static let compressThreshold = 512
    private static let compressedBit: UInt8 = 0x80

    /// Turns frames into wire bytes. Keep one per connection.
    public final class Encoder {
        private let zstd: ZstdCompressor?

        /// `compression` is `Hello.compression`.
        public init(compression: Bool) {
            zstd = compression ? ZstdCompressor() : nil
        }

        /// Appends one frame to `out`, which is left untouched on error.
        public func encode(_ frame: Frame, into out: inout Data) throws(ProtocolError) {
            var body = frame.payload
            var kind = frame.kind.rawValue
            guard body.count <= maxPayloadLength else { throw .payloadTooLarge }
            // Compression has to save at least 10%.
            if let zstd, body.count > compressThreshold,
                let small = zstd.compress(body, limit: body.count * 9 / 10)
            {
                body = small
                kind |= compressedBit
            }
            let length = 1 + varintLength(frame.channel) + body.count
            guard length <= maxFrameLength else { throw .frameTooLarge }
            out.reserveCapacity(out.count + varintLength(UInt32(length)) + length)
            putVarint(UInt32(length), into: &out)
            out.append(kind)
            putVarint(frame.channel, into: &out)
            out.append(body)
        }
    }

    /// Splits a byte stream into frames. An error is permanent: the connection
    /// has to be closed.
    ///
    /// Call `next()` until it returns nil after each `push`. Uncompressed
    /// payloads that arrived whole are slices of the pushed data, so only
    /// frames cut by a read are copied, and at most one incomplete frame is held.
    public final class Decoder {
        /// Pushed bytes not yet parsed.
        private var chunk = Data()
        /// The start of a frame that was cut by a read.
        private var partial = Data()
        private var failure: ProtocolError?
        private lazy var zstd = ZstdDecompressor()

        public init() {}

        public func push(_ data: Data) {
            if failure != nil { return }
            if chunk.isEmpty { chunk = data } else { chunk.append(data) }
        }

        /// The next complete frame, or nil until more bytes arrive. Frames of
        /// unknown type are skipped.
        public func next() throws(ProtocolError) -> Frame? {
            if let failure { throw failure }
            do {
                return try parse()
            } catch {
                failure = error
                chunk = Data()
                partial = Data()
                throw error
            }
        }

        private func parse() throws(ProtocolError) -> Frame? {
            while true {
                guard let body = try nextBody() else { return nil }
                let byte = body[body.startIndex]
                guard let kind = FrameKind(rawValue: byte & ~compressedBit) else { continue }
                let rest = body.dropFirst()
                guard let (channel, size) = try readVarint(rest) else { throw .badHeader }
                var payload = rest.dropFirst(size)
                if byte & compressedBit != 0 {
                    payload = try zstd.decompress(payload, limit: maxPayloadLength)
                }
                return Frame(kind: kind, channel: channel, payload: payload)
            }
        }

        /// Length prefix and size of the frame starting at `data`.
        private func header(_ data: Data) throws(ProtocolError) -> (prefix: Int, length: Int)? {
            guard let (length, prefix) = try readVarint(data) else { return nil }
            guard length <= maxFrameLength else { throw .frameTooLarge }
            guard length > 0 else { throw .badHeader }
            return (prefix, Int(length))
        }

        /// Everything after the length of the next complete frame.
        private func nextBody() throws(ProtocolError) -> Data? {
            if partial.isEmpty {
                if chunk.isEmpty { return nil }
                let found = try header(chunk)
                if let (prefix, length) = found, chunk.count >= prefix + length {
                    let start = chunk.startIndex + prefix
                    let body = chunk[start..<start + length]
                    chunk = chunk.count == prefix + length ? Data() : chunk[(start + length)...]
                    return body
                }
                partial.reserveCapacity(found.map { $0.prefix + $0.length } ?? 8)
                partial.append(chunk)
                chunk = Data()
                return nil
            }
            var found = try header(partial)
            while found == nil {
                if chunk.isEmpty { return nil }
                partial.append(chunk[chunk.startIndex])
                chunk = chunk.dropFirst()
                found = try header(partial)
            }
            let (prefix, length) = found!
            let needed = prefix + length - partial.count
            partial.reserveCapacity(prefix + length)
            partial.append(chunk.prefix(needed))
            let complete = chunk.count >= needed
            chunk = chunk.count > needed ? chunk.dropFirst(needed) : Data()
            if !complete { return nil }
            let frame = partial
            partial = Data()
            return frame.dropFirst(prefix)
        }
    }
}

private func varintLength(_ value: UInt32) -> Int {
    (32 - (value | 1).leadingZeroBitCount + 6) / 7
}

private func putVarint(_ value: UInt32, into out: inout Data) {
    var value = value
    while value >= 0x80 {
        out.append(UInt8(truncatingIfNeeded: value) | 0x80)
        value >>= 7
    }
    out.append(UInt8(value))
}

/// Reads a minimal LEB128 `UInt32`, returning it and its size, or nil when the
/// bytes end inside it.
private func readVarint(_ data: Data) throws(ProtocolError) -> (UInt32, Int)? {
    var value: UInt32 = 0
    var index = data.startIndex
    for i in 0..<5 {
        if index == data.endIndex { return nil }
        let byte = data[index]
        index += 1
        // The fifth byte has four bits left and cannot continue.
        if i == 4, byte > 0x0f { throw .badVarint }
        value |= UInt32(byte & 0x7f) << (7 * i)
        if byte < 0x80 {
            if byte == 0, i > 0 { throw .badVarint }
            return (value, i + 1)
        }
    }
    return nil
}
