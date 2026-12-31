import AppKit
import GhosttyKit

/// Owns the Ghostty app and config and answers its runtime callbacks.
/// Everything a program could use to reach the Mac is denied.
final class GhosttyRuntime {
    private(set) var app: ghostty_app_t!
    private let config: ghostty_config_t

    private let wakeLock = NSLock()
    private var tickScheduled = false
    private var observers: [NSObjectProtocol] = []

    /// No default config files are read, so behaviour does not depend on the machine.
    /// Shell integration is off so both backends run the same shell.
    private static let settings = """
    clipboard-read = deny
    clipboard-write = deny
    keybind = clear
    background = #282c34
    shell-integration = none
    """

    /// The `background` above, for the window behind the terminal.
    static let background = NSColor(srgbRed: 0x28 / 255, green: 0x2c / 255, blue: 0x34 / 255, alpha: 1)

    /// Shows the terminal's background wherever a resize has not been drawn yet.
    @MainActor
    static func style(_ window: NSWindow) {
        window.backgroundColor = background
        window.appearance = NSAppearance(named: .darkAqua)
    }

    /// Ghostty allows this once per process.
    private static let initialized =
        ghostty_init(UInt(CommandLine.argc), CommandLine.unsafeArgv) == GHOSTTY_SUCCESS

    /// Kept forever: surfaces are freed asynchronously and must not outlive their app.
    @MainActor private static var runtimes: [Bool: GhosttyRuntime] = [:]

    @MainActor
    static func shared(vsync: Bool) -> GhosttyRuntime? {
        if let runtime = runtimes[vsync] { return runtime }
        let runtime = GhosttyRuntime(vsync: vsync)
        runtimes[vsync] = runtime
        return runtime
    }

    private init?(vsync: Bool) {
        guard Self.initialized, let config = ghostty_config_new() else { return nil }
        self.config = config

        let file = FileManager.default.temporaryDirectory
            .appendingPathComponent("foo-\(ProcessInfo.processInfo.processIdentifier)-\(vsync).conf")
        do {
            try "\(Self.settings)\nwindow-vsync = \(vsync)\n".write(to: file, atomically: true, encoding: .utf8)
        } catch {
            return nil
        }
        file.path.withCString { ghostty_config_load_file(config, $0) }
        ghostty_config_finalize(config)
        try? FileManager.default.removeItem(at: file)

        var runtime = ghostty_runtime_config_s(
            userdata: Unmanaged.passUnretained(self).toOpaque(),
            supports_selection_clipboard: false,
            wakeup_cb: { userdata in
                Unmanaged<GhosttyRuntime>.fromOpaque(userdata!).takeUnretainedValue().wakeup()
            },
            action_cb: { _, target, action in GhosttyRuntime.perform(action, target: target) },
            // Programs never read the clipboard. Pasting is done by the view.
            read_clipboard_cb: { _, _, _, _, _, _ in GHOSTTY_CLIPBOARD_READ_UNSUPPORTED },
            confirm_read_clipboard_cb: { userdata, _, state, _ in
                if let surface = TerminalSurfaceView.from(userdata)?.surface {
                    ghostty_surface_deny_clipboard_request(surface, state)
                }
            },
            write_clipboard_cb: { _, _, _, _, _ in },
            close_surface_cb: { userdata, _ in
                guard let view = TerminalSurfaceView.from(userdata) else { return }
                DispatchQueue.main.async { view.onCloseRequest?() }
            })

        guard let app = ghostty_app_new(&runtime, config) else { return nil }
        self.app = app
        ghostty_app_set_focus(app, NSApp.isActive)

        observe(NSApplication.didBecomeActiveNotification) { ghostty_app_set_focus(app, true) }
        observe(NSApplication.didResignActiveNotification) { ghostty_app_set_focus(app, false) }
        observe(NSTextInputContext.keyboardSelectionDidChangeNotification) { ghostty_app_keyboard_changed(app) }
    }

    deinit {
        observers.forEach(NotificationCenter.default.removeObserver)
        if let app { ghostty_app_free(app) }
        ghostty_config_free(config)
    }

    private func observe(_ name: Notification.Name, _ body: @escaping () -> Void) {
        observers.append(NotificationCenter.default.addObserver(forName: name, object: nil, queue: .main) { _ in body() })
    }

    /// Called from any thread. Bursts of wakeups become one tick.
    private func wakeup() {
        wakeLock.lock()
        defer { wakeLock.unlock() }
        if tickScheduled { return }
        tickScheduled = true
        DispatchQueue.main.async { [self] in
            wakeLock.lock()
            tickScheduled = false
            wakeLock.unlock()
            ghostty_app_tick(app)
        }
    }

    /// Returning false lets Ghostty fall back to its own handling, so anything
    /// that would open or show something outside the terminal returns true.
    private static func perform(_ action: ghostty_action_s, target: ghostty_target_s) -> Bool {
        switch action.tag {
        case GHOSTTY_ACTION_OPEN_URL, GHOSTTY_ACTION_OPEN_CONFIG,
             GHOSTTY_ACTION_DESKTOP_NOTIFICATION, GHOSTTY_ACTION_RING_BELL:
            return true
        case GHOSTTY_ACTION_SCROLLBAR:
            guard target.tag == GHOSTTY_TARGET_SURFACE,
                  let view = TerminalSurfaceView.from(ghostty_surface_userdata(target.target.surface))
            else { return true }
            let scrollbar = action.action.scrollbar
            let bar = HistoryPager.Scrollbar(
                total: Int(clamping: scrollbar.total), offset: Int(clamping: scrollbar.offset),
                len: Int(clamping: scrollbar.len))
            view.scrollPosition.value = bar
            DispatchQueue.main.async { view.onScrollbar?(bar) }
            return true
        case GHOSTTY_ACTION_SET_TITLE:
            guard target.tag == GHOSTTY_TARGET_SURFACE,
                  let view = TerminalSurfaceView.from(ghostty_surface_userdata(target.target.surface)),
                  let pointer = action.action.set_title.title else { return true }
            // Titles come from the remote program: strip controls and bound the length.
            let title = String(String.UnicodeScalarView(
                String(cString: pointer).unicodeScalars
                    .prefix(200)
                    .filter { $0.properties.generalCategory != .control
                        && $0.properties.generalCategory != .format }))
            DispatchQueue.main.async { view.window?.title = title }
            return true
        default:
            return false
        }
    }
}
