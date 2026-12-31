import AppKit
import GhosttyKit

/// A window with one terminal driven by a PTY that the app owns.
@MainActor
final class SpikeApp: NSObject, NSApplicationDelegate, NSWindowDelegate, NSTextFieldDelegate {
    private var runtime: GhosttyRuntime!
    private var window: NSWindow!
    private var commandField: NSTextField!
    private var terminalArea: NSView!
    private var session: TerminalSession?
    private var selfTest: SelfTest?
    /// Sessions whose surface is not freed yet.
    private var closing = 0
    private var quitPending = false

    func applicationDidFinishLaunching(_ notification: Notification) {
        guard let runtime = GhosttyRuntime() else {
            fputs("could not start Ghostty\n", stderr)
            exit(1)
        }
        self.runtime = runtime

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

        commandField = NSTextField(string: "")
        commandField.placeholderString = "Login shell (or a command such as: ssh myhost)"
        commandField.target = self
        commandField.action = #selector(startSession)
        // Only Return starts a session, not loss of focus.
        commandField.cell?.sendsActionOnEndEditing = false

        let bar = NSStackView(views: [
            commandField,
            NSButton(title: "Load Snapshot", target: self, action: #selector(loadSnapshot)),
            NSButton(title: "Flood", target: self, action: #selector(flood)),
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
        session = TerminalSession(runtime: runtime, container: terminalArea,
                                  command: commandField.stringValue)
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

    /// Pushes 100 MB of text straight into the terminal from a background thread.
    @objc private func flood() {
        guard let feed = session?.view.feed else { return }
        window.makeFirstResponder(session?.view)
        DispatchQueue.global(qos: .userInitiated).async {
            SelfTest.flood(feed, megabytes: 100)
        }
    }
}

/// A terminal view and the child process behind it.
@MainActor
final class TerminalSession {
    let view: TerminalSurfaceView
    private let process: PTYProcess

    /// `command` runs through the user's login shell; empty starts the shell itself.
    init?(runtime: GhosttyRuntime, container: NSView, command: String) {
        var environment = ProcessInfo.processInfo.environment
        environment["TERM"] = "xterm-256color"
        environment["COLORTERM"] = "truecolor"
        environment["LANG"] = environment["LANG"] ?? "en_US.UTF-8"
        let shell = environment["SHELL"] ?? "/bin/zsh"
        var arguments = ["-l"]
        let command = command.trimmingCharacters(in: .whitespaces)
        if !command.isEmpty { arguments += ["-c", command] }

        guard let process = try? PTYProcess(path: shell, arguments: arguments,
                                            environment: environment, columns: 80, rows: 24)
        else { return nil }
        self.process = process

        view = TerminalSurfaceView(
            input: { process.write($0) },
            resize: { process.resize(columns: $0, rows: $1, widthPx: $2, heightPx: $3) })
        view.frame = container.bounds
        view.autoresizingMask = [.width, .height]
        container.addSubview(view)
        guard view.start(runtime: runtime), let feed = view.feed, let surface = view.surface else {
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
        process.terminate()
        view.removeFromSuperview()
        view.close(completion: completion)
    }
}
