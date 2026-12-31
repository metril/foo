import Foundation
import SwiftProtobuf
import XCTest

@testable import FooCore

/// Plays the app and the server around a connection, with a clock the test moves.
final class Harness {
    let connection: Connection
    var now = 0.0
    var transport = 0
    var interactive = true
    var running = false
    var deadline: Double?
    var changes: [Connection.Change] = []
    var sent: [Frame] = []
    private var decoder = FrameCodec.Decoder()
    private let encoder = FrameCodec.Encoder(compression: true)

    init(autoReconnect: Bool = false, compression: Bool = true) {
        connection = Connection(
            configuration: .init(
                clientID: "test", ghosttyCommit: "abc", compression: compression, autoReconnect: autoReconnect,
                jitter: { 0 }))
    }

    var state: Connection.State { connection.state }

    func send(_ event: Connection.Event) {
        for effect in connection.handle(event, now: now) {
            switch effect {
            case .startTransport(let id, let interactive):
                transport = id
                self.interactive = interactive
                running = true
                decoder = FrameCodec.Decoder()
            case .stopTransport(let id):
                XCTAssertEqual(id, transport)
                running = false
            case .send(let data):
                XCTAssertTrue(running)
                decoder.push(data)
                while let frame = try! decoder.next() { sent.append(frame) }
            case .setDeadline(let at): deadline = at
            case .publish(let change): changes.append(change)
            }
        }
    }

    func advance(_ seconds: Double) {
        let end = now + seconds
        while let due = deadline, due <= end {
            now = max(now, due)
            deadline = nil
            send(.deadline)
        }
        now = end
    }

    func bytes(_ data: Data) { send(.received(transport: transport, data)) }

    func close(_ status: Int32 = 255, _ stderr: String = "Connection closed") {
        running = false
        send(.transportClosed(transport: transport, status: status, stderr: stderr))
    }

    func server(_ body: Foo_V1_ServerMessage.OneOf_Body, id: UInt32 = 0) {
        var message = Foo_V1_ServerMessage()
        message.id = id
        message.body = body
        frame(.control, 0, try! message.serializedData())
    }

    func frame(_ kind: FrameKind, _ channel: UInt32, _ payload: Data) {
        var out = Data()
        try! encoder.encode(Frame(kind: kind, channel: channel, payload: payload), into: &out)
        bytes(out)
    }

    /// The control messages sent since the last call.
    func messages() -> [Foo_V1_ClientMessage] {
        let result = sent.filter { $0.kind == .control }.map { try! Foo_V1_ClientMessage(serializedBytes: $0.payload) }
        sent.removeAll { $0.kind == .control }
        return result
    }

    func take() -> [Connection.Change] {
        defer { changes = [] }
        return changes
    }

    func hello(version: UInt32 = 1, commit: String = "abc") {
        let id = messages().first!.id
        server(.helloReply(.with { $0.version = version; $0.serverVersion = "0.1.0"; $0.ghosttyCommit = commit }), id: id)
    }

    func ready() {
        if !running { send(.connect) }
        bytes(Data("FOO1\n".utf8))
        hello()
    }

    func attached(_ pane: UInt32, seq: UInt64 = 0, snapshot: Bool = false, id: UInt32) {
        server(.attached(.with {
            $0.pane = pane; $0.startSeq = seq; $0.mode = snapshot ? .snapshot : .replay; $0.cols = 80; $0.rows = 24
        }), id: id)
    }

    /// Attaches a pane and answers, on a ready connection.
    func attach(_ pane: UInt32, seq: UInt64 = 0) {
        send(.attach(pane: pane, size: PaneSize(cols: 80, rows: 24)))
        attached(pane, seq: seq, id: messages().last!.id)
        changes = []
    }

    var outputs: [(UInt32, Data, OutputPosition)] {
        changes.compactMap {
            if case .output(let pane, let data, let end) = $0 { return (pane, data, end) }
            return nil
        }
    }
}

final class ConnectionTests: XCTestCase {
    func testBannerPreambleAndHello() {
        let h = Harness()
        h.send(.connect)
        XCTAssertEqual(h.state, .connecting)
        XCTAssertTrue(h.running)
        XCTAssertTrue(h.interactive)
        let banner = Data("Welcome FOO\nFOO1 is great\nFO".utf8) + Data("FOO1\n".utf8)
        for byte in banner { h.bytes(Data([byte])) }
        let hello = h.messages()
        XCTAssertEqual(hello.count, 1)
        XCTAssertEqual(hello[0].hello.clientID, "test")
        XCTAssertEqual(hello[0].hello.minVersion, 1)
        XCTAssertEqual(hello[0].hello.ghosttyCommit, "abc")
        XCTAssertTrue(hello[0].hello.compression)
        XCTAssertNotEqual(hello[0].id, 0)
        h.server(.helloReply(.with { $0.version = 1; $0.ghosttyCommit = "abc" }), id: hello[0].id)
        XCTAssertEqual(h.state, .ready)
    }

    func testFramesInTheSameReadAsThePreamble() {
        let h = Harness()
        h.send(.connect)
        h.bytes(Data("hi\nFOO1\n".utf8) + hex("0100"))
        XCTAssertEqual(h.messages().count, 1)
    }

    func testBannerLimit() {
        let ok = Harness()
        ok.send(.connect)
        ok.bytes(Data(repeating: 0x41, count: 65536) + Data("FOO1\n".utf8))
        XCTAssertEqual(ok.messages().count, 1)

        let h = Harness(autoReconnect: true)
        h.send(.connect)
        h.bytes(Data(repeating: 0x41, count: 40000))
        h.bytes(Data(repeating: 0x41, count: 25537) + Data("FOO1\n".utf8))
        guard case .disconnected(.protocolError) = h.state else { return XCTFail("\(h.state)") }
        XCTAssertFalse(h.running)
        XCTAssertNil(h.deadline)
    }

    func testVersionMismatchStops() {
        let h = Harness(autoReconnect: true)
        h.send(.connect)
        h.bytes(Data("FOO1\n".utf8))
        h.hello(version: 0)
        XCTAssertEqual(h.state, .disconnected(.versionMismatch(client: 1, serverVersion: "0.1.0")))
        XCTAssertFalse(h.running)
        XCTAssertNil(h.deadline)
    }

    func testHelloTimeout() {
        let h = Harness()
        h.send(.connect)
        h.advance(300)  // A password prompt may take any time.
        XCTAssertEqual(h.state, .connecting)
        h.bytes(Data("FOO1\n".utf8))
        h.advance(15)
        XCTAssertEqual(h.state, .disconnected(.helloTimeout))
        XCTAssertFalse(h.running)
    }

    func testListCreateKillAndErrors() {
        let h = Harness()
        h.send(.list)
        XCTAssertEqual(h.take(), [.requestFailed(.list, pane: nil, code: "not_connected", message: "Not connected")])
        h.ready()
        h.send(.list)
        h.send(.create(token: 7, CreateRequest(name: "w", cwd: "/srv", argv: ["make"], cols: 80, rows: 24)))
        h.send(.kill(pane: 3))
        let messages = h.messages()
        XCTAssertEqual(Set(messages.map(\.id)).count, 3)
        XCTAssertEqual(messages[1].create.argv, ["make"])
        h.changes = []
        // Replies may come in any order.
        h.server(.createReply(.with { $0.pane = 9 }), id: messages[1].id)
        h.server(.listReply(.with { $0.panes = [.with { $0.pane = 9 }] }), id: messages[0].id)
        h.server(.error(.with { $0.code = "no_such_pane"; $0.message = "pane 3" }), id: messages[2].id)
        XCTAssertEqual(h.take(), [
            .created(token: 7, pane: 9),
            .panes([.with { $0.pane = 9 }]),
            .requestFailed(.kill, pane: 3, code: "no_such_pane", message: "pane 3"),
        ])
    }

    func testAttachBeforeReadyInputAndOutputOfSeveralPanes() {
        let h = Harness()
        h.send(.attach(pane: 1, size: PaneSize(cols: 80, rows: 24), historyLines: 5))
        h.send(.attach(pane: 2, size: PaneSize(cols: 10, rows: 5), readOnly: true))
        XCTAssertTrue(h.sent.isEmpty)
        h.ready()
        let messages = h.messages()
        XCTAssertEqual(messages.map(\.attach.pane), [1, 2])
        XCTAssertFalse(messages[0].attach.hasHaveSeq)
        XCTAssertEqual(messages[0].attach.historyLines, 5)
        XCTAssertTrue(messages[1].attach.readOnly)
        h.attached(2, seq: 10, id: messages[1].id)
        h.attached(1, id: messages[0].id)
        h.changes = []
        h.frame(.output, 1, Data("one".utf8))
        h.frame(.output, 2, Data("two".utf8))
        h.frame(.output, 3, Data("nobody".utf8))
        XCTAssertEqual(h.outputs.map(\.0), [1, 2])
        XCTAssertEqual(h.outputs.map(\.2.seq), [3, 13])

        h.send(.input(pane: 1, Data("ls\r".utf8)))
        h.send(.input(pane: 2, Data("no".utf8)))
        XCTAssertEqual(h.sent, [Frame(kind: .input, channel: 1, payload: Data("ls\r".utf8))])
    }

    func testLargeInputIsSplit() {
        let h = Harness(compression: false)
        h.ready()
        h.attach(1)
        h.sent = []
        h.send(.input(pane: 1, Data(count: 200_000)))
        XCTAssertEqual(h.sent.map(\.payload.count), [65536, 65536, 65536, 3392])
    }

    func testAcknowledgements() {
        let h = Harness()
        h.ready()
        h.attach(1)
        h.frame(.output, 1, Data(count: 300_000))
        XCTAssertTrue(h.messages().isEmpty, "received is not consumed")
        h.send(.consumed(pane: 1, h.outputs[0].2))
        XCTAssertEqual(h.messages().map(\.ack.seq), [300_000])
        h.changes = []
        h.frame(.output, 1, Data(count: 5))
        h.send(.consumed(pane: 1, h.outputs[0].2))
        XCTAssertTrue(h.messages().isEmpty)
        h.advance(0.5)
        let ack = h.messages()
        XCTAssertEqual(ack.map(\.ack.seq), [300_005])
        XCTAssertEqual(ack[0].id, 0)
        XCTAssertNil(h.deadline, "nothing repeats when idle")
    }

    func testResumeAfterReconnectWithoutLossOrRepeat() {
        let h = Harness(autoReconnect: true)
        h.ready()
        h.attach(1)
        h.send(.focus(pane: 1))
        h.send(.resize(pane: 1, size: PaneSize(cols: 100, rows: 30)))
        h.frame(.output, 1, Data("hello ".utf8))
        var screen = h.outputs.reduce(into: Data()) { $0 += $1.1 }
        h.changes = []
        // Half a frame arrives before the link dies.
        h.bytes(Data([8, 2, 1, 0x77]))
        h.close()
        XCTAssertNil(h.outputs.first)
        h.advance(0.5)
        XCTAssertTrue(h.running)
        XCTAssertFalse(h.interactive)
        _ = h.messages()
        h.ready()
        let messages = h.messages()
        XCTAssertEqual(messages.count, 2)
        XCTAssertEqual(messages[0].attach.haveSeq, 6)
        XCTAssertEqual(messages[0].attach.cols, 100)
        XCTAssertEqual(messages[1].focus.pane, 1)
        h.changes = []
        h.attached(1, seq: 6, id: messages[0].id)
        h.frame(.output, 1, Data("world".utf8))
        screen += h.outputs.reduce(into: Data()) { $0 += $1.1 }
        XCTAssertEqual(screen, Data("hello world".utf8))
        XCTAssertTrue(h.changes.contains(.attached(pane: 1, mode: .replay, size: PaneSize(cols: 80, rows: 24), reset: false)))
    }

    func testServerInitiatedSnapshot() {
        let h = Harness()
        h.ready()
        h.attach(1)
        h.frame(.output, 1, Data("old".utf8))
        let stale = h.outputs[0].2
        h.changes = []
        h.attached(1, seq: 5000, snapshot: true, id: 0)
        h.frame(.snapshot, 1, Data("SNAP".utf8))
        h.frame(.snapshot, 1, Data())
        h.frame(.output, 1, Data("new".utf8))
        let changes = h.take()
        XCTAssertEqual(changes.count, 4)
        XCTAssertEqual(changes[0], .attached(pane: 1, mode: .snapshot, size: PaneSize(cols: 80, rows: 24), reset: true))
        guard case .snapshot(1, let data, .snapshot) = changes[1], case .snapshotEnd(1, let end) = changes[2],
            case .output(1, _, let after) = changes[3]
        else { return XCTFail("\(changes)") }
        XCTAssertEqual(data, Data("SNAP".utf8))
        XCTAssertEqual(end.seq, 5000)
        XCTAssertEqual(after.seq, 5003)
        h.send(.consumed(pane: 1, stale))
        h.advance(1)
        XCTAssertTrue(h.messages().isEmpty)
    }

    func testSnapshotIsAcknowledgedAndThenOutputWhenIdle() {
        let h = Harness()
        h.ready()
        h.attach(1)
        // The server dropped the backlog and restarts the pane by itself.
        h.attached(1, seq: 5000, snapshot: true, id: 0)
        h.frame(.snapshot, 1, Data("SNAP".utf8))
        h.frame(.snapshot, 1, Data())
        guard case .snapshotEnd(1, let end) = h.changes.last else { return XCTFail("\(h.changes)") }
        XCTAssertTrue(h.messages().isEmpty, "received is not consumed")
        h.send(.consumed(pane: 1, end))
        XCTAssertEqual(h.messages().map(\.ack), [.with { $0.pane = 1; $0.seq = 5000 }])
        h.changes = []
        h.frame(.output, 1, Data("more".utf8))
        h.send(.consumed(pane: 1, h.outputs[0].2))
        XCTAssertTrue(h.messages().isEmpty)
        h.advance(1)
        XCTAssertEqual(h.messages().map(\.ack), [.with { $0.pane = 1; $0.seq = 5004 }])
    }

    func testReloadHistoryAsksForASnapshot() {
        let h = Harness()
        h.ready()
        h.attach(1)
        h.frame(.output, 1, Data("abc".utf8))
        h.send(.loadHistory(pane: 1, lines: 50_000))
        let message = h.messages()[0]
        XCTAssertFalse(message.attach.hasHaveSeq)
        XCTAssertEqual(message.attach.historyLines, 50_000)
        h.changes = []
        h.frame(.output, 1, Data("d".utf8))
        XCTAssertEqual(h.outputs.map(\.2.seq), [4], "output keeps flowing until the reply")
    }

    func testDetachIgnoresLateOutputAndReplies() {
        let h = Harness()
        h.ready()
        h.send(.attach(pane: 1, size: PaneSize(cols: 80, rows: 24)))
        let first = h.messages()[0]
        h.send(.detach(pane: 1))
        h.send(.attach(pane: 1, size: PaneSize(cols: 80, rows: 24)))
        let second = h.messages()
        XCTAssertEqual(second.map(\.detach.pane), [1, 0])
        h.changes = []
        h.attached(1, seq: 3, id: first.id)
        h.frame(.output, 1, Data("late".utf8))
        XCTAssertTrue(h.changes.isEmpty)
        h.attached(1, seq: 9, id: second[1].id)
        h.frame(.output, 1, Data("x".utf8))
        XCTAssertEqual(h.outputs.map(\.2.seq), [10])
    }

    func testAttachErrorForgetsThePane() {
        let h = Harness(autoReconnect: true)
        h.ready()
        h.send(.attach(pane: 4, size: PaneSize(cols: 80, rows: 24)))
        h.server(.error(.with { $0.code = "no_such_pane"; $0.message = "gone" }), id: h.messages()[0].id)
        h.close()
        h.advance(1)
        h.ready()
        XCTAssertTrue(h.messages().isEmpty)
    }

    func testEventsKeepOrderWithOutput() {
        let h = Harness()
        h.ready()
        h.attach(1)
        let resized = Foo_V1_Event.with { $0.pane = 1; $0.resized = .with { $0.cols = 2; $0.rows = 3 } }
        h.frame(.output, 1, Data("a".utf8))
        h.server(.event(resized))
        h.frame(.output, 1, Data("b".utf8))
        XCTAssertEqual(h.changes.count, 3)
        XCTAssertEqual(h.changes[1], .event(resized))
    }

    func testResizeIsThrottledAndTheFinalSizeSent() {
        let h = Harness()
        h.ready()
        h.attach(1)
        h.advance(1)
        for cols in 81...90 {
            h.send(.resize(pane: 1, size: PaneSize(cols: UInt32(cols), rows: 24)))
            h.advance(0.004)
        }
        XCTAssertEqual(h.messages().map(\.resize.cols), [81], "one until 50 ms have passed")
        h.advance(1)
        XCTAssertEqual(h.messages().map(\.resize.cols), [90])
        XCTAssertNil(h.deadline)
    }

    func testPolicyRequestAndReply() {
        let h = Harness()
        h.ready()
        h.server(.policyRequest(.with { $0.pane = 2; $0.category = "open_links"; $0.detail = "u" }), id: 41)
        let id = Connection.PolicyRequestID(transport: 1, id: 41)
        XCTAssertEqual(h.changes.last, .policyRequest(id: id, pane: 2, category: "open_links", detail: "u"))
        _ = h.messages()
        h.send(.policyReply(id: id, allow: true))
        h.send(.policyReply(id: id, allow: true))
        let replies = h.messages()
        XCTAssertEqual(replies.map(\.id), [41])
        XCTAssertTrue(replies[0].policyReply.allow)
    }

    func testBadFrameDisconnects() {
        let h = Harness(autoReconnect: true)
        h.ready()
        h.bytes(Data([0]))
        XCTAssertEqual(h.state, .disconnected(.protocolError("bad_header")))
        XCTAssertFalse(h.running)
        XCTAssertNil(h.deadline)
    }

    func testStaleTransportIsIgnored() {
        let h = Harness()
        h.ready()
        let old = h.transport
        h.send(.disconnect)
        XCTAssertFalse(h.running)
        h.send(.connect)
        h.send(.received(transport: old, Data("FOO1\n".utf8)))
        h.send(.transportClosed(transport: old, status: 1, stderr: ""))
        XCTAssertEqual(h.state, .connecting)
        XCTAssertTrue(h.sent.filter { $0.kind == .control }.count <= 1)
    }

    func testFocusingAgainIsSentAgain() {
        let h = Harness()
        h.ready()
        h.attach(1)
        h.send(.focus(pane: 1))
        h.send(.focus(pane: 1))
        XCTAssertEqual(h.messages().map(\.focus.pane), [1, 1])
    }

    func testReportsFromBeforeADetachAreIgnored() {
        let h = Harness()
        h.ready()
        h.attach(1)
        h.frame(.output, 1, Data(count: 300_000))
        let old = h.outputs[0].2
        h.send(.detach(pane: 1))
        h.attach(1)
        h.frame(.output, 1, Data(count: 300_000))
        _ = h.messages()
        h.send(.consumed(pane: 1, old))
        h.advance(1)
        XCTAssertTrue(h.messages().isEmpty)
    }

    // MARK: Review findings

    func testEveryPendingAttachReplyIsApplied() {
        let h = Harness()
        h.ready()
        h.attach(1)
        h.frame(.output, 1, Data("abc".utf8))
        h.send(.attach(pane: 1, size: PaneSize(cols: 80, rows: 24)))
        h.send(.attach(pane: 1, size: PaneSize(cols: 90, rows: 24)))
        let ids = h.messages().map(\.id)
        h.frame(.output, 1, Data("de".utf8))
        h.attached(1, seq: 3, id: ids[0])
        h.frame(.output, 1, Data("de".utf8))
        h.attached(1, seq: 3, id: ids[1])
        h.frame(.output, 1, Data("de".utf8))
        h.frame(.output, 1, Data("fg".utf8))
        XCTAssertEqual(h.outputs.reduce(into: Data()) { $0 += $1.1 }, Data("abcdefg".utf8))
    }

    func testScreenTextRestartsThePane() {
        let h = Harness()
        h.send(.connect)
        h.bytes(Data("FOO1\n".utf8))
        h.hello(commit: "def")
        h.send(.attach(pane: 1, size: PaneSize(cols: 80, rows: 24)))
        let id = h.messages()[0].id
        h.changes = []
        h.server(.attached(.with { $0.pane = 1; $0.startSeq = 9; $0.mode = .screenText }), id: id)
        h.frame(.snapshot, 1, Data("text".utf8))
        h.frame(.snapshot, 1, Data())
        h.frame(.output, 1, Data("x".utf8))
        XCTAssertEqual(h.state, .ready)
        XCTAssertEqual(
            h.changes.first, .attached(pane: 1, mode: .screenText, size: PaneSize(cols: 0, rows: 0), reset: true))
        XCTAssertEqual(h.changes.dropFirst().first, .snapshot(pane: 1, Data("text".utf8), mode: .screenText))
        XCTAssertEqual(h.changes.count, 4, "\(h.changes)")
        XCTAssertEqual(h.outputs.map(\.2.seq), [10])
    }

    func testBackoffKeepsGrowingWhileTheLinkDropsAfterHello() {
        let h = Harness(autoReconnect: true)
        h.ready()
        var delays: [Double] = []
        for _ in 0..<4 {
            h.advance(1)
            h.close()
            delays.append(h.deadline! - h.now)
            h.advance(delays.last!)
            h.ready()
        }
        XCTAssertEqual(delays, [0.5, 1, 2, 4])
        h.advance(30)
        h.close()
        XCTAssertEqual(h.deadline! - h.now, 0.5, "a stable link starts over")
    }

    func testAutomaticAttemptTimesOutBeforeThePreamble() {
        let h = Harness(autoReconnect: true)
        h.ready()
        h.close()
        h.advance(0.5)
        XCTAssertTrue(h.running)
        h.advance(29)
        XCTAssertTrue(h.running)
        let first = h.transport
        h.advance(1)
        XCTAssertNotEqual(h.state, .connecting)
        XCTAssertFalse(h.running)
        h.advance(30)
        XCTAssertGreaterThan(h.transport, first)
    }

    func testInteractiveAttemptWaitsAndCanBeCancelled() {
        let h = Harness(autoReconnect: true)
        h.send(.connect)
        h.advance(3600)
        h.send(.wake)
        h.send(.networkChanged)
        XCTAssertEqual(h.transport, 1)
        XCTAssertTrue(h.running)
        h.send(.disconnect)
        XCTAssertFalse(h.running)
        XCTAssertNil(h.deadline)
    }

    func testWakeAndNetworkChangeRestartAnAutomaticAttempt() {
        for event in [Connection.Event.wake, .networkChanged] {
            let h = Harness(autoReconnect: true)
            h.ready()
            h.close()
            h.advance(0.5)
            let stuck = h.transport
            h.send(event)
            XCTAssertEqual(h.transport, stuck + 1)
            XCTAssertTrue(h.running)
            h.ready()
            XCTAssertEqual(h.state, .ready)
        }
    }

    func testAnOldApprovalCannotAnswerANewRequest() {
        let h = Harness()
        let ask = Foo_V1_PolicyRequest.with { $0.pane = 1; $0.category = "open_links" }
        h.ready()
        h.server(.policyRequest(ask), id: 1)
        let old = h.changes.compactMap {
            if case .policyRequest(let id, _, _, _) = $0 { return id }
            return nil
        }[0]
        h.changes = []
        h.send(.disconnect)
        XCTAssertEqual(h.changes.first, .policyWithdrawn(id: old))
        h.ready()
        h.server(.policyRequest(ask), id: 1)
        _ = h.messages()
        h.send(.policyReply(id: old, allow: true))
        XCTAssertTrue(h.messages().isEmpty)
    }

    // MARK: Reconnect

    func testNoReconnectByDefault() {
        let h = Harness()
        h.ready()
        h.close(255, "Timeout, server not responding.")
        XCTAssertEqual(h.state, .disconnected(.transport(status: 255, stderr: "Timeout, server not responding.")))
        XCTAssertNil(h.deadline)
        h.send(.wake)
        h.send(.networkChanged)
        h.advance(1000)
        XCTAssertFalse(h.running)
    }

    func testBackoffDoublesToThirtySeconds() {
        let h = Harness(autoReconnect: true)
        h.ready()
        var delays: [Double] = []
        for _ in 0..<9 {
            h.close()
            delays.append(h.deadline! - h.now)
            h.advance(delays.last!)
            XCTAssertTrue(h.running)
        }
        XCTAssertEqual(delays, [0.5, 1, 2, 4, 8, 16, 30, 30, 30])
        h.ready()
        h.advance(30)
        h.close()
        XCTAssertEqual(h.deadline! - h.now, 0.5, "a stable link starts over")
    }

    func testJitterShortensTheDelay() {
        let connection = Connection(
            configuration: .init(clientID: "t", ghosttyCommit: "c", autoReconnect: true, jitter: { 1 }))
        _ = connection.handle(.connect, now: 0)
        let effects = connection.handle(.transportClosed(transport: 1, status: 1, stderr: ""), now: 0)
        XCTAssertTrue(effects.contains(.setDeadline(0.4)), "\(effects)")
    }

    func testWakeAndNetworkChangeRetryAtOnce() {
        for event in [Connection.Event.wake, .networkChanged] {
            let h = Harness(autoReconnect: true)
            h.ready()
            h.close()
            h.send(event)
            XCTAssertTrue(h.running)
            XCTAssertFalse(h.interactive)
            XCTAssertEqual(h.deadline, h.now + 30, "only the attempt's own timeout")
        }
    }

    func testAuthenticationStopsRetries() {
        for stderr in [
            "user@h: Permission denied (publickey,password).", "Host key verification failed.",
            "@ WARNING: REMOTE HOST IDENTIFICATION HAS CHANGED! @", "Received disconnect: Too many authentication failures",
        ] {
            let h = Harness(autoReconnect: true)
            h.ready()
            h.close()
            h.advance(1)
            h.close(255, stderr)
            XCTAssertEqual(h.state, .disconnected(.authenticationRequired(stderr: stderr)))
            h.send(.wake)
            h.send(.setAutoReconnect(true))
            h.advance(100)
            XCTAssertFalse(h.running)
            h.send(.connect)
            XCTAssertTrue(h.interactive)
        }
    }

    func testPromptDuringAutomaticAttemptPauses() {
        let h = Harness(autoReconnect: true)
        h.send(.connect)
        h.send(.authenticationPrompted(transport: h.transport))
        XCTAssertTrue(h.running, "the user asked for this one")
        h.close()
        h.advance(1)
        h.send(.authenticationPrompted(transport: h.transport))
        XCTAssertFalse(h.running)
        XCTAssertEqual(h.state, .disconnected(.authenticationRequired(stderr: "")))
        XCTAssertNil(h.deadline)
    }

    func testExitStatuses() {
        let h = Harness(autoReconnect: true)
        h.send(.connect)
        h.close(3, "foo: no server is running")
        XCTAssertEqual(h.state, .disconnected(.noServer(stderr: "foo: no server is running")))
        XCTAssertNil(h.deadline)
        h.send(.connect)
        h.close(127, "not found")
        XCTAssertEqual(h.state, .disconnected(.notInstalled(stderr: "not found")))
        XCTAssertNil(h.deadline)
        // A server that was there is probably restarting.
        h.ready()
        h.close(0, "")
        h.advance(1)
        h.close(3, "")
        XCTAssertNotNil(h.deadline)
    }

    func testToggle() {
        let h = Harness()
        h.ready()
        h.close()
        h.send(.setAutoReconnect(true))
        XCTAssertNotNil(h.deadline)
        h.send(.setAutoReconnect(false))
        XCTAssertNil(h.deadline)
        h.advance(100)
        XCTAssertFalse(h.running)
        h.send(.setAutoReconnect(true))
        h.send(.disconnect)
        h.send(.setAutoReconnect(true))
        XCTAssertNil(h.deadline, "the user disconnected")
        XCTAssertEqual(h.state, .disconnected(.userRequested))
    }

    func testStderrIsBounded() {
        let h = Harness()
        h.send(.connect)
        h.close(1, String(repeating: "x", count: 100_000) + "end")
        guard case .disconnected(.transport(_, let stderr)) = h.state else { return XCTFail() }
        XCTAssertLessThanOrEqual(stderr.utf8.count, 4096)
        XCTAssertTrue(stderr.hasSuffix("end"))
    }
}
