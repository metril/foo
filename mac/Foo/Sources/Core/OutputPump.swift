import FooCore
import Foundation

/// Moves a pane's output into its feed, in order, without ever blocking. Use it
/// from one serial queue. While `blocked`, stop reading from the server.
final class OutputPump: @unchecked Sendable {
    private enum Step {
        case bytes(Data, OutputPosition?)
        case perform(@Sendable () -> Void)
    }

    private let queue: DispatchQueue
    private let feed: ByteFeed
    private var steps: [Step] = []
    /// Reached the feed but not yet reported as taken by the terminal.
    private var accepted: OutputPosition?
    private var reporting = false
    /// A block is queued on the feed. Nothing more goes in until it has run:
    /// the feed may hand bytes accepted later to the sink before it, and a
    /// restored snapshot would then wipe them out.
    private var waiting = false

    private(set) var blocked = false {
        didSet { if blocked != oldValue { onBlocked?(blocked) } }
    }

    var onBlocked: ((Bool) -> Void)?
    /// The terminal has taken everything up to this position.
    var onConsumed: ((OutputPosition) -> Void)?

    init(feed: ByteFeed, queue: DispatchQueue) {
        self.feed = feed
        self.queue = queue
    }

    func write(_ data: Data, end: OutputPosition? = nil) {
        steps.append(.bytes(data, end))
        drain()
    }

    /// Runs `block` on the feed's queue, after the bytes written before it and
    /// before any written after.
    func perform(_ block: @escaping @Sendable () -> Void) {
        steps.append(.perform(block))
        drain()
    }

    func drain() {
        if waiting {
            if feed.isClosed { close() }
            return
        }
        var done = 0
        var full = false
        while done < steps.count && !full {
            switch steps[done] {
            case .perform(let block):
                waiting = true
                full = true
                done += 1
                feed.perform { [weak self, queue] in
                    block()
                    queue.async {
                        self?.waiting = false
                        self?.drain()
                    }
                }
            case .bytes(let data, let end):
                var rest = data[...]
                while !rest.isEmpty {
                    let count = feed.fill(onSpace: { [weak self, queue] in queue.async { self?.drain() } }) { free in
                        let count = min(free.count, rest.count)
                        rest.withUnsafeBytes {
                            free.copyMemory(from: UnsafeRawBufferPointer(rebasing: $0[..<count]))
                        }
                        return count
                    }
                    guard let count else { break }
                    rest = rest.dropFirst(count)
                }
                if rest.isEmpty {
                    if let end { accepted = end }
                    done += 1
                } else if feed.isClosed {
                    return close()
                } else {
                    steps[done] = .bytes(Data(rest), end)
                    full = true
                }
            }
        }
        steps.removeFirst(done)
        blocked = full
        report()
    }

    private func close() {
        steps = []
        waiting = false
        blocked = false
    }

    /// At most one report is in flight, however many chunks arrive.
    private func report() {
        guard !reporting, let position = accepted else { return }
        accepted = nil
        reporting = true
        feed.perform { [weak self, queue] in
            queue.async {
                guard let self else { return }
                self.reporting = false
                self.onConsumed?(position)
                self.report()
            }
        }
    }
}
