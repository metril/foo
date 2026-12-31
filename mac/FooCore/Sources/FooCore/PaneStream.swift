import Foundation

/// A place in a pane's output. `epoch` changes whenever the screen is restarted,
/// so that reports about the old screen are ignored.
public struct OutputPosition: Equatable, Sendable {
    public var epoch: Int
    /// The position after the last byte, counted from the pane's start.
    public var seq: UInt64

    public init(epoch: Int, seq: UInt64) {
        self.epoch = epoch
        self.seq = seq
    }
}

/// Position bookkeeping for one pane, kept across reconnects.
///
/// Two positions matter. *Received* is where the next byte goes: it becomes
/// `have_seq`, so the app must apply every byte it is handed. *Consumed* is how
/// far the terminal has processed, as reported by the app. Only consumed output
/// is acknowledged, so a slow renderer holds the server back.
public struct PaneStream: Sendable {
    public static let acknowledgeEvery: UInt64 = 256 << 10

    public private(set) var epoch: Int
    private var received: UInt64?
    private var consumedSeq: UInt64 = 0
    private var acknowledged: UInt64 = 0
    /// Replayed bytes the app already has.
    private var skip: UInt64 = 0
    private var receivingSnapshot = false
    /// A snapshot the server has not been told about. It sends nothing more
    /// for a pane it restarted until it hears.
    private var owesSnapshot = false
    /// Attached on the current connection.
    public private(set) var isLive = false

    public init(epoch: Int = 0) {
        self.epoch = epoch
    }

    /// What to send as `Attach.have_seq`.
    public var haveSeq: UInt64? { receivingSnapshot ? nil : received }

    public var hasUnacknowledged: Bool { consumedSeq > acknowledged }

    /// Handles `Attached`. True when the terminal must be cleared first.
    public mutating func attached(startSeq: UInt64, snapshot: Bool) -> Bool {
        let resumes = !snapshot && !receivingSnapshot && received.map { startSeq <= $0 } == true
        isLive = true
        receivingSnapshot = snapshot
        owesSnapshot = snapshot
        acknowledged = startSeq
        if resumes {
            skip = received! - startSeq
        } else {
            epoch += 1
            received = startSeq
            consumedSeq = startSeq
            skip = 0
        }
        return !resumes
    }

    /// The new part of an OUTPUT payload, or nil if there is none.
    public mutating func output(_ data: Data) -> (data: Data, end: OutputPosition)? {
        guard isLive, !receivingSnapshot, let position = received else { return nil }
        var data = data
        if skip > 0 {
            let dropped = Int(min(skip, UInt64(data.count)))
            data = data.dropFirst(dropped)
            skip -= UInt64(dropped)
        }
        if data.isEmpty { return nil }
        let end = position + UInt64(data.count)
        received = end
        return (data, OutputPosition(epoch: epoch, seq: end))
    }

    /// Handles a SNAPSHOT payload, or nil if none is expected. An empty one ends
    /// the snapshot.
    public mutating func snapshot(_ data: Data) -> (done: Bool, position: OutputPosition)? {
        guard isLive, receivingSnapshot, let position = received else { return nil }
        if data.isEmpty { receivingSnapshot = false }
        return (data.isEmpty, OutputPosition(epoch: epoch, seq: position))
    }

    public var isReceivingSnapshot: Bool { receivingSnapshot }

    /// The app has processed output up to `position`. Returns a position to
    /// acknowledge now, if one is due.
    public mutating func consumed(_ position: OutputPosition) -> UInt64? {
        guard position.epoch == epoch, let received, position.seq <= received else { return nil }
        // Due at once, though the snapshot's position counts no new bytes.
        if owesSnapshot, !receivingSnapshot, position.seq >= consumedSeq {
            owesSnapshot = false
            consumedSeq = position.seq
            acknowledged = consumedSeq
            return consumedSeq
        }
        guard position.seq > consumedSeq else { return nil }
        consumedSeq = position.seq
        guard consumedSeq > acknowledged, consumedSeq - acknowledged >= Self.acknowledgeEvery else { return nil }
        return takeAcknowledgement()
    }

    /// For the idle acknowledgement.
    public mutating func takeAcknowledgement() -> UInt64? {
        guard hasUnacknowledged else { return nil }
        acknowledged = consumedSeq
        return consumedSeq
    }

    public mutating func disconnected() {
        isLive = false
        skip = 0
        owesSnapshot = false
        // Half a snapshot is no screen at all.
        if receivingSnapshot {
            received = nil
            receivingSnapshot = false
        }
    }
}
