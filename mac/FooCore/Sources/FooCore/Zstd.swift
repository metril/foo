import Foundation
import libzstd

#if canImport(Glibc)
    import Glibc
#elseif canImport(Darwin)
    import Darwin
#endif

/// One compression context and scratch buffer, reused between frames.
final class ZstdCompressor {
    private static let level: Int32 = 3
    private let context = ZSTD_createCCtx()!
    private var scratch: [UInt8] = []

    deinit { ZSTD_freeCCtx(context) }

    /// The compressed bytes, or nil unless they fit in `limit`.
    func compress(_ source: Data, limit: Int) -> Data? {
        if scratch.count < limit { scratch = [UInt8](repeating: 0, count: limit) }
        let written = scratch.withUnsafeMutableBytes { out in
            source.withUnsafeBytes { input in
                ZSTD_compressCCtx(context, out.baseAddress, limit, input.baseAddress, input.count, Self.level)
            }
        }
        return ZSTD_isError(written) != 0 ? nil : Data(scratch[0..<written])
    }
}

final class ZstdDecompressor {
    /// log2 of the largest window accepted, which is 4 MiB.
    private static let windowLogMax: Int32 = 22
    private static let magic: [UInt8] = [0x28, 0xb5, 0x2f, 0xfd]
    private let context = ZSTD_createDCtx()!

    init() {
        ZSTD_DCtx_setParameter(context, ZSTD_d_windowLogMax, Self.windowLogMax)
    }

    deinit { ZSTD_freeDCtx(context) }

    /// Decompresses exactly one zstd frame, stopping as soon as the output
    /// passes `limit`.
    func decompress(_ source: Data, limit: Int) throws(ProtocolError) -> Data {
        // Rules out skippable frames, which zstd would silently accept.
        guard source.starts(with: Self.magic) else { throw .badZstd }
        let declared = source.withUnsafeBytes { ZSTD_getFrameContentSize($0.baseAddress, $0.count) }
        // The two largest values mean "unknown" and "error".
        if declared == UInt64.max - 1 { throw .badZstd }
        if declared != UInt64.max, declared > UInt64(limit) { throw .payloadTooLarge }
        ZSTD_DCtx_reset(context, ZSTD_reset_session_only)

        // Sized from the bytes received, never from the declared size.
        var capacity = min(max(source.count * 4, 1024), limit + 1)
        var out = malloc(capacity)!
        var owned = true
        defer { if owned { free(out) } }

        let result: Result<Int, ProtocolError> = source.withUnsafeBytes { bytes in
            var input = ZSTD_inBuffer(src: bytes.baseAddress, size: bytes.count, pos: 0)
            var filled = 0
            while true {
                var output = ZSTD_outBuffer(dst: out, size: capacity, pos: filled)
                let hint = ZSTD_decompressStream(context, &output, &input)
                if ZSTD_isError(hint) != 0 { return .failure(.badZstd) }
                filled = output.pos
                if filled > limit { return .failure(.payloadTooLarge) }
                if hint == 0 { break }
                if filled == capacity {
                    capacity = min(capacity * 2, limit + 1)
                    out = realloc(out, capacity)!
                } else if input.pos == input.size {
                    return .failure(.badZstd)
                }
            }
            return input.pos == input.size ? .success(filled) : .failure(.badZstd)
        }
        let count = try result.get()
        if count == 0 { return Data() }
        owned = false
        return Data(bytesNoCopy: out, count: count, deallocator: .free)
    }
}
