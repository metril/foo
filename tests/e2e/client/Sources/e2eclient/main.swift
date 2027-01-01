// The headless client: one HostSession, driven by one JSON object per line on
// standard input, with one JSON reply per line on standard output. Everything a
// test waits for is signalled on one condition variable, never polled for.
import CVt
import FooCore
import Foundation

signal(SIGPIPE, SIG_IGN)
setvbuf(stdout, nil, _IOLBF, 0)

let changed = NSCondition()

/// A pane's terminal. Written on its feed's queue, read on the main thread.
final class Screen: @unchecked Sendable {
    var vt: OpaquePointer
    var cols: UInt16
    var rows: UInt16
    var restores = 0
    var failedRestores = 0
    var written = 0
    var record: Data?
    /// Seconds each chunk takes, for a slow client.
    var delay = 0.0
    var feed: ByteFeed!

    init(cols: UInt16, rows: UInt16) {
        self.cols = cols
        self.rows = rows
        vt = cvt_new(cols, rows)
        feed = ByteFeed { [unowned self] in self.write($0) }
    }

    private func write(_ bytes: UnsafeBufferPointer<UInt8>) {
        // A terminal that is slow to draw: what `slow` asks for, not a wait.
        if delay > 0 { Thread.sleep(forTimeInterval: delay) }
        changed.lock()
        cvt_write(vt, bytes.baseAddress, bytes.count)
        written += bytes.count
        record?.append(contentsOf: bytes)
        changed.broadcast()
        changed.unlock()
    }

    func restore(_ data: Data) -> Bool {
        changed.lock()
        defer { changed.broadcast(); changed.unlock() }
        let done = data.withUnsafeBytes {
            cvt_restore(vt, $0.bindMemory(to: UInt8.self).baseAddress, $0.count, cols, rows)
        }
        if done { restores += 1 } else { failedRestores += 1 }
        return done
    }

    /// Caller holds `changed`.
    func text(history: Bool) -> String {
        var length = 0
        guard let pointer = cvt_text(vt, history, &length) else { return "<unreadable>" }
        defer { cvt_text_free(pointer) }
        return String(decoding: UnsafeRawBufferPointer(start: pointer, count: length), as: UTF8.self)
    }
}

/// What the session reported, guarded by `changed`.
final class Log: @unchecked Sendable {
    var events: [[String: Any]] = []
    var password: String?
    var session: HostSession?

    func add(_ event: HostSessionEvent) {
        var entry: [String: Any]
        switch event {
        case .state(_, let state):
            switch state {
            case .connecting: entry = ["event": "state", "state": "connecting"]
            case .ready: entry = ["event": "state", "state": "ready"]
            case .disconnected(let reason):
                let name = String(describing: reason).prefix(while: { $0 != "(" })
                entry = ["event": "state", "state": "disconnected", "reason": String(name),
                         "summary": reason.summary, "details": reason.details]
            }
        case .panes(let list):
            entry = ["event": "panes", "panes": list.map {
                ["pane": Int($0.pane), "cols": Int($0.cols), "rows": Int($0.rows)]
            }]
        case .created(let pane): entry = ["event": "created", "pane": Int(pane)]
        case .screenText(let pane): entry = ["event": "screenText", "pane": Int(pane)]
        case .attachFailed(let pane, let text):
            entry = ["event": "attachFailed", "pane": Int(pane), "text": text]
        case .autoReconnect: return
        case .paneEvent(let event):
            entry = ["event": "pane", "pane": Int(event.pane), "kind": String(describing: event.kind)]
        case .hostKeyWarning(_, let text): entry = ["event": "hostKeyWarning", "text": text]
        case .message(let text): entry = ["event": "message", "text": text]
        case .prompt(_, let request):
            entry = ["event": "prompt", "type": request.type, "prompt": request.prompt]
            request.reply(password)
        case .promptGone: return
        }
        changed.lock()
        entry["time"] = Date().timeIntervalSince1970
        events.append(entry)
        changed.broadcast()
        changed.unlock()
    }
}

let log = Log()
var screens: [UInt32: Screen] = [:]
let events = DispatchQueue(label: "e2e.events")

/// Waits until `check` returns something, or gives nil at the deadline.
func await_<T>(_ seconds: Double, _ check: () -> T?) -> T? {
    let deadline = Date(timeIntervalSinceNow: seconds)
    changed.lock()
    defer { changed.unlock() }
    while true {
        if let value = check() { return value }
        if !changed.wait(until: deadline) { return check() }
    }
}

struct Failure: Error { let message: String }

func run(_ request: [String: Any]) throws -> [String: Any] {
    func string(_ key: String) throws -> String {
        guard let value = request[key] as? String else { throw Failure(message: "needs \(key)") }
        return value
    }
    func number(_ key: String, _ fallback: Int = 0) -> Int { (request[key] as? NSNumber)?.intValue ?? fallback }
    func seconds() -> Double { (request["timeout"] as? NSNumber)?.doubleValue ?? 20 }
    func size() -> PaneSize { PaneSize(cols: UInt32(number("cols", 80)), rows: UInt32(number("rows", 24))) }
    let pane = UInt32(number("pane"))
    func screen() throws -> Screen {
        guard let screen = screens[pane] else { throw Failure(message: "pane \(pane) is not attached") }
        return screen
    }
    func session() throws -> HostSession {
        guard let session = log.session else { throw Failure(message: "not started") }
        return session
    }
    /// An install or a server command, to its end.
    func command(_ start: (@escaping @Sendable (String?) -> Void) -> Void) -> [String: Any] {
        final class Result: @unchecked Sendable { var done = false; var failure: String? }
        let result = Result()
        start { failure in
            changed.lock()
            result.done = true
            result.failure = failure
            changed.broadcast()
            changed.unlock()
        }
        guard await_(seconds(), { result.done ? true : nil }) != nil else { return ["failure": "timed out"] }
        return result.failure.map { ["failure": $0] } ?? [:]
    }

    switch try string("cmd") {
    case "start":
        let configuration = HostSessionConfiguration(
            ssh: SSHProgram(path: request["ssh"] as? String ?? "/usr/bin/ssh"),
            controlDirectory: try string("control"), askPassHelper: try string("askpass"),
            clientID: try string("client"), ghosttyCommit: try string("commit"),
            configFile: (request["config"] as? String).map { URL(fileURLWithPath: $0) })
        log.password = request["password"] as? String
        log.session = HostSession(configuration: configuration, callbackQueue: events) { log.add($0) }
        if let auto = request["autoReconnect"] as? Bool { log.session?.setAutoReconnect(auto) }
    case "connect": try session().connect(host: try string("host"))
    case "disconnect": try session().disconnect()
    case "install":
        let binary = try Data(contentsOf: URL(fileURLWithPath: try string("binary")))
        let session = try session(), sha256 = try string("sha256")
        return command { session.install(binary: binary, sha256: sha256, completion: $0) }
    case "server":
        let session = try session()
        let arguments = request["args"] as? [String] ?? []
        return command { session.runServerCommand(arguments, completion: $0) }
    case "create": try session().create(cols: size().cols, rows: size().rows)
    case "list": try session().list()
    case "attach":
        let wanted = size()
        let screen = Screen(cols: UInt16(wanted.cols), rows: UInt16(wanted.rows))
        if request["record"] as? Bool == true { screen.record = Data() }
        screen.delay = (request["delay"] as? NSNumber)?.doubleValue ?? 0
        screens[pane] = screen
        try session().attach(pane: pane, size: wanted, feed: screen.feed) { screen.restore($0) }
    case "detach":
        try session().detach(pane: pane)
        screens[pane] = nil
    case "input":
        let data: Data
        if let encoded = request["base64"] as? String {
            data = Data(base64Encoded: encoded) ?? Data()
        } else {
            data = Data(try string("data").utf8)
        }
        try session().input(pane: pane, data)
    case "resize":
        let screen = try screen(), wanted = size()
        changed.lock()
        screen.cols = UInt16(wanted.cols)
        screen.rows = UInt16(wanted.rows)
        cvt_resize(screen.vt, screen.cols, screen.rows)
        changed.unlock()
        try session().resize(pane: pane, size: wanted)
    case "focus": try session().focus(pane: pane)
    case "history": try session().loadHistory(pane: pane, lines: UInt32(number("lines")))
    case "speed":
        try screen().delay = (request["delay"] as? NSNumber)?.doubleValue ?? 0
    case "wait_event":
        // The first event from index `since` whose fields all match.
        let want = request["match"] as? [String: Any] ?? [:]
        let since = number("since")
        let found: [String: Any]? = await_(seconds()) {
            for index in log.events.indices.dropFirst(since) {
                let event = log.events[index]
                if want.allSatisfy({ key, value in
                    (event[key] as? NSObject)?.isEqual(value as? NSObject) == true
                }) { return ["index": index, "found": event] }
            }
            return nil
        }
        if let found { return found }
        changed.lock()
        defer { changed.unlock() }
        throw Failure(message: "no event \(want) in \(log.events.suffix(6))")
    case "events":
        changed.lock()
        defer { changed.unlock() }
        return ["events": Array(log.events.dropFirst(number("since")))]
    case "wait_screen":
        let screen = try screen()
        let history = request["history"] as? Bool ?? false
        let regex = try NSRegularExpression(pattern: try string("regex"), options: [.anchorsMatchLines])
        let absent = request["absent"] as? Bool ?? false
        let found: Bool? = await_(seconds()) {
            let text = screen.text(history: history)
            let has = regex.firstMatch(in: text, range: NSRange(text.startIndex..., in: text)) != nil
            return has != absent ? true : nil
        }
        if found == nil {
            changed.lock()
            defer { changed.unlock() }
            throw Failure(message: "screen never \(absent ? "lost" : "showed") \(regex.pattern):\n"
                + String(screen.text(history: false).suffix(3000)) + "\nevents: \(log.events.suffix(4))")
        }
    case "wait_same":
        // Until the screen is exactly this.
        let screen = try screen()
        let history = request["history"] as? Bool ?? false
        let want = try string("text")
        if await_(seconds(), { screen.text(history: history) == want ? true : nil }) == nil {
            changed.lock()
            defer { changed.unlock() }
            throw Failure(message: "screen differs:\n--- want\n\(want)\n--- have\n\(screen.text(history: history))")
        }
    case "wait_restore":
        let screen = try screen(), count = number("count", 1)
        guard await_(seconds(), { screen.restores >= count ? true : nil }) != nil else {
            throw Failure(message: "no restore \(count); failed \(screen.failedRestores)")
        }
    case "dump":
        let screen = try screen()
        changed.lock()
        defer { changed.unlock() }
        var x: UInt16 = 0, y: UInt16 = 0, alternate = false
        cvt_cursor(screen.vt, &x, &y, &alternate)
        return ["text": screen.text(history: request["history"] as? Bool ?? false),
                "cursor": [Int(x), Int(y)], "alternate": alternate,
                "restores": screen.restores, "failedRestores": screen.failedRestores, "written": screen.written]
    case "record":
        let screen = try screen()
        changed.lock()
        defer { changed.unlock() }
        return ["base64": (screen.record ?? Data()).base64EncodedString()]
    case "latency":
        // Send one byte, wait for the terminal to take something, `count` times.
        let screen = try screen(), session = try session()
        var samples: [Double] = []
        for index in 0..<number("count", 100) {
            changed.lock()
            let before = screen.written
            changed.unlock()
            let start = DispatchTime.now().uptimeNanoseconds
            session.input(pane: pane, Data([UInt8(ascii: "a") + UInt8(index % 26)]))
            guard await_(5, { screen.written > before ? true : nil }) != nil else {
                throw Failure(message: "no echo for key \(index)")
            }
            samples.append(Double(DispatchTime.now().uptimeNanoseconds - start) / 1e6)
        }
        return ["ms": samples]
    case "shutdown":
        final class Done: @unchecked Sendable { var done = false }
        let done = Done()
        try session().shutdown {
            changed.lock()
            done.done = true
            changed.broadcast()
            changed.unlock()
        }
        _ = await_(10) { done.done ? true : nil }
    default: throw Failure(message: "unknown command")
    }
    return [:]
}

while let line = readLine() {
    var reply: [String: Any]
    do {
        guard let request = try JSONSerialization.jsonObject(with: Data(line.utf8)) as? [String: Any] else {
            throw Failure(message: "not an object")
        }
        reply = try run(request)
        reply["ok"] = true
    } catch {
        reply = ["ok": false, "error": (error as? Failure)?.message ?? "\(error)"]
    }
    print(String(decoding: try! JSONSerialization.data(withJSONObject: reply), as: UTF8.self))
}
exit(0)
