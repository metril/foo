import FooCore
import Foundation
#if canImport(Glibc)
import Glibc
#elseif canImport(Darwin)
import Darwin
#endif

/// How `ssh` is run. The self-test puts a scripted fake in its place.
struct SSHProgram: Sendable {
    var path = "/usr/bin/ssh"
    var prefix: [String] = []
    var environment: [String: String] = [:]
}

struct HostSessionConfiguration: Sendable {
    var ssh = SSHProgram()
    var controlDirectory: String
    var askPassHelper: String
    var clientID: String
    var ghosttyCommit: String
    var configFile: URL?
    var answersFile: URL?
}

/// What the session tells its owner, on the callback queue.
enum HostSessionEvent: Sendable {
    case state(host: String, Connection.State)
    case panes([Foo_V1_PaneInfo])
    case created(pane: UInt32)
    /// The pane's screen arrives as text to redraw, not as a snapshot.
    case screenText(pane: UInt32)
    /// The pane is gone or refused; the session has forgotten it.
    case attachFailed(pane: UInt32, String)
    /// What applies to this host, until the user says otherwise.
    case autoReconnect(Bool)
    case paneEvent(Foo_V1_Event)
    /// To be shown until the user dismisses it.
    case hostKeyWarning(host: String, String)
    case message(String)
    case prompt(host: String, AskPassRequest)
    case promptGone(id: Int)
}

/// Ends the `ssh` masters that a copy which crashed or was killed left running,
/// with their forwards, and removes their sockets. Only for the holder of the
/// directory's lock, before it connects anywhere. Blocks for a moment.
enum LeftoverConnections {
    static func end(directory: String, ssh: SSHProgram) {
        let names = (try? FileManager.default.contentsOfDirectory(atPath: directory)) ?? []
        // A control socket is named by 16 hex digits; `ssh` adds a suffix
        // while it sets one up.
        let sockets = names.filter { $0.prefix(16).count == 16 && $0.prefix(16).allSatisfy(\.isHexDigit) }
        let group = DispatchGroup()
        var running: [Process] = []
        for name in sockets where name.count == 16 {
            let process = Process()
            process.executableURL = URL(fileURLWithPath: ssh.path)
            // The host is not used: the socket says which master.
            process.arguments = ssh.prefix + ["-F", "none", "-S", directory + "/" + name, "-O", "exit", "--", "foo"]
            process.environment = ProcessInfo.processInfo.environment.merging(ssh.environment) { $1 }
            process.standardInput = FileHandle.nullDevice
            process.standardOutput = FileHandle.nullDevice
            process.standardError = FileHandle.nullDevice
            group.enter()
            process.terminationHandler = { _ in group.leave() }
            if (try? process.run()) != nil { running.append(process) } else { group.leave() }
        }
        if group.wait(timeout: .now() + 3) == .timedOut {
            for process in running where process.isRunning { _ = kill(process.processIdentifier, SIGKILL) }
        }
        for name in sockets + names.filter({ $0.hasPrefix("ask-") }) { _ = unlink(directory + "/" + name) }
    }
}

/// One host: the shared `ssh` connection, the client running over it and the
/// `FooCore` state machine. Everything runs on its own queue, which never blocks.
final class HostSession: @unchecked Sendable {
    /// Wait for `-O exit`, and then for a signal, before going further.
    private static let exitDeadline = 2.0
    /// A snapshot larger than this would not be restored anyway.
    static let maxSnapshot = 128 << 20

    private struct Pane {
        var pump: OutputPump
        /// Runs on the feed's queue.
        var restore: @Sendable (Data) -> Bool
        var snapshot = Data()
    }

    private final class Master {
        let process: ChildProcess
        var ready = false
        var token: String?
        var banner = Data()
        var hostKeyWarning: String?
        init(_ process: ChildProcess) { self.process = process }
    }

    let configuration: HostSessionConfiguration
    private let queue = DispatchQueue(label: "foo.session", qos: .userInteractive)
    private let callbackQueue: DispatchQueue
    private let onEvent: @Sendable (HostSessionEvent) -> Void
    private let askPass: AskPassServer?

    private var host = ""
    private var command: SSHCommand?
    private var forwarding: Forwarding?
    private var policy = PolicyEngine(config: Config())
    private var settings = Config().settings(for: HostID("localhost"))
    private var connection: Connection?
    private var autoReconnect: Bool?
    /// Counts connects, so that a slow `ssh -G` for an old one is ignored.
    private var generation = 0

    private var master: Master?
    private var stoppingMaster = false
    /// The transport waiting for the master, and whether it may prompt.
    private var waiting: (transport: Int, interactive: Bool)?
    private var client: (transport: Int, process: ChildProcess)?
    /// The `ssh -G` that is running.
    private var resolving: ChildProcess?
    private var others: [ObjectIdentifier: ChildProcess] = [:]
    private var masterErrors = ""
    private var timer: DispatchSourceTimer?
    private var panes: [UInt32: Pane] = [:]
    private var idle: [() -> Void] = []

    init(configuration: HostSessionConfiguration, callbackQueue: DispatchQueue = .main,
         onEvent: @escaping @Sendable (HostSessionEvent) -> Void) {
        self.configuration = configuration
        self.callbackQueue = callbackQueue
        self.onEvent = onEvent
        askPass = AskPassServer(directory: configuration.controlDirectory, queue: queue)
    }

    // MARK: Requests, from any thread

    func connect(host: String) { queue.async { self.open(host) } }
    func disconnect() {
        queue.async {
            // Before there is a connection to tell.
            if self.cancelResolving() {
                self.emit(.state(host: self.host, .disconnected(.userRequested)))
            } else {
                self.handle(.disconnect)
            }
        }
    }
    func wake() { queue.async { self.pathChanged(.wake) } }
    func networkChanged() { queue.async { self.pathChanged(.networkChanged) } }

    /// Overrides `auto_reconnect` from the config file.
    func setAutoReconnect(_ on: Bool) {
        queue.async {
            self.autoReconnect = on
            self.handle(.setAutoReconnect(on))
        }
    }

    func list() { queue.async { self.handle(.list) } }

    func create(cols: UInt32, rows: UInt32) {
        queue.async { self.handle(.create(token: 0, CreateRequest(cols: cols, rows: rows))) }
    }

    /// `restore` imports a snapshot and is called on the feed's queue.
    func attach(pane: UInt32, size: PaneSize, feed: ByteFeed,
                restore: @escaping @Sendable (Data) -> Bool) {
        queue.async {
            let pump = OutputPump(feed: feed, queue: self.queue)
            pump.onBlocked = { [weak self] _ in self?.updateBackpressure() }
            pump.onConsumed = { [weak self] position in self?.handle(.consumed(pane: pane, position)) }
            self.panes[pane] = Pane(pump: pump, restore: restore)
            self.handle(.attach(pane: pane, size: size, historyLines: self.settings.historyLines))
            self.handle(.focus(pane: pane))
        }
    }

    func detach(pane: UInt32) {
        queue.async {
            self.panes[pane] = nil
            self.updateBackpressure()
            self.handle(.detach(pane: pane))
        }
    }

    func loadHistory(pane: UInt32, lines: UInt32) { queue.async { self.handle(.loadHistory(pane: pane, lines: lines)) } }
    func resize(pane: UInt32, size: PaneSize) { queue.async { self.handle(.resize(pane: pane, size: size)) } }
    func focus(pane: UInt32) { queue.async { self.handle(.focus(pane: pane)) } }
    func input(pane: UInt32, _ data: Data) { queue.async { self.handle(.input(pane: pane, data)) } }

    /// Copies the server over the shared connection. `completion` gets nil on
    /// success, else what went wrong.
    func install(binary: Data, sha256: String, completion: @escaping @Sendable (String?) -> Void) {
        queue.async {
            do {
                let (command, forwarding) = try self.ready()
                var input = try SSHCommand.installHeader(sha256: sha256, target: self.settings.remotePath)
                input.append(binary)
                self.run(try command.install(host: self.host, forwarding: forwarding), input: input,
                         completion: completion)
            } catch {
                self.callbackQueue.async { completion(Self.describe(error)) }
            }
        }
    }

    /// Runs `foo` with `arguments` on the host.
    func runServerCommand(_ arguments: [String], completion: @escaping @Sendable (String?) -> Void) {
        queue.async {
            do {
                let (command, forwarding) = try self.ready()
                let remote = [self.settings.remotePath] + arguments
                self.run(try command.client(host: self.host, remote: remote, forwarding: forwarding), input: nil,
                         completion: completion)
            } catch {
                self.callbackQueue.async { completion(Self.describe(error)) }
            }
        }
    }

    var remotePath: String { queue.sync { settings.remotePath } }
    /// What an attach asks for; 0 is the server's default.
    var historyLines: UInt32 { queue.sync { settings.historyLines } }

    /// Disconnects and calls `completion` once no `ssh` of ours is running.
    func shutdown(completion: @escaping @Sendable () -> Void) {
        queue.async {
            _ = self.cancelResolving()
            // Before disconnecting, which starts `-O exit`.
            self.others.values.forEach { $0.terminate() }
            self.handle(.disconnect)
            self.stopMaster()
            self.whenIdle { self.callbackQueue.async(execute: completion) }
        }
    }

    // MARK: Opening

    private func emit(_ event: HostSessionEvent) {
        callbackQueue.async { [onEvent] in onEvent(event) }
    }

    private static func describe(_ error: Error) -> String {
        switch error {
        case SSHCommandError.invalidHost: "That is not a usable host name."
        case SSHCommandError.invalidControlDirectory: "The directory for control sockets is unusable."
        case SSHCommandError.invalidRemoteCommand: "remote_path in the config file is unusable."
        case let error as ConfigError: error.description
        case SessionError.notConnected: "The connection was lost. Connect again."
        default: error.localizedDescription
        }
    }

    private enum SessionError: Error { case notConnected }

    private func ready() throws -> (SSHCommand, Forwarding) {
        guard master?.ready == true, let command, let forwarding else { throw SessionError.notConnected }
        return (command, forwarding)
    }

    private func open(_ destination: String) {
        if destination == host, let connection {
            if case .disconnected = connection.state { handle(.connect) }
            return
        }
        _ = cancelResolving()
        let generation = generation
        handle(.disconnect)
        // A choice made for another host does not carry over.
        if !host.isEmpty { autoReconnect = nil }
        connection = nil
        panes = [:]
        host = destination
        do {
            let command = try SSHCommand(controlDirectory: configuration.controlDirectory)
            let resolve = try command.resolve(host: destination)
            let config = try configuration.configFile.map { try Config.load($0) } ?? Config()
            for warning in config.warnings { emit(.message("config.toml:\(warning.line): \(warning.message)")) }
            let saved = try configuration.answersFile.map { try SavedAnswers.load($0) } ?? SavedAnswers()
            self.command = command
            policy = PolicyEngine(config: config, saved: saved)
            emit(.state(host: destination, .connecting))
            var output = Data()
            let process = child(resolve)
            process.onOutput = { if output.count < 1 << 20 { output.append($0) } }
            process.onExit = { [weak self, weak process] status, errors in
                guard let self, let process else { return }
                self.forget(process)
                guard generation == self.generation else { return }
                self.resolving = nil
                guard status == 0 else {
                    self.emit(.state(host: destination,
                                     .disconnected(.transport(status: status, stderr: errors))))
                    return
                }
                self.resolved(SSHConfig(output: String(decoding: output, as: UTF8.self)))
            }
            others[ObjectIdentifier(process)] = process
            try process.start()
            resolving = process
        } catch {
            host = ""
            emit(.state(host: destination, .disconnected(.notConnected)))
            emit(.message(Self.describe(error)))
        }
    }

    /// Stops `ssh -G`, and ignores what it says. False if none was running.
    private func cancelResolving() -> Bool {
        generation += 1
        guard let resolving else { return false }
        self.resolving = nil
        resolving.terminate()
        queue.asyncAfter(deadline: .now() + Self.exitDeadline) { [weak resolving] in resolving?.forceKill() }
        return true
    }

    private func resolved(_ ssh: SSHConfig) {
        let id = HostID(host, user: ssh.user)
        settings = policy.config.settings(for: id)
        forwarding = policy.forwarding(host: id, ssh: ssh)
        emit(.autoReconnect(autoReconnect ?? settings.autoReconnect))
        connection = Connection(configuration: .init(
            clientID: configuration.clientID, ghosttyCommit: configuration.ghosttyCommit,
            compression: !ssh.compression, autoReconnect: autoReconnect ?? settings.autoReconnect))
        handle(.connect)
    }

    // MARK: The state machine

    private var now: Double { Double(DispatchTime.now().uptimeNanoseconds) / 1e9 }

    private func handle(_ event: Connection.Event) {
        guard let connection else { return }
        for effect in connection.handle(event, now: now) { apply(effect) }
    }

    private func pathChanged(_ event: Connection.Event) {
        // A shared connection still being set up may hang on the old network.
        if let connection, connection.state == .connecting, master?.ready == false,
           client == nil, waiting?.interactive == false {
            stopMaster()
        }
        handle(event)
    }

    private func apply(_ effect: Connection.Effect) {
        switch effect {
        case .startTransport(let id, let interactive):
            waiting = (id, interactive)
            startWaiting()
        case .stopTransport(let id):
            if waiting?.transport == id { waiting = nil }
            if let client, client.transport == id {
                self.client = nil
                let process = client.process
                process.onOutput = nil
                process.onExit = { [weak self, weak process] _, _ in
                    if let self, let process { self.forget(process) }
                }
                others[ObjectIdentifier(process)] = process
                // So that its end is seen.
                process.setPaused(false)
                process.terminate()
            }
        case .send(let data):
            client?.process.write(data)
        case .setDeadline(let at):
            timer?.cancel()
            timer = nil
            guard let at else { return }
            let timer = DispatchSource.makeTimerSource(queue: queue)
            timer.schedule(deadline: .now() + max(0, at - now), leeway: .milliseconds(1))
            timer.setEventHandler { [weak self] in
                self?.timer?.cancel()
                self?.timer = nil
                self?.handle(.deadline)
            }
            timer.resume()
            self.timer = timer
        case .publish(let change):
            publish(change)
        }
    }

    private func publish(_ change: Connection.Change) {
        switch change {
        case .state(let state):
            emit(.state(host: host, state))
            if case .disconnected(let reason) = state, !reason.keepsMaster { stopMaster() }
        case .panes(let list):
            emit(.panes(list))
        case .created(_, let pane):
            emit(.created(pane: pane))
        case .event(let event):
            emit(.paneEvent(event))
        case .attached(let id, let mode, _, let reset):
            panes[id]?.snapshot = Data()
            // A snapshot replaces the terminal by itself. Everything else is
            // written to a reset terminal, scrollback included.
            if mode == .screenText { emit(.screenText(pane: id)) }
            if reset && mode != .snapshot { panes[id]?.pump.write(Data("\u{1b}c\u{1b}[3J".utf8)) }
        case .output(let id, let data, let end):
            panes[id]?.pump.write(data, end: end)
        case .snapshot(let id, let data, let mode):
            if mode == .screenText {
                panes[id]?.pump.write(data)
            } else if let count = panes[id]?.snapshot.count, count + data.count <= Self.maxSnapshot {
                panes[id]?.snapshot.append(data)
            }
        case .snapshotEnd(let id, let position):
            guard let pane = panes[id] else { return }
            if !pane.snapshot.isEmpty {
                let data = pane.snapshot, restore = pane.restore
                panes[id]?.snapshot = Data()
                pane.pump.perform { [weak self] in
                    if !restore(data) { self?.emit(.message("The pane's screen could not be restored.")) }
                }
            }
            pane.pump.write(Data(), end: position)
        case .policyRequest(let id, _, let category, _):
            // No prompts yet: what nothing allows is denied. Nothing here acts
            // on a request by itself.
            let decision = policy.decide(wireCategory: category, host: HostID(host))
            handle(.policyReply(id: id, allow: decision.verdict == .allow))
        case .policyWithdrawn:
            break
        case .requestFailed(let request, let pane, _, let message):
            let text = displayText(message, limit: 200, newlines: false)
            if request == .attach, let pane {
                panes[pane] = nil
                updateBackpressure()
                emit(.attachFailed(pane: pane, text))
            } else {
                emit(.message(text))
            }
        }
    }

    private func updateBackpressure() {
        client?.process.setPaused(panes.values.contains { $0.pump.blocked })
    }

    // MARK: Processes

    private func child(_ arguments: [String], askPassToken: String? = nil) -> ChildProcess {
        var environment = ProcessInfo.processInfo.environment
        environment.merge(configuration.ssh.environment) { $1 }
        if let askPass, let askPassToken {
            environment["SSH_ASKPASS"] = configuration.askPassHelper
            environment["SSH_ASKPASS_REQUIRE"] = "force"
            environment[AskPassProtocol.socketVariable] = askPass.path
            environment[AskPassProtocol.tokenVariable] = askPassToken
        } else {
            environment["SSH_ASKPASS"] = nil
            environment["SSH_ASKPASS_REQUIRE"] = "never"
        }
        return ChildProcess(executable: configuration.ssh.path, arguments: configuration.ssh.prefix + arguments,
                            environment: environment, queue: queue)
    }

    private func forget(_ process: ChildProcess) {
        others[ObjectIdentifier(process)] = nil
        checkIdle()
    }

    /// A short command over the shared connection.
    private func run(_ arguments: [String], input: Data?, completion: @escaping @Sendable (String?) -> Void) {
        let process = child(arguments)
        process.onExit = { [weak self, weak process] status, errors in
            guard let self, let process else { return }
            self.forget(process)
            let text = displayText(errors, limit: 1000).trimmingCharacters(in: .whitespacesAndNewlines)
            let failure = status == 0 ? nil : (text.isEmpty ? "The command failed with status \(status)." : text)
            self.callbackQueue.async { completion(failure) }
        }
        do {
            try process.start()
        } catch {
            callbackQueue.async { completion(error.localizedDescription) }
            return
        }
        others[ObjectIdentifier(process)] = process
        if let input { process.write(input) }
        process.closeInput()
    }

    private func transportFailed(_ transport: Int, _ status: Int32, _ errors: String) {
        handle(.transportClosed(transport: transport, status: status, stderr: errors))
    }

    private func startWaiting() {
        guard let waiting, !stoppingMaster, let command, let forwarding else { return }
        guard let master else { return startMaster(interactive: waiting.interactive) }
        guard master.ready else { return }
        self.waiting = nil
        let id = waiting.transport
        do {
            let process = child(try command.client(
                host: host, remote: [settings.remotePath, "connect"], forwarding: forwarding))
            process.onOutput = { [weak self] data in self?.handle(.received(transport: id, data)) }
            process.onExit = { [weak self, weak process] status, errors in
                guard let self else { return }
                if let process, self.client?.process === process { self.client = nil }
                // When the shared connection died, its words say why.
                self.transportFailed(id, status, status == 255 ? self.masterErrors + errors : errors)
                self.checkIdle()
            }
            try process.start()
            client = (id, process)
            updateBackpressure()
        } catch {
            transportFailed(id, 255, Self.describe(error))
        }
    }

    private func startMaster(interactive: Bool) {
        guard let command, let forwarding else { return }
        let host = host
        do {
            // A socket left behind, perhaps with a master still on it after a
            // crash: end that one before ssh will listen again.
            let path = try command.controlPath(host: host)
            if FileManager.default.fileExists(atPath: path) {
                return removeStale(path, try command.control(host: host, .exit))
            }
            let arguments = try command.master(host: host, interactive: interactive, forwarding: forwarding)
            var token: String?
            if interactive, let askPass {
                token = askPass.grant(
                    ask: { [weak self] request in self?.emit(.prompt(host: host, request)) },
                    gone: { [weak self] id in self?.emit(.promptGone(id: id)) })
            }
            let process = child(arguments, askPassToken: token)
            let master = Master(process)
            master.token = token
            process.onOutput = { [weak self, weak master] data in
                guard let self, let master, master === self.master, !master.ready else { return }
                master.banner = Data((master.banner + data).suffix(4096))
                guard master.banner.range(of: Data((SSHCommand.masterReady + "\n").utf8)) != nil else { return }
                master.ready = true
                master.banner = Data()
                self.masterErrors = ""
                self.startWaiting()
            }
            // Whether or not it then connects: `ssh_config` may let it.
            process.onErrors = { [weak self, weak master] errors in
                guard let self, let master,
                      let warning = hostKeyWarning(in: String(decoding: errors, as: UTF8.self)),
                      warning != master.hostKeyWarning else { return }
                master.hostKeyWarning = warning
                self.emit(.hostKeyWarning(host: host, warning))
            }
            process.onExit = { [weak self, weak master] status, errors in
                guard let self, let master else { return }
                if let token = master.token { self.askPass?.revoke(token) }
                self.masterExited(master, status, errors)
            }
            try process.start()
            if let token { askPass?.allow(token, pid: process.pid) }
            self.master = master
        } catch {
            if let waiting {
                self.waiting = nil
                transportFailed(waiting.transport, 255, Self.describe(error))
            }
        }
    }

    private func removeStale(_ path: String, _ arguments: [String]) {
        stoppingMaster = true
        let process = child(arguments)
        process.onExit = { [weak self, weak process] _, _ in
            guard let self, let process else { return }
            _ = unlink(path)
            self.stoppingMaster = false
            self.forget(process)
            self.startWaiting()
            self.checkIdle()
        }
        do {
            try process.start()
            others[ObjectIdentifier(process)] = process
            queue.asyncAfter(deadline: .now() + Self.exitDeadline) { [weak process] in process?.forceKill() }
        } catch {
            _ = unlink(path)
            stoppingMaster = false
        }
    }

    private func masterExited(_ exited: Master, _ status: Int32, _ errors: String) {
        guard exited === master else { return }
        master = nil
        masterErrors = errors
        if stoppingMaster {
            stoppingMaster = false
            startWaiting()
        } else if let waiting {
            self.waiting = nil
            transportFailed(waiting.transport, status, errors)
        }
        checkIdle()
    }

    /// `-O exit`, then signals if it does not go.
    private func stopMaster() {
        guard let stopping = master, !stoppingMaster else { return checkIdle() }
        stoppingMaster = true
        if let token = stopping.token { askPass?.revoke(token) }
        if stopping.ready, let command, let arguments = try? command.control(host: host, .exit) {
            let process = child(arguments)
            process.onExit = { [weak self, weak process] _, _ in
                if let self, let process { self.forget(process) }
            }
            if (try? process.start()) != nil { others[ObjectIdentifier(process)] = process }
        } else {
            stopping.process.terminate()
        }
        queue.asyncAfter(deadline: .now() + Self.exitDeadline) { [weak stopping] in stopping?.process.terminate() }
        queue.asyncAfter(deadline: .now() + 2 * Self.exitDeadline) { [weak stopping] in stopping?.process.forceKill() }
    }

    private func whenIdle(_ body: @escaping () -> Void) {
        idle.append(body)
        checkIdle()
    }

    private func checkIdle() {
        guard master == nil, client == nil, others.isEmpty, !idle.isEmpty else { return }
        let waiting = idle
        idle = []
        waiting.forEach { $0() }
    }
}
