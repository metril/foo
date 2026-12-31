import Foundation
import XCTest

final class SupportTests: XCTestCase {
    func testPercentile() {
        XCTAssertNil(percentile([], 0.5))
        XCTAssertEqual(percentile([7], 0.99), 7)
        let values = (1...100).map(Double.init)
        XCTAssertEqual(percentile(values, 0.5), 50)
        XCTAssertEqual(percentile(values, 0.95), 95)
        XCTAssertEqual(percentile(values, 0.99), 99)
    }

    func testShellQuote() {
        XCTAssertEqual(shellQuote("a b"), "'a b'")
        XCTAssertEqual(shellQuote("it's $x"), "'it'\\''s $x'")
    }

    func testStageTraceKeepsTheFirstMark() {
        let trace = StageTrace()
        trace.mark(.ptyRead)
        let first = trace.time(.ptyRead)
        trace.mark(.ptyRead)
        XCTAssertEqual(trace.time(.ptyRead), first)
        XCTAssertEqual(trace.time(.input), 0)
        trace.reset()
        XCTAssertEqual(trace.time(.ptyRead), 0)
    }
}
