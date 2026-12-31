import AppKit
import GhosttyKit

/// A window with one terminal driven by a PTY that the app owns.
@MainActor
final class SpikeApp: NSObject, NSApplicationDelegate, NSWindowDelegate, NSTextFieldDelegate {
    private var window: NSWindow!
    private var commandField: NSTextField!
    private var terminalArea: NSView!
    private var backendControl: NSSegmentedControl!
    private var snapshotButton: NSButton!
    private var floodButton: NSButton!
    private var benchmarkButton: NSButton!
    private var session: TerminalSession?
    private var selfTest: SelfTest?
    /// Sessions whose surface is not freed yet.
    private var closing = 0
    private var quitPending = false

    private static let autoFillHeuristics = "NSAutoFillHeuristicControllerEnabled"

    /// As in Ghostty's AppDelegate: on macOS 26 the AutoFill heuristics can badly
    /// slow typing in a terminal, and press-and-hold blocks key repeat. These are
    /// defaults, so a launch argument can still turn either on to compare.
    func applicationWillFinishLaunching(_ notification: Notification) {
        UserDefaults.standard.register(defaults: [
            Self.autoFillHeuristics: false,
            "ApplePressAndHoldEnabled": false,
        ])
    }

    func applicationDidFinishLaunching(_ notification: Notification) {
        guard let runtime = GhosttyRuntime.shared(vsync: true) else {
            fputs("could not start Ghostty\n", stderr)
            exit(1)
        }

        let arguments = CommandLine.arguments
        if let index = arguments.firstIndex(of: "--selftest") {
            guard index + 1 < arguments.count else {
                fputs("usage: Spike --selftest OUT_DIR\n", stderr)
                exit(2)
            }
            selfTest = SelfTest(runtime: runtime, output: URL(fileURLWithPath: arguments[index + 1]))
            selfTest?.run()
            return
        }

        NSApp.mainMenu = makeMenu()
        makeWindow()
        NSApp.activate()
        startSession()
    }

    func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool {
        selfTest == nil
    }

    func windowWillClose(_ notification: Notification) {
        closeSession()
    }

    /// Waits for surfaces to be freed, without blocking the main thread the
    /// writer may need, and for two seconds at most.
    func applicationShouldTerminate(_ sender: NSApplication) -> NSApplication.TerminateReply {
        closeSession()
        if closing == 0 { return .terminateNow }
        quitPending = true
        DispatchQueue.main.asyncAfter(deadline: .now() + 2) { [weak self] in self?.finishQuit() }
        return .terminateLater
    }

    private func closeSession() {
        guard let session else { return }
        self.session = nil
        closing += 1
        session.close { [self] in
            closing -= 1
            if closing == 0 { finishQuit() }
        }
    }

    private func finishQuit() {
        guard quitPending else { return }
        quitPending = false
        NSApp.reply(toApplicationShouldTerminate: true)
    }

    private func makeMenu() -> NSMenu {
        let menu = NSMenu()
        func add(_ title: String, _ items: [(String, Selector, String)]) {
            let submenu = NSMenu(title: title)
            for (name, action, key) in items {
                submenu.addItem(withTitle: name, action: action, keyEquivalent: key)
            }
            let item = NSMenuItem()
            item.submenu = submenu
            menu.addItem(item)
        }
        add("Spike", [("Quit Spike", #selector(NSApplication.terminate(_:)), "q")])
        add("Edit", [
            ("Cut", #selector(NSText.cut(_:)), "x"),
            ("Copy", #selector(NSText.copy(_:)), "c"),
            ("Paste", #selector(NSText.paste(_:)), "v"),
            ("Select All", #selector(NSText.selectAll(_:)), "a"),
        ])
        add("Window", [("Close", #selector(NSWindow.performClose(_:)), "w")])
        return menu
    }

    private func makeWindow() {
        window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 900, height: 600),
                          styleMask: [.titled, .closable, .miniaturizable, .resizable],
                          backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        window.delegate = self
        window.title = "Spike"
        GhosttyRuntime.style(window)

        commandField = NSTextField(string: "")
        commandField.placeholderString = "Login shell (or a command such as: ssh myhost)"
        commandField.target = self
        commandField.action = #selector(startSession)
        // Only Return starts a session, not loss of focus.
        commandField.cell?.sendsActionOnEndEditing = false

        backendControl = NSSegmentedControl(labels: TerminalBackend.allCases.map(\.label), trackingMode: .selectOne,
                                            target: self, action: #selector(startSession))
        backendControl.selectedSegment = 0
        snapshotButton = NSButton(title: "Load Snapshot", target: self, action: #selector(loadSnapshot))
        floodButton = NSButton(title: "Flood", target: self, action: #selector(flood))
        benchmarkButton = NSButton(title: "Benchmark", target: self, action: #selector(benchmark))

        let bar = NSStackView(views: [
            commandField, backendControl, snapshotButton, floodButton, benchmarkButton,
        ])
        bar.edgeInsets = NSEdgeInsets(top: 6, left: 6, bottom: 6, right: 6)
        terminalArea = NSView()

        let content = window.contentView!
        for view in [bar, terminalArea!] {
            view.translatesAutoresizingMaskIntoConstraints = false
            content.addSubview(view)
            view.leadingAnchor.constraint(equalTo: content.leadingAnchor).isActive = true
            view.trailingAnchor.constraint(equalTo: content.trailingAnchor).isActive = true
        }
        NSLayoutConstraint.activate([
            bar.topAnchor.constraint(equalTo: content.topAnchor),
            terminalArea.topAnchor.constraint(equalTo: bar.bottomAnchor),
            terminalArea.bottomAnchor.constraint(equalTo: content.bottomAnchor),
        ])
        window.center()
        window.makeKeyAndOrderFront(nil)
        content.layoutSubtreeIfNeeded()
    }

    @objc private func startSession() {
        closeSession()
        let backend = TerminalBackend.allCases[backendControl.selectedSegment]
        // The subtitle, because programs set the title.
        window.title = "Spike"
        let autoFill = UserDefaults.standard.bool(forKey: Self.autoFillHeuristics)
        window.subtitle = "\(backend.label), AutoFill heuristics \(autoFill ? "on" : "off")"
        // These feed the terminal directly, which Ghostty's own backend has no way to do.
        snapshotButton.isEnabled = backend == .foo
        floodButton.isEnabled = backend == .foo
        session = GhosttyRuntime.shared(vsync: true).flatMap {
            TerminalSession(runtime: $0, container: terminalArea, backend: backend,
                            command: commandField.stringValue)
        }
        guard let session else {
            window.title = "Spike (could not start)"
            return
        }
        session.view.onCloseRequest = { [weak self] in self?.window.performClose(nil) }
        window.makeFirstResponder(session.view)
    }

    @objc private func loadSnapshot() {
        guard let session,
              let url = Bundle.main.url(forResource: "vim", withExtension: "snapshot"),
              let data = try? Data(contentsOf: url) else { return }
        session.view.restoreSnapshot(data) { [weak self] ok in
            if !ok { self?.window.title = "Spike (snapshot rejected)" }
        }
        window.makeFirstResponder(session.view)
    }

    /// Runs off the main thread; its windows cover this one until it is done.
    @objc private func benchmark() {
        benchmarkButton.isEnabled = false
        DispatchQueue.global(qos: .userInitiated).async {
            // Never with vsync off here: Ghostty warns it can panic real Macs.
            let report = Benchmark.run(vsync: [true])
            DispatchQueue.main.async { [weak self] in self?.show(report.text) }
        }
    }

    private func show(_ results: String) {
        benchmarkButton.isEnabled = true
        guard window.isVisible else { return }
        window.makeKeyAndOrderFront(nil)
        window.makeFirstResponder(session?.view)

        let scroll = NSTextView.scrollableTextView()
        scroll.frame = NSRect(x: 0, y: 0, width: 620, height: 340)
        if let text = scroll.documentView as? NSTextView {
            text.isEditable = false
            text.font = .monospacedSystemFont(ofSize: 11, weight: .regular)
            text.string = results
        }
        let alert = NSAlert()
        alert.messageText = "Benchmark results"
        alert.accessoryView = scroll
        alert.addButton(withTitle: "Copy")
        alert.addButton(withTitle: "Close")
        alert.beginSheetModal(for: window) { response in
            guard response == .alertFirstButtonReturn else { return }
            NSPasteboard.general.clearContents()
            NSPasteboard.general.setString(results, forType: .string)
        }
    }

    /// Pushes 100 MB of text straight into the terminal from a background thread.
    @objc private func flood() {
        guard let feed = session?.view.feed else { return }
        window.makeFirstResponder(session?.view)
        DispatchQueue.global(qos: .userInitiated).async {
            SelfTest.flood(feed, megabytes: 100)
        }
    }
}

/// Which side owns the PTY.
enum TerminalBackend: CaseIterable {
    case foo, ghostty

    var label: String { self == .foo ? "Foo path" : "Ghostty path" }
}

/// A terminal view and the child process behind it.
@MainActor
final class TerminalSession {
    let view: TerminalSurfaceView
    /// Nil when Ghostty runs the child.
    private let process: PTYProcess?

    /// Runs `program` if given. Otherwise `command` runs through the user's login
    /// shell, and an empty one starts the shell itself.
    init?(runtime: GhosttyRuntime, container: NSView, backend: TerminalBackend, command: String = "",
          program: [String]? = nil, trace: StageTrace? = nil, reportsOcclusion: Bool = true) {
        var added = ["TERM": "xterm-256color", "COLORTERM": "truecolor"]
        added["LANG"] = ProcessInfo.processInfo.environment["LANG"] ?? "en_US.UTF-8"
        let environment = ProcessInfo.processInfo.environment.merging(added) { $1 }
        var argv = [environment["SHELL"] ?? "/bin/zsh", "-l"]
        let command = command.trimmingCharacters(in: .whitespaces)
        if !command.isEmpty { argv += ["-c", command] }
        if let program { argv = program }

        let process: PTYProcess?
        if backend == .foo {
            guard let child = try? PTYProcess(path: argv[0], arguments: Array(argv.dropFirst()),
                                              environment: environment, columns: 80, rows: 24)
            else { return nil }
            child.trace = trace
            process = child
            let input: @Sendable (UnsafeBufferPointer<UInt8>) -> Void
            if let trace {
                input = {
                    trace.mark(.input)
                    child.write($0)
                }
            } else {
                input = { child.write($0) }
            }
            view = TerminalSurfaceView(
                input: input,
                resize: { child.resize(columns: $0, rows: $1, widthPx: $2, heightPx: $3) })
        } else {
            process = nil
            view = TerminalSurfaceView(backend: .exec(
                command: argv.map(shellQuote).joined(separator: " "), environment: added,
                workingDirectory: environment["HOME"] ?? "/"))
        }
        self.process = process
        view.trace = trace
        view.reportsOcclusion = reportsOcclusion
        view.frame = container.bounds
        view.autoresizingMask = [.width, .height]
        container.addSubview(view)
        let started = view.start(runtime: runtime)
        guard let process else {
            if !started {
                view.removeFromSuperview()
                return nil
            }
            return
        }
        guard started, let feed = view.feed, let surface = view.surface else {
            view.removeFromSuperview()
            process.terminate()
            // Starting the reader is what reaps the child.
            process.start(feed: ByteFeed { _ in }, onExit: { _ in })
            return nil
        }
        let grid = view.gridSize
        process.resize(columns: grid.columns, rows: grid.rows)
        process.start(feed: feed) { exit in
            feed.perform { ghostty_surface_process_exit(surface, exit.code, exit.runtimeMs) }
        }
    }

    func close(completion: @escaping () -> Void) {
        process?.terminate()
        view.removeFromSuperview()
        view.close(completion: completion)
    }
}
