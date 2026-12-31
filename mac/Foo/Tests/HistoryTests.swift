import XCTest

final class HistoryPagerTests: XCTestCase {
    private func bar(_ total: Int, _ offset: Int, _ len: Int = 24) -> HistoryPager.Scrollbar {
        .init(total: total, offset: offset, len: len)
    }

    /// At the bottom of `total` rows, then moved up to `offset`.
    private func scroll(_ pager: inout HistoryPager, _ total: Int, to offset: Int,
                        ready: Bool = true, selection: Bool = false) -> UInt32? {
        _ = pager.scrolled(bar(total, total - 24), ready: ready, selection: selection)
        return pager.scrolled(bar(total, offset), ready: ready, selection: selection)
    }

    func testLoadsInStepsNearTheTop() {
        var pager = HistoryPager(requested: 0)
        for (total, next) in [(2024, 10_000), (10_024, 50_000), (50_024, 100_000)] as [(Int, UInt32)] {
            XCTAssertNil(scroll(&pager, total, to: 1000))
            XCTAssertEqual(scroll(&pager, total, to: 30), next)
            pager.loaded()
        }
        XCTAssertNil(scroll(&pager, 100_024, to: 0))
    }

    func testOneAtATime() {
        var pager = HistoryPager(requested: 0)
        XCTAssertEqual(scroll(&pager, 2024, to: 10), 10_000)
        XCTAssertTrue(pager.loading)
        XCTAssertNil(scroll(&pager, 2024, to: 5))
        XCTAssertNil(pager.loadAll(ready: true))
    }

    func testStopsWhenTheServerHasNoMore() {
        // Less came than was asked for.
        var pager = HistoryPager(requested: 0)
        XCTAssertNil(scroll(&pager, 500, to: 0))
        XCTAssertEqual(scroll(&pager, 2024, to: 0), 10_000)
        pager.loaded()
        XCTAssertNil(scroll(&pager, 3000, to: 0))
    }

    func testNeverForOutputAlternateScreenDisconnectOrSelection() {
        var pager = HistoryPager(requested: 0)
        // Output at the bottom of a short history.
        for total in 2000...2100 { XCTAssertNil(pager.scrolled(bar(total, total - 24), ready: true, selection: false)) }
        // The alternate screen has no history, and leaving it moves down.
        XCTAssertNil(pager.scrolled(bar(24, 0), ready: true, selection: false))
        XCTAssertNil(pager.scrolled(bar(2100, 2076), ready: true, selection: false))
        // Output while scrolled up leaves the offset alone.
        pager = HistoryPager(requested: 0)
        XCTAssertNil(pager.scrolled(bar(2024, 30), ready: true, selection: false))
        XCTAssertNil(pager.scrolled(bar(2030, 30), ready: true, selection: false))
        XCTAssertNil(scroll(&pager, 2024, to: 0, ready: false))
        XCTAssertNil(scroll(&pager, 2024, to: 0, selection: true))
        XCTAssertEqual(scroll(&pager, 2024, to: 0), 10_000)
    }

    func testAFailedLoadIsTriedAgain() {
        var pager = HistoryPager(requested: 0)
        XCTAssertEqual(scroll(&pager, 2024, to: 0), 10_000)
        pager.disconnected()
        XCTAssertEqual(scroll(&pager, 2024, to: 0), 10_000)
    }

    func testTheMenuLoadsEverything() {
        var pager = HistoryPager(requested: 0)
        XCTAssertNil(pager.loadAll(ready: false))
        XCTAssertEqual(pager.loadAll(ready: true), 100_000)
        pager.loaded()
        XCTAssertNil(scroll(&pager, 90_024, to: 0))
    }

    func testScreenTextIsNotLoadedByItself() {
        var pager = HistoryPager(requested: 0)
        pager.unavailable = true
        XCTAssertNil(scroll(&pager, 2024, to: 0))
    }

    func testRowsBelowTheView() {
        XCTAssertEqual(HistoryPager.rowsBelow(nil, total: 100), 0)
        XCTAssertEqual(HistoryPager.rowsBelow(bar(100, 76), total: 100), 0)
        // Output has arrived since the last frame.
        XCTAssertEqual(HistoryPager.rowsBelow(bar(100, 10), total: 130), 96)
        XCTAssertEqual(HistoryPager.steps(70_000), [32_767, 32_767, 4466])
        XCTAssertEqual(HistoryPager.steps(0), [])
    }

    func testCountsRows() {
        for rows in [1, 2, 24, 4097, 100_000] {
            var probes = 0
            XCTAssertEqual(HistoryPager.countRows { probes += 1; return $0 < rows }, rows)
            XCTAssertLessThan(probes, 40)
        }
    }
}
