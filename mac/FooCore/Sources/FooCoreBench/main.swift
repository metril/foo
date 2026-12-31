// Receive-path throughput: swift run -c release FooCoreBench
import FooCore
import Foundation
import SwiftProtobuf

let total = 512 << 20
let readSize = 64 << 10
let log: Data = {
    var log = Data()
    var line = 0
    while log.count < 8 << 20 {
        log += Data("\u{1b}[32m   Compiling\u{1b}[0m crate-\(line % 977) v0.\(line % 31).\(line &* 7919 % 1000) (/srv/build)\r\n".utf8)
        line += 1
    }
    return log
}()

/// Wire bytes carrying about 8 MiB of output in frames of `size` bytes, cut into reads.
func stream(size: Int, compression: Bool) -> (reads: [Data], payload: Int) {
    let encoder = FrameCodec.Encoder(compression: compression)
    var wire = Data()
    var offset = 0
    while offset + size <= log.count {
        try! encoder.encode(Frame(kind: .output, channel: 1, payload: log.subdata(in: offset..<offset + size)), into: &wire)
        offset += size
    }
    let reads = stride(from: 0, to: wire.count, by: readSize).map {
        wire.subdata(in: $0..<min($0 + readSize, wire.count))
    }
    return (reads, offset)
}

func report(_ name: String, payload: Int, _ pass: () -> Int) {
    let clock = ContinuousClock()
    var bytes = 0
    let elapsed = clock.measure {
        while bytes < total {
            let got = pass()
            precondition(got == payload, "\(name): \(got) of \(payload)")
            bytes += got
        }
    }
    let seconds = Double(elapsed.components.seconds) + Double(elapsed.components.attoseconds) / 1e18
    let label = name.padding(toLength: 34, withPad: " ", startingAt: 0)
    print("\(label) \(Int(Double(bytes) / 1e6 / seconds)) MB/s")
}

/// A ready connection with pane 1 attached.
func connection(compression: Bool) -> Connection {
    let connection = Connection(configuration: .init(clientID: "bench", ghosttyCommit: "c", compression: compression))
    let encoder = FrameCodec.Encoder(compression: false)
    func server(_ id: UInt32, _ body: Foo_V1_ServerMessage.OneOf_Body) -> Data {
        var message = Foo_V1_ServerMessage()
        message.id = id
        message.body = body
        var out = Data()
        try! encoder.encode(Frame(kind: .control, channel: 0, payload: try! message.serializedData()), into: &out)
        return out
    }
    _ = connection.handle(.connect, now: 0)
    _ = connection.handle(.received(transport: 1, Data("FOO1\n".utf8)), now: 0)
    _ = connection.handle(.received(transport: 1, server(1, .helloReply(.with { $0.version = 1; $0.ghosttyCommit = "c" }))), now: 0)
    _ = connection.handle(.attach(pane: 1, size: PaneSize(cols: 80, rows: 24)), now: 0)
    _ = connection.handle(.received(transport: 1, server(2, .attached(.with { $0.pane = 1; $0.mode = .replay }))), now: 0)
    return connection
}

for (size, compression) in [(32 << 10, false), (4 << 10, false), (256, false), (32 << 10, true), (256 << 10, true)] {
    let (reads, payload) = stream(size: size, compression: compression)
    let name = "\(size) B frames\(compression ? ", zstd" : "")"
    report("decode, \(name)", payload: payload) {
        let decoder = FrameCodec.Decoder()
        var got = 0
        for read in reads {
            decoder.push(read)
            while let frame = try! decoder.next() { got += frame.payload.count }
        }
        return got
    }
    report("connection, \(name)", payload: payload) {
        let connection = connection(compression: compression)
        var got = 0
        for read in reads {
            for case .publish(.output(let pane, let data, let end)) in connection.handle(.received(transport: 1, read), now: 0) {
                got += data.count
                // The terminal keeps up.
                if data.count > 0 { _ = connection.handle(.consumed(pane: pane, end), now: 0) }
            }
        }
        return got
    }
}
