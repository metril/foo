import Foundation

/// Decides when to attach again for older lines. Feed it the terminal's
/// scrollbar as it changes. Counts are in rows.
struct HistoryPager {
    struct Scrollbar: Equatable, Sendable {
        var total: Int
        /// The first row in view.
        var offset: Int
        /// Rows in view.
        var len: Int
    }

    /// What the server sends when asked for nothing in particular.
    static let serverDefault: UInt32 = 2_000
    /// The last is the most the server keeps.
    static let levels: [UInt32] = [serverDefault, 10_000, 50_000, 100_000]

    private(set) var requested: UInt32
    /// What was asked for before the load that is under way.
    private var before: UInt32?
    private var previous: Scrollbar?
    /// A server of another Ghostty commit redraws from text, which would flicker.
    var unavailable = false

    var loading: Bool { before != nil }

    init(requested: UInt32 = 0) {
        self.requested = requested == 0 ? Self.serverDefault : requested
    }

    /// The history to attach with now, if any.
    mutating func scrolled(_ bar: Scrollbar, ready: Bool, selection: Bool) -> UInt32? {
        defer { previous = bar }
        // Only the user moves the view up: output never does, and the alternate
        // screen has nowhere to move. Loading would drop a selection, so it
        // waits. Far fewer rows than were asked for are all the server has.
        guard ready, !selection, !unavailable, !loading,
              let previous, bar.offset < previous.offset,
              bar.offset + bar.len < bar.total, bar.offset <= 2 * bar.len,
              bar.total >= Int(requested) / 10 * 9,
              let next = Self.levels.first(where: { $0 > requested })
        else { return nil }
        return load(next)
    }

    /// For the menu.
    mutating func loadAll(ready: Bool) -> UInt32? {
        guard ready, !loading else { return nil }
        return load(Self.levels[Self.levels.count - 1])
    }

    private mutating func load(_ lines: UInt32) -> UInt32 {
        before = requested
        requested = lines
        return lines
    }

    /// The snapshot is on screen, or could not be.
    mutating func loaded() {
        before = nil
    }

    mutating func disconnected() {
        requested = before ?? requested
        before = nil
        previous = nil
    }

    /// The rows under the view, which a restore has to keep there. `last` is
    /// from the latest frame and `total` from now: output since then does not
    /// move a view that is scrolled up.
    static func rowsBelow(_ last: Scrollbar?, total: Int) -> Int {
        guard let last, last.offset + last.len < last.total else { return 0 }
        return max(0, total - last.offset - last.len)
    }

    /// Ghostty scrolls by at most an `Int16` at a time.
    static func steps(_ rows: Int) -> [Int] {
        let most = Int(Int16.max)
        return stride(from: 0, to: rows, by: most).map { min(most, rows - $0) }
    }

    /// The number of rows, given whether row `n` exists. Row 0 does.
    static func countRows(_ exists: (Int) -> Bool) -> Int {
        var low = 0, high = 1
        while exists(high) {
            low = high
            high *= 2
        }
        while high - low > 1 {
            let middle = (low + high) / 2
            if exists(middle) { low = middle } else { high = middle }
        }
        return high
    }
}

/// The latest scrollbar, readable from any thread.
final class ScrollPosition: @unchecked Sendable {
    private let lock = NSLock()
    private var bar: HistoryPager.Scrollbar?

    var value: HistoryPager.Scrollbar? {
        get { lock.lock(); defer { lock.unlock() }; return bar }
        set { lock.lock(); bar = newValue; lock.unlock() }
    }
}
