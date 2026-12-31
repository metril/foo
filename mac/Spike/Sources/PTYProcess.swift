#if canImport(Darwin)
import Darwin
private let setWindowSizeRequest: UInt = 0x8008_7467 // TIOCSWINSZ
#else
import Foundation
import Glibc
private let setWindowSizeRequest: UInt = 0x5414
#endif
import Foundation

/// Input accepted but not yet written. Sent bytes are skipped with an offset,
/// so a partial write does not move the backlog.
struct PendingInput {
    private(set) var storage: [UInt8] = []
    private var offset = 0

    var count: Int { storage.count - offset }
    var isEmpty: Bool { count == 0 }

    /// Takes over `bytes` without copying when nothing is waiting.
    mutating func append(_ bytes: [UInt8]) {
        if isEmpty {
            storage = bytes
            offset = 0
        } else {
            storage.append(contentsOf: bytes)
        }
    }

    /// Calls `write` until everything is sent or it returns <= 0. Returns the
    /// number of bytes sent.
    mutating func drain(_ write: (UnsafeBufferPointer<UInt8>) -> Int) -> Int {
        let start = offset
        storage.withUnsafeBufferPointer { buffer in
            while offset < buffer.count {
                let n = write(UnsafeBufferPointer(rebasing: buffer[offset...]))
                if n <= 0 { break }
                offset += n
            }
        }
        let sent = offset - start
        if offset == storage.count {
            storage = []
            offset = 0
        } else if offset > storage.count / 2 {
            storage.removeFirst(offset)
            offset = 0
        }
        return sent
    }
}

/// A child process on its own pseudo terminal. One thread per process sleeps in
/// `poll` until the terminal is readable, queued input can be written, or it is woken.
/// Only that thread touches the terminal; other threads queue requests for it, so
/// the lock they share is never held across a system call.
final class PTYProcess: @unchecked Sendable {
    struct Exit: Equatable {
        /// Exit status, or 128 + signal number.
        let code: UInt32
        let runtimeMs: UInt64
    }

    struct LaunchError: Error {
        let errno: Int32
    }

    /// Input waiting for a child that is not reading. Beyond this it is dropped.
    static let maxPendingInput = 16 << 20

    private let pid: pid_t
    private let master: Int32
    private let wakeRead: Int32
    private let wakeWrite: Int32
    private let started = DispatchTime.now()

    // Guarded by `lock`.
    private let lock = NSLock()
    private var incoming: [UInt8] = []
    /// Bytes in `incoming` plus those the reader has not written yet.
    private var queued = 0
    private var newSize: winsize?
    private var open = true
    private var stopping = false

    /// Set before `start` to time the benchmark's keys.
    var trace: StageTrace?

    init(path: String, arguments: [String], environment: [String: String],
         columns: UInt16, rows: UInt16) throws {
        var pipeFds: [Int32] = [0, 0]
        guard pipe(&pipeFds) == 0 else { throw LaunchError(errno: errno) }

        // Everything the child needs is allocated before the fork.
        let argv = ([path] + arguments).map { strdup($0) } + [nil]
        let envp = environment.map { strdup("\($0.key)=\($0.value)") } + [nil]
        let cPath = strdup(path)
        let home = environment["HOME"].map { strdup($0) } ?? nil
        defer {
            for pointer in argv + envp + [cPath, home] { free(pointer) }
        }
        let maxFd = Int32(min(sysconf(Int32(_SC_OPEN_MAX)), 4096))

        var size = winsize(ws_row: rows, ws_col: columns, ws_xpixel: 0, ws_ypixel: 0)
        var fd: Int32 = -1
        let child = argv.withUnsafeBufferPointer { argvBuffer in
            envp.withUnsafeBufferPointer { envpBuffer -> pid_t in
                let child = forkpty(&fd, nil, nil, &size)
                if child == 0 {
                    // Only async-signal-safe calls from here on.
                    signal(SIGPIPE, SIG_DFL)
                    signal(SIGINT, SIG_DFL)
                    signal(SIGQUIT, SIG_DFL)
                    signal(SIGTERM, SIG_DFL)
                    signal(SIGHUP, SIG_DFL)
                    signal(SIGCHLD, SIG_DFL)
                    var none = sigset_t()
                    sigemptyset(&none)
                    sigprocmask(SIG_SETMASK, &none, nil)
                    var other: Int32 = 3
                    while other < maxFd {
                        _ = close(other)
                        other += 1
                    }
                    if let home { _ = chdir(home) }
                    execve(cPath!, argvBuffer.baseAddress!, envpBuffer.baseAddress!)
                    _exit(127)
                }
                return child
            }
        }
        if child < 0 {
            let code = errno
            _ = close(pipeFds[0])
            _ = close(pipeFds[1])
            throw LaunchError(errno: code)
        }

        pid = child
        master = fd
        wakeRead = pipeFds[0]
        wakeWrite = pipeFds[1]
        for descriptor in [master, wakeRead, wakeWrite] {
            _ = fcntl(descriptor, F_SETFL, fcntl(descriptor, F_GETFL) | O_NONBLOCK)
            _ = fcntl(descriptor, F_SETFD, FD_CLOEXEC)
        }
    }

    // Closed only now, so a late wake can never hit a reused descriptor.
    deinit {
        _ = close(wakeRead)
        _ = close(wakeWrite)
    }

    /// Starts reading output into `feed`; a full feed pauses reading, which makes
    /// the child wait. `onExit` runs on the reader thread after the last output.
    /// Call exactly once.
    func start(feed: ByteFeed, onExit: @escaping @Sendable (Exit) -> Void) {
        let thread = Thread { [self] in run(feed: feed, onExit: onExit) }
        thread.name = "spike.pty"
        thread.qualityOfService = .userInitiated
        thread.start()
    }

    /// Queues input for the child. Never blocks and makes at most one system
    /// call, to wake the reader.
    func write(_ bytes: UnsafeBufferPointer<UInt8>) {
        lock.lock()
        let accepted = open && !bytes.isEmpty && queued + bytes.count <= Self.maxPendingInput
        // A non-empty `incoming` means a wake is already on its way.
        let needsWake = accepted && incoming.isEmpty
        if accepted {
            incoming.append(contentsOf: bytes)
            queued += bytes.count
        }
        lock.unlock()
        if needsWake { wake() }
    }

    func write(_ text: String) {
        var text = text
        text.withUTF8 { write($0) }
    }

    func resize(columns: UInt16, rows: UInt16, widthPx: UInt32 = 0, heightPx: UInt32 = 0) {
        let size = winsize(ws_row: rows, ws_col: columns,
                           ws_xpixel: UInt16(clamping: widthPx), ws_ypixel: UInt16(clamping: heightPx))
        lock.lock()
        newSize = size
        lock.unlock()
        wake()
    }

    /// Hangs up the child and stops the reader thread. Never blocks.
    func terminate() {
        lock.lock()
        stopping = true
        lock.unlock()
        wake()
    }

    private func wake() {
        var byte: UInt8 = 0
        #if canImport(Darwin)
        _ = Darwin.write(wakeWrite, &byte, 1)
        #else
        _ = Glibc.write(wakeWrite, &byte, 1)
        #endif
    }

    private func writeSome(_ bytes: UnsafeBufferPointer<UInt8>) -> Int {
        while true {
            #if canImport(Darwin)
            let n = Darwin.write(master, bytes.baseAddress, bytes.count)
            #else
            let n = Glibc.write(master, bytes.baseAddress!, bytes.count)
            #endif
            if n >= 0 || errno != EINTR {
                if n > 0 { trace?.mark(.ptyWrite) }
                return n
            }
        }
    }

    private func run(feed: ByteFeed, onExit: @escaping (Exit) -> Void) {
        var full = false
        var fds = [pollfd(fd: master, events: 0, revents: 0),
                   pollfd(fd: wakeRead, events: Int16(POLLIN), revents: 0)]
        var scratch: UInt64 = 0
        let onSpace: () -> Void = { [weak self] in self?.wake() }

        var outgoing = PendingInput()

        while true {
            lock.lock()
            let stop = stopping
            var batch: [UInt8] = []
            swap(&batch, &incoming)
            let size = newSize
            newSize = nil
            lock.unlock()
            // This thread alone reaps the child, so the pid is still ours.
            if stop {
                _ = kill(pid, SIGHUP)
                break
            }
            // Before the input, which may depend on the new size.
            if var size { _ = ioctl(master, setWindowSizeRequest, &size) }
            if !batch.isEmpty { outgoing.append(batch) }

            var events: Int16 = 0
            if !full { events |= Int16(POLLIN) }
            if !outgoing.isEmpty { events |= Int16(POLLOUT) }
            // A negative descriptor is ignored, so a hang-up cannot spin while full.
            fds[0].fd = events == 0 ? -1 : master
            fds[0].events = events

            if poll(&fds, 2, -1) < 0 {
                if errno == EINTR { continue }
                break
            }
            if fds[1].revents != 0 {
                while read(wakeRead, &scratch, 8) > 0 {}
                full = false
            }
            if fds[0].revents & Int16(POLLOUT) != 0 {
                let sent = outgoing.drain(writeSome)
                lock.lock()
                queued -= sent
                lock.unlock()
            }
            if !full, fds[0].revents & Int16(POLLIN | POLLHUP | POLLERR) != 0 {
                var ended = false
                let count = feed.fill(onSpace: onSpace) { buffer in
                    let n = read(master, buffer.baseAddress, buffer.count)
                    ended = n == 0 || (n < 0 && errno != EAGAIN && errno != EINTR)
                    if n > 0 { trace?.mark(.ptyRead) }
                    return n
                }
                if count == nil { full = true }
                if ended { break }
            }
        }

        lock.lock()
        open = false
        incoming = []
        lock.unlock()
        _ = close(master)

        var status: Int32 = 0
        while waitpid(pid, &status, 0) < 0 && errno == EINTR {}

        let signal = status & 0x7f
        let code = signal == 0 ? (status >> 8) & 0xff : 128 + signal
        let elapsed = DispatchTime.now().uptimeNanoseconds - started.uptimeNanoseconds
        onExit(Exit(code: UInt32(code), runtimeMs: elapsed / 1_000_000))
    }
}
