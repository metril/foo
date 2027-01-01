// Keyboard, IME, mouse, scale and layer handling are adapted from Ghostty's
// macos/Sources/Ghostty/Surface View/SurfaceView_AppKit.swift and
// NSEvent+Extension.swift (MIT License, Copyright (c) Mitchell Hashimoto,
// Ghostty contributors).

import Cocoa
import CoreImage
import GhosttyKit
import IOSurface

/// Receives Ghostty's host-managed IO callbacks, which arrive on its IO thread.
/// The handlers are fixed before the surface exists and must not block.
private final class SurfaceIO {
    typealias Input = @Sendable (UnsafeBufferPointer<UInt8>) -> Void
    typealias Resize = @Sendable (UInt16, UInt16, UInt32, UInt32) -> Void

    let input: Input
    let resize: Resize
    /// Called after `resize`, once the terminal is about to have that grid.
    var applied: (@Sendable (UInt16, UInt16) -> Void)?

    init(input: @escaping Input, resize: @escaping Resize) {
        self.input = input
        self.resize = resize
    }
}

/// Who runs the child process of a surface.
enum SurfaceBackend {
    /// The app does. Output goes in through `feed`; input and size changes come
    /// out through the two handlers.
    case host(input: @Sendable (UnsafeBufferPointer<UInt8>) -> Void,
              resize: @Sendable (UInt16, UInt16, UInt32, UInt32) -> Void)
    /// Ghostty does, with its own PTY. `environment` adds to the app's own.
    case exec(command: String, environment: [String: String], workingDirectory: String)
}

/// One Ghostty surface.
final class TerminalSurfaceView: NSView {
    nonisolated(unsafe) private(set) var surface: ghostty_surface_t?
    private(set) var feed: ByteFeed?
    var onCloseRequest: (() -> Void)?
    /// Return, pressed alone. True when it was used, such as to reconnect.
    var onReturn: (() -> Bool)?
    var onScrollbar: ((HistoryPager.Scrollbar) -> Void)?
    nonisolated let scrollPosition = ScrollPosition()
    var onFocus: (() -> Void)?
    /// What VoiceOver calls this terminal.
    var accessibilityName = "Terminal"
    /// Off in the self-test, where a covered window must still render.
    var reportsOcclusion = true
    /// Set before `start` to time the benchmark's keys.
    var trace: StageTrace?

    private let backend: SurfaceBackend
    private let io: SurfaceIO?
    /// The grid Ghostty's IO thread last gave the terminal.
    private var appliedGrid: (columns: UInt16, rows: UInt16) = (0, 0)
    private var sizedHandler: (() -> Void)?
    private var markedText = NSMutableAttributedString()
    /// Non-nil while handling a key down; collects text committed by the input method.
    private var keyTextAccumulator: [String]?
    private var lastPerformKeyEvent: TimeInterval?

    init(backend: SurfaceBackend) {
        self.backend = backend
        if case let .host(input, resize) = backend {
            io = SurfaceIO(input: input, resize: resize)
        } else {
            io = nil
        }
        super.init(frame: NSRect(x: 0, y: 0, width: 800, height: 600))
    }

    convenience init(input: @escaping @Sendable (UnsafeBufferPointer<UInt8>) -> Void,
                     resize: @escaping @Sendable (UInt16, UInt16, UInt32, UInt32) -> Void) {
        self.init(backend: .host(input: input, resize: resize))
    }

    required init?(coder: NSCoder) { fatalError("not supported") }

    nonisolated static func from(_ userdata: UnsafeMutableRawPointer?) -> TerminalSurfaceView? {
        userdata.map { Unmanaged<TerminalSurfaceView>.fromOpaque($0).takeUnretainedValue() }
    }

    /// Creates the surface. The view must already be in its window, and must
    /// later be torn down with `close`.
    func start(runtime: GhosttyRuntime) -> Bool {
        var config = ghostty_surface_config_new()
        config.platform_tag = GHOSTTY_PLATFORM_MACOS
        config.platform = ghostty_platform_u(macos: ghostty_platform_macos_s(
            nsview: Unmanaged.passUnretained(self).toOpaque()))
        config.userdata = Unmanaged.passUnretained(self).toOpaque()
        config.scale_factor = Double(window?.backingScaleFactor ?? 2)
        config.wait_after_command = true

        // Ghostty installs its own layer on this view during `ghostty_surface_new`.
        switch backend {
        case .host:
            guard let io else { return false }
            io.applied = { [weak self] columns, rows in
                DispatchQueue.main.async { [weak self] in self?.gridApplied(columns, rows) }
            }
            config.backend = GHOSTTY_SURFACE_IO_BACKEND_HOST_MANAGED
            config.receive_userdata = Unmanaged.passUnretained(io).toOpaque()
            config.receive_buffer = { userdata, data, length in
                let io = Unmanaged<SurfaceIO>.fromOpaque(userdata!).takeUnretainedValue()
                io.input(UnsafeBufferPointer(start: data, count: length))
            }
            config.receive_resize = { userdata, columns, rows, widthPx, heightPx in
                let io = Unmanaged<SurfaceIO>.fromOpaque(userdata!).takeUnretainedValue()
                io.resize(columns, rows, widthPx, heightPx)
                io.applied?(columns, rows)
            }
            guard let surface = ghostty_surface_new(runtime.app, &config) else { return false }
            self.surface = surface
            let write: ByteFeed.Sink = { bytes in
                ghostty_surface_write_buffer(surface, bytes.baseAddress!, UInt(bytes.count))
            }
            if let trace {
                feed = ByteFeed { bytes in
                    write(bytes)
                    trace.mark(.written)
                }
            } else {
                feed = ByteFeed(sink: write)
            }
        case let .exec(command, environment, workingDirectory):
            config.backend = GHOSTTY_SURFACE_IO_BACKEND_EXEC
            // Every string must live until `ghostty_surface_new` returns.
            var strings: [UnsafeMutablePointer<CChar>] = []
            func duplicate(_ value: String) -> UnsafeMutablePointer<CChar> {
                let pointer = strdup(value)!
                strings.append(pointer)
                return pointer
            }
            let variables = UnsafeMutableBufferPointer<ghostty_env_var_s>.allocate(capacity: environment.count)
            defer {
                strings.forEach { free($0) }
                variables.deallocate()
            }
            for (index, variable) in environment.enumerated() {
                variables.baseAddress!.advanced(by: index).initialize(
                    to: ghostty_env_var_s(key: duplicate(variable.key), value: duplicate(variable.value)))
            }
            config.command = UnsafePointer(duplicate(command))
            config.working_directory = UnsafePointer(duplicate(workingDirectory))
            config.env_vars = variables.baseAddress
            config.env_var_count = environment.count
            guard let surface = ghostty_surface_new(runtime.app, &config) else { return false }
            self.surface = surface
        }

        updateScaleAndSize()
        updateTrackingAreas()
        let center = NotificationCenter.default
        center.addObserver(self, selector: #selector(screenChanged),
                           name: NSWindow.didChangeScreenNotification, object: window)
        center.addObserver(self, selector: #selector(occlusionChanged),
                           name: NSWindow.didChangeOcclusionStateNotification, object: window)
        center.addObserver(self, selector: #selector(keyStateChanged),
                           name: NSWindow.didBecomeKeyNotification, object: window)
        center.addObserver(self, selector: #selector(keyStateChanged),
                           name: NSWindow.didResignKeyNotification, object: window)
        screenChanged()
        return true
    }

    /// Frees the surface once the feed has stopped writing. Never blocks the
    /// main thread, which the writer may be waiting on.
    func close(completion: @escaping () -> Void = {}) {
        NotificationCenter.default.removeObserver(self)
        sizedHandler = nil
        guard let surface else { return completion() }
        self.surface = nil
        // Ghostty's own backend has no feed; it stops its threads and child here.
        guard let feed else {
            ghostty_surface_free(surface)
            return completion()
        }
        self.feed = nil
        feed.close { [self] in
            ghostty_surface_free(surface)
            // `self` owns the callback target and the view, so it lives until here.
            withExtendedLifetime(self) { completion() }
        }
    }

    /// Restores a snapshot after all output queued so far. The result arrives on main.
    func restoreSnapshot(_ data: Data, completion: @escaping (Bool) -> Void) {
        guard let surface, let feed else { return completion(false) }
        feed.perform {
            let ok = data.withUnsafeBytes {
                ghostty_surface_restore_snapshot(surface, $0.bindMemory(to: UInt8.self).baseAddress, UInt($0.count))
            }
            DispatchQueue.main.async { completion(ok) }
        }
    }

    var hasSelection: Bool {
        guard let surface else { return false }
        return ghostty_surface_has_selection(surface)
    }

    // MARK: Inspection

    var gridSize: (columns: UInt16, rows: UInt16) {
        guard let surface else { return (0, 0) }
        let size = ghostty_surface_size(surface)
        return (size.columns, size.rows)
    }

    /// Runs `body` once the terminal has the view's grid. A new terminal starts
    /// small and gets its size on another thread; a full screen program's screen
    /// put into it before that would be cut to fit, and not drawn again.
    func whenSized(_ body: @escaping () -> Void) {
        sizedHandler = body
        runIfSized()
    }

    private func gridApplied(_ columns: UInt16, _ rows: UInt16) {
        appliedGrid = (columns, rows)
        runIfSized()
    }

    private func runIfSized() {
        guard surface != nil, appliedGrid.columns > 0, appliedGrid == gridSize, let body = sizedHandler else { return }
        sizedHandler = nil
        body()
    }

    /// Text of the visible screen.
    func screenText() -> String {
        guard let surface else { return "" }
        let selection = ghostty_selection_s(
            top_left: ghostty_point_s(tag: GHOSTTY_POINT_VIEWPORT, coord: GHOSTTY_POINT_COORD_TOP_LEFT, x: 0, y: 0),
            bottom_right: ghostty_point_s(tag: GHOSTTY_POINT_VIEWPORT, coord: GHOSTTY_POINT_COORD_BOTTOM_RIGHT, x: 0, y: 0),
            rectangle: false)
        var text = ghostty_text_s()
        guard ghostty_surface_read_text(surface, selection, &text) else { return "" }
        defer { ghostty_surface_free_text(surface, &text) }
        return Self.string(text)
    }

    var cellSize: (width: Int, height: Int) {
        guard let surface else { return (0, 0) }
        let size = ghostty_surface_size(surface)
        return (Int(size.cell_width_px), Int(size.cell_height_px))
    }

    /// The frame the layer is showing now.
    private var presentedSurface: IOSurfaceRef? {
        guard let contents = layer?.contents else { return nil }
        let object = contents as CFTypeRef
        guard CFGetTypeID(object) == IOSurfaceGetTypeID() else { return nil }
        return unsafeBitCast(object, to: IOSurfaceRef.self)
    }

    /// Whether the presented frame has the layer's size in pixels.
    var presentedMatchesLayer: Bool {
        guard let layer, let frame = presentedSurface else { return false }
        return IOSurfaceGetWidth(frame) == Int(layer.bounds.width * layer.contentsScale)
            && IOSurfaceGetHeight(frame) == Int(layer.bounds.height * layer.contentsScale)
    }

    /// The BGRA bytes of the presented frame's top left, read from its memory.
    func presentedPixels(width: Int, height: Int) -> [UInt8]? {
        guard let frame = presentedSurface,
              IOSurfaceLock(frame, .readOnly, nil) == KERN_SUCCESS else { return nil }
        defer { IOSurfaceUnlock(frame, .readOnly, nil) }
        let base = IOSurfaceGetBaseAddress(frame)
        let stride = IOSurfaceGetBytesPerRow(frame)
        let count = min(width, IOSurfaceGetWidth(frame)) * IOSurfaceGetBytesPerElement(frame)
        var pixels: [UInt8] = []
        for row in 0..<max(0, min(height, IOSurfaceGetHeight(frame))) {
            pixels.append(contentsOf: UnsafeRawBufferPointer(start: base + row * stride, count: count))
        }
        return pixels
    }

    /// The last rendered frame, taken from the IOSurface Ghostty puts on the
    /// layer. This needs no screen recording permission.
    /// Without `draw`, returns only what Ghostty presented by itself.
    func captureImage(draw: Bool = true) -> CGImage? {
        if draw, let surface { ghostty_surface_draw(surface) }
        guard let frame = presentedSurface else { return nil }
        let image = CIImage(ioSurface: frame)
        return CIContext().createCGImage(image, from: image.extent)
    }

    private static func string(_ text: ghostty_text_s) -> String {
        guard let base = text.text else { return "" }
        return base.withMemoryRebound(to: UInt8.self, capacity: Int(text.text_len)) {
            String(decoding: UnsafeBufferPointer(start: $0, count: Int(text.text_len)), as: UTF8.self)
        }
    }

    // MARK: Accessibility

    override func isAccessibilityElement() -> Bool { true }
    override func accessibilityRole() -> NSAccessibility.Role? { .textArea }
    override func accessibilityLabel() -> String? { accessibilityName }
    /// Read on demand, so it costs nothing without VoiceOver.
    override func accessibilityValue() -> Any? { screenText() }
    override func accessibilitySelectedText() -> String? {
        guard let surface else { return nil }
        var text = ghostty_text_s()
        guard ghostty_surface_read_selection(surface, &text) else { return nil }
        defer { ghostty_surface_free_text(surface, &text) }
        return Self.string(text)
    }

    // MARK: Size, scale, focus

    override var acceptsFirstResponder: Bool { true }

    override func setFrameSize(_ newSize: NSSize) {
        super.setFrameSize(newSize)
        updateSize()
    }

    override func viewDidChangeBackingProperties() {
        super.viewDidChangeBackingProperties()
        updateScaleAndSize()
    }

    private func updateScaleAndSize() {
        guard let surface, let window else { return }
        let scale = window.backingScaleFactor
        CATransaction.begin()
        CATransaction.setDisableActions(true)
        layer?.contentsScale = scale
        CATransaction.commit()
        ghostty_surface_set_content_scale(surface, scale, scale)
        updateSize()
    }

    private func updateSize() {
        guard let surface else { return }
        let size = convertToBacking(bounds.size)
        guard size.width >= 1, size.height >= 1 else { return }
        ghostty_surface_set_size(surface, UInt32(size.width), UInt32(size.height))
    }

    @objc private func screenChanged() {
        guard let surface, let screen = window?.screen,
              let number = screen.deviceDescription[NSDeviceDescriptionKey("NSScreenNumber")] as? NSNumber
        else { return }
        ghostty_surface_set_display_id(surface, number.uint32Value)
        DispatchQueue.main.async { [weak self] in self?.updateScaleAndSize() }
    }

    @objc private func occlusionChanged() {
        guard let surface, let window, reportsOcclusion else { return }
        ghostty_surface_set_occlusion(surface, window.occlusionState.contains(.visible))
    }

    @objc private func keyStateChanged() {
        setFocus(window?.isKeyWindow == true && window?.firstResponder === self)
    }

    private func setFocus(_ focused: Bool) {
        if let surface { ghostty_surface_set_focus(surface, focused) }
    }

    override func becomeFirstResponder() -> Bool {
        let result = super.becomeFirstResponder()
        if result {
            setFocus(true)
            onFocus?()
        }
        return result
    }

    override func resignFirstResponder() -> Bool {
        let result = super.resignFirstResponder()
        if result { setFocus(false) }
        return result
    }

    // MARK: Mouse

    override func updateTrackingAreas() {
        super.updateTrackingAreas()
        trackingAreas.forEach { removeTrackingArea($0) }
        addTrackingArea(NSTrackingArea(
            rect: .zero,
            options: [.mouseEnteredAndExited, .mouseMoved, .inVisibleRect, .activeAlways],
            owner: self))
    }

    /// Ghostty wants points with the origin at the top left.
    private func sendMousePosition(_ event: NSEvent) {
        guard let surface else { return }
        let point = convert(event.locationInWindow, from: nil)
        ghostty_surface_mouse_pos(surface, point.x, bounds.height - point.y, Self.mods(event.modifierFlags))
    }

    @discardableResult
    private func sendMouseButton(_ event: NSEvent, _ state: ghostty_input_mouse_state_e,
                                 _ button: ghostty_input_mouse_button_e) -> Bool {
        guard let surface else { return false }
        sendMousePosition(event)
        return ghostty_surface_mouse_button(surface, state, button, Self.mods(event.modifierFlags))
    }

    private static func button(_ number: Int) -> ghostty_input_mouse_button_e {
        switch number {
        case 2: return GHOSTTY_MOUSE_MIDDLE
        case 3: return GHOSTTY_MOUSE_EIGHT // back
        case 4: return GHOSTTY_MOUSE_NINE // forward
        default: return GHOSTTY_MOUSE_UNKNOWN
        }
    }

    override func mouseDown(with event: NSEvent) {
        window?.makeFirstResponder(self)
        sendMouseButton(event, GHOSTTY_MOUSE_PRESS, GHOSTTY_MOUSE_LEFT)
    }

    override func mouseUp(with event: NSEvent) {
        sendMouseButton(event, GHOSTTY_MOUSE_RELEASE, GHOSTTY_MOUSE_LEFT)
    }

    override func rightMouseDown(with event: NSEvent) {
        if !sendMouseButton(event, GHOSTTY_MOUSE_PRESS, GHOSTTY_MOUSE_RIGHT) {
            super.rightMouseDown(with: event)
        }
    }

    override func rightMouseUp(with event: NSEvent) {
        if !sendMouseButton(event, GHOSTTY_MOUSE_RELEASE, GHOSTTY_MOUSE_RIGHT) {
            super.rightMouseUp(with: event)
        }
    }

    /// Follows Ghostty: right click reaches this only when the program did not
    /// take it, and Control-click only when the mouse is not captured.
    override func menu(for event: NSEvent) -> NSMenu? {
        guard let surface else { return nil }
        switch event.type {
        case .rightMouseDown:
            break
        case .leftMouseDown:
            guard event.modifierFlags.contains(.control), !ghostty_surface_mouse_captured(surface) else { return nil }
            // A menu swallows the click, so the press is sent from here.
            sendMouseButton(event, GHOSTTY_MOUSE_PRESS, GHOSTTY_MOUSE_RIGHT)
        default:
            return nil
        }
        let menu = NSMenu()
        var items: [(String, Selector)] = [("Paste", #selector(paste(_:))), ("Select All", #selector(selectAll(_:)))]
        if ghostty_surface_has_selection(surface) { items.insert(("Copy", #selector(copy(_:))), at: 0) }
        for (title, action) in items {
            menu.addItem(withTitle: title, action: action, keyEquivalent: "").target = self
        }
        return menu
    }

    override func otherMouseDown(with event: NSEvent) {
        sendMouseButton(event, GHOSTTY_MOUSE_PRESS, Self.button(event.buttonNumber))
    }

    override func otherMouseUp(with event: NSEvent) {
        sendMouseButton(event, GHOSTTY_MOUSE_RELEASE, Self.button(event.buttonNumber))
    }

    override func mouseEntered(with event: NSEvent) { sendMousePosition(event) }
    override func mouseMoved(with event: NSEvent) { sendMousePosition(event) }
    override func mouseDragged(with event: NSEvent) { sendMousePosition(event) }
    override func rightMouseDragged(with event: NSEvent) { sendMousePosition(event) }
    override func otherMouseDragged(with event: NSEvent) { sendMousePosition(event) }

    override func mouseExited(with event: NSEvent) {
        // Drags keep reporting positions outside the view.
        guard let surface, NSEvent.pressedMouseButtons == 0 else { return }
        ghostty_surface_mouse_pos(surface, -1, -1, Self.mods(event.modifierFlags))
    }

    override func scrollWheel(with event: NSEvent) {
        guard let surface else { return }
        var x = event.scrollingDeltaX
        var y = event.scrollingDeltaY
        let precise = event.hasPreciseScrollingDeltas
        if precise {
            x *= 2
            y *= 2
        }
        let momentum: Int32
        switch event.momentumPhase {
        case .began: momentum = 1
        case .stationary: momentum = 2
        case .changed: momentum = 3
        case .ended: momentum = 4
        case .cancelled: momentum = 5
        case .mayBegin: momentum = 6
        default: momentum = 0
        }
        // Packed as ScrollMods: bit 0 precision, bits 1-3 momentum.
        ghostty_surface_mouse_scroll(surface, x, y, ghostty_input_scroll_mods_t((precise ? 1 : 0) | momentum << 1))
    }

    // MARK: Keyboard

    private static func mods(_ flags: NSEvent.ModifierFlags) -> ghostty_input_mods_e {
        var mods = GHOSTTY_MODS_NONE.rawValue
        if flags.contains(.shift) { mods |= GHOSTTY_MODS_SHIFT.rawValue }
        if flags.contains(.control) { mods |= GHOSTTY_MODS_CTRL.rawValue }
        if flags.contains(.option) { mods |= GHOSTTY_MODS_ALT.rawValue }
        if flags.contains(.command) { mods |= GHOSTTY_MODS_SUPER.rawValue }
        if flags.contains(.capsLock) { mods |= GHOSTTY_MODS_CAPS.rawValue }

        let raw = flags.rawValue
        if raw & UInt(NX_DEVICERSHIFTKEYMASK) != 0 { mods |= GHOSTTY_MODS_SHIFT_RIGHT.rawValue }
        if raw & UInt(NX_DEVICERCTLKEYMASK) != 0 { mods |= GHOSTTY_MODS_CTRL_RIGHT.rawValue }
        if raw & UInt(NX_DEVICERALTKEYMASK) != 0 { mods |= GHOSTTY_MODS_ALT_RIGHT.rawValue }
        if raw & UInt(NX_DEVICERCMDKEYMASK) != 0 { mods |= GHOSTTY_MODS_SUPER_RIGHT.rawValue }
        return ghostty_input_mods_e(mods)
    }

    /// The modifiers Ghostty wants used for text translation (option-as-alt).
    private func translationFlags(_ flags: NSEvent.ModifierFlags) -> NSEvent.ModifierFlags {
        guard let surface else { return flags }
        let mods = ghostty_surface_key_translation_mods(surface, Self.mods(flags)).rawValue
        var result = flags
        let pairs: [(NSEvent.ModifierFlags, ghostty_input_mods_e)] = [
            (.shift, GHOSTTY_MODS_SHIFT), (.control, GHOSTTY_MODS_CTRL),
            (.option, GHOSTTY_MODS_ALT), (.command, GHOSTTY_MODS_SUPER),
        ]
        for (flag, mod) in pairs {
            if mods & mod.rawValue != 0 { result.insert(flag) } else { result.remove(flag) }
        }
        return result
    }

    @discardableResult
    private func sendKey(_ action: ghostty_input_action_e, event: NSEvent,
                         translation: NSEvent? = nil, text: String? = nil,
                         composing: Bool = false) -> Bool {
        guard let surface else { return false }
        var key = ghostty_input_key_s()
        key.action = action
        key.keycode = UInt32(event.keyCode)
        key.composing = composing
        key.mods = Self.mods(event.modifierFlags)
        // Control and command never contribute to the text.
        key.consumed_mods = Self.mods(
            (translation?.modifierFlags ?? event.modifierFlags).subtracting([.control, .command]))
        if event.type == .keyDown || event.type == .keyUp,
           let scalar = event.characters(byApplyingModifiers: [])?.unicodeScalars.first {
            key.unshifted_codepoint = scalar.value
        }

        // Ghostty encodes control characters itself, so they are never sent as text.
        if let text, let first = text.utf8.first, first >= 0x20 {
            return text.withCString {
                key.text = $0
                return ghostty_surface_key(surface, key)
            }
        }
        return ghostty_surface_key(surface, key)
    }

    /// The text a key produces, without control or function-key code points.
    private static func keyText(_ event: NSEvent) -> String? {
        guard let characters = event.characters else { return nil }
        if characters.unicodeScalars.count == 1, let scalar = characters.unicodeScalars.first {
            if scalar.value < 0x20 {
                return event.characters(byApplyingModifiers: event.modifierFlags.subtracting(.control))
            }
            if (0xF700...0xF8FF).contains(scalar.value) { return nil }
        }
        return characters
    }

    private func committedText(_ action: ghostty_input_action_e, _ text: String) {
        guard let surface else { return }
        var key = ghostty_input_key_s()
        key.action = action
        text.withCString {
            key.text = $0
            _ = ghostty_surface_key(surface, key)
        }
    }

    /// A lone control character produced while composing belongs to the input method.
    private static func isComposingControl(_ text: String?, composing: Bool) -> Bool {
        guard composing, let scalars = text?.unicodeScalars, scalars.count == 1 else { return false }
        return scalars.first!.value < 0x20
    }

    override func keyDown(with event: NSEvent) {
        guard surface != nil else { return }
        if event.keyCode == 36 || event.keyCode == 76,
           event.modifierFlags.isDisjoint(with: [.command, .control, .option, .shift]), onReturn?() == true {
            return
        }

        // Reuse the original event when the modifiers match: Korean input depends on it.
        let flags = translationFlags(event.modifierFlags)
        let translation = flags == event.modifierFlags ? event : NSEvent.keyEvent(
            with: event.type, location: event.locationInWindow, modifierFlags: flags,
            timestamp: event.timestamp, windowNumber: event.windowNumber, context: nil,
            characters: event.characters(byApplyingModifiers: flags) ?? "",
            charactersIgnoringModifiers: event.charactersIgnoringModifiers ?? "",
            isARepeat: event.isARepeat, keyCode: event.keyCode) ?? event

        let action = event.isARepeat ? GHOSTTY_ACTION_REPEAT : GHOSTTY_ACTION_PRESS
        keyTextAccumulator = []
        defer { keyTextAccumulator = nil }

        let wasComposing = markedText.length > 0
        lastPerformKeyEvent = nil
        interpretKeyEvents([translation])
        syncPreedit(clearIfNeeded: wasComposing)
        let composing = markedText.length > 0 || wasComposing
        let committed = keyTextAccumulator ?? []

        if wasComposing && !committed.isEmpty {
            for text in committed where !Self.isComposingControl(text, composing: composing) {
                committedText(action, text)
            }
            // Arrows that ended the composition still move the cursor. Plain
            // left arrow is skipped because Korean input already leaves it there.
            let arrow = [124, 125, 126].contains(Int(event.keyCode))
                || (event.keyCode == 123 && !event.modifierFlags.isDisjoint(with: [.shift, .control, .option, .command]))
            if arrow { sendKey(action, event: event, translation: translation) }
        } else if !committed.isEmpty {
            for text in committed where !Self.isComposingControl(text, composing: composing) {
                sendKey(action, event: event, translation: translation, text: text)
            }
        } else if !Self.isComposingControl(event.characters, composing: composing) {
            sendKey(action, event: event, translation: translation,
                    text: Self.keyText(translation), composing: composing)
        }
    }

    override func keyUp(with event: NSEvent) {
        sendKey(GHOSTTY_ACTION_RELEASE, event: event)
    }

    /// Gets control and command combinations that AppKit would otherwise swallow.
    override func performKeyEquivalent(with event: NSEvent) -> Bool {
        guard event.type == .keyDown, window?.firstResponder === self else { return false }

        let equivalent: String
        switch event.charactersIgnoringModifiers {
        case "\r":
            guard event.modifierFlags.contains(.control) else { return false }
            equivalent = "\r"
        case "/":
            // Control-/ is sent as control-_ to avoid the system beep.
            guard event.modifierFlags.contains(.control),
                  event.modifierFlags.isDisjoint(with: [.shift, .command, .option]) else { return false }
            equivalent = "_"
        default:
            // Synthetic events have no timestamp.
            if event.timestamp == 0 { return false }
            guard !event.modifierFlags.isDisjoint(with: [.command, .control]) else {
                lastPerformKeyEvent = nil
                return false
            }
            // First pass: let menus and AppKit have it. `doCommand` sends
            // unhandled ones back, and the second pass encodes them.
            if let last = lastPerformKeyEvent {
                lastPerformKeyEvent = nil
                if last == event.timestamp {
                    equivalent = event.characters ?? ""
                    break
                }
            }
            lastPerformKeyEvent = event.timestamp
            return false
        }

        guard let final = NSEvent.keyEvent(
            with: .keyDown, location: event.locationInWindow, modifierFlags: event.modifierFlags,
            timestamp: event.timestamp, windowNumber: event.windowNumber, context: nil,
            characters: equivalent, charactersIgnoringModifiers: equivalent,
            isARepeat: event.isARepeat, keyCode: event.keyCode) else { return false }
        keyDown(with: final)
        return true
    }

    override func flagsChanged(with event: NSEvent) {
        let mod: UInt32
        var sideMask: Int32 = 0
        switch event.keyCode {
        case 0x39: mod = GHOSTTY_MODS_CAPS.rawValue
        case 0x38: mod = GHOSTTY_MODS_SHIFT.rawValue
        case 0x3C: mod = GHOSTTY_MODS_SHIFT.rawValue; sideMask = NX_DEVICERSHIFTKEYMASK
        case 0x3B: mod = GHOSTTY_MODS_CTRL.rawValue
        case 0x3E: mod = GHOSTTY_MODS_CTRL.rawValue; sideMask = NX_DEVICERCTLKEYMASK
        case 0x3A: mod = GHOSTTY_MODS_ALT.rawValue
        case 0x3D: mod = GHOSTTY_MODS_ALT.rawValue; sideMask = NX_DEVICERALTKEYMASK
        case 0x37: mod = GHOSTTY_MODS_SUPER.rawValue
        case 0x36: mod = GHOSTTY_MODS_SUPER.rawValue; sideMask = NX_DEVICERCMDKEYMASK
        default: return
        }
        if hasMarkedText() { return }

        var action = GHOSTTY_ACTION_RELEASE
        if Self.mods(event.modifierFlags).rawValue & mod != 0,
           sideMask == 0 || event.modifierFlags.rawValue & UInt(sideMask) != 0 {
            action = GHOSTTY_ACTION_PRESS
        }
        sendKey(action, event: event)
    }

    /// A synthetic key press and release, for the self-test and benchmark.
    func press(_ characters: String, code: UInt16) {
        for type in [NSEvent.EventType.keyDown, .keyUp] {
            guard let event = NSEvent.keyEvent(
                with: type, location: .zero, modifierFlags: [],
                timestamp: ProcessInfo.processInfo.systemUptime, windowNumber: window?.windowNumber ?? 0,
                context: nil, characters: characters, charactersIgnoringModifiers: characters,
                isARepeat: false, keyCode: code) else { continue }
            type == .keyDown ? keyDown(with: event) : keyUp(with: event)
        }
    }

    // MARK: Copy and paste

    override func selectAll(_ sender: Any?) {
        guard let surface else { return }
        let action = "select_all"
        _ = ghostty_surface_binding_action(surface, action, UInt(action.utf8.count))
    }

    @objc func copy(_ sender: Any?) {
        guard let surface else { return }
        var text = ghostty_text_s()
        guard ghostty_surface_read_selection(surface, &text) else { return }
        defer { ghostty_surface_free_text(surface, &text) }
        NSPasteboard.general.clearContents()
        NSPasteboard.general.setString(Self.string(text), forType: .string)
    }

    /// Sends the clipboard as a paste, bracketed when the program asked for that.
    @objc func paste(_ sender: Any?) {
        guard let surface, var text = NSPasteboard.general.string(forType: .string), !text.isEmpty else { return }
        text.withUTF8 { bytes in
            bytes.withMemoryRebound(to: CChar.self) {
                ghostty_surface_text(surface, $0.baseAddress!, UInt($0.count))
            }
        }
    }

    private func syncPreedit(clearIfNeeded: Bool = true) {
        guard let surface else { return }
        if markedText.length > 0 {
            var text = markedText.string
            text.withUTF8 { bytes in
                bytes.withMemoryRebound(to: CChar.self) {
                    ghostty_surface_preedit(surface, $0.baseAddress!, UInt($0.count))
                }
            }
        } else if clearIfNeeded {
            ghostty_surface_preedit(surface, nil, 0)
        }
    }
}

extension TerminalSurfaceView: NSTextInputClient {
    func hasMarkedText() -> Bool { markedText.length > 0 }

    func markedRange() -> NSRange {
        markedText.length > 0 ? NSRange(location: 0, length: markedText.length) : NSRange(location: NSNotFound, length: 0)
    }

    func selectedRange() -> NSRange {
        guard let surface else { return NSRange() }
        var text = ghostty_text_s()
        guard ghostty_surface_read_selection(surface, &text) else { return NSRange() }
        defer { ghostty_surface_free_text(surface, &text) }
        return NSRange(location: Int(text.offset_start), length: Int(text.offset_len))
    }

    func setMarkedText(_ string: Any, selectedRange: NSRange, replacementRange: NSRange) {
        if let value = string as? NSAttributedString {
            markedText = NSMutableAttributedString(attributedString: value)
        } else if let value = string as? String {
            markedText = NSMutableAttributedString(string: value)
        }
        // Outside a key down (a layout change, say) update the preedit at once.
        if keyTextAccumulator == nil { syncPreedit() }
    }

    func unmarkText() {
        guard markedText.length > 0 else { return }
        markedText.mutableString.setString("")
        syncPreedit()
    }

    func validAttributesForMarkedText() -> [NSAttributedString.Key] { [] }

    func attributedSubstring(forProposedRange range: NSRange, actualRange: NSRangePointer?) -> NSAttributedString? {
        nil
    }

    func characterIndex(for point: NSPoint) -> Int { 0 }

    func firstRect(forCharacterRange range: NSRange, actualRange: NSRangePointer?) -> NSRect {
        var x = 0.0, y = 0.0, width = 0.0, height = 0.0
        if let surface { ghostty_surface_ime_point(surface, &x, &y, &width, &height) }
        let rect = convert(NSRect(x: x, y: bounds.height - y, width: width, height: height), to: nil)
        return window?.convertToScreen(rect) ?? rect
    }

    func insertText(_ string: Any, replacementRange: NSRange) {
        guard let text = (string as? NSAttributedString)?.string ?? (string as? String) else { return }
        unmarkText()
        if keyTextAccumulator != nil {
            keyTextAccumulator?.append(text)
        } else if !text.isEmpty {
            // Dictation and the character palette commit outside a key down.
            committedText(GHOSTTY_ACTION_PRESS, text)
        }
    }

    /// Stops the beep for unhandled commands and re-sends command keys for encoding.
    override func doCommand(by selector: Selector) {
        if let last = lastPerformKeyEvent, let current = NSApp.currentEvent, last == current.timestamp {
            NSApp.sendEvent(current)
        }
    }
}

/// Replaces the terminal's contents. A view that is scrolled up keeps its lines.
/// Call on the feed's queue.
func restoreSnapshot(_ surface: ghostty_surface_t, _ data: Data) -> Bool {
    data.withUnsafeBytes {
        ghostty_surface_restore_snapshot(surface, $0.bindMemory(to: UInt8.self).baseAddress, UInt($0.count))
    }
}
