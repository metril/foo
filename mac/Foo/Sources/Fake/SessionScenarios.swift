import FooCore
import Foundation
#if canImport(Glibc)
import Glibc
#elseif canImport(Darwin)
import Darwin
#endif

/// The terminal a scenario draws into.
protocol ScenarioTerminal: AnyObject, Sendable {
    var feed: ByteFeed { get }
    var size: PaneSize { get }
    var restore: @Sendable (Data) -> Bool { get }
    func screenText() -> String
    /// Whether the fixture snapshot is what was restored.
    func showsSnapshot() -> Bool
    /// Negative is up.
    func scroll(rows: Int)
    func scrollbar() -> HistoryPager.Scrollbar?
    /// The first line in view.
    func topLine() -> String
}

/// Everything one session reported.
private final class Log: @unchecked Sendable {
    private let lock = NSCondition()
    private var events: [HostSessionEvent] = []
    var password: String?

    func add(_ event: HostSessionEvent) {
        if case .prompt(_, let request) = event {
            request.reply(request.prompt == FakeSSH.prompt ? password : nil)
        }
        lock.lock()
        events.append(event)
        lock.broadcast()
        lock.unlock()
    }

    /// Waits for and consumes events up to the first that matches.
    func wait(timeout: TimeInterval = 10, _ match: (HostSessionEvent) -> Bool) -> Bool {
        let deadline = Date().addingTimeInterval(timeout)
        lock.lock()
        defer { lock.unlock() }
        while true {
            if let index = events.firstIndex(where: match) {
                events.removeFirst(index + 1)
                return true
            }
            if !lock.wait(until: deadline) { return false }
        }
    }

    var description: String {
        lock.lock()
        defer { lock.unlock() }
        return events.map { "\($0)".prefix(120) }.joined(separator: " | ")
    }
}

/// Drives real `HostSession`s against `FakeSSH`. Call off the main thread.
struct SessionScenarios {
    static let names = [
        "ssh_banner_attach", "ssh_snapshot", "ssh_output", "ssh_resize", "ssh_disconnect_resume",
        "ssh_screen_text", "askpass_roundtrip", "missing_server", "version_mismatch", "cancel_resolve", "changed_host_key", "history_scroll", "leftover_master",
        "no_orphan_ssh",
    ]

    /// The program that runs `FakeSSH` when given `FakeSSH.flag`.
    let executable: String
    let askPassHelper: String
    let snapshotFile: String
    let scratch: URL
    let terminal: () -> ScenarioTerminal?
    let record: (String, Bool, String) -> Void

    private func isState(_ event: HostSessionEvent, _ match: (Connection.State) -> Bool) -> Bool {
        if case .state(_, let state) = event { return match(state) }
        return false
    }

    private func isReady(_ event: HostSessionEvent) -> Bool { isState(event) { $0 == .ready } }

    private func disconnected(_ event: HostSessionEvent, _ match: (Connection.DisconnectReason) -> Bool) -> Bool {
        isState(event) {
            if case .disconnected(let reason) = $0 { return match(reason) }
            return false
        }
    }

    private func session(_ scenario: String, _ log: Log, _ control: String) -> HostSession? {
        let directory = scratch.appendingPathComponent(scenario)
        do {
            try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
            try scenario.write(to: directory.appendingPathComponent("scenario"), atomically: true, encoding: .utf8)
        } catch {
            return nil
        }
        let configuration = HostSessionConfiguration(
            ssh: SSHProgram(path: executable, prefix: [FakeSSH.flag], environment: [
                FakeSSH.directoryVariable: directory.path, "FOO_FAKE_SNAPSHOT": snapshotFile,
            ]),
            controlDirectory: control, askPassHelper: askPassHelper, clientID: "selftest", ghosttyCommit: "selftest")
        return HostSession(configuration: configuration, callbackQueue: DispatchQueue(label: "foo.scenario"),
                           onEvent: { log.add($0) })
    }

    private func screen(_ terminal: ScenarioTerminal, has text: String) -> Bool {
        let deadline = Date().addingTimeInterval(5)
        while !terminal.screenText().contains(text) {
            if Date() > deadline { return false }
            Thread.sleep(forTimeInterval: 0.02)
        }
        return true
    }

    private func finish(_ session: HostSession) -> Bool {
        let done = DispatchSemaphore(value: 0)
        session.shutdown { done.signal() }
        return done.wait(timeout: .now() + 10) == .success
    }

    func run() {
        guard let control = ControlDirectory.prepare(name: "foo-test-\(getpid())") else {
            Self.names.forEach { record($0, false, "no control directory") }
            return
        }
        defer { try? FileManager.default.removeItem(atPath: control) }
        // Before any session makes sockets of its own.
        leftoverMaster(control)
        let parts = [normal(control), screenText(control), askPass(control), missingServer(control),
                     versionMismatch(control), cancelResolve(control), changedHostKey(control),
                     historyScroll(control)]
        let stopped = parts.allSatisfy { $0 }
        // Every master removes its socket as it goes.
        let left = ((try? FileManager.default.contentsOfDirectory(atPath: control)) ?? [])
            .filter { !$0.hasPrefix("ask-") }
        record("no_orphan_ssh", stopped && left.isEmpty, "shutdown finished: \(parts), sockets left: \(left)")
    }

    private func normal(_ control: String) -> Bool {
        let names = ["ssh_banner_attach", "ssh_snapshot", "ssh_output", "ssh_resize", "ssh_disconnect_resume"]
        let log = Log()
        guard let session = session("normal", log, control), let terminal = terminal() else {
            names.forEach { record($0, false, "could not start") }
            return false
        }
        session.connect(host: "fake")
        let ready = log.wait(isReady)
        session.list()
        let listed = log.wait {
            if case .panes(let panes) = $0 { return panes.first?.pane == 1 }
            return false
        }
        record("ssh_banner_attach", ready && listed, log.description)
        session.attach(pane: 1, size: terminal.size, feed: terminal.feed, restore: terminal.restore)
        let output = screen(terminal, has: "hello-output")
        record("ssh_snapshot", terminal.showsSnapshot(), terminal.screenText())
        record("ssh_output", output, terminal.screenText())
        var size = terminal.size
        size.cols = 97
        size.rows = 31
        session.resize(pane: 1, size: size)
        record("ssh_resize", screen(terminal, has: "resized 97x31"), terminal.screenText())
        session.input(pane: 1, Data("drop".utf8))
        let lost = log.wait { event in
            disconnected(event) {
                if case .transport = $0 { return true }
                return false
            }
        }
        session.connect(host: "fake")
        let resumed = log.wait(isReady) && screen(terminal, has: "resumed")
        record("ssh_disconnect_resume", lost && resumed && terminal.screenText().contains("hello-output"),
               "lost: \(lost), screen: \(terminal.screenText())")
        session.detach(pane: 1)
        return finish(session)
    }

    private func screenText(_ control: String) -> Bool {
        let log = Log()
        guard let session = session("screentext", log, control), let terminal = terminal() else {
            record("ssh_screen_text", false, "could not start")
            return false
        }
        session.connect(host: "fake")
        let ready = log.wait(isReady)
        session.attach(pane: 1, size: terminal.size, feed: terminal.feed, restore: terminal.restore)
        let ok = screen(terminal, has: "hello-output") && terminal.screenText().contains("from-screen-text")
        record("ssh_screen_text", ready && ok, terminal.screenText())
        session.detach(pane: 1)
        return finish(session)
    }

    private func askPass(_ control: String) -> Bool {
        let log = Log()
        log.password = FakeSSH.password
        guard let session = session("askpass", log, control) else {
            record("askpass_roundtrip", false, "could not start")
            return false
        }
        session.connect(host: "fake")
        let ok = log.wait(isReady)
        record("askpass_roundtrip", ok, log.description)
        return finish(session)
    }

    private func missingServer(_ control: String) -> Bool {
        let log = Log()
        guard let session = session("missing", log, control) else {
            record("missing_server", false, "could not start")
            return false
        }
        session.connect(host: "fake")
        let missing = log.wait { event in
            disconnected(event) {
                if case .notInstalled = $0 { return true }
                return false
            }
        }
        final class Box: @unchecked Sendable { var failure: String?; let done = DispatchSemaphore(value: 0) }
        func wait(_ start: (@escaping @Sendable (String?) -> Void) -> Void) -> String? {
            let box = Box()
            start { box.failure = $0; box.done.signal() }
            return box.done.wait(timeout: .now() + 10) == .success ? box.failure : "timed out"
        }
        let binary = Data(repeating: 7, count: 3 << 20)
        let installed = wait { session.install(binary: binary, sha256: String(repeating: "0", count: 64), completion: $0) }
        let started = wait { session.runServerCommand(["server", "start"], completion: $0) }
        session.connect(host: "fake")
        let ready = log.wait(isReady)
        record("missing_server", missing && installed == nil && started == nil && ready,
               "missing: \(missing), install: \(installed ?? "ok"), start: \(started ?? "ok"), ready: \(ready)")
        return finish(session)
    }

    /// A master whose app is gone without `-O exit`.
    private func leftoverMaster(_ control: String) {
        let socket = control + "/0123456789abcdef"
        let stale = control + "/ask-0"
        _ = FileManager.default.createFile(atPath: stale, contents: nil)
        let process = Process()
        let input = Pipe(), output = Pipe()
        let gone = DispatchSemaphore(value: 0)
        process.executableURL = URL(fileURLWithPath: executable)
        process.arguments = [FakeSSH.flag, "-N", "-M", "-o", "ControlPath=" + socket, "--", "fake"]
        process.environment = [FakeSSH.directoryVariable: scratch.path]
        process.standardInput = input
        process.standardOutput = output
        process.terminationHandler = { _ in gone.signal() }
        guard (try? process.run()) != nil, !output.fileHandleForReading.availableData.isEmpty else {
            return record("leftover_master", false, "could not start")
        }
        LeftoverConnections.end(
            directory: control, ssh: SSHProgram(path: executable, prefix: [FakeSSH.flag]))
        let ended = gone.wait(timeout: .now() + 3) == .success
        let removed = !FileManager.default.fileExists(atPath: socket) && !FileManager.default.fileExists(atPath: stale)
        if !ended { process.terminate() }
        record("leftover_master", ended && removed, "ended: \(ended), sockets removed: \(removed)")
        _ = input
    }

    private func cancelResolve(_ control: String) -> Bool {
        let log = Log()
        guard let session = session("slowresolve", log, control) else {
            record("cancel_resolve", false, "could not start")
            return false
        }
        session.connect(host: "fake")
        let connecting = log.wait { isState($0) { $0 == .connecting } }
        session.disconnect()
        let cancelled = log.wait(timeout: 5) { event in disconnected(event) { $0 == .userRequested } }
        let stopped = finish(session)
        record("cancel_resolve", connecting && cancelled && stopped, "cancelled: \(cancelled), stopped: \(stopped)")
        return stopped
    }

    private func changedHostKey(_ control: String) -> Bool {
        let log = Log()
        guard let session = session("changedkey", log, control) else {
            record("changed_host_key", false, "could not start")
            return false
        }
        session.connect(host: "fake")
        // Accepted, and warned about all the same. In either order.
        var connected = false, warned = false
        _ = log.wait {
            if isState($0, { $0 == .ready }) { connected = true }
            if case .hostKeyWarning(let host, let text) = $0 {
                warned = host == "fake" && text.contains("HAS CHANGED")
            }
            return connected && warned
        }
        record("changed_host_key", connected && warned, log.description)
        return finish(session)
    }

    /// Older lines arrive and the line at the top of the view stays there.
    private func historyScroll(_ control: String) -> Bool {
        let log = Log()
        guard let session = session("history", log, control), let terminal = terminal() else {
            record("history_scroll", false, "could not start")
            return false
        }
        session.connect(host: "fake")
        let ready = log.wait(isReady)
        session.attach(pane: 1, size: terminal.size, feed: terminal.feed, restore: terminal.restore)
        func wait(_ done: (HistoryPager.Scrollbar) -> Bool) -> Bool {
            for _ in 0..<250 {
                if let bar = terminal.scrollbar(), done(bar) { return true }
                usleep(20_000)
            }
            return false
        }
        var detail = "no history"
        var passed = false
        if ready, wait({ $0.total > $0.len && $0.offset + $0.len == $0.total }), let bottom = terminal.scrollbar() {
            // The fixture's 200 rows stand for a first load that came back full.
            var pager = HistoryPager(requested: 200)
            _ = pager.scrolled(bottom, ready: true, selection: false)
            terminal.scroll(rows: 20 - bottom.offset)
            if wait({ $0.offset == 20 }), let bar = terminal.scrollbar(),
               let lines = pager.scrolled(bar, ready: true, selection: false) {
                let top = terminal.topLine()
                session.loadHistory(pane: 1, lines: lines)
                let grown = wait { $0.total > bottom.total && $0.offset > 20 && $0.offset + $0.len < $0.total }
                let kept = grown && wait { _ in terminal.topLine() == top }
                terminal.scroll(rows: -30_000)
                let older = wait { _ in terminal.topLine() == "line 1" }
                passed = kept && older
                detail = "top was \(top), kept: \(kept), older: \(older), now \(terminal.topLine())"
            }
        }
        record("history_scroll", passed, detail)
        return finish(session)
    }

    private func versionMismatch(_ control: String) -> Bool {
        let log = Log()
        guard let session = session("version", log, control) else {
            record("version_mismatch", false, "could not start")
            return false
        }
        session.connect(host: "fake")
        let ok = log.wait { event in
            disconnected(event) {
                if case .versionMismatch(_, let server) = $0 { return server == "fake-9" }
                return false
            }
        }
        record("version_mismatch", ok, log.description)
        return finish(session)
    }
}
