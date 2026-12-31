import Foundation

/// Bounded ring buffer between byte producers and one serial consumer queue.
///
/// Producers write straight into the ring and the sink reads straight out of it,
/// so output is never copied or allocated per chunk, and whatever has piled up
/// reaches the sink as one call.
final class ByteFeed: @unchecked Sendable {
    typealias Sink = @Sendable (UnsafeBufferPointer<UInt8>) -> Void

    static let defaultCapacity = 4 << 20
    static let defaultMaxChunk = 256 << 10

    private let capacity: Int
    private let maxChunk: Int
    private let sink: Sink
    private let storage: UnsafeMutableRawPointer
    private let queue = DispatchQueue(label: "spike.byte-feed", qos: .userInitiated)
    private let lock = NSCondition()

    // Guarded by `lock`. `head` and `tail` count all bytes ever consumed and produced.
    private var head = 0
    private var tail = 0
    private var draining = false
    private var closed = false
    private var spaceHandler: (() -> Void)?

    init(capacity: Int = ByteFeed.defaultCapacity,
         maxChunk: Int = ByteFeed.defaultMaxChunk,
         sink: @escaping Sink) {
        precondition(capacity > 0 && maxChunk > 0)
        self.capacity = capacity
        self.maxChunk = maxChunk
        self.sink = sink
        storage = .allocate(byteCount: capacity, alignment: 16)
    }

    deinit { storage.deallocate() }

    /// Bytes accepted but not yet handed to the sink.
    var queuedCount: Int {
        lock.lock()
        defer { lock.unlock() }
        return tail - head
    }

    /// Lets `body` fill the free space in place and returns what it returned:
    /// the number of bytes written, or a value <= 0 for none. `body` must not
    /// block. Returns nil without calling `body` when the feed is full (then
    /// `onSpace` runs once, when there is room) or closed (then it never runs).
    func fill(onSpace: @escaping () -> Void, _ body: (UnsafeMutableRawBufferPointer) -> Int) -> Int? {
        lock.lock()
        defer { lock.unlock() }
        if closed { return nil }
        let free = freeRegion()
        if free.count == 0 {
            spaceHandler = onSpace
            return nil
        }
        let count = body(free)
        if count > 0 { commit(count) }
        return count
    }

    /// Copies `bytes` in, waiting while the feed is full. Never call this on the
    /// main thread: the sink may need the main thread to make progress.
    /// Returns false if the feed closed before everything was accepted.
    @discardableResult
    func append(_ bytes: UnsafeRawBufferPointer) -> Bool {
        lock.lock()
        defer { lock.unlock() }
        var offset = 0
        while offset < bytes.count {
            if closed { return false }
            let free = freeRegion()
            if free.count == 0 {
                lock.wait()
                continue
            }
            let count = min(free.count, bytes.count - offset)
            free.copyMemory(from: UnsafeRawBufferPointer(rebasing: bytes[offset..<offset + count]))
            commit(count)
            offset += count
        }
        return !closed
    }

    @discardableResult
    func append(_ bytes: [UInt8]) -> Bool {
        bytes.withUnsafeBytes { append($0) }
    }

    /// Runs `block` on the consumer queue after every byte accepted before this
    /// call has reached the sink. Dropped if the feed is closed.
    func perform(_ block: @escaping @Sendable () -> Void) {
        lock.lock()
        defer { lock.unlock() }
        if closed { return }
        let target = tail
        queue.async { [self] in
            while consume(upTo: target) {}
            if !isClosed { block() }
        }
    }

    /// Stops accepting bytes, drops what is queued and calls `completion` on
    /// `completionQueue` once the sink can no longer be running. Never blocks.
    func close(completionQueue: DispatchQueue = .main, completion: @escaping () -> Void) {
        lock.lock()
        closed = true
        spaceHandler = nil
        lock.broadcast()
        lock.unlock()
        queue.async { completionQueue.async(execute: completion) }
    }

    private var isClosed: Bool {
        lock.lock()
        defer { lock.unlock() }
        return closed
    }

    /// Contiguous free space at the tail. Caller holds `lock`.
    private func freeRegion() -> UnsafeMutableRawBufferPointer {
        let start = tail % capacity
        let count = min(capacity - (tail - head), capacity - start)
        return UnsafeMutableRawBufferPointer(start: storage + start, count: count)
    }

    /// Publishes `count` new bytes and schedules the consumer. Caller holds `lock`.
    private func commit(_ count: Int) {
        tail += count
        if !draining {
            draining = true
            queue.async { [self] in drain() }
        }
    }

    /// One sink call per dispatch, so `perform` and `close` get a turn during a flood.
    private func drain() {
        _ = consume(upTo: .max)
        lock.lock()
        if closed || head == tail {
            draining = false
        } else {
            queue.async { [self] in drain() }
        }
        lock.unlock()
    }

    /// Hands one contiguous chunk to the sink. Runs only on `queue`.
    private func consume(upTo limit: Int) -> Bool {
        lock.lock()
        let start = head % capacity
        let count = min(min(tail, limit) - head, capacity - start, maxChunk)
        if closed || count <= 0 {
            lock.unlock()
            return false
        }
        lock.unlock()

        // Producers only write past `tail`, so this region is stable unlocked.
        let pointer = (storage + start).assumingMemoryBound(to: UInt8.self)
        sink(UnsafeBufferPointer(start: pointer, count: count))

        lock.lock()
        head += count
        let handler = spaceHandler
        spaceHandler = nil
        lock.broadcast()
        lock.unlock()
        handler?()
        return true
    }
}
