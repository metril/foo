import Foundation

/// When one key's bytes reached each stage of the host-managed path. Only the
/// benchmark creates one; everywhere else the hooks are nil.
final class StageTrace: @unchecked Sendable {
    enum Stage: Int, CaseIterable {
        case input, ptyWrite, ptyRead, written

        var name: String { ["receive_buffer", "pty_write", "pty_read", "write_buffer_return"][rawValue] }
    }

    private let lock = NSLock()
    private var marks = [UInt64](repeating: 0, count: Stage.allCases.count)

    func reset() {
        lock.lock()
        for index in marks.indices { marks[index] = 0 }
        lock.unlock()
    }

    /// Keeps the first time since `reset`.
    func mark(_ stage: Stage) {
        let now = DispatchTime.now().uptimeNanoseconds
        lock.lock()
        if marks[stage.rawValue] == 0 { marks[stage.rawValue] = now }
        lock.unlock()
    }

    /// Zero for a stage not reached.
    func time(_ stage: Stage) -> UInt64 {
        lock.lock()
        defer { lock.unlock() }
        return marks[stage.rawValue]
    }
}

/// Nearest-rank percentile of `sorted`, with `p` from 0 to 1.
func percentile(_ sorted: [Double], _ p: Double) -> Double? {
    if sorted.isEmpty { return nil }
    let rank = Int((Double(sorted.count) * p).rounded(.up))
    return sorted[min(max(rank, 1), sorted.count) - 1]
}

/// `argument` as one word for a POSIX shell.
func shellQuote(_ argument: String) -> String {
    "'" + argument.replacingOccurrences(of: "'", with: "'\\''") + "'"
}
