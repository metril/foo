import AppKit
import Network

/// One window, and the things only the application hears about: launch, quit,
/// wake and network changes.
@MainActor
final class FooApp: NSObject, NSApplicationDelegate {
    private var controller: MainWindowController?
    private var selfTest: SelfTest?
    private let pathMonitor = NWPathMonitor()
    private var path: String?
    private var signalSources: [DispatchSourceSignal] = []
    private var quitting = false
    private var directoryLock: ControlDirectory.Lock?

    /// As in Ghostty's AppDelegate: on macOS 26 the AutoFill heuristics can badly
    /// slow typing in a terminal, and press-and-hold blocks key repeat. These are
    /// defaults, so a launch argument can still turn either on to compare.
    func applicationWillFinishLaunching(_ notification: Notification) {
        UserDefaults.standard.register(defaults: [
            "NSAutoFillHeuristicControllerEnabled": false,
            "ApplePressAndHoldEnabled": false,
        ])
    }

    func applicationDidFinishLaunching(_ notification: Notification) {
        guard let runtime = GhosttyRuntime.shared(vsync: true) else {
            fail("The terminal library could not be started.")
        }
        let arguments = CommandLine.arguments
        if let index = arguments.firstIndex(of: "--selftest") {
            guard index + 1 < arguments.count else {
                fputs("usage: Foo --selftest OUT_DIR\n", stderr)
                exit(2)
            }
            selfTest = SelfTest(runtime: runtime, output: URL(fileURLWithPath: arguments[index + 1]))
            selfTest?.run()
            return
        }

        guard let directory = ControlDirectory.prepare() else {
            fail("Foo could not make a private directory for its connections.")
        }
        // One copy at a time: it owns every socket in the directory.
        guard let lock = ControlDirectory.lock(directory) else {
            NSRunningApplication.runningApplications(withBundleIdentifier: Bundle.main.bundleIdentifier ?? "")
                .first { $0 != .current }?.activate()
            fail("Foo is already running.")
        }
        directoryLock = lock
        // What a crash or a force quit left logged in.
        LeftoverConnections.end(directory: directory, ssh: SSHProgram())
        guard let controller = MainWindowController(runtime: runtime, controlDirectory: directory) else {
            fail("This build of Foo is incomplete.")
        }
        self.controller = controller
        NSApp.mainMenu = makeMenu(controller)
        controller.show()
        NSApp.activate()
        observeSystem()
    }

    private func fail(_ message: String) -> Never {
        let alert = NSAlert()
        alert.messageText = message
        alert.runModal()
        exit(1)
    }

    private func observeSystem() {
        NSWorkspace.shared.notificationCenter.addObserver(
            forName: NSWorkspace.didWakeNotification, object: nil, queue: .main
        ) { [weak self] _ in
            MainActor.assumeIsolated { self?.controller?.systemDidWake() }
        }
        pathMonitor.pathUpdateHandler = { [weak self] update in
            let online = update.status == .satisfied
            let summary = "\(online) " + update.availableInterfaces.map(\.name).joined(separator: ",")
                + " \(update.gateways)"
            MainActor.assumeIsolated {
                guard let self else { return }
                // The first report is the network as it already is.
                let changed = self.path != nil && self.path != summary
                self.path = summary
                if changed && online { self.controller?.networkDidChange() }
            }
        }
        pathMonitor.start(queue: .main)
        // So that no `ssh` is left behind when the app is told to stop.
        for number in [SIGTERM, SIGINT, SIGHUP] {
            signal(number, { _ in })
            let source = DispatchSource.makeSignalSource(signal: number, queue: .main)
            source.setEventHandler { NSApp.terminate(nil) }
            source.resume()
            signalSources.append(source)
        }
    }

    func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool {
        selfTest == nil
    }

    /// Detaches, ends every `ssh` and frees the surface first, without blocking.
    func applicationShouldTerminate(_ sender: NSApplication) -> NSApplication.TerminateReply {
        guard let controller else { return .terminateNow }
        if quitting { return .terminateLater }
        quitting = true
        var replied = false
        let reply = {
            if replied { return }
            replied = true
            NSApp.reply(toApplicationShouldTerminate: true)
        }
        controller.shutdown(completion: reply)
        DispatchQueue.main.asyncAfter(deadline: .now() + 7, execute: reply)
        return .terminateLater
    }

    private func makeMenu(_ controller: MainWindowController) -> NSMenu {
        let menu = NSMenu()
        func add(_ title: String, _ items: [NSMenuItem]) -> NSMenu {
            let submenu = NSMenu(title: title)
            items.forEach { submenu.addItem($0) }
            let item = NSMenuItem()
            item.submenu = submenu
            menu.addItem(item)
            return submenu
        }
        func item(_ title: String, _ action: Selector, _ key: String = "", target: AnyObject? = nil,
                  shift: Bool = false) -> NSMenuItem {
            let item = NSMenuItem(title: title, action: action, keyEquivalent: key)
            item.target = target
            if shift { item.keyEquivalentModifierMask = [.command, .shift] }
            return item
        }
        _ = add("Foo", [
            item("About Foo", #selector(NSApplication.orderFrontStandardAboutPanel(_:))),
            item("Licences", #selector(showLicences), target: self),
            .separator(),
            item("Hide Foo", #selector(NSApplication.hide(_:)), "h"),
            item("Quit Foo", #selector(NSApplication.terminate(_:)), "q"),
        ])
        _ = add("Shell", [
            item("Open Host…", #selector(MainWindowController.focusHostField), "l", target: controller),
            item("Disconnect", #selector(MainWindowController.disconnect), "d", target: controller, shift: true),
            .separator(),
            item("Choose Pane…", #selector(MainWindowController.choosePane), "p", target: controller),
            item("New Pane", #selector(MainWindowController.newPane), "n", target: controller),
            item("Load Older Lines", #selector(MainWindowController.loadOlderLines), "o", target: controller,
                 shift: true),
        ])
        _ = add("Edit", [
            item("Cut", #selector(NSText.cut(_:)), "x"),
            item("Copy", #selector(NSText.copy(_:)), "c"),
            item("Paste", #selector(NSText.paste(_:)), "v"),
            item("Select All", #selector(NSText.selectAll(_:)), "a"),
        ])
        NSApp.windowsMenu = add("Window", [
            item("Minimize", #selector(NSWindow.performMiniaturize(_:)), "m"),
            item("Zoom", #selector(NSWindow.performZoom(_:))),
            item("Close", #selector(NSWindow.performClose(_:)), "w"),
        ])
        _ = add("Debug", [item("Benchmark", #selector(MainWindowController.benchmark), target: controller)])
        return menu
    }

    @objc private func showLicences() {
        if let url = Bundle.main.url(forResource: "Licenses", withExtension: nil) {
            NSWorkspace.shared.open(url)
        }
    }
}
