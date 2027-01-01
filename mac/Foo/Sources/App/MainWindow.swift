import AppKit
import CryptoKit
import FooCore
import GhosttyKit

/// The pane a surface's callbacks, on Ghostty's IO thread, speak for.
private final class PaneBinding: @unchecked Sendable {
    let pane: UInt32
    private let lock = NSLock()
    private var active = true

    init(_ pane: UInt32) { self.pane = pane }

    var isActive: Bool { lock.lock(); defer { lock.unlock() }; return active }
    func end() { lock.lock(); active = false; lock.unlock() }
}

/// Dims a pane that is no longer live, and says why. Clicks pass through, so the
/// text underneath can still be selected.
private final class DimView: NSView {
    let label = NSTextField(wrappingLabelWithString: "")

    override init(frame: NSRect) {
        super.init(frame: frame)
        wantsLayer = true
        layer?.backgroundColor = NSColor.black.withAlphaComponent(0.5).cgColor
        label.alignment = .center
        label.textColor = .white
        label.font = .systemFont(ofSize: 13, weight: .medium)
        label.maximumNumberOfLines = 12
        label.translatesAutoresizingMaskIntoConstraints = false
        addSubview(label)
        NSLayoutConstraint.activate([
            label.centerXAnchor.constraint(equalTo: centerXAnchor),
            label.centerYAnchor.constraint(equalTo: centerYAnchor),
            label.widthAnchor.constraint(lessThanOrEqualTo: widthAnchor, constant: -40),
        ])
    }

    required init?(coder: NSCoder) { fatalError("not supported") }
    override func hitTest(_ point: NSPoint) -> NSView? { nil }
}

@MainActor
final class MainWindowController: NSObject, NSWindowDelegate, NSMenuItemValidation {
    private static let recentKey = "recentHosts"
    private static let clientKey = "clientID"

    private let runtime: GhosttyRuntime
    private var session: HostSession!
    private let window: NSWindow
    private let hostField = NSComboBox()
    private let connectButton = NSButton(title: "Connect", target: nil, action: nil)
    private let statusLabel = NSTextField(labelWithString: "Not connected")
    private let panesButton = NSButton(title: "Panes…", target: nil, action: nil)
    private let autoReconnect = NSButton(checkboxWithTitle: "Reconnect automatically", target: nil, action: nil)
    private let container = NSView()
    private let placeholder = NSTextField(labelWithString: "Enter a host and press Return.")
    private let dim = DimView(frame: .zero)
    private let prompts: Prompts
    private let picker = PanePicker()

    private var recent = RecentHosts(UserDefaults.standard.stringArray(forKey: recentKey) ?? [])
    private var host = ""
    private var state = Connection.State.disconnected(.notConnected)
    /// Host key warnings not yet dismissed.
    private var warnings: [(host: String, text: String)] = []
    private let warningLabel = NSTextField(wrappingLabelWithString: "")
    private let warningBar = NSStackView()
    private var surface: TerminalSurfaceView?
    private var binding: PaneBinding?
    private var history = HistoryPager()
    /// Surfaces still being freed.
    private var closing = 0
    private var whenClosed: (() -> Void)?
    /// Show the pane list at the next one.
    private var wantsPicker = false
    /// A connect the user asked for may offer to install or start the server,
    /// once; an automatic retry may not.
    private var mayOffer = false
    private var benchmarking = false

    init?(runtime: GhosttyRuntime, controlDirectory: String) {
        guard let helper = Bundle.main.url(forAuxiliaryExecutable: "foo-askpass")?.path,
              let pinURL = Bundle.main.url(forResource: "PIN", withExtension: nil),
              let pin = try? String(contentsOf: pinURL, encoding: .utf8),
              let commit = pin.split(separator: "\n").first(where: { $0.hasPrefix("commit=") })?.dropFirst(7)
        else { return nil }
        self.runtime = runtime
        window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 900, height: 600),
                          styleMask: [.titled, .closable, .miniaturizable, .resizable],
                          backing: .buffered, defer: false)
        prompts = Prompts(window: window)
        super.init()

        let defaults = UserDefaults.standard
        let clientID = defaults.string(forKey: Self.clientKey) ?? UUID().uuidString
        defaults.set(clientID, forKey: Self.clientKey)
        let home = FileManager.default.homeDirectoryForCurrentUser
        let support = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask).first
        let configuration = HostSessionConfiguration(
            controlDirectory: controlDirectory, askPassHelper: helper, clientID: clientID,
            ghosttyCommit: String(commit),
            configFile: home.appendingPathComponent(".config/foo/config.toml"),
            answersFile: support?.appendingPathComponent("Foo/answers.json"))
        session = HostSession(configuration: configuration) { [weak self] event in
            MainActor.assumeIsolated { self?.handle(event) }
        }
        build()
    }

    func show() {
        window.center()
        window.makeKeyAndOrderFront(nil)
        window.makeFirstResponder(hostField)
    }

    private func build() {
        window.isReleasedWhenClosed = false
        window.delegate = self
        window.title = "Foo"
        window.tabbingMode = .disallowed
        GhosttyRuntime.style(window)

        hostField.placeholderString = "Host, or user@host"
        hostField.addItems(withObjectValues: recent.hosts)
        hostField.completes = true
        hostField.target = self
        hostField.action = #selector(connectFromField)
        // Only Return connects, not loss of focus.
        hostField.cell?.sendsActionOnEndEditing = false
        hostField.setAccessibilityLabel("Host")
        hostField.widthAnchor.constraint(greaterThanOrEqualToConstant: 220).isActive = true
        connectButton.target = self
        connectButton.action = #selector(toggleConnection)
        panesButton.target = self
        panesButton.action = #selector(choosePane)
        panesButton.isEnabled = false
        autoReconnect.target = self
        autoReconnect.action = #selector(toggleAutoReconnect)
        statusLabel.lineBreakMode = .byTruncatingTail
        statusLabel.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
        statusLabel.setContentHuggingPriority(.defaultLow, for: .horizontal)
        statusLabel.setAccessibilityLabel("Connection state")

        let bar = NSStackView(views: [hostField, connectButton, statusLabel, panesButton, autoReconnect])
        bar.edgeInsets = NSEdgeInsets(top: 6, left: 8, bottom: 6, right: 8)

        warningLabel.textColor = .systemRed
        warningLabel.font = .monospacedSystemFont(ofSize: 11, weight: .semibold)
        warningLabel.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
        let dismiss = NSButton(title: "Dismiss", target: self, action: #selector(dismissWarning))
        warningBar.setViews([warningLabel, dismiss], in: .leading)
        warningBar.alignment = .top
        warningBar.edgeInsets = NSEdgeInsets(top: 6, left: 8, bottom: 6, right: 8)
        warningBar.isHidden = true
        // A hidden warning takes no room.
        let header = NSStackView(views: [bar, warningBar])
        header.orientation = .vertical
        header.spacing = 0
        for view in [bar, warningBar] {
            view.widthAnchor.constraint(equalTo: header.widthAnchor).isActive = true
        }

        let content = window.contentView!
        for view in [header, container] {
            view.translatesAutoresizingMaskIntoConstraints = false
            content.addSubview(view)
            view.leadingAnchor.constraint(equalTo: content.leadingAnchor).isActive = true
            view.trailingAnchor.constraint(equalTo: content.trailingAnchor).isActive = true
        }
        placeholder.textColor = .secondaryLabelColor
        placeholder.translatesAutoresizingMaskIntoConstraints = false
        container.addSubview(placeholder)
        dim.autoresizingMask = [.width, .height]
        dim.isHidden = true
        container.addSubview(dim)
        NSLayoutConstraint.activate([
            header.topAnchor.constraint(equalTo: content.topAnchor),
            container.topAnchor.constraint(equalTo: header.bottomAnchor),
            container.bottomAnchor.constraint(equalTo: content.bottomAnchor),
            placeholder.centerXAnchor.constraint(equalTo: container.centerXAnchor),
            placeholder.centerYAnchor.constraint(equalTo: container.centerYAnchor),
        ])
        content.layoutSubtreeIfNeeded()
    }

    private func showWarning() {
        warningBar.isHidden = warnings.isEmpty
        guard let warning = warnings.first else { return }
        warningLabel.stringValue = "ssh warned about the host key of \(warning.host):\n\(warning.text)"
    }

    @objc private func dismissWarning() {
        if !warnings.isEmpty { warnings.removeFirst() }
        showWarning()
    }

    // MARK: Actions

    @objc private func toggleConnection() {
        if case .disconnected = state { connectFromField() } else { disconnect() }
    }

    @objc private func connectFromField() {
        let destination = hostField.stringValue.trimmingCharacters(in: .whitespaces)
        guard !destination.isEmpty else { return NSSound.beep() }
        // Asked for from the field: it is done with, so the pane may take focus.
        DispatchQueue.main.async { [weak self] in
            guard let self, self.hostField.currentEditor() != nil else { return }
            self.window.makeFirstResponder(nil)
        }
        connect(to: destination)
    }

    private func connect(to destination: String) {
        if destination != host {
            closePane(detach: false)
            host = destination
        }
        recent.add(destination)
        UserDefaults.standard.set(recent.hosts, forKey: Self.recentKey)
        hostField.removeAllItems()
        hostField.addItems(withObjectValues: recent.hosts)
        window.subtitle = destination
        mayOffer = true
        session.connect(host: destination)
    }

    @objc func disconnect() {
        mayOffer = false
        session.disconnect()
    }

    @objc func focusHostField() {
        window.makeFirstResponder(hostField)
    }

    @objc func choosePane() {
        guard state == .ready else { return }
        wantsPicker = true
        session.list()
    }

    @objc func newPane() {
        guard state == .ready else { return }
        // The size on screen now; attaching sends the pane's own.
        let grid = surface?.gridSize ?? (columns: 80, rows: 24)
        session.create(cols: UInt32(max(grid.columns, 2)), rows: UInt32(max(grid.rows, 2)))
    }

    /// Attaches again, asking for everything the server has.
    @objc func loadOlderLines() {
        guard let binding, let lines = history.loadAll(ready: state == .ready) else { return }
        session.loadHistory(pane: binding.pane, lines: lines)
    }

    @objc private func toggleAutoReconnect() {
        session.setAutoReconnect(autoReconnect.state == .on)
    }

    func validateMenuItem(_ item: NSMenuItem) -> Bool {
        switch item.action {
        case #selector(disconnect): if case .disconnected = state { return false }
        case #selector(choosePane), #selector(newPane): return state == .ready
        case #selector(loadOlderLines): return state == .ready && binding != nil && !history.loading
        case #selector(benchmark): return !benchmarking
        default: break
        }
        return true
    }

    func systemDidWake() { session.wake() }
    func networkDidChange() { session.networkChanged() }

    // MARK: Session events

    private func handle(_ event: HostSessionEvent) {
        switch event {
        case .state(let from, let new):
            if from == host { update(new) }
        case .panes(let panes):
            if wantsPicker {
                wantsPicker = false
                picker.show(panes, in: window, attach: { [weak self] in self?.attach($0) },
                            create: { [weak self] in self?.newPane() })
            }
        case .created(let pane):
            attach(pane)
        case .screenText(let pane):
            if pane == binding?.pane { history.unavailable = true }
        case .attachFailed(let pane, let text):
            guard pane == binding?.pane else { return }
            closePane(detach: false)
            statusLabel.stringValue = text
            announce(text)
            choosePane()
        case .autoReconnect(let on):
            autoReconnect.state = on ? .on : .off
        case .paneEvent(let event):
            handle(event)
        case .message(let text):
            statusLabel.stringValue = text
            announce(text)
        case .prompt(let from, let request):
            prompts.ask(host: from, request) { [weak self] in self?.disconnect() }
        case .promptGone(let id):
            prompts.dismiss(id)
        case .hostKeyWarning(let from, let text):
            warnings.removeAll { $0.host == from }
            warnings.append((from, text))
            showWarning()
            announce("ssh warned about the host key of \(from)")
        }
    }

    private func handle(_ event: Foo_V1_Event) {
        guard event.pane == binding?.pane else { return }
        switch event.kind {
        case .title(let title):
            window.title = displayText(title, limit: 200, newlines: false)
        case .exited(let status):
            let text = "The program exited with status \(status)."
            statusLabel.stringValue = text
            announce(text)
            // Its last screen stays until another pane is chosen.
            if let binding { session.detach(pane: binding.pane) }
            binding?.end()
            showDim(text + "\nChoose another pane with Command-P.")
            binding = nil
        default:
            break
        }
    }

    private func update(_ new: Connection.State) {
        let changed = new != state
        state = new
        switch new {
        case .connecting:
            statusLabel.stringValue = "Connecting…"
            connectButton.title = "Cancel"
            panesButton.isEnabled = false
            if surface != nil { showDim("Connecting…") }
        case .ready:
            statusLabel.stringValue = "Connected"
            connectButton.title = "Disconnect"
            panesButton.isEnabled = true
            mayOffer = false
            dim.isHidden = true
            if let surface {
                focus(surface)
                if binding == nil { choosePane() }
            } else {
                choosePane()
            }
        case .disconnected(let reason):
            history.disconnected()
            statusLabel.stringValue = reason.summary
            connectButton.title = "Connect"
            panesButton.isEnabled = false
            wantsPicker = false
            picker.close()
            prompts.dismissAll()
            var text = reason.summary
            if !reason.details.isEmpty { text += "\n\n" + reason.details }
            if let surface {
                showDim(text + "\n\nPress Return to reconnect.")
                focus(surface)
            } else {
                placeholder.stringValue = reason.summary
            }
            if changed { react(to: reason) }
        }
        if changed { announce(statusLabel.stringValue) }
    }

    private func react(to reason: Connection.DisconnectReason) {
        switch reason {
        case .authenticationRequired(let stderr) where stderr.contains("REMOTE HOST IDENTIFICATION HAS CHANGED"):
            // ssh's own warning, with nothing to click through.
            prompts.warn("The host key of \(host) changed", reason.details)
        case .transport where surface == nil, .authenticationRequired where surface == nil:
            if !reason.details.isEmpty { prompts.warn("Could not connect to \(host)", reason.details) }
        case .notInstalled where mayOffer:
            mayOffer = false
            offerInstall(update: false)
        case .noServer where mayOffer:
            mayOffer = false
            offerStart(restart: false)
        case .versionMismatch where mayOffer:
            mayOffer = false
            offerInstall(update: true)
        default:
            break
        }
    }

    // MARK: Server

    private func offerInstall(update: Bool) {
        let destination = host
        let offer = ServerOffer(host: destination, path: session.remotePath)
        guard let url = Bundle.main.url(forResource: "foo", withExtension: nil, subdirectory: "server"),
              let binary = try? Data(contentsOf: url) else {
            prompts.warn(update ? "The server on \(destination) needs an update" : "Foo is not installed on \(destination)",
                         "This development build has no server binary, so it cannot install one.")
            return
        }
        let title = update ? "Update the Foo server on \(destination)?" : "Install the Foo server on \(destination)?"
        prompts.confirm(title, offer.installText, button: update ? "Update" : "Install") { [weak self] in
            guard let self, self.host == destination else { return }
            self.statusLabel.stringValue = "Installing…"
            let sha256 = SHA256.hash(data: binary).map { String(format: "%02x", $0) }.joined()
            self.session.install(binary: binary, sha256: sha256) { failure in
                MainActor.assumeIsolated {
                    if let failure { return self.prompts.warn("Could not install", failure) }
                    guard offer.installsTerminfo else { return self.offerStart(restart: update) }
                    self.session.runServerCommand(["server", "install"]) { failure in
                        MainActor.assumeIsolated {
                            // The program is in place; only the terminal description is missing.
                            if let failure { self.statusLabel.stringValue = "Terminal description not installed: \(failure)" }
                            self.offerStart(restart: update)
                        }
                    }
                }
            }
        }
    }

    /// `restart` replaces a running server of another version; programs stay.
    private func offerStart(restart: Bool) {
        let destination = host
        let offer = ServerOffer(host: destination, path: session.remotePath)
        let title = restart ? "Restart the Foo server on \(destination)?" : "Start the Foo server on \(destination)?"
        let text = restart ? offer.startText + " The old server is stopped first; programs keep running." : offer.startText
        prompts.confirm(title, text, button: restart ? "Restart" : "Start") { [weak self] in
            guard let self, self.host == destination else { return }
            self.statusLabel.stringValue = "Starting the server…"
            let start = {
                self.session.runServerCommand(["server", "start"]) { failure in
                    MainActor.assumeIsolated {
                        if let failure { return self.prompts.warn("Could not start the server", failure) }
                        self.session.connect(host: destination)
                    }
                }
            }
            guard restart else { return start() }
            self.session.runServerCommand(["server", "stop"]) { failure in
                MainActor.assumeIsolated {
                    if let failure { return self.prompts.warn("Could not stop the server", failure) }
                    start()
                }
            }
        }
    }

    // MARK: The pane

    private func attach(_ pane: UInt32) {
        if binding?.pane == pane { return }
        closePane(detach: true)
        let session = session!
        let binding = PaneBinding(pane)
        let view = TerminalSurfaceView(
            input: { bytes in
                if binding.isActive { session.input(pane: pane, Data(buffer: bytes)) }
            },
            resize: { columns, rows, width, height in
                guard binding.isActive, columns > 0, rows > 0 else { return }
                session.resize(pane: pane, size: PaneSize(
                    cols: UInt32(columns), rows: UInt32(rows), widthPx: width, heightPx: height))
            })
        view.frame = container.bounds
        view.autoresizingMask = [.width, .height]
        container.addSubview(view, positioned: .below, relativeTo: dim)
        guard view.start(runtime: runtime), let feed = view.feed, let target = view.surface else {
            view.removeFromSuperview()
            statusLabel.stringValue = "The terminal could not be created."
            return
        }
        view.accessibilityName = "Terminal on \(host)"
        view.onReturn = { [weak self] in
            guard let self, case .disconnected = self.state else { return false }
            // To the pane's own host, whatever the field says by now.
            self.connect(to: self.host)
            return true
        }
        view.onFocus = { [weak self] in
            if self?.binding === binding { session.focus(pane: pane) }
        }
        view.onCloseRequest = { [weak self] in self?.window.performClose(nil) }
        self.binding = binding
        surface = view
        history = HistoryPager(requested: session.historyLines)
        view.onScrollbar = { [weak self, weak view] bar in
            guard let self, let view, self.binding === binding,
                  let lines = self.history.scrolled(bar, ready: self.state == .ready, selection: view.hasSelection)
            else { return }
            session.loadHistory(pane: pane, lines: lines)
        }
        placeholder.isHidden = true
        dim.isHidden = true

        // Called on the feed's queue, which is drained before the surface is freed.
        nonisolated(unsafe) let surfaceHandle = target
        view.whenSized { [weak self, weak view] in
            guard let view, self?.binding === binding else { return }
            let grid = view.gridSize
            session.attach(pane: pane, size: PaneSize(cols: UInt32(grid.columns), rows: UInt32(grid.rows)), feed: feed) { [weak self] data in
                let restored = restoreSnapshot(surfaceHandle, data)
                DispatchQueue.main.async { [weak self] in
                    guard let self, self.binding?.pane == pane else { return }
                    self.history.loaded()
                }
                return restored
            }
        }
        focus(view)
    }

    /// Never while a host name is being typed or a sheet is open: the keys would
    /// reach the remote shell.
    private func focus(_ surface: TerminalSurfaceView) {
        guard window.attachedSheet == nil, hostField.currentEditor() == nil else { return }
        window.makeFirstResponder(surface)
    }

    private func closePane(detach: Bool) {
        if detach, let binding { session.detach(pane: binding.pane) }
        binding?.end()
        binding = nil
        dim.isHidden = true
        window.title = "Foo"
        guard let surface else { return }
        self.surface = nil
        surface.removeFromSuperview()
        closing += 1
        surface.close { [weak self] in
            MainActor.assumeIsolated {
                guard let self else { return }
                self.closing -= 1
                if self.closing == 0 { self.whenClosed?() }
            }
        }
        placeholder.isHidden = false
        placeholder.stringValue = "Enter a host and press Return."
    }

    private func showDim(_ text: String) {
        dim.frame = container.bounds
        dim.label.stringValue = text
        dim.isHidden = false
    }

    private func announce(_ text: String) {
        NSAccessibility.post(element: window, notification: .announcementRequested, userInfo: [
            .announcement: text, .priority: NSAccessibilityPriorityLevel.medium.rawValue,
        ])
    }

    // MARK: Window and quit

    func windowDidBecomeKey(_ notification: Notification) {
        if let binding, state == .ready { session.focus(pane: binding.pane) }
    }

    /// Closing the window detaches.
    func windowWillClose(_ notification: Notification) {
        closePane(detach: true)
    }

    /// Calls `completion` once the surface is freed and no `ssh` is left.
    func shutdown(completion: @escaping () -> Void) {
        prompts.dismissAll()
        picker.close()
        window.sheets.forEach { window.endSheet($0) }
        closePane(detach: true)
        var remaining = 2
        let done = {
            remaining -= 1
            if remaining == 0 { completion() }
        }
        if closing == 0 { done() } else { whenClosed = { [weak self] in self?.whenClosed = nil; done() } }
        session.shutdown { MainActor.assumeIsolated { done() } }
    }

    // MARK: Benchmark

    /// Runs off the main thread; its windows cover this one until it is done.
    @objc func benchmark() {
        benchmarking = true
        DispatchQueue.global(qos: .userInitiated).async {
            // Never with vsync off here: Ghostty warns it can panic real Macs.
            let report = Benchmark.run(vsync: [true])
            DispatchQueue.main.async { [weak self] in
                guard let self else { return }
                self.benchmarking = false
                self.window.makeKeyAndOrderFront(nil)
                self.prompts.report(report.text)
            }
        }
    }
}
