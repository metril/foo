import AppKit
import GhosttyKit

// Local shells are only used by the benchmark and the self-test.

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
