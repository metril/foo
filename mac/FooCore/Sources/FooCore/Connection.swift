import Foundation
import SwiftProtobuf

public struct PaneSize: Equatable, Sendable {
    public var cols: UInt32
    public var rows: UInt32
    public var widthPx: UInt32
    public var heightPx: UInt32

    public init(cols: UInt32, rows: UInt32, widthPx: UInt32 = 0, heightPx: UInt32 = 0) {
        self.cols = cols
        self.rows = rows
        self.widthPx = widthPx
        self.heightPx = heightPx
    }
}

public struct CreateRequest: Equatable, Sendable {
    public var name: String
    public var cwd: String
    public var argv: [String]
    public var cols: UInt32
    public var rows: UInt32

    public init(name: String = "", cwd: String = "", argv: [String] = [], cols: UInt32, rows: UInt32) {
        self.name = name
        self.cwd = cwd
        self.argv = argv
        self.cols = cols
        self.rows = rows
    }
}

/// The client side of one connection to `foo connect`, as a pure state machine:
/// feed it events with a monotonic clock in seconds and carry out the effects,
/// in order. It owns no socket, thread or timer. Use it from one thread.
public final class Connection {
    public enum DisconnectReason: Equatable, Sendable {
        case notConnected
        case userRequested
        /// Needs the user: a password, passphrase, 2FA code or host key.
        case authenticationRequired(stderr: String)
        /// `foo connect` found no server (exit 3).
        case noServer(stderr: String)
        /// The remote shell could not run `foo` (exit 126 or 127).
        case notInstalled(stderr: String)
        case versionMismatch(client: UInt32, serverVersion: String)
        case protocolError(String)
        case helloTimeout
        /// An automatic attempt got no `FOO1` in time.
        case connectTimeout
        /// Anything else, with SSH's own message.
        case transport(status: Int32, stderr: String)
    }

    public enum State: Equatable, Sendable {
        case connecting
        case ready
        case disconnected(DisconnectReason)
    }

    public enum Event: Sendable {
        /// The user asked to connect.
        case connect
        case disconnect
        /// Bytes from the transport's standard output.
        case received(transport: Int, Data)
        case transportClosed(transport: Int, status: Int32, stderr: String)
        /// `ssh` is asking the user something.
        case authenticationPrompted(transport: Int)
        /// The deadline set by `setDeadline` has passed.
        case deadline
        case wake
        case networkChanged
        case setAutoReconnect(Bool)

        case list
        /// `token` comes back in `created`.
        case create(token: Int, CreateRequest)
        case kill(pane: UInt32)
        /// Remembered until `detach`, and repeated after every reconnect.
        case attach(pane: UInt32, size: PaneSize, readOnly: Bool = false, historyLines: UInt32 = 0)
        /// Asks for a snapshot with more scrollback.
        case loadHistory(pane: UInt32, lines: UInt32)
        case detach(pane: UInt32)
        case resize(pane: UInt32, size: PaneSize)
        case focus(pane: UInt32)
        case input(pane: UInt32, Data)
        /// The terminal has processed output up to `position`.
        case consumed(pane: UInt32, OutputPosition)
        case policyReply(id: PolicyRequestID, allow: Bool)
    }

    public enum Effect: Equatable, Sendable {
        /// Run `ssh`. When not interactive it must never prompt.
        case startTransport(id: Int, interactive: Bool)
        case stopTransport(id: Int)
        case send(Data)
        /// Replaces the one pending deadline; nil cancels it.
        case setDeadline(Double?)
        case publish(Change)
    }

    public enum Request: Equatable, Sendable {
        case list, create, kill, attach, other
    }

    /// Names one question on one transport, since the server's ids start over.
    public struct PolicyRequestID: Hashable, Sendable {
        public var transport: Int
        public var id: UInt32
    }

    /// How an attached pane is brought up to date.
    public enum AttachMode: Equatable, Sendable {
        /// Output continues from a position.
        case replay
        /// `snapshot` chunks are a Ghostty snapshot to import.
        case snapshot
        /// `snapshot` chunks are terminal output to write to a reset terminal.
        case screenText
    }

    public enum Change: Equatable, Sendable {
        case state(State)
        case panes([Foo_V1_PaneInfo])
        case created(token: Int, pane: UInt32)
        /// In order with the output around it.
        case event(Foo_V1_Event)
        /// When `reset` is true, clear the pane's terminal before what follows.
        case attached(pane: UInt32, mode: AttachMode, size: PaneSize, reset: Bool)
        case output(pane: UInt32, Data, end: OutputPosition)
        case snapshot(pane: UInt32, Data, mode: AttachMode)
        case snapshotEnd(pane: UInt32, OutputPosition)
        case policyRequest(id: PolicyRequestID, pane: UInt32, category: String, detail: String)
        /// The request can no longer be answered; drop its prompt.
        case policyWithdrawn(id: PolicyRequestID)
        case requestFailed(Request, pane: UInt32?, code: String, message: String)
    }

    public struct Configuration: Sendable {
        public var clientID: String
        public var ghosttyCommit: String
        /// False when `ssh` already compresses.
        public var compression: Bool
        public var autoReconnect: Bool
        /// Returns a number in 0...1.
        public var jitter: @Sendable () -> Double

        public init(
            clientID: String, ghosttyCommit: String, compression: Bool = true, autoReconnect: Bool = false,
            jitter: @escaping @Sendable () -> Double = { Double.random(in: 0...1) }
        ) {
            self.clientID = clientID
            self.ghosttyCommit = ghosttyCommit
            self.compression = compression
            self.autoReconnect = autoReconnect
            self.jitter = jitter
        }
    }

    static let preamble = Array("FOO1\n".utf8)
    static let bannerLimit = 64 << 10
    static let helloTimeout = 10.0
    static let connectTimeout = 30.0
    /// Ready this long, a link counts as stable and the backoff starts over.
    static let stableAfter = 30.0
    static let acknowledgeDelay = 0.5
    static let resizeInterval = 0.05
    static let firstRetryDelay = 0.5
    static let maxRetryDelay = 30.0
    static let inputChunk = 64 << 10
    static let stderrLimit = 4096
    static let maxPolicyRequests = 64

    private struct Pane {
        var stream: PaneStream
        var size: PaneSize
        var readOnly: Bool
        var historyLines: UInt32
        /// Attach requests not answered yet.
        var attaching: Set<UInt32> = []
        var mode = AttachMode.replay
        var resizedAt: Double?
        var resizePending = false
    }

    private enum Pending {
        case hello, list
        case create(token: Int)
        case kill(pane: UInt32)
        case attach(pane: UInt32)
    }

    public private(set) var state: State = .disconnected(.notConnected)
    private var configuration: Configuration
    private let encoder: FrameCodec.Encoder
    private var decoder = FrameCodec.Decoder()

    private var transport = 0
    private var running = false
    private var interactive = true
    /// Bytes of the preamble matched, and banner bytes seen.
    private var matched = 0
    private var bannerBytes = 0
    private var preambleSeen = false

    private var panes: [UInt32: Pane] = [:]
    private var focused: UInt32?
    private var firstEpoch = 0
    private var pending: [UInt32: Pending] = [:]
    private var policyRequests: Set<UInt32> = []
    private var lastID: UInt32 = 0

    private var attempt = 0
    private var wasReady = false
    private var readyAt: Double?
    private var connectDeadline: Double?
    private var helloDeadline: Double?
    private var retryDeadline: Double?
    private var acknowledgeDeadline: Double?
    private var announcedDeadline: Double?

    private var now = 0.0
    private var effects: [Effect] = []
    private var outgoing = Data()

    public init(configuration: Configuration) {
        self.configuration = configuration
        encoder = FrameCodec.Encoder(compression: configuration.compression)
    }

    public func handle(_ event: Event, now: Double) -> [Effect] {
        self.now = now
        process(event)
        flush()
        let next = nextDeadline()
        if next != announcedDeadline {
            announcedDeadline = next
            effects.append(.setDeadline(next))
        }
        defer { effects = [] }
        return effects
    }

    // MARK: Events

    private func process(_ event: Event) {
        switch event {
        case .connect:
            guard case .disconnected = state else { return }
            attempt = 0
            wasReady = false
            start(interactive: true)
        case .disconnect:
            wasReady = false
            fail(.userRequested)
        case .received(let id, let data):
            if id == transport, running { receive(data) }
        case .transportClosed(let id, let status, let stderr):
            guard id == transport, running else { return }
            running = false
            fail(classify(status: status, stderr: stderr))
        case .authenticationPrompted(let id):
            if id == transport, running, !interactive { fail(.authenticationRequired(stderr: "")) }
        case .deadline:
            announcedDeadline = nil
            expire()
        case .wake, .networkChanged:
            if retryDeadline == nil {
                // An automatic attempt begun before the change may hang.
                guard state == .connecting, !interactive, running else { return }
                effects.append(.stopTransport(id: transport))
                pending = [:]
                helloDeadline = nil
            }
            attempt = 0
            start(interactive: false)
        case .setAutoReconnect(let on):
            configuration.autoReconnect = on
            if !on {
                retryDeadline = nil
            } else if retryDeadline == nil, case .disconnected(let reason) = state {
                scheduleRetry(after: reason)
            }

        case .list:
            request(.list, pending: .list) { .list(.init()) }
        case .create(let token, let create):
            request(.create, pending: .create(token: token)) {
                .create(.with {
                    $0.name = create.name
                    $0.cwd = create.cwd
                    $0.argv = create.argv
                    $0.cols = create.cols
                    $0.rows = create.rows
                })
            }
        case .kill(let pane):
            request(.kill, pane: pane, pending: .kill(pane: pane)) { .kill(.with { $0.pane = pane }) }
        case .attach(let id, let size, let readOnly, let historyLines):
            var pane: Pane
            if let known = panes[id] {
                pane = known
            } else {
                // A range of its own, so reports from before a detach never match.
                firstEpoch += 1 << 20
                pane = Pane(
                    stream: PaneStream(epoch: firstEpoch), size: size, readOnly: readOnly, historyLines: historyLines)
            }
            pane.size = size
            pane.readOnly = readOnly
            pane.historyLines = historyLines
            panes[id] = pane
            if state == .ready { attach(id, resume: true) }
        case .loadHistory(let id, let lines):
            guard panes[id] != nil else { return }
            panes[id]!.historyLines = lines
            if state == .ready { attach(id, resume: false) }
        case .detach(let id):
            guard panes.removeValue(forKey: id) != nil else { return }
            if focused == id { focused = nil }
            if state == .ready { control(.detach(.with { $0.pane = id })) }
        case .resize(let id, let size):
            guard let pane = panes[id], pane.size != size else { return }
            panes[id]!.size = size
            if state == .ready, !pane.readOnly { resize(id) }
        case .focus(let id):
            // Repeats matter: focusing again takes the size back from another client.
            focused = id
            if state == .ready, panes[id] != nil { control(.focus(.with { $0.pane = id })) }
        case .input(let id, let data):
            guard state == .ready, let pane = panes[id], !pane.readOnly else { return }
            var rest = data
            while !rest.isEmpty {
                send(Frame(kind: .input, channel: id, payload: rest.prefix(Self.inputChunk)))
                rest = rest.dropFirst(Self.inputChunk)
            }
        case .consumed(let id, let position):
            guard panes[id] != nil else { return }
            if let seq = panes[id]!.stream.consumed(position), state == .ready { acknowledge(id, seq) }
            if state == .ready, panes[id]!.stream.hasUnacknowledged, acknowledgeDeadline == nil {
                acknowledgeDeadline = now + Self.acknowledgeDelay
            }
        case .policyReply(let id, let allow):
            guard id.transport == transport, policyRequests.remove(id.id) != nil else { return }
            control(.policyReply(.with { $0.allow = allow }), id: id.id)
        }
    }

    private func expire() {
        if let due = helloDeadline, now >= due {
            fail(.helloTimeout)
            return
        }
        if let due = connectDeadline, now >= due {
            fail(.connectTimeout)
            return
        }
        if let due = retryDeadline, now >= due {
            start(interactive: false)
            return
        }
        if let due = acknowledgeDeadline, now >= due {
            acknowledgeDeadline = nil
            for id in panes.keys.sorted() where panes[id]!.stream.isLive {
                if let seq = panes[id]!.stream.takeAcknowledgement() { acknowledge(id, seq) }
            }
        }
        for id in panes.keys.sorted() where panes[id]!.resizePending {
            if now >= panes[id]!.resizedAt! + Self.resizeInterval { resize(id) }
        }
    }

    private func nextDeadline() -> Double? {
        var deadlines = [connectDeadline, helloDeadline, retryDeadline, acknowledgeDeadline].compactMap { $0 }
        for pane in panes.values where pane.resizePending {
            deadlines.append(pane.resizedAt! + Self.resizeInterval)
        }
        return deadlines.min()
    }

    // MARK: Lifecycle

    private func start(interactive: Bool) {
        transport += 1
        running = true
        self.interactive = interactive
        retryDeadline = nil
        decoder = FrameCodec.Decoder()
        matched = 0
        bannerBytes = 0
        preambleSeen = false
        connectDeadline = interactive ? nil : now + Self.connectTimeout
        effects.append(.startTransport(id: transport, interactive: interactive))
        enter(.connecting)
    }

    private func enter(_ new: State) {
        guard new != state else { return }
        state = new
        effects.append(.publish(.state(new)))
    }

    private func fail(_ reason: DisconnectReason) {
        if running {
            flush()
            running = false
            effects.append(.stopTransport(id: transport))
        }
        outgoing = Data()
        for (_, request) in pending.sorted(by: { $0.key < $1.key }) {
            let failed: (Request, UInt32?)?
            switch request {
            case .list: failed = (.list, nil)
            case .create: failed = (.create, nil)
            case .kill(let pane): failed = (.kill, pane)
            case .hello, .attach: failed = nil
            }
            if let (kind, pane) = failed {
                publish(.requestFailed(kind, pane: pane, code: "disconnected", message: "Disconnected"))
            }
        }
        pending = [:]
        for id in policyRequests.sorted() {
            publish(.policyWithdrawn(id: PolicyRequestID(transport: transport, id: id)))
        }
        policyRequests = []
        if let since = readyAt, now - since >= Self.stableAfter { attempt = 0 }
        readyAt = nil
        connectDeadline = nil
        helloDeadline = nil
        retryDeadline = nil
        acknowledgeDeadline = nil
        for id in panes.keys {
            panes[id]!.stream.disconnected()
            panes[id]!.resizePending = false
            panes[id]!.attaching = []
        }
        enter(.disconnected(reason))
        scheduleRetry(after: reason)
    }

    private func scheduleRetry(after reason: DisconnectReason) {
        guard configuration.autoReconnect else { return }
        switch reason {
        case .transport, .helloTimeout, .connectTimeout: break
        // A server that was there is probably restarting.
        case .noServer where wasReady: break
        default: return
        }
        let base = min(Self.maxRetryDelay, Self.firstRetryDelay * Double(1 << min(attempt, 10)))
        attempt += 1
        retryDeadline = now + base - base * 0.2 * configuration.jitter()
    }

    private func classify(status: Int32, stderr: String) -> DisconnectReason {
        var bytes = stderr.utf8.suffix(Self.stderrLimit)
        while let first = bytes.first, first & 0xc0 == 0x80 { bytes = bytes.dropFirst() }
        let stderr = String(decoding: bytes, as: UTF8.self)
        // What OpenSSH prints when only the user can help.
        let authentication = [
            "Permission denied (", "Host key verification failed", "REMOTE HOST IDENTIFICATION HAS CHANGED",
            "Too many authentication failures",
        ]
        if status == 255, authentication.contains(where: stderr.contains) {
            return .authenticationRequired(stderr: stderr)
        }
        switch status {
        case 3: return .noServer(stderr: stderr)
        case 126, 127: return .notInstalled(stderr: stderr)
        default: return .transport(status: status, stderr: stderr)
        }
    }

    // MARK: Receiving

    private func receive(_ data: Data) {
        var data = data
        if !preambleSeen {
            guard let rest = skipBanner(data) else { return }
            data = rest
            greet()
        }
        decoder.push(data)
        while running {
            let frame: Frame?
            do { frame = try decoder.next() } catch { return fail(.protocolError(error.rawValue)) }
            guard let frame else { return }
            receive(frame)
        }
    }

    /// The bytes after the preamble, or nil while it has not been seen.
    private func skipBanner(_ data: Data) -> Data? {
        var index = data.startIndex
        while index < data.endIndex {
            let byte = data[index]
            index += 1
            bannerBytes += 1
            matched = byte == Self.preamble[matched] ? matched + 1 : (byte == Self.preamble[0] ? 1 : 0)
            let complete = matched == Self.preamble.count
            if bannerBytes - (complete ? matched : 0) > Self.bannerLimit + (complete ? 0 : Self.preamble.count - 1) {
                fail(.protocolError("banner_too_long"))
                return nil
            }
            if complete {
                preambleSeen = true
                connectDeadline = nil
                return data[index...]
            }
        }
        return nil
    }

    private func greet() {
        helloDeadline = now + Self.helloTimeout
        let id = nextID()
        pending[id] = .hello
        control(
            .hello(.with {
                $0.minVersion = FrameCodec.version
                $0.maxVersion = FrameCodec.version
                $0.clientID = configuration.clientID
                $0.compression = configuration.compression
                $0.ghosttyCommit = configuration.ghosttyCommit
            }), id: id)
    }

    private func receive(_ frame: Frame) {
        switch frame.kind {
        case .control:
            do {
                receive(try Foo_V1_ServerMessage(serializedBytes: frame.payload))
            } catch {
                fail(.protocolError("bad_message"))
            }
        case .output:
            let id = frame.channel
            guard state == .ready, let pane = panes[id] else { return }
            // The terminal cannot take output before its snapshot is complete.
            if pane.stream.isReceivingSnapshot { return fail(.protocolError("output_inside_snapshot")) }
            if let (data, end) = panes[id]!.stream.output(frame.payload) {
                publish(.output(pane: id, data, end: end))
            }
        case .snapshot:
            let id = frame.channel
            guard state == .ready, panes[id] != nil else { return }
            if let (done, position) = panes[id]!.stream.snapshot(frame.payload) {
                publish(done
                    ? .snapshotEnd(pane: id, position) : .snapshot(pane: id, frame.payload, mode: panes[id]!.mode))
            }
        case .input:
            fail(.protocolError("unexpected_input"))
        }
    }

    private func receive(_ message: Foo_V1_ServerMessage) {
        guard let body = message.body else { return }
        if state == .connecting {
            switch body {
            case .helloReply(let reply): greeted(reply)
            case .error(let error): fail(.protocolError("\(error.code): \(error.message)"))
            default: break
            }
            return
        }
        let request = message.id == 0 ? nil : pending[message.id]
        switch body {
        case .helloReply:
            break
        case .listReply(let reply):
            pending[message.id] = nil
            publish(.panes(reply.panes))
        case .createReply(let reply):
            if case .create(let token) = request {
                pending[message.id] = nil
                publish(.created(token: token, pane: reply.pane))
            }
        case .done, .closeReply, .endSessionReply:
            pending[message.id] = nil
        case .attached(let attached):
            pending[message.id] = nil
            receive(attached, id: message.id)
        case .event(let event):
            publish(.event(event))
        case .policyRequest(let ask):
            if policyRequests.count >= Self.maxPolicyRequests {
                control(.policyReply(.with { $0.allow = false }), id: message.id)
            } else {
                policyRequests.insert(message.id)
                publish(.policyRequest(
                    id: PolicyRequestID(transport: transport, id: message.id), pane: ask.pane, category: ask.category, detail: ask.detail))
            }
        case .error(let error):
            pending[message.id] = nil
            var kind = Request.other
            var pane: UInt32?
            switch request {
            case .list: kind = .list
            case .create: kind = .create
            case .kill(let id): (kind, pane) = (.kill, id)
            case .attach(let id):
                (kind, pane) = (.attach, id)
                // A pane that never attached is not retried.
                if panes[id]?.attaching.remove(message.id) != nil, let entry = panes[id], entry.attaching.isEmpty,
                    !entry.stream.isLive
                {
                    panes[id] = nil
                }
            case .hello, nil: break
            }
            publish(.requestFailed(kind, pane: pane, code: error.code, message: error.message))
        }
    }

    private func greeted(_ reply: Foo_V1_HelloReply) {
        guard reply.version == FrameCodec.version else {
            return fail(.versionMismatch(client: FrameCodec.version, serverVersion: reply.serverVersion))
        }
        pending = [:]
        helloDeadline = nil
        wasReady = true
        readyAt = now
        enter(.ready)
        for id in panes.keys.sorted() { attach(id, resume: true) }
        if let focused, panes[focused] != nil { control(.focus(.with { $0.pane = focused })) }
    }

    private func receive(_ attached: Foo_V1_Attached, id: UInt32) {
        guard var pane = panes[attached.pane] else { return }
        // Id 0 is the server restarting a pane that fell behind. Any other id
        // answers one of our requests, and each of those replies counts: the
        // server sends output after it.
        if id == 0 {
            guard pane.stream.isLive else { return }
        } else if pane.attaching.remove(id) == nil {
            return
        }
        let mode: AttachMode
        switch attached.mode {
        case .replay: mode = .replay
        case .snapshot: mode = .snapshot
        case .screenText: mode = .screenText
        default: return fail(.protocolError("bad_attach_mode"))
        }
        let reset = pane.stream.attached(startSeq: attached.startSeq, snapshot: mode != .replay)
        pane.mode = mode
        panes[attached.pane] = pane
        publish(.attached(
            pane: attached.pane, mode: mode, size: PaneSize(cols: attached.cols, rows: attached.rows),
            reset: reset))
    }

    // MARK: Sending

    private func attach(_ id: UInt32, resume: Bool) {
        let request = nextID()
        panes[id]!.attaching.insert(request)
        panes[id]!.resizedAt = nil
        panes[id]!.resizePending = false
        pending[request] = .attach(pane: id)
        let pane = panes[id]!
        control(
            .attach(.with {
                $0.pane = id
                $0.cols = pane.size.cols
                $0.rows = pane.size.rows
                $0.widthPx = pane.size.widthPx
                $0.heightPx = pane.size.heightPx
                if resume, let have = pane.stream.haveSeq { $0.haveSeq = have }
                $0.readOnly = pane.readOnly
                $0.historyLines = pane.historyLines
            }), id: request)
    }

    /// At most one size per interval, and always the last one.
    private func resize(_ id: UInt32) {
        let pane = panes[id]!
        if let last = pane.resizedAt, now < last + Self.resizeInterval {
            panes[id]!.resizePending = true
            return
        }
        panes[id]!.resizedAt = now
        panes[id]!.resizePending = false
        control(.resize(.with {
            $0.pane = id
            $0.cols = pane.size.cols
            $0.rows = pane.size.rows
            $0.widthPx = pane.size.widthPx
            $0.heightPx = pane.size.heightPx
        }))
    }

    private func acknowledge(_ id: UInt32, _ seq: UInt64) {
        control(.ack(.with {
            $0.pane = id
            $0.seq = seq
        }))
    }

    private func request(
        _ kind: Request, pane: UInt32? = nil, pending request: Pending,
        body: () -> Foo_V1_ClientMessage.OneOf_Body
    ) {
        guard state == .ready else {
            return publish(.requestFailed(kind, pane: pane, code: "not_connected", message: "Not connected"))
        }
        let id = nextID()
        pending[id] = request
        control(body(), id: id)
    }

    private func nextID() -> UInt32 {
        lastID = lastID == .max ? 1 : lastID + 1
        return lastID
    }

    /// Id 0 asks for no reply.
    private func control(_ body: Foo_V1_ClientMessage.OneOf_Body, id: UInt32 = 0) {
        var message = Foo_V1_ClientMessage()
        message.id = id
        message.body = body
        // Serialising a message without extensions or required fields cannot fail.
        send(Frame(kind: .control, channel: 0, payload: try! message.serializedData()))
    }

    private func send(_ frame: Frame) {
        // Only an oversized message can fail, and the server would refuse it.
        do { try encoder.encode(frame, into: &outgoing) } catch {
            publish(.requestFailed(.other, pane: nil, code: error.rawValue, message: "Message too large"))
        }
    }

    private func flush() {
        if !outgoing.isEmpty, running { effects.append(.send(outgoing)) }
        outgoing = Data()
    }

    private func publish(_ change: Change) {
        effects.append(.publish(change))
    }
}
