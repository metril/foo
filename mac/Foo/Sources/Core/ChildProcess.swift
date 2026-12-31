import Foundation
#if canImport(Glibc)
import Glibc
#elseif canImport(Darwin)
import Darwin
#endif

/// A child with piped standard streams, driven entirely by one serial queue:
/// use it only from there. Nothing blocks and nothing polls.
final class ChildProcess: @unchecked Sendable {
    /// Standard error kept for the exit report: its end.
    static let errorLimit = 16 << 10
    static let readSize = 64 << 10
    /// How long after the exit the streams may stay open, when a shared
    /// connection still holds them.
    private static let drainDeadline = 1.0

    var onOutput: ((Data) -> Void)?
    /// Standard error as it arrives, with all that is kept of it so far.
    var onErrors: ((Data) -> Void)?
    /// Once, after the last output. A signal is reported as 128 plus its number.
    var onExit: ((Int32, String) -> Void)?

    private let process = Process()
    private let input = Pipe()
    private let output = Pipe()
    private let errors = Pipe()
    private let queue: DispatchQueue

    private var outputSource: DispatchSourceRead?
    private var errorSource: DispatchSourceRead?
    private var inputSource: DispatchSourceWrite?
    private var pendingInput = Data()
    private var closeInputWhenSent = false
    private var inputClosed = false
    private var paused = false
    private var status: Int32?
    private var errorText = Data()
    private var finished = false

    var pid: Int32 { process.processIdentifier }

    init(executable: String, arguments: [String], environment: [String: String], queue: DispatchQueue) {
        self.queue = queue
        process.executableURL = URL(fileURLWithPath: executable)
        process.arguments = arguments
        process.environment = environment
        process.standardInput = input
        process.standardOutput = output
        process.standardError = errors
    }

    deinit {
        // Releasing a suspended source traps.
        if paused { outputSource?.resume() }
        outputSource?.cancel()
        errorSource?.cancel()
        inputSource?.cancel()
    }

    func start() throws {
        // Retains this object until the child is gone.
        process.terminationHandler = { [queue, self] process in
            let code = process.terminationReason == .uncaughtSignal
                ? 128 + process.terminationStatus : process.terminationStatus
            queue.async { self.exited(code) }
        }
        try runUnmasked()
        outputSource = reader(output) { [weak self] data in self?.onOutput?(data) }
        errorSource = reader(errors) { [weak self] data in self?.keepError(data) }
        setNonBlocking(input.fileHandleForWriting.fileDescriptor)
    }

    /// A child inherits the calling thread's signal mask, and a queue's thread
    /// blocks signals: `ssh` would never see SIGTERM.
    private func runUnmasked() throws {
        var none = sigset_t(), old = sigset_t()
        sigemptyset(&none)
        pthread_sigmask(SIG_SETMASK, &none, &old)
        defer { pthread_sigmask(SIG_SETMASK, &old, nil) }
        try process.run()
    }

    /// Stops or resumes reading standard output, which pushes back on the child.
    func setPaused(_ pause: Bool) {
        guard pause != paused, let outputSource else { return }
        paused = pause
        pause ? outputSource.suspend() : outputSource.resume()
    }

    func write(_ data: Data) {
        guard !inputClosed, !finished else { return }
        if pendingInput.isEmpty { pendingInput = data } else { pendingInput.append(data) }
        flushInput()
    }

    func closeInput() {
        closeInputWhenSent = true
        flushInput()
    }

    func terminate() {
        if status == nil, process.isRunning { process.terminate() }
    }

    func forceKill() {
        if status == nil, process.isRunning { _ = kill(process.processIdentifier, SIGKILL) }
    }

    private func setNonBlocking(_ fd: Int32) {
        _ = fcntl(fd, F_SETFL, fcntl(fd, F_GETFL) | O_NONBLOCK)
    }

    private func reader(_ pipe: Pipe, _ deliver: @escaping (Data) -> Void) -> DispatchSourceRead {
        let fd = pipe.fileHandleForReading.fileDescriptor
        setNonBlocking(fd)
        let source = DispatchSource.makeReadSource(fileDescriptor: fd, queue: queue)
        source.setEventHandler { [weak self] in
            guard let self else { return }
            if self.readOnce(fd, deliver) == .ended { self.ended(fd) }
        }
        // The pipe must outlive the source.
        source.setCancelHandler { _ = pipe }
        source.resume()
        return source
    }

    private enum ReadResult { case data, empty, ended }

    private func readOnce(_ fd: Int32, _ deliver: (Data) -> Void) -> ReadResult {
        var data = Data(count: Self.readSize)
        let count = data.withUnsafeMutableBytes { read(fd, $0.baseAddress, $0.count) }
        if count > 0 {
            data.count = count
            deliver(data)
            return .data
        }
        return count < 0 && (errno == EAGAIN || errno == EINTR) ? .empty : .ended
    }

    private func ended(_ fd: Int32) {
        if fd == output.fileHandleForReading.fileDescriptor {
            setPaused(false)
            outputSource?.cancel()
            outputSource = nil
        } else {
            errorSource?.cancel()
            errorSource = nil
        }
        finishIfDone()
    }

    private func keepError(_ data: Data) {
        errorText.append(data)
        if errorText.count > Self.errorLimit { errorText = Data(errorText.suffix(Self.errorLimit)) }
        onErrors?(errorText)
    }

    private func flushInput() {
        if inputClosed { return }
        let fd = input.fileHandleForWriting.fileDescriptor
        while !pendingInput.isEmpty {
            let sent = pendingInput.withUnsafeBytes { bytes -> Int in
                #if canImport(Darwin)
                Darwin.write(fd, bytes.baseAddress, bytes.count)
                #else
                Glibc.write(fd, bytes.baseAddress!, bytes.count)
                #endif
            }
            if sent > 0 {
                pendingInput = Data(pendingInput.dropFirst(sent))
            } else if sent < 0 && errno == EINTR {
                continue
            } else if sent < 0 && errno == EAGAIN {
                if inputSource == nil {
                    let source = DispatchSource.makeWriteSource(fileDescriptor: fd, queue: queue)
                    source.setEventHandler { [weak self] in self?.flushInput() }
                    let pipe = input
                    source.setCancelHandler { _ = pipe }
                    // Replaced if the input is closed while this source lives.
                    inputSource = source
                    source.resume()
                }
                return
            } else {
                // The child stopped reading; its exit will say why.
                pendingInput = Data()
                closeInputWhenSent = true
            }
        }
        let source = inputSource
        inputSource = nil
        if closeInputWhenSent {
            inputClosed = true
            // A descriptor must outlive the source watching it.
            if let source {
                let pipe = input
                source.setCancelHandler { try? pipe.fileHandleForWriting.close() }
            } else {
                try? input.fileHandleForWriting.close()
            }
        }
        source?.cancel()
    }

    private func exited(_ code: Int32) {
        status = code
        finishIfDone()
        if !finished {
            queue.asyncAfter(deadline: .now() + Self.drainDeadline) { [weak self] in self?.forceFinish() }
        }
    }

    private func forceFinish() {
        if finished { return }
        // Whatever is already in the pipes still counts.
        if outputSource != nil {
            let fd = output.fileHandleForReading.fileDescriptor
            while readOnce(fd, { onOutput?($0) }) == .data {}
            ended(fd)
        }
        if errorSource != nil {
            let fd = errors.fileHandleForReading.fileDescriptor
            while readOnce(fd, { keepError($0) }) == .data {}
            ended(fd)
        }
    }

    private func finishIfDone() {
        guard !finished, let status, outputSource == nil, errorSource == nil else { return }
        finished = true
        pendingInput = Data()
        closeInputWhenSent = true
        flushInput()
        let report = onExit
        onExit = nil
        onOutput = nil
        onErrors = nil
        process.terminationHandler = nil
        report?(status, String(decoding: errorText, as: UTF8.self))
    }
}
