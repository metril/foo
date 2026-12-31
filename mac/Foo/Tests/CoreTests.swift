import FooCore
import Foundation
import XCTest

final class PresentationTests: XCTestCase {
    func testRecentHosts() {
        var recent = RecentHosts(["a", "b"])
        recent.add("b")
        XCTAssertEqual(recent.hosts, ["b", "a"])
        for index in 0..<20 { recent.add("h\(index)") }
        XCTAssertEqual(recent.hosts.count, RecentHosts.limit)
        XCTAssertEqual(recent.hosts.first, "h19")
    }

    func testDisplayText() {
        XCTAssertEqual(displayText("a\u{1b}[31m\u{202e}b\nc"), "a[31mb\nc")
        XCTAssertEqual(displayText("a\nb", newlines: false), "a b")
        XCTAssertEqual(displayText("abcdef", limit: 3), "def")
    }

    func testPromptKinds() {
        XCTAssertEqual(PromptKind(type: "", prompt: "me@host's password: "), .secret(title: "Password"))
        XCTAssertEqual(PromptKind(type: "", prompt: "Enter passphrase for key '/k': "), .secret(title: "Passphrase"))
        XCTAssertEqual(PromptKind(type: "", prompt: "Verification code: "), .secret(title: "Verification code"))
        XCTAssertEqual(PromptKind(type: "", prompt: "Are you sure you want to continue connecting (yes/no/[fingerprint])? "),
                       .hostKey)
        XCTAssertEqual(PromptKind(type: "confirm", prompt: "Allow use of key?"), .confirm)
        XCTAssertEqual(PromptKind(type: "none", prompt: "Confirm user presence"), .notice)
    }

    func testReasons() {
        let changed = Connection.DisconnectReason.authenticationRequired(
            stderr: "@ WARNING: REMOTE HOST IDENTIFICATION HAS CHANGED! @\nHost key verification failed.\n")
        XCTAssertEqual(changed.summary, "The host key changed")
        XCTAssertTrue(changed.details.contains("WARNING"))
        XCTAssertFalse(changed.keepsMaster)
        XCTAssertTrue(Connection.DisconnectReason.notInstalled(stderr: "").keepsMaster)
    }

    func testHostKeyWarning() {
        XCTAssertNil(hostKeyWarning(in: "Warning: Permanently added 'box' to the list of known hosts.\n"))
        let text = "@@@\n@ WARNING: REMOTE HOST IDENTIFICATION HAS CHANGED! @\n@@@\nIT IS POSSIBLE\u{1b}[0m\n"
        XCTAssertEqual(hostKeyWarning(in: text), "@@@\n@ WARNING: REMOTE HOST IDENTIFICATION HAS CHANGED! @\n@@@\nIT IS POSSIBLE[0m")
        XCTAssertNotNil(hostKeyWarning(in: "@ WARNING: POSSIBLE DNS SPOOFING DETECTED! @"))
    }

    /// One running copy owns the sockets in its directory.
    func testOnlyOneCopyLocksTheControlDirectory() throws {
        let directory = try XCTUnwrap(ControlDirectory.prepare(name: "foo-lock-\(UUID().uuidString.prefix(8))"))
        defer { try? FileManager.default.removeItem(atPath: directory) }
        var first = ControlDirectory.lock(directory)
        XCTAssertNotNil(first)
        XCTAssertNil(ControlDirectory.lock(directory))
        first = nil
        XCTAssertNotNil(ControlDirectory.lock(directory))
    }

    func testServerOffer() {
        let offer = ServerOffer(host: "box", path: ".local/bin/foo")
        XCTAssertTrue(offer.installText.contains("~/.local/bin/foo on box"))
        XCTAssertTrue(offer.installText.contains("terminfo"))
        XCTAssertFalse(ServerOffer(host: "box", path: "/opt/foo").installText.contains("terminfo"))
    }

    func testControlDirectory() throws {
        let base = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString).path
        try FileManager.default.createDirectory(atPath: base, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(atPath: base) }
        let path = try XCTUnwrap(ControlDirectory.prepare(base: base + "/", name: "c"))
        XCTAssertEqual(path, base + "/c")
        let mode = try FileManager.default.attributesOfItem(atPath: path)[.posixPermissions] as? Int
        XCTAssertEqual(mode, 0o700)
        // A link is not ours to use.
        try FileManager.default.createSymbolicLink(atPath: base + "/link", withDestinationPath: path)
        XCTAssertNil(ControlDirectory.prepare(base: base, name: "link"))
    }
}

final class OutputPumpTests: XCTestCase {
    private final class Sink: @unchecked Sendable {
        let gate = DispatchSemaphore(value: 0)
        var data: [UInt8] = []
    }

    func testOrderAndConsumedPositionsUnderBackpressure() {
        let sink = Sink()
        let queue = DispatchQueue(label: "pump")
        let feed = ByteFeed(capacity: 16, maxChunk: 8) {
            sink.gate.wait()
            sink.data.append(contentsOf: $0)
        }
        let pump = OutputPump(feed: feed, queue: queue)
        let consumed = expectation(description: "consumed")
        let marker = expectation(description: "performed")
        queue.sync {
            pump.onConsumed = { position in
                if position.seq == 100 { consumed.fulfill() }
            }
            pump.write(Data(repeating: 1, count: 60), end: OutputPosition(epoch: 0, seq: 60))
            pump.perform {
                XCTAssertEqual(sink.data.count, 60)
                marker.fulfill()
            }
            pump.write(Data(repeating: 2, count: 40), end: OutputPosition(epoch: 0, seq: 100))
            XCTAssertTrue(pump.blocked)
        }
        for _ in 0..<100 { sink.gate.signal() }
        // The block is a barrier: what was written after it waits for it.
        wait(for: [marker, consumed], timeout: 5)
        XCTAssertEqual(sink.data, [UInt8](repeating: 1, count: 60) + [UInt8](repeating: 2, count: 40))
        queue.sync { XCTAssertFalse(pump.blocked) }
    }
}

final class AskPassTests: XCTestCase {
    func testRoundTripAndRefusals() throws {
        let directory = try XCTUnwrap(ControlDirectory.prepare(name: "foo-ask-\(UUID().uuidString.prefix(8))"))
        defer { try? FileManager.default.removeItem(atPath: directory) }
        let queue = DispatchQueue(label: "askpass")
        let server = try XCTUnwrap(AskPassServer(directory: directory, queue: queue))
        let token = queue.sync { () -> String in
            let token = server.grant(ask: { $0.reply($0.prompt == "two\nlines" ? "s3cret" : nil) }, gone: { _ in })
            server.allow(token, pid: ProcessInfo.processInfo.processIdentifier)
            return token
        }
        func ask(_ token: String, _ prompt: String) -> String? {
            AskPassProtocol.ask(socketPath: server.path, token: token, type: "", prompt: prompt)
        }
        XCTAssertEqual(ask(token, "two\nlines"), "s3cret")
        XCTAssertNil(ask(token, "other"))
        XCTAssertNil(ask("wrong", "two\nlines"))
        queue.sync { server.revoke(token) }
        XCTAssertNil(ask(token, "two\nlines"))
    }
}
