import Foundation
import XCTest

@testable import FooCore

final class PaneStreamTests: XCTestCase {
    func testReplayThenOutputTracksPosition() {
        var stream = PaneStream()
        XCTAssertNil(stream.haveSeq)
        XCTAssertTrue(stream.attached(startSeq: 100, snapshot: false))
        let delivered = stream.output(Data("abc".utf8))
        XCTAssertEqual(delivered?.data, Data("abc".utf8))
        XCTAssertEqual(delivered?.end.seq, 103)
        XCTAssertEqual(stream.haveSeq, 103)
    }

    func testOutputBeforeAttachedIsIgnored() {
        var stream = PaneStream()
        XCTAssertNil(stream.output(Data("x".utf8)))
    }

    func testReconnectDropsOverlapAndKeepsEpoch() {
        var stream = PaneStream()
        _ = stream.attached(startSeq: 0, snapshot: false)
        let first = stream.output(Data("abcdef".utf8))!
        stream.disconnected()
        XCTAssertEqual(stream.haveSeq, 6)
        XCTAssertNil(stream.output(Data("zz".utf8)))
        XCTAssertFalse(stream.attached(startSeq: 4, snapshot: false))
        XCTAssertNil(stream.output(Data("e".utf8)))
        let next = stream.output(Data("fgh".utf8))!
        XCTAssertEqual(next.data, Data("gh".utf8))
        XCTAssertEqual(next.end, OutputPosition(epoch: first.end.epoch, seq: 8))
    }

    func testGapResets() {
        var stream = PaneStream()
        _ = stream.attached(startSeq: 0, snapshot: false)
        let first = stream.output(Data("ab".utf8))!
        stream.disconnected()
        XCTAssertTrue(stream.attached(startSeq: 50, snapshot: false))
        XCTAssertNotEqual(stream.output(Data("c".utf8))!.end.epoch, first.end.epoch)
    }

    func testSnapshotRestartsAndInterruptedSnapshotForgetsPosition() {
        var stream = PaneStream()
        _ = stream.attached(startSeq: 0, snapshot: false)
        _ = stream.output(Data("ab".utf8))
        XCTAssertTrue(stream.attached(startSeq: 1000, snapshot: true))
        XCTAssertNil(stream.haveSeq)
        XCTAssertNil(stream.output(Data("x".utf8)))
        XCTAssertFalse(stream.snapshot(Data("s".utf8))!.done)
        stream.disconnected()
        XCTAssertNil(stream.haveSeq)
        _ = stream.attached(startSeq: 2000, snapshot: true)
        _ = stream.snapshot(Data("s".utf8))
        let end = stream.snapshot(Data())!
        XCTAssertTrue(end.done)
        XCTAssertEqual(end.position.seq, 2000)
        XCTAssertEqual(stream.haveSeq, 2000)
        XCTAssertNil(stream.snapshot(Data("stray".utf8)))
    }

    func testAcknowledgesEvery256KiBOfConsumedOutput() {
        var stream = PaneStream()
        _ = stream.attached(startSeq: 10, snapshot: false)
        let a = stream.output(Data(count: 200_000))!
        XCTAssertNil(stream.consumed(a.end))
        XCTAssertTrue(stream.hasUnacknowledged)
        let b = stream.output(Data(count: 100_000))!
        XCTAssertEqual(stream.consumed(b.end), 300_010)
        XCTAssertFalse(stream.hasUnacknowledged)
        XCTAssertNil(stream.takeAcknowledgement())
    }

    func testIdleAcknowledgementAndReceivedIsNotConsumed() {
        var stream = PaneStream()
        _ = stream.attached(startSeq: 0, snapshot: false)
        let a = stream.output(Data(count: 10))!
        _ = stream.output(Data(count: 1 << 20))
        XCTAssertNil(stream.takeAcknowledgement())
        XCTAssertNil(stream.consumed(a.end))
        XCTAssertEqual(stream.takeAcknowledgement(), 10)
    }

    func testStaleAndImpossiblePositionsAreIgnored() {
        var stream = PaneStream()
        _ = stream.attached(startSeq: 0, snapshot: false)
        let old = stream.output(Data(count: 10))!
        _ = stream.attached(startSeq: 500, snapshot: true)
        _ = stream.snapshot(Data())
        XCTAssertNil(stream.consumed(old.end))
        XCTAssertNil(stream.takeAcknowledgement())
        XCTAssertNil(stream.consumed(OutputPosition(epoch: stream.epoch, seq: 9999)))
        XCTAssertNil(stream.takeAcknowledgement())
    }

    /// The server waits for this before it resumes a pane it restarted.
    func testAConsumedSnapshotIsAcknowledgedAtOnceAndOnlyOnce() {
        var stream = PaneStream()
        _ = stream.attached(startSeq: 500, snapshot: true)
        XCTAssertNil(stream.consumed(OutputPosition(epoch: stream.epoch, seq: 500)), "not complete yet")
        let end = stream.snapshot(Data())!.position
        XCTAssertNil(stream.takeAcknowledgement(), "not consumed yet")
        XCTAssertEqual(stream.consumed(end), 500)
        XCTAssertNil(stream.consumed(end))
        XCTAssertNil(stream.takeAcknowledgement())
    }

    func testAReportPastTheSnapshotAcknowledgesAtOnceToo() {
        var stream = PaneStream()
        _ = stream.attached(startSeq: 500, snapshot: true)
        _ = stream.snapshot(Data())
        let output = stream.output(Data(count: 10))!
        XCTAssertEqual(stream.consumed(output.end), 510)
        XCTAssertFalse(stream.hasUnacknowledged)
    }
}
