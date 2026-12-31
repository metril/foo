import FooCore
import Foundation
import SwiftProtobuf
#if canImport(Glibc)
import Glibc
#elseif canImport(Darwin)
import Darwin
#endif

/// A scripted stand-in for `ssh` and the server behind it, for the self-test.
/// The app runs itself in this mode. Behaviour comes from `FOO_FAKE_DIR/scenario`.
enum FakeSSH {
    static let flag = "--fake-ssh"
    static let directoryVariable = "FOO_FAKE_DIR"
    /// What the askpass scenario expects. Not a real secret.
    static let password = "fake horse battery"
    static let prompt = "tester@fake's password: "

    static func run(_ arguments: [String]) -> Never {
        let directory = URL(fileURLWithPath: ProcessInfo.processInfo.environment[directoryVariable] ?? "/nonexistent")
        let scenario = read(directory, "scenario") ?? "normal"
        if arguments.first == "-G" {
            if scenario == "slowresolve" { while true { _ = pause() } }
            out("user tester\nhostname fake\nport 22\n")
            exit(0)
        }
        if let index = arguments.firstIndex(of: "-O") {
            let path = arguments.firstIndex(of: "-S").map { arguments[$0 + 1] } ?? ""
            if arguments[index + 1] == "exit", let text = try? String(contentsOfFile: path, encoding: .utf8),
               let pid = Int32(text) {
                _ = kill(pid, SIGTERM)
                _ = unlink(path)
            }
            exit(0)
        }
        if arguments.contains("-M") { master(arguments, scenario) }
        let remote = arguments.firstIndex(of: "--").map { Array(arguments[($0 + 2)...]) } ?? []
        if remote.first?.hasPrefix("exec sh -c") == true {
            var input = FileHandle.standardInput.readDataToEndOfFile()
            for _ in 0..<2 { input = input.drop { $0 != 10 }.dropFirst() }
            guard !input.isEmpty else { fail("foo: checksum mismatch, nothing installed", 1) }
            write(directory, "installed", "\(input.count)")
            exit(0)
        }
        if remote.suffix(2) == ["server", "install"] { exit(0) }
        if remote.suffix(2) == ["server", "start"] {
            write(directory, "started", "")
            exit(0)
        }
        if scenario == "missing" {
            if read(directory, "installed") == nil { fail("sh: 1: .local/bin/foo: not found", 127) }
            if read(directory, "started") == nil { fail("foo: no server is running", 3) }
        }
        serve(directory, scenario)
    }

    /// Writes its pid where `-O exit` looks, and lives until killed or until the
    /// app, which holds its standard input, goes away.
    private static func master(_ arguments: [String], _ scenario: String) -> Never {
        let environment = ProcessInfo.processInfo.environment
        if scenario == "askpass" {
            guard let helper = environment["SSH_ASKPASS"], answer(helper) == password + "\n" else {
                fail("tester@fake: Permission denied (publickey,password).", 255)
            }
        }
        if scenario == "changedkey" {
            // As with `StrictHostKeyChecking no`: it warns and carries on.
            FileHandle.standardError.write(Data("@ WARNING: REMOTE HOST IDENTIFICATION HAS CHANGED! @\n".utf8))
        }
        let prefix = "ControlPath="
        guard let path = arguments.first(where: { $0.hasPrefix(prefix) })?.dropFirst(prefix.count) else { exit(2) }
        try? "\(getpid())".write(toFile: String(path), atomically: true, encoding: .utf8)
        out("FOO-MASTER\n")
        _ = FileHandle.standardInput.readDataToEndOfFile()
        _ = unlink(String(path))
        exit(0)
    }

    private static func answer(_ helper: String) -> String {
        let process = Process()
        let pipe = Pipe()
        process.executableURL = URL(fileURLWithPath: helper)
        process.arguments = [prompt]
        process.standardOutput = pipe
        guard (try? process.run()) != nil else { return "" }
        let data = pipe.fileHandleForReading.readDataToEndOfFile()
        process.waitUntilExit()
        return String(decoding: data, as: UTF8.self)
    }

    private static func serve(_ directory: URL, _ scenario: String) -> Never {
        let decoder = FrameCodec.Decoder()
        let encoder = FrameCodec.Encoder(compression: true)
        func send(_ kind: FrameKind, _ channel: UInt32, _ payload: Data) {
            var bytes = Data()
            try! encoder.encode(Frame(kind: kind, channel: channel, payload: payload), into: &bytes)
            FileHandle.standardOutput.write(bytes)
        }
        func reply(_ id: UInt32, _ body: Foo_V1_ServerMessage.OneOf_Body) {
            var message = Foo_V1_ServerMessage()
            message.id = id
            message.body = body
            send(.control, 0, try! message.serializedData())
        }
        func output(_ pane: UInt32, _ text: String) { send(.output, pane, Data(text.utf8)) }

        out("Welcome to the fake host.\nFOO1\n")
        var position: UInt64 = 100
        func print(_ pane: UInt32, _ text: String) {
            output(pane, text)
            position += UInt64(text.utf8.count)
        }
        // As the real server does for a pane it restarted: nothing more until
        // the snapshot is acknowledged.
        var awaiting: (pane: UInt32, seq: UInt64)?
        while true {
            let data = FileHandle.standardInput.availableData
            if data.isEmpty { exit(0) }
            decoder.push(data)
            while let frame = try! decoder.next() {
                if frame.kind == .input {
                    if frame.payload == Data("drop".utf8) { fail("Connection to fake closed by remote host.", 255) }
                    print(frame.channel, String(decoding: frame.payload, as: UTF8.self))
                    continue
                }
                let message = try! Foo_V1_ClientMessage(serializedBytes: frame.payload)
                switch message.body {
                case .hello:
                    reply(message.id, .helloReply(.with {
                        $0.version = scenario == "version" ? 0 : FrameCodec.version
                        $0.serverVersion = "fake-9"
                    }))
                case .list:
                    reply(message.id, .listReply(.with {
                        $0.panes = [.with { $0.pane = 1; $0.name = "one"; $0.cols = 80; $0.rows = 24 }]
                    }))
                case .create:
                    reply(message.id, .createReply(.with { $0.pane = 2 }))
                case .attach(let attach):
                    let mode: Foo_V1_Attached.Mode =
                        attach.hasHaveSeq ? .replay : (scenario == "screentext" ? .screenText : .snapshot)
                    if attach.hasHaveSeq { position = attach.haveSeq }
                    reply(message.id, .attached(.with {
                        $0.pane = attach.pane
                        $0.startSeq = position
                        $0.mode = mode
                        $0.cols = attach.cols
                        $0.rows = attach.rows
                    }))
                    if mode == .replay {
                        print(attach.pane, "resumed\r\n")
                        continue
                    }
                    if mode == .screenText {
                        send(.snapshot, attach.pane, Data("from-screen-text\r\n".utf8))
                    } else {
                        var file = ProcessInfo.processInfo.environment["FOO_FAKE_SNAPSHOT"] ?? ""
                        if scenario == "history" {
                            // Beside the other fixture.
                            let name = attach.historyLines < 2000 ? "history-short" : "history-long"
                            file = URL(fileURLWithPath: file).deletingLastPathComponent()
                                .appendingPathComponent(name + ".snapshot").path
                        }
                        let snapshot = (try? Data(contentsOf: URL(fileURLWithPath: file))) ?? Data()
                        var offset = 0
                        while offset < snapshot.count {
                            let end = min(offset + 1000, snapshot.count)
                            send(.snapshot, attach.pane, snapshot.subdata(in: offset..<end))
                            offset = end
                        }
                    }
                    send(.snapshot, attach.pane, Data())
                    awaiting = (attach.pane, position)
                case .ack(let ack):
                    guard let owed = awaiting, ack.pane == owed.pane, ack.seq >= owed.seq else { break }
                    awaiting = nil
                    // After the screen is up: the snapshot replaces it.
                    // At the top after a snapshot, so that the rest of it stays.
                    print(owed.pane, (scenario == "screentext" ? "" : "\u{1b}[H") + "hello-output\r\n")
                case .resize(let size):
                    print(size.pane, "resized \(size.cols)x\(size.rows)\r\n")
                default:
                    break
                }
            }
        }
    }

    private static func out(_ text: String) { FileHandle.standardOutput.write(Data(text.utf8)) }

    private static func fail(_ message: String, _ status: Int32) -> Never {
        FileHandle.standardError.write(Data((message + "\n").utf8))
        exit(status)
    }

    private static func read(_ directory: URL, _ name: String) -> String? {
        try? String(contentsOf: directory.appendingPathComponent(name), encoding: .utf8)
    }

    private static func write(_ directory: URL, _ name: String, _ text: String) {
        try? text.write(to: directory.appendingPathComponent(name), atomically: true, encoding: .utf8)
    }
}
