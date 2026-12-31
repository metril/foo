import Foundation
import SwiftProtobuf
import XCTest

@testable import FooCore

final class FrameCodecTests: XCTestCase {
    struct Vectors: Decodable {
        struct Case: Decodable {
            struct Message: Decodable { let type: String }
            struct Expected: Decodable {
                let kind: String
                let channel: UInt32
                let payload: String
            }
            let name: String
            let hex: String
            let frames: [Expected]
            let error: String?
            let canonical: Bool?
        }
        let cases: [Case]
    }

    let url = repositoryRoot.appendingPathComponent("proto/vectors/frames.json")

    func vectors() throws -> [Vectors.Case] {
        try JSONDecoder().decode(Vectors.self, from: Data(contentsOf: url)).cases
    }

    func kind(_ name: String) -> FrameKind {
        ["control": .control, "output": .output, "input": .input, "snapshot": .snapshot][name]!
    }

    /// Feeds the pieces and drains after each, like a socket reader.
    func decode(_ pieces: [Data]) -> ([Frame], String?) {
        let decoder = FrameCodec.Decoder()
        var frames: [Frame] = []
        do throws(ProtocolError) {
            for piece in pieces {
                decoder.push(piece)
                while let frame = try decoder.next() { frames.append(frame) }
            }
        } catch {
            return (frames, error.rawValue)
        }
        return (frames, nil)
    }

    func expected(_ test: Vectors.Case) -> [Frame] {
        test.frames.map { Frame(kind: kind($0.kind), channel: $0.channel, payload: hex($0.payload)) }
    }

    func check(_ test: Vectors.Case, _ pieces: [Data], _ label: String) {
        let (frames, error) = decode(pieces)
        XCTAssertEqual(frames, expected(test), "\(test.name) \(label)")
        XCTAssertEqual(error, test.error, "\(test.name) \(label)")
    }

    func testDecodesEveryVector() throws {
        for test in try vectors() { check(test, [hex(test.hex)], "whole") }
    }

    func testDecodesEveryVectorSplitAtEveryByte() throws {
        for test in try vectors() {
            let bytes = hex(test.hex)
            for split in 0...bytes.count {
                check(test, [Data(bytes.prefix(split)), Data(bytes.dropFirst(split))], "split \(split)")
            }
            check(test, bytes.map { Data([$0]) }, "byte by byte")
        }
    }

    func testDecodesAllVectorsAsOneStreamInSlices() throws {
        let good = try vectors().filter { $0.error == nil && $0.name != "incomplete frame" }
        let stream = good.reduce(into: Data()) { $0 += hex($1.hex) }
        let want = good.flatMap(expected)
        for size in [1, 2, 3, 7, 64, 1000, stream.count] {
            // Slices keep a non-zero start index, which the decoder must handle.
            let pieces = stride(from: 0, to: stream.count, by: size).map {
                stream[$0..<min($0 + size, stream.count)]
            }
            XCTAssertEqual(decode(pieces).0, want, "size \(size)")
        }
    }

    func testEncodesCanonicalVectors() throws {
        for test in try vectors() where test.canonical == true {
            let encoder = FrameCodec.Encoder(compression: true)
            var out = Data()
            for frame in expected(test) { try encoder.encode(frame, into: &out) }
            XCTAssertEqual(out, hex(test.hex), test.name)
        }
    }

    func testControlPayloadsMatchGeneratedMessages() throws {
        struct Messages: Decodable {
            struct Case: Decodable {
                struct F: Decodable {
                    struct M: Decodable { let type: String }
                    let payload: String
                    let message: M?
                }
                let name: String
                let frames: [F]
            }
            let cases: [Case]
        }
        let data = try Data(contentsOf: url)
        let root = try XCTUnwrap(JSONSerialization.jsonObject(with: data) as? [String: Any])
        let raw = try XCTUnwrap(root["cases"] as? [[String: Any]])
        var checked = 0
        for test in raw {
            for frame in test["frames"] as? [[String: Any]] ?? [] {
                guard let message = frame["message"] as? [String: Any] else { continue }
                let payload = hex(frame["payload"] as! String)
                let json = try JSONSerialization.data(withJSONObject: message["json"]!)
                if message["type"] as! String == "foo.v1.ClientMessage" {
                    XCTAssertEqual(
                        try Foo_V1_ClientMessage(serializedBytes: payload),
                        try Foo_V1_ClientMessage(jsonUTF8Data: json))
                } else {
                    XCTAssertEqual(
                        try Foo_V1_ServerMessage(serializedBytes: payload),
                        try Foo_V1_ServerMessage(jsonUTF8Data: json))
                }
                checked += 1
            }
        }
        XCTAssertGreaterThan(checked, 5)
    }

    func testCompressionRoundTripAndThreshold() throws {
        let encoder = FrameCodec.Encoder(compression: true)
        let text = Data(String(repeating: "line of build output\r\n", count: 4000).utf8)
        var out = Data()
        try encoder.encode(Frame(kind: .output, channel: 1, payload: text), into: &out)
        XCTAssertLessThan(out.count, text.count / 10)
        XCTAssertEqual(decode([out]).0.first?.payload, text)

        for payload in [Data(repeating: 1, count: 512), Data((0..<4096).map { _ in UInt8.random(in: 0...255) })] {
            var raw = Data()
            try encoder.encode(Frame(kind: .output, channel: 1, payload: payload), into: &raw)
            XCTAssertEqual(raw.count, payload.count + 2 + (payload.count > 125 ? 2 : 1))
            XCTAssertEqual(decode([raw]).0.first?.payload, payload)
        }
        var plain = Data()
        try FrameCodec.Encoder(compression: false).encode(
            Frame(kind: .output, channel: 1, payload: text.prefix(1000)), into: &plain)
        XCTAssertEqual(plain.count, 1000 + 4)
    }

    func testEncoderLimitsLeaveOutputUntouched() {
        let encoder = FrameCodec.Encoder(compression: false)
        var out = Data([9])
        XCTAssertThrowsError(
            try encoder.encode(Frame(kind: .input, channel: 1, payload: Data(count: (1 << 20) - 1)), into: &out)
        ) { XCTAssertEqual($0 as? ProtocolError, .frameTooLarge) }
        XCTAssertThrowsError(
            try FrameCodec.Encoder(compression: true).encode(
                Frame(kind: .input, channel: 1, payload: Data(count: (4 << 20) + 1)), into: &out)
        ) { XCTAssertEqual($0 as? ProtocolError, .payloadTooLarge) }
        XCTAssertEqual(out, Data([9]))
    }

    func testLargestFramesAndPayload() throws {
        let big = Data(repeating: 7, count: (1 << 20) - 2)
        var out = Data()
        try FrameCodec.Encoder(compression: false).encode(Frame(kind: .output, channel: 1, payload: big), into: &out)
        let pieces = stride(from: 0, to: out.count, by: 65536).map { out[$0..<min($0 + 65536, out.count)] }
        XCTAssertEqual(decode(pieces).0.first?.payload, big)

        let four = Data(repeating: 7, count: 4 << 20)
        var packed = Data()
        try FrameCodec.Encoder(compression: true).encode(Frame(kind: .snapshot, channel: 1, payload: four), into: &packed)
        XCTAssertEqual(decode([packed]).0.first?.payload, four)
    }

    func testErrorIsPermanent() {
        let decoder = FrameCodec.Decoder()
        decoder.push(Data([0]))
        XCTAssertThrowsError(try decoder.next())
        decoder.push(hex("0303016b"))
        XCTAssertThrowsError(try decoder.next()) { XCTAssertEqual($0 as? ProtocolError, .badHeader) }
    }

    func testPushWithoutDraining() throws {
        let decoder = FrameCodec.Decoder()
        let one = hex("0303016b")
        decoder.push(one.prefix(2))
        XCTAssertNil(try decoder.next())
        decoder.push(one.dropFirst(2) + one)
        decoder.push(one)
        var count = 0
        while try decoder.next() != nil { count += 1 }
        XCTAssertEqual(count, 3)
    }

    func testRandomInputNeverCrashes() {
        var generator = SeededGenerator(seed: 42)
        for _ in 0..<3000 {
            var bytes = Data((0..<Int.random(in: 0...64, using: &generator)).map { _ in
                UInt8.random(in: 0...255, using: &generator)
            })
            if Bool.random(using: &generator) { bytes = hex("19820128b52ffd") + bytes }
            _ = decode([bytes])
        }
    }

    func testGeneratedCodeMatchesProto() throws {
        let package = repositoryRoot.appendingPathComponent("mac/FooCore/Sources/FooCore/Generated")
        XCTAssertEqual(
            try Data(contentsOf: repositoryRoot.appendingPathComponent("proto/foo.proto")),
            try Data(contentsOf: package.appendingPathComponent("foo.proto.snapshot")),
            "foo.proto changed: run mac/FooCore/scripts/generate-proto.sh")
    }
}

struct SeededGenerator: RandomNumberGenerator {
    var state: UInt64
    init(seed: UInt64) { state = seed }
    mutating func next() -> UInt64 {
        state &+= 0x9E37_79B9_7F4A_7C15
        var z = state
        z = (z ^ (z >> 30)) &* 0xBF58_476D_1CE4_E5B9
        z = (z ^ (z >> 27)) &* 0x94D0_49BB_1331_11EB
        return z ^ (z >> 31)
    }
}
