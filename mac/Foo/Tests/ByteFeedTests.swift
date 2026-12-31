import Foundation
import XCTest

private final class Recorder: @unchecked Sendable {
    private let lock = NSLock()
    private var data: [UInt8] = []
    private var calls = 0

    func add(_ bytes: UnsafeBufferPointer<UInt8>) {
        lock.lock()
        data.append(contentsOf: bytes)
        calls += 1
        lock.unlock()
    }

    var bytes: [UInt8] { lock.lock(); defer { lock.unlock() }; return data }
    var callCount: Int { lock.lock(); defer { lock.unlock() }; return calls }
}

final class ByteFeedTests: XCTestCase {
    private func flush(_ feed: ByteFeed) {
        let done = expectation(description: "flushed")
        feed.perform { done.fulfill() }
        wait(for: [done], timeout: 5)
    }

    func testOrderSurvivesWrappingAndBackpressure() {
        let out = Recorder()
        let feed = ByteFeed(capacity: 64, maxChunk: 16) { out.add($0) }
        let input = (0..<10_000).map { UInt8(truncatingIfNeeded: $0 &* 31) }
        var offset = 0
        while offset < input.count {
            let end = min(offset + 1 + offset % 97, input.count)
            XCTAssertTrue(feed.append(Array(input[offset..<end])))
            offset = end
        }
        flush(feed)
        XCTAssertEqual(out.bytes, input)
    }

    func testQueuedChunksAreCombined() {
        let out = Recorder()
        let gate = DispatchSemaphore(value: 0)
        let entered = DispatchSemaphore(value: 0)
        var first = true
        let feed = ByteFeed(capacity: 1024) {
            if first {
                first = false
                entered.signal()
                gate.wait()
            }
            out.add($0)
        }
        feed.append([1])
        entered.wait()
        for byte: UInt8 in 2...9 { feed.append([byte]) }
        gate.signal()
        flush(feed)
        XCTAssertEqual(out.bytes, Array(1...9))
        XCTAssertEqual(out.callCount, 2)
    }

    func testFullFeedReportsSpaceOnce() {
        let gate = DispatchSemaphore(value: 0)
        let space = expectation(description: "space")
        let feed = ByteFeed(capacity: 8) { _ in gate.wait() }
        feed.append([UInt8](repeating: 0, count: 8))
        var called = false
        let result = feed.fill(onSpace: { space.fulfill() }) { _ in
            called = true
            return 0
        }
        XCTAssertNil(result)
        XCTAssertFalse(called)
        gate.signal()
        wait(for: [space], timeout: 5)
        XCTAssertEqual(feed.queuedCount, 0)
    }

    func testCloseReleasesBlockedProducerAndStopsSink() {
        let out = Recorder()
        let gate = DispatchSemaphore(value: 0)
        let entered = DispatchSemaphore(value: 0)
        let feed = ByteFeed(capacity: 8) {
            entered.signal()
            gate.wait()
            out.add($0)
        }
        let producerDone = expectation(description: "producer")
        DispatchQueue.global().async {
            XCTAssertFalse(feed.append([UInt8](repeating: 1, count: 100)))
            producerDone.fulfill()
        }
        entered.wait()
        let closed = expectation(description: "closed")
        feed.close(completionQueue: .global()) { closed.fulfill() }
        wait(for: [producerDone], timeout: 5)
        gate.signal()
        wait(for: [closed], timeout: 5)
        let calls = out.callCount
        XCTAssertEqual(calls, 1)
        XCTAssertFalse(feed.append([2]))
        feed.perform { XCTFail("performed after close") }
        Thread.sleep(forTimeInterval: 0.05)
        XCTAssertEqual(out.callCount, calls)
    }
}
