import Foundation
import XCTest

private final class Output: @unchecked Sendable {
    private let lock = NSLock()
    private var data: [UInt8] = []

    func add(_ bytes: UnsafeBufferPointer<UInt8>) {
        lock.lock()
        data.append(contentsOf: bytes)
        lock.unlock()
    }

    var text: String { lock.lock(); defer { lock.unlock() }; return String(decoding: data, as: UTF8.self) }
}

final class PTYProcessTests: XCTestCase {
    private let output = Output()
    private var feed: ByteFeed!

    override func setUp() {
        feed = ByteFeed { [output] in output.add($0) }
    }

    private func launch(_ script: String, columns: UInt16 = 80, rows: UInt16 = 24) throws -> PTYProcess {
        try PTYProcess(path: "/bin/sh", arguments: ["-c", script],
                       environment: ["PATH": "/usr/bin:/bin"], columns: columns, rows: rows)
    }

    private func start(_ process: PTYProcess) -> (XCTestExpectation, () -> PTYProcess.Exit?) {
        let exited = expectation(description: "exit")
        var result: PTYProcess.Exit?
        process.start(feed: feed) { exit in
            result = exit
            exited.fulfill()
        }
        return (exited, { result })
    }

    private func waitForOutput(_ needle: String, file: StaticString = #filePath, line: UInt = #line) {
        let deadline = Date().addingTimeInterval(5)
        while !output.text.contains(needle) && Date() < deadline {
            Thread.sleep(forTimeInterval: 0.01)
        }
        XCTAssertTrue(output.text.contains(needle), "got \(output.text.debugDescription)", file: file, line: line)
    }

    func testEchoAndExitStatus() throws {
        let process = try launch("stty -echo; echo ready; read line; echo \"got $line\"; exit 3")
        let (exited, result) = start(process)
        waitForOutput("ready")
        process.write("ping\n")
        waitForOutput("got ping")
        wait(for: [exited], timeout: 5)
        XCTAssertEqual(result()?.code, 3)
    }

    func testResize() throws {
        let process = try launch("stty size; read line; stty size", columns: 80, rows: 24)
        let (exited, _) = start(process)
        waitForOutput("24 80")
        process.resize(columns: 100, rows: 30)
        process.write("\n")
        waitForOutput("30 100")
        wait(for: [exited], timeout: 5)
    }

    func testLargeInputArrivesWhole() throws {
        let process = try launch("stty raw -echo; echo ready; head -c 1000000 | wc -c")
        let (exited, _) = start(process)
        waitForOutput("ready")
        process.write(String(repeating: "x", count: 1_000_000))
        waitForOutput("1000000")
        wait(for: [exited], timeout: 5)
    }

    func testTerminateStopsAFloodingChild() throws {
        let process = try launch("exec yes")
        let (exited, result) = start(process)
        waitForOutput("y")
        process.terminate()
        wait(for: [exited], timeout: 5)
        XCTAssertEqual(result()?.code, 129)
    }
}

final class PendingInputTests: XCTestCase {
    func testPartialWritesKeepOrderAndBoundStorage() {
        var pending = PendingInput()
        var sent: [UInt8] = []
        var expected: [UInt8] = []
        var reported = 0
        for round in 0..<200 {
            let chunk = (0..<(round % 37)).map { UInt8(truncatingIfNeeded: round &+ $0) }
            pending.append(chunk)
            expected += chunk
            // Up to two short writes, then "would block".
            var writes = 0
            reported += pending.drain { bytes in
                writes += 1
                if writes > 2 { return -1 }
                let n = min(bytes.count, 1 + round % 7)
                sent += bytes.prefix(n)
                return n
            }
            XCTAssertLessThanOrEqual(pending.storage.count, max(1, 2 * pending.count))
            XCTAssertEqual(reported + pending.count, expected.count)
        }
        _ = pending.drain { bytes in
            sent += bytes
            return bytes.count
        }
        XCTAssertTrue(pending.isEmpty)
        XCTAssertTrue(pending.storage.isEmpty)
        XCTAssertEqual(sent, expected)
    }
}
