import Cocoa
import CoreImage
import FooCore
import GhosttyKit
import Metal

/// What a surface sent back: input bytes and the last reported size.
private final class Recorder: @unchecked Sendable {
    private let lock = NSLock()
    private var bytes: [UInt8] = []
    private var size: (columns: UInt16, rows: UInt16) = (0, 0)
    private var arrivedAt: UInt64 = 0
    let arrived = DispatchSemaphore(value: 0)

    func input(_ data: UnsafeBufferPointer<UInt8>) {
        lock.lock()
        arrivedAt = DispatchTime.now().uptimeNanoseconds
        bytes.append(contentsOf: data)
        lock.unlock()
        arrived.signal()
    }

    func resize(columns: UInt16, rows: UInt16) {
        lock.lock()
        size = (columns, rows)
        lock.unlock()
    }

    var text: String { lock.lock(); defer { lock.unlock() }; return String(decoding: bytes, as: UTF8.self) }
    var lastSize: (columns: UInt16, rows: UInt16) { lock.lock(); defer { lock.unlock() }; return size }
    var lastArrival: UInt64 { lock.lock(); defer { lock.unlock() }; return arrivedAt }

    func clear() {
        lock.lock()
        bytes.removeAll()
        lock.unlock()
        while arrived.wait(timeout: .now()) == .success {}
    }
}

private struct Terminal {
    let window: NSWindow
    let view: TerminalSurfaceView
    let feed: ByteFeed
    let recorder: Recorder
}

/// `--selftest`: drives real surfaces from a background thread, touching AppKit
/// only on the main thread. Its waits poll; the app itself never does.
final class SelfTest: @unchecked Sendable {
    private let runtime: GhosttyRuntime
    private let output: URL

    private let lock = NSLock()
    private var checks: [[String: Any]] = []
    private var metrics: [String: Any] = [:]
    private var checksDone = false

    private static let names = [
        "feed_text", "split_utf8", "key_callback", "mouse_callback", "resize_callback",
        "no_query_replies", "snapshot_vim", "corrupt_snapshot", "restore_at_start", "close_during_flood", "metal_device", "rendered_pixels",
        "frame_delivery", "resize_coverage",
    ] + SessionScenarios.names

    init(runtime: GhosttyRuntime, output: URL) {
        self.runtime = runtime
        self.output = output
    }

    /// Feeds `megabytes` of coloured numbered lines. Call off the main thread.
    @discardableResult
    static func flood(_ feed: ByteFeed, megabytes: Int) -> Bool {
        var block: [UInt8] = []
        var line = 0
        while block.count < 64 << 10 {
            block += Array("\u{1b}[3\(line % 8)m\(line) the quick brown fox jumps over the lazy dog\u{1b}[0m\r\n".utf8)
            line += 1
        }
        var remaining = megabytes << 20
        while remaining > 0 {
            let count = min(remaining, block.count)
            let accepted = block.withUnsafeBytes { feed.append(UnsafeRawBufferPointer(rebasing: $0[..<count])) }
            if !accepted { return false }
            remaining -= count
        }
        return true
    }

    @MainActor
    func run() {
        do {
            try FileManager.default.createDirectory(at: output, withIntermediateDirectories: true)
        } catch {
            fputs("cannot create \(output.path): \(error)\n", stderr)
            exit(2)
        }
        // Fails the run only if the checks hang; slow metrics are just cut short.
        // The benchmark stops itself after 36 s.
        DispatchQueue.global().asyncAfter(deadline: .now() + 130) { [self] in
            lock.lock()
            let done = checksDone
            if done { metrics["timed_out"] = true }
            lock.unlock()
            if !done { record("watchdog", false, "checks did not finish within 130 s") }
            finish()
        }
        NSApp.activate()
        let thread = Thread { [self] in
            runChecks()
            finish()
        }
        thread.start()
    }

    private func runChecks() {
        guard let terminal = makeTerminal() else {
            for name in Self.names { record(name, false, "could not create a surface") }
            return
        }
        checkFeed(terminal)
        checkSplitUTF8(terminal)
        checkKey(terminal)
        checkMouse(terminal)
        checkResize(terminal)
        checkQueries(terminal)
        checkSnapshots(terminal)
        checkRestoreAtStart()
        checkCloseDuringFlood()
        checkMetal(terminal)
        checkPixels(terminal)
        checkFrameDelivery(terminal)
        checkResizeCoverage()
        measureFeed(terminal, "feed_before_sessions_mb_per_s", megabytes: 50)
        checkSessions()
        lock.lock()
        checksDone = true
        lock.unlock()
        measure(terminal)
        benchmark(terminal)
    }

    // MARK: Checks

    private func checkFeed(_ t: Terminal) {
        send(t, "hello from the feed\r\n")
        let ok = waitForScreen(t, "hello from the feed")
        record("feed_text", ok, ok ? "" : main { t.view.screenText() })
        capture(t, "feed_text")
    }

    private func checkSplitUTF8(_ t: Terminal) {
        send(t, "\u{1b}[2J\u{1b}[H")
        let bytes = Array("caf\u{e9} \u{6f22}\u{5b57} \u{1f389} \u{1b}[31mred\u{1b}[0m end".utf8)
        // One write per byte: every character and sequence gets split.
        for byte in bytes {
            t.feed.append([byte])
            flush(t.feed)
        }
        let ok = ["caf\u{e9}", "\u{6f22}\u{5b57}", "\u{1f389}", "red end"]
            .allSatisfy { waitForScreen(t, $0) }
        let screen = main { t.view.screenText() }
        record("split_utf8", ok && !screen.contains("[31m") && !screen.contains("\u{fffd}"), screen)
        // First use of the CJK and emoji fonts. The hidden cursor cannot trigger redraws.
        send(t, "\u{1b}[?25l")
        set("cold_font_frame_ms", timeToPixel(t, (255, 0, 255)) ?? -1)
        capture(t, "split_utf8")
        send(t, "\u{1b}[?25h")
    }

    private func checkKey(_ t: Terminal) {
        t.recorder.clear()
        main {
            t.window.makeFirstResponder(t.view)
            self.pressKey(t, "a", code: 0)
            self.pressKey(t, "\r", code: 36)
        }
        let ok = waitUntil { t.recorder.text == "a\r" }
        record("key_callback", ok, t.recorder.text.debugDescription)
    }

    private func checkMouse(_ t: Terminal) {
        send(t, "\u{1b}[?1000h\u{1b}[?1006h")
        flush(t.feed)
        t.recorder.clear()
        main {
            let centre = NSPoint(x: t.view.bounds.midX, y: t.view.bounds.midY)
            for type in [NSEvent.EventType.leftMouseDown, .leftMouseUp] {
                guard let event = NSEvent.mouseEvent(
                    with: type, location: t.view.convert(centre, to: nil), modifierFlags: [],
                    timestamp: ProcessInfo.processInfo.systemUptime, windowNumber: t.window.windowNumber,
                    context: nil, eventNumber: 0, clickCount: 1, pressure: 1) else { continue }
                type == .leftMouseDown ? t.view.mouseDown(with: event) : t.view.mouseUp(with: event)
            }
        }
        let ok = waitUntil {
            let text = t.recorder.text
            return text.contains("\u{1b}[<0;") && text.hasSuffix("m")
        }
        record("mouse_callback", ok, t.recorder.text.debugDescription)
        send(t, "\u{1b}[?1000l\u{1b}[?1006l")
    }

    private func checkResize(_ t: Terminal) {
        let before = main { t.view.gridSize }
        main { t.window.setContentSize(NSSize(width: 720, height: 480)) }
        let ok = waitUntil {
            let now = self.main { t.view.gridSize }
            return now != before && t.recorder.lastSize == now
        }
        let reported = t.recorder.lastSize
        record("resize_callback", ok, "\(before.columns)x\(before.rows) to \(reported.columns)x\(reported.rows)")
        capture(t, "resize")
        main { t.window.setContentSize(NSSize(width: 1000, height: 700)) }
    }

    private func checkQueries(_ t: Terminal) {
        Thread.sleep(forTimeInterval: 0.2)
        t.recorder.clear()
        send(t, "\u{1b}[2J\u{1b}[H\u{1b}[c\u{1b}[>c\u{1b}[5n\u{1b}[6n\u{1b}[14t\u{1b}[18t\u{1b}[?2048h"
            + "\u{1b}[?996n\u{1b}P+q544e\u{1b}\\\u{05}\u{1b}]11;?\u{1b}\\\u{1b}]5522;type=read;dGV4dC9wbGFpbg==\u{1b}\\queries-done")
        let parsed = waitForScreen(t, "queries-done")
        // With mode 2048 on, a resize must stay silent too.
        main { t.window.setContentSize(NSSize(width: 900, height: 650)) }
        Thread.sleep(forTimeInterval: 0.5)
        let sent = t.recorder.text
        record("no_query_replies", parsed && sent.isEmpty, sent.debugDescription)
        send(t, "\u{1b}[?2048l")
        main { t.window.setContentSize(NSSize(width: 1000, height: 700)) }
    }

    private func checkSnapshots(_ t: Terminal) {
        guard let snapshot = fixture("vim", "snapshot"),
              let expectedData = fixture("vim.expected", "txt") else {
            record("snapshot_vim", false, "fixtures missing from the bundle")
            record("corrupt_snapshot", false, "fixtures missing from the bundle")
            return
        }
        let restored = restore(t, snapshot)
        let expected = Self.lines(String(decoding: expectedData, as: UTF8.self)).filter { !$0.isEmpty }
        let matched = restored && !expected.isEmpty && waitUntil {
            var remaining = expected[...]
            for line in Self.lines(self.main { t.view.screenText() }) where line == remaining.first {
                remaining = remaining.dropFirst()
            }
            return remaining.isEmpty
        }
        let before = main { t.view.screenText() }
        record("snapshot_vim", matched, restored ? before : "restore returned false")
        capture(t, "snapshot_vim")

        var flipped = snapshot
        flipped[flipped.startIndex + flipped.count / 2] ^= 0x40
        let truncatedAccepted = restore(t, snapshot.prefix(snapshot.count / 2))
        let flippedAccepted = restore(t, flipped)
        let after = main { t.view.screenText() }
        record("corrupt_snapshot", !truncatedAccepted && !flippedAccepted && before == after,
               "truncated accepted: \(truncatedAccepted), flipped accepted: \(flippedAccepted), "
                   + "screen unchanged: \(before == after)")
    }

    /// A screen that arrives as soon as a terminal opens is not cut to the
    /// terminal's first size.
    private func checkRestoreAtStart() {
        guard let snapshot = fixture("wide", "snapshot") else {
            return record("restore_at_start", false, "fixture missing from the bundle")
        }
        func rowsKept(waiting: Bool) -> (Int, String) {
            guard let t = makeTerminal(size: NSSize(width: 1250, height: 800)) else { return (-1, "no surface") }
            let done = DispatchSemaphore(value: 0)
            main {
                let put = { t.view.restoreSnapshot(snapshot) { _ in done.signal() } }
                if waiting { t.view.whenSized(put) } else { put() }
            }
            let restored = done.wait(timeout: .now() + 5) == .success
            // Past the time Ghostty takes to apply a size.
            Thread.sleep(forTimeInterval: 0.3)
            let lines = Self.lines(main { t.view.screenText() })
            let kept = (1...36).filter { row in
                let number = row < 10 ? "0\(row)" : "\(row)"
                return lines.contains { $0.hasPrefix("row \(number)") && $0.hasSuffix("end \(number)") }
            }.count
            let grid = main { t.view.gridSize }
            let closed = DispatchSemaphore(value: 0)
            main {
                t.view.close { closed.signal() }
                t.window.close()
            }
            _ = closed.wait(timeout: .now() + 5)
            return (kept, "restored: \(restored), grid \(grid.columns)x\(grid.rows), widest \(lines.map(\.count).max() ?? 0)")
        }
        let early = rowsKept(waiting: false)
        let (kept, detail) = rowsKept(waiting: true)
        record("restore_at_start", kept == 36, "kept \(kept) of 36 rows, \(detail); without waiting \(early.0), \(early.1)")
    }

    private func checkCloseDuringFlood() {
        guard let t = makeTerminal() else {
            return record("close_during_flood", false, "could not create a surface")
        }
        let producerDone = DispatchSemaphore(value: 0)
        var interrupted = false
        DispatchQueue.global().async {
            // Far more than can be consumed before the close.
            interrupted = !Self.flood(t.feed, megabytes: 4096)
            producerDone.signal()
        }
        Thread.sleep(forTimeInterval: 0.1)
        let closed = DispatchSemaphore(value: 0)
        main {
            t.view.close { closed.signal() }
            t.window.close()
        }
        let freed = closed.wait(timeout: .now() + 10) == .success
        let stopped = producerDone.wait(timeout: .now() + 10) == .success
        record("close_during_flood", freed && stopped && interrupted,
               "surface freed: \(freed), producer stopped: \(stopped), flood interrupted: \(stopped && interrupted)")
    }

    private func checkMetal(_ t: Terminal) {
        let device = MTLCreateSystemDefaultDevice()?.name
        let frame = waitUntil { self.main { t.view.captureImage() } != nil }
        record("metal_device", device != nil && frame,
               "device: \(device ?? "none"), rendered frame: \(frame)")
    }

    /// A magenta block over the top left cells must show up in the frame, with
    /// the configured background elsewhere.
    private func checkPixels(_ t: Terminal) {
        let row = String(repeating: " ", count: 20)
        send(t, "\u{1b}c\u{1b}[?25l\u{1b}[48;2;255;0;255m"
            + String(repeating: row + "\r\n", count: 8) + "\u{1b}[0m")
        flush(t.feed)

        var seen = "no frame"
        let ok = waitUntil {
            self.main {
                guard let surface = t.view.surface, let image = t.view.captureImage() else { return false }
                let cell = ghostty_surface_size(surface)
                let width = Int(cell.cell_width_px), height = Int(cell.cell_height_px)
                guard let block = Self.pixel(image, x: width * 10, y: height * 4),
                      let background = Self.pixel(image, x: image.width - width * 3,
                                                  y: image.height - height * 3)
                else { return false }
                seen = "block \(block), background \(background)"
                return Self.near(block, (255, 0, 255)) && Self.near(background, (0x28, 0x2c, 0x34))
            }
        }
        record("rendered_pixels", ok, seen)
        capture(t, "rendered_pixels")
    }

    /// Every update must reach the screen by itself: no forced draw, and no
    /// cursor blink that could repair a missed frame.
    private func checkFrameDelivery(_ t: Terminal) {
        send(t, "\u{1b}c\u{1b}[?25l")
        var times: [Double] = []
        var missed = 0
        for index in 0..<60 {
            // Vary the gap so updates land at different points of a frame.
            Thread.sleep(forTimeInterval: Double(index % 7) * 0.003)
            let colour = index % 2 == 0 ? (255, 0, 255) : (0, 255, 0)
            if let time = timeToPixel(t, colour) { times.append(time) } else { missed += 1 }
        }
        times.sort()
        if !times.isEmpty {
            set("frame_p50_ms", times[times.count / 2])
            set("frame_p99_ms", times[times.count * 99 / 100])
        }
        record("frame_delivery", missed == 0, "\(times.count) shown, \(missed) missed, slowest \(times.last ?? -1) ms")
    }

    /// Steps a window through many sizes. Stale frames along the way are only
    /// counted; the last size must be drawn within a second.
    private func checkResizeCoverage() {
        var failures: [String] = []
        for backend in TerminalBackend.allCases {
            let key = backend == .foo ? "host" : "ghostty"
            guard let t = main({
                TerminalWindow(backend: backend, vsync: true, program: ["/bin/sh", "-c", "exec cat"],
                               title: "Resize: \(backend.label)")
            }) else {
                failures.append("\(key): could not create a surface")
                continue
            }
            _ = waitUntil { self.main { t.view.presentedMatchesLayer } }
            var mismatches = 0
            for step in 1...40 {
                // Shrinks for twenty steps, then grows back.
                let distance = CGFloat(20 - abs(20 - step))
                main { t.window.setContentSize(NSSize(width: 900 - distance * 17, height: 600 - distance * 11)) }
                Thread.sleep(forTimeInterval: 0.016)
                if !main({ t.view.presentedMatchesLayer }) { mismatches += 1 }
            }
            set("resize_mismatches_\(key)", Double(mismatches))
            if !waitUntil(timeout: 1, { self.main { t.view.presentedMatchesLayer } }) {
                failures.append("\(key): final size never presented")
            }
            let closed = DispatchSemaphore(value: 0)
            main { t.close { closed.signal() } }
            if closed.wait(timeout: .now() + 5) != .success { failures.append("\(key): surface not freed") }
        }
        record("resize_coverage", failures.isEmpty, failures.joined(separator: "; "))
    }

    /// Paints a block in rows 4 to 6 and returns the milliseconds until it is
    /// on screen, or nil after two seconds. Includes the cost of reading pixels.
    private func timeToPixel(_ t: Terminal, _ colour: (Int, Int, Int)) -> Double? {
        let block = (4...6).map { "\u{1b}[\($0);1H" + String(repeating: " ", count: 20) }.joined()
        let start = DispatchTime.now().uptimeNanoseconds
        send(t, "\u{1b}[48;2;\(colour.0);\(colour.1);\(colour.2)m\(block)\u{1b}[0m")
        let deadline = Date().addingTimeInterval(2)
        while Date() < deadline {
            let shown = main { () -> Bool in
                guard let surface = t.view.surface, let image = t.view.captureImage(draw: false) else { return false }
                let cell = ghostty_surface_size(surface)
                guard let seen = Self.pixel(image, x: Int(cell.cell_width_px) * 10, y: Int(cell.cell_height_px) * 9 / 2)
                else { return false }
                return Self.near(seen, colour)
            }
            if shown { return Double(DispatchTime.now().uptimeNanoseconds - start) / 1e6 }
            Thread.sleep(forTimeInterval: 0.002)
        }
        return nil
    }

    /// The sRGB value at `x`, `y`, counted from the top left.
    private static func pixel(_ image: CGImage, x: Int, y: Int) -> (Int, Int, Int)? {
        guard let one = image.cropping(to: CGRect(x: x, y: y, width: 1, height: 1)),
              let space = CGColorSpace(name: CGColorSpace.sRGB) else { return nil }
        var rgba = [UInt8](repeating: 0, count: 4)
        let drawn = rgba.withUnsafeMutableBytes { buffer -> Bool in
            guard let context = CGContext(
                data: buffer.baseAddress, width: 1, height: 1, bitsPerComponent: 8, bytesPerRow: 4,
                space: space, bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue) else { return false }
            context.draw(one, in: CGRect(x: 0, y: 0, width: 1, height: 1))
            return true
        }
        return drawn ? (Int(rgba[0]), Int(rgba[1]), Int(rgba[2])) : nil
    }

    /// Loose enough for colour space conversion.
    private static func near(_ a: (Int, Int, Int), _ b: (Int, Int, Int)) -> Bool {
        abs(a.0 - b.0) <= 48 && abs(a.1 - b.1) <= 48 && abs(a.2 - b.2) <= 48
    }

    /// Milestone 1: real sessions against a scripted stand-in for `ssh`.
    private func checkSessions() {
        guard let executable = Bundle.main.executablePath,
              let helper = Bundle.main.url(forAuxiliaryExecutable: "foo-askpass")?.path,
              let snapshot = Bundle.main.url(forResource: "vim", withExtension: "snapshot")?.path else {
            for name in SessionScenarios.names { record(name, false, "not in the bundle") }
            return
        }
        let expected = Self.lines(String(decoding: fixture("vim.expected", "txt") ?? Data(), as: UTF8.self))
            .filter { !$0.isEmpty }
        var opened: [Terminal] = []
        SessionScenarios(
            executable: executable, askPassHelper: helper, snapshotFile: snapshot,
            scratch: output.appendingPathComponent("sessions-\(getpid())"),
            terminal: { [self] in
                guard let terminal = makeTerminal() else { return nil }
                opened.append(terminal)
                return SurfaceScenarioTerminal(terminal: terminal, expected: expected)
            },
            record: { [self] in record($0, $1, $2) }
        ).run()
        // Left open they would go on drawing during the measurements.
        for terminal in opened {
            let closed = DispatchSemaphore(value: 0)
            main {
                terminal.view.close { closed.signal() }
                terminal.window.close()
            }
            _ = closed.wait(timeout: .now() + 5)
        }
    }

    // MARK: Metrics

    private func measureFeed(_ t: Terminal, _ name: String, megabytes: Int) {
        let start = DispatchTime.now().uptimeNanoseconds
        guard Self.flood(t.feed, megabytes: megabytes) else { return }
        flush(t.feed)
        set(name, Double(megabytes) * 1e9 / Double(DispatchTime.now().uptimeNanoseconds - start))
    }

    private func measure(_ t: Terminal) {
        send(t, "\u{1b}c")

        var latencies: [Double] = []
        for _ in 0..<200 {
            t.recorder.clear()
            let start = main { () -> UInt64 in
                let start = DispatchTime.now().uptimeNanoseconds
                self.pressKey(t, "a", code: 0)
                return start
            }
            if t.recorder.arrived.wait(timeout: .now() + 0.5) != .success { break }
            latencies.append(Double(t.recorder.lastArrival - start) / 1e6)
        }
        latencies.sort()
        if !latencies.isEmpty {
            set("key_latency_p50_ms", latencies[latencies.count / 2])
            set("key_latency_p99_ms", latencies[latencies.count * 99 / 100])
        }

        Thread.sleep(forTimeInterval: 1)
        let cpu = Self.cpuSeconds()
        Thread.sleep(forTimeInterval: 5)
        set("idle_cpu_percent", (Self.cpuSeconds() - cpu) / 5 * 100)

        measureFeed(t, "feed_mb_per_s", megabytes: 100)
        set("memory_after_flood_mb", Self.footprintMB())
    }

    private static func cpuSeconds() -> Double {
        var usage = rusage()
        getrusage(RUSAGE_SELF, &usage)
        func seconds(_ value: timeval) -> Double { Double(value.tv_sec) + Double(value.tv_usec) / 1e6 }
        return seconds(usage.ru_utime) + seconds(usage.ru_stime)
    }

    private static func footprintMB() -> Double {
        var info = task_vm_info_data_t()
        var count = mach_msg_type_number_t(
            MemoryLayout<task_vm_info_data_t>.size / MemoryLayout<natural_t>.size)
        let result = withUnsafeMutablePointer(to: &info) {
            $0.withMemoryRebound(to: integer_t.self, capacity: Int(count)) {
                task_info(mach_task_self_, task_flavor_t(TASK_VM_INFO), $0, &count)
            }
        }
        return result == KERN_SUCCESS ? Double(info.phys_footprint) / 1_048_576 : -1
    }

    /// Ungated numbers from the same code as the app's Benchmark button.
    private func benchmark(_ t: Terminal) {
        main {
            t.view.close()
            t.window.close()
        }
        let report = Benchmark.run(vsync: [true, false])
        print(report.text)
        lock.lock()
        metrics.merge(report.metrics) { $1 }
        lock.unlock()
    }

    // MARK: Helpers

    private func main<T>(_ body: @MainActor () -> T) -> T {
        onMain(body)
    }

    private func makeTerminal(size: NSSize = NSSize(width: 1000, height: 700)) -> Terminal? {
        main {
            let recorder = Recorder()
            let view = TerminalSurfaceView(
                input: { recorder.input($0) },
                resize: { columns, rows, _, _ in recorder.resize(columns: columns, rows: rows) })
            view.reportsOcclusion = false
            let window = NSWindow(contentRect: NSRect(origin: .zero, size: size),
                                  styleMask: [.titled, .closable, .resizable],
                                  backing: .buffered, defer: false)
            window.isReleasedWhenClosed = false
            window.contentView = view
            window.center()
            window.makeKeyAndOrderFront(nil)
            guard view.start(runtime: self.runtime), let feed = view.feed else { return nil }
            window.makeFirstResponder(view)
            return Terminal(window: window, view: view, feed: feed, recorder: recorder)
        }
    }

    @MainActor
    private func pressKey(_ t: Terminal, _ characters: String, code: UInt16) {
        t.view.press(characters, code: code)
    }

    private func send(_ t: Terminal, _ text: String) {
        t.feed.append(Array(text.utf8))
    }

    private func flush(_ feed: ByteFeed) {
        let done = DispatchSemaphore(value: 0)
        feed.perform { done.signal() }
        done.wait()
    }

    private func restore(_ t: Terminal, _ data: Data) -> Bool {
        let done = DispatchSemaphore(value: 0)
        var result = false
        main {
            t.view.restoreSnapshot(data) { ok in
                result = ok
                done.signal()
            }
        }
        done.wait()
        return result
    }

    private func waitUntil(timeout: TimeInterval = 5, _ condition: () -> Bool) -> Bool {
        let deadline = Date().addingTimeInterval(timeout)
        while !condition() {
            if Date() > deadline { return false }
            Thread.sleep(forTimeInterval: 0.02)
        }
        return true
    }

    private func waitForScreen(_ t: Terminal, _ needle: String) -> Bool {
        waitUntil { self.main { t.view.screenText() }.contains(needle) }
    }

    private static func lines(_ text: String) -> [String] {
        text.split(separator: "\n", omittingEmptySubsequences: false).map {
            String($0.reversed().drop { $0.isWhitespace }.reversed())
        }
    }

    private func fixture(_ name: String, _ kind: String) -> Data? {
        Bundle.main.url(forResource: name, withExtension: kind).flatMap { try? Data(contentsOf: $0) }
    }

    private func capture(_ t: Terminal, _ name: String) {
        Thread.sleep(forTimeInterval: 0.2)
        guard let image = main({ t.view.captureImage() }),
              let space = CGColorSpace(name: CGColorSpace.sRGB),
              let png = CIContext().pngRepresentation(of: CIImage(cgImage: image), format: .RGBA8, colorSpace: space)
        else { return }
        try? png.write(to: output.appendingPathComponent("\(name).png"))
    }

    private func record(_ name: String, _ pass: Bool, _ detail: String) {
        lock.lock()
        checks.append(["name": name, "pass": pass, "detail": detail])
        lock.unlock()
        print("\(pass ? "PASS" : "FAIL") \(name)")
        fflush(stdout)
    }

    private func set(_ name: String, _ value: Double) {
        lock.lock()
        metrics[name] = (value * 1000).rounded() / 1000
        lock.unlock()
    }

    /// Writes results.json and exits. The lock stays held so only one caller can.
    private func finish() {
        lock.lock()
        let passed = Self.names.allSatisfy { name in checks.contains { $0["name"] as? String == name } }
            && checks.allSatisfy { $0["pass"] as? Bool == true }
        do {
            let json = try JSONSerialization.data(
                withJSONObject: ["checks": checks, "metrics": metrics],
                options: [.prettyPrinted, .sortedKeys])
            try json.write(to: output.appendingPathComponent("results.json"))
        } catch {
            fputs("cannot write results.json: \(error)\n", stderr)
            exit(2)
        }
        exit(passed ? 0 : 1)
    }
}

/// A real surface for a session scenario. Its window stays open until the
/// self-test exits.
private final class SurfaceScenarioTerminal: ScenarioTerminal, @unchecked Sendable {
    let feed: ByteFeed
    let size: PaneSize
    let restore: @Sendable (Data) -> Bool
    private let view: TerminalSurfaceView
    /// The fixture's lines. Output after the snapshot overwrites the first.
    private let expected: [String]

    init?(terminal: Terminal, expected: [String]) {
        let view = terminal.view
        let grid = onMain { view.gridSize }
        guard let surface = onMain({ view.surface }) else { return nil }
        self.view = view
        self.expected = Array(expected.dropFirst())
        feed = terminal.feed
        size = PaneSize(cols: UInt32(grid.columns), rows: UInt32(grid.rows))
        nonisolated(unsafe) let target = surface
        restore = { restoreSnapshot(target, $0) }
    }

    func scroll(rows: Int) {
        onMain {
            guard let surface = view.surface else { return }
            let action = "scroll_page_lines:\(rows)"
            _ = ghostty_surface_binding_action(surface, action, UInt(action.utf8.count))
        }
    }

    func scrollbar() -> HistoryPager.Scrollbar? { view.scrollPosition.value }

    func topLine() -> String {
        let line = screenText().split(separator: "\n", omittingEmptySubsequences: false).first ?? ""
        return line.trimmingCharacters(in: .whitespaces)
    }

    func screenText() -> String { onMain { view.screenText() } }

    func showsSnapshot() -> Bool {
        var remaining = expected[...]
        for line in screenText().split(separator: "\n") {
            var line = String(line)
            while line.last?.isWhitespace == true { line.removeLast() }
            if line == remaining.first { remaining = remaining.dropFirst() }
        }
        return !expected.isEmpty && remaining.isEmpty
    }
}
