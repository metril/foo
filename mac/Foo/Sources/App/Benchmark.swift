import AppKit
import GhosttyKit
import Metal

/// Runs `body` on the main thread and waits. Never call this on the main thread.
func onMain<T>(_ body: @MainActor () -> T) -> T {
    var result: T?
    DispatchQueue.main.sync {
        MainActor.assumeIsolated { result = body() }
    }
    return result!
}

/// A window holding one terminal, for the benchmark and the self-test.
@MainActor
struct TerminalWindow {
    let window: NSWindow
    let session: TerminalSession
    var view: TerminalSurfaceView { session.view }

    init?(backend: TerminalBackend, vsync: Bool, program: [String], title: String, trace: StageTrace? = nil) {
        guard let runtime = GhosttyRuntime.shared(vsync: vsync) else { return nil }
        let window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 900, height: 600),
                              styleMask: [.titled, .resizable], backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        window.title = title
        GhosttyRuntime.style(window)
        window.center()
        window.makeKeyAndOrderFront(nil)
        guard let session = TerminalSession(runtime: runtime, container: window.contentView!, backend: backend,
                                            program: program, trace: trace, reportsOcclusion: false) else {
            window.close()
            return nil
        }
        window.makeFirstResponder(session.view)
        self.window = window
        self.session = session
    }

    func close(completion: @escaping () -> Void) {
        session.close(completion: completion)
        window.close()
    }
}

/// Times a key press until the pixels of the echoed cell change on the layer,
/// for both backends. Draws are never forced.
enum Benchmark {
    struct Report {
        let text: String
        /// Plain JSON values.
        let metrics: [String: Any]
    }

    private struct Combination {
        let backend: TerminalBackend
        let vsync: Bool
        let trace: StageTrace?
        var terminal: TerminalWindow?
        var sent = 0
        var missed = 0
        var latencies: [Double] = []
        var stages = [[Double]](repeating: [], count: StageTrace.Stage.allCases.count)

        var name: String { "\(backend.label), vsync \(vsync ? "on" : "off")" }
        var key: String { "bench_\(backend == .foo ? "foo" : "ghostty")_vsync_\(vsync ? "on" : "off")" }
    }

    /// Echoes what is typed, in white on a solid colour, with no cursor.
    private static let program = [
        "/bin/sh", "-c",
        #"stty echo echoe icanon erase '^?'; printf '\033[?25l\033[48;2;40;80;120m\033[38;2;255;255;255m\033[2J\033[H'; exec cat"#,
    ]
    private static let rounds = 10
    private static let samplesPerRound = 10

    /// Call off the main thread. Stops sampling after `budget` seconds.
    static func run(vsync modes: [Bool], budget: TimeInterval = 36) -> Report {
        let deadline = DispatchTime.now().uptimeNanoseconds + UInt64(budget * 1e9)
        var combinations: [Combination] = []
        for vsync in modes {
            for backend in TerminalBackend.allCases {
                var combination = Combination(backend: backend, vsync: vsync,
                                              trace: backend == .foo ? StageTrace() : nil)
                combination.terminal = onMain {
                    TerminalWindow(backend: backend, vsync: vsync, program: program,
                                   title: "Benchmark: \(combination.name)", trace: combination.trace)
                }
                if let terminal = combination.terminal, !waitUntilReady(terminal) {
                    close(terminal)
                    combination.terminal = nil
                }
                combinations.append(combination)
            }
        }

        // Interleaved, in a rotating order, so that drift cancels out.
        for round in 0..<rounds {
            for offset in combinations.indices {
                let index = (round + offset) % combinations.count
                guard let terminal = combinations[index].terminal else { continue }
                onMain {
                    terminal.window.makeKeyAndOrderFront(nil)
                    terminal.window.makeFirstResponder(terminal.view)
                }
                Thread.sleep(forTimeInterval: 0.1)
                for _ in 0..<samplesPerRound where DispatchTime.now().uptimeNanoseconds < deadline {
                    sample(&combinations[index], terminal)
                }
            }
        }

        let system = onMain { systemInfo() }
        for combination in combinations {
            if let terminal = combination.terminal { close(terminal) }
        }
        return report(combinations, system: system)
    }

    private static func sample(_ combination: inout Combination, _ terminal: TerminalWindow) {
        // Varied gaps land the keys at different points of a frame.
        Thread.sleep(forTimeInterval: 0.02 + Double(combination.sent * 7 % 17) * 0.001)
        // A letter, then a backspace, so the same cell changes every time.
        let erase = combination.sent % 2 == 1
        combination.sent += 1
        let trace = combination.trace
        let (before, start) = onMain { () -> ([UInt8]?, UInt64) in
            let before = cell(terminal.view)
            trace?.reset()
            let start = DispatchTime.now().uptimeNanoseconds
            terminal.view.press(erase ? "\u{7f}" : "m", code: erase ? 51 : 46)
            return (before, start)
        }
        guard let before else {
            combination.missed += 1
            return
        }
        while DispatchTime.now().uptimeNanoseconds - start < 1_000_000_000 {
            let changed = onMain { () -> Bool in
                guard let now = cell(terminal.view) else { return false }
                return now != before
            }
            if changed {
                combination.latencies.append(Double(DispatchTime.now().uptimeNanoseconds - start) / 1e6)
                for stage in StageTrace.Stage.allCases {
                    if let time = trace?.time(stage), time > start {
                        combination.stages[stage.rawValue].append(Double(time - start) / 1e6)
                    }
                }
                return
            }
            usleep(250)
        }
        combination.missed += 1
    }

    /// The pixels of the top left cell, including the default 2 point padding.
    @MainActor
    private static func cell(_ view: TerminalSurfaceView) -> [UInt8]? {
        let size = view.cellSize
        let padding = Int(4 * (view.window?.backingScaleFactor ?? 2))
        return view.presentedPixels(width: size.width + padding, height: size.height + padding)
    }

    /// Waits for the child's background colour, then for the screen to settle.
    private static func waitUntilReady(_ terminal: TerminalWindow) -> Bool {
        let deadline = Date().addingTimeInterval(5)
        while Date() < deadline {
            let ready = onMain { () -> Bool in
                let size = terminal.view.cellSize
                let x = size.width * 10, y = size.height * 4
                guard let pixels = terminal.view.presentedPixels(width: x + 1, height: y + 1),
                      pixels.count >= 4 else { return false }
                // BGRA; the last pixel is the one at x, y.
                let last = pixels.suffix(4).map { Int($0) }
                return abs(last[0] - 120) <= 32 && abs(last[1] - 80) <= 32 && abs(last[2] - 40) <= 32
            }
            if ready {
                Thread.sleep(forTimeInterval: 0.3)
                return true
            }
            Thread.sleep(forTimeInterval: 0.02)
        }
        return false
    }

    private static func close(_ terminal: TerminalWindow) {
        let closed = DispatchSemaphore(value: 0)
        onMain { terminal.close { closed.signal() } }
        _ = closed.wait(timeout: .now() + 2)
    }

    /// Nothing that identifies the machine's owner.
    @MainActor
    private static func systemInfo() -> [String: Any] {
        var length = 0
        sysctlbyname("machdep.cpu.brand_string", nil, &length, nil, 0)
        var cpu = [CChar](repeating: 0, count: max(length, 1))
        sysctlbyname("machdep.cpu.brand_string", &cpu, &length, nil, 0)
        let screen = NSApp.keyWindow?.screen ?? NSScreen.main
        return [
            "macos": ProcessInfo.processInfo.operatingSystemVersionString,
            "cpu": String(cString: cpu),
            "gpu": MTLCreateSystemDefaultDevice()?.name ?? "unknown",
            "refresh_hz": screen?.maximumFramesPerSecond ?? 0,
            "scale": Double(screen?.backingScaleFactor ?? 0),
        ]
    }

    private static func report(_ combinations: [Combination], system: [String: Any]) -> Report {
        var metrics: [String: Any] = ["bench_system": system]
        func column(_ text: String) -> String { text.padding(toLength: 34, withPad: " ", startingAt: 0) }
        func row(_ key: String, _ label: String, _ values: [Double], missed: Int? = nil) -> String {
            let sorted = values.sorted()
            var entry: [String: Any] = ["samples": sorted.count]
            var line = column(label)
            for (name, p) in [("p50_ms", 0.5), ("p95_ms", 0.95), ("p99_ms", 0.99)] {
                if let value = percentile(sorted, p) {
                    entry[name] = (value * 1000).rounded() / 1000
                    line += String(format: "%8.2f", value)
                } else {
                    line += "       -"
                }
            }
            line += String(format: "%6d", sorted.count)
            if let missed {
                entry["missed"] = missed
                line += String(format: "%8d", missed)
            }
            metrics[key] = entry
            return line
        }

        let header = "     p50     p95     p99     n"
        var lines = [
            "macOS \(system["macos"] ?? "?")",
            "CPU \(system["cpu"] ?? "?")",
            "GPU \(system["gpu"] ?? "?")",
            "Display \(system["refresh_hz"] ?? 0) Hz, scale \(system["scale"] ?? 0)",
            "",
            column("keyDown to pixels, ms") + header + "  missed",
        ]
        for combination in combinations {
            lines.append(row(combination.key, combination.name, combination.latencies, missed: combination.missed))
            if combination.terminal == nil { lines.append("  could not start") }
        }
        lines += ["", column("Foo path stages, ms from keyDown") + header]
        for combination in combinations where combination.trace != nil {
            for stage in StageTrace.Stage.allCases {
                lines.append(row("\(combination.key)_\(stage.name)",
                                 "vsync \(combination.vsync ? "on" : "off"), \(stage.name)",
                                 combination.stages[stage.rawValue]))
            }
        }
        return Report(text: lines.joined(separator: "\n"), metrics: metrics)
    }
}
