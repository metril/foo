import Foundation
#if canImport(Glibc)
import Glibc
#elseif canImport(Darwin)
import Darwin
#endif

/// One question from `ssh`. Answer or cancel it from any thread.
struct AskPassRequest: Sendable {
    let id: Int
    /// "" for text, "confirm" for yes or no, "none" for a notice.
    let type: String
    let prompt: String
    let reply: @Sendable (String?) -> Void
}

/// The app's side of the channel. Lives on the queue given to it, so a token is
/// bound to its process id before any request from that process is looked at.
/// A request is accepted only from this user, from a descendant of the `ssh`
/// that was given the token.
final class AskPassServer: @unchecked Sendable {
    private struct Grant {
        var pid: Int32 = 0
        let ask: (AskPassRequest) -> Void
        let gone: (Int) -> Void
    }

    private final class Client {
        let fd: Int32
        let source: DispatchSourceRead
        var buffer: [UInt8] = []
        var token: String?

        init(fd: Int32, source: DispatchSourceRead) {
            self.fd = fd
            self.source = source
        }
    }

    let path: String
    private let queue: DispatchQueue
    private var listener: DispatchSourceRead?
    private var grants: [String: Grant] = [:]
    private var clients: [Int: Client] = [:]
    private var lastID = 0

    init?(directory: String, queue: DispatchQueue) {
        self.queue = queue
        path = directory + "/ask-" + String(UInt32.random(in: .min ... .max), radix: 16)
        guard let address = AskPassProtocol.address(path) else { return nil }
        let fd = AskPassProtocol.unixSocket()
        guard fd >= 0 else { return nil }
        _ = unlink(path)
        guard AskPassProtocol.withAddress(address, { bind(fd, $0, $1) }) == 0, chmod(path, 0o600) == 0,
              listen(fd, 8) == 0
        else {
            _ = close(fd)
            return nil
        }
        _ = fcntl(fd, F_SETFL, O_NONBLOCK)
        let source = DispatchSource.makeReadSource(fileDescriptor: fd, queue: queue)
        source.setEventHandler { [weak self] in self?.accept(fd) }
        source.setCancelHandler { _ = close(fd) }
        source.resume()
        listener = source
    }

    deinit {
        listener?.cancel()
        _ = unlink(path)
    }

    /// A new token. Call `allow` as soon as the process has started.
    func grant(ask: @escaping (AskPassRequest) -> Void, gone: @escaping (Int) -> Void) -> String {
        var generator = SystemRandomNumberGenerator()
        let token = (0..<4).map { _ in String(generator.next() as UInt64, radix: 16) }.joined()
        grants[token] = Grant(ask: ask, gone: gone)
        return token
    }

    func allow(_ token: String, pid: Int32) {
        grants[token]?.pid = pid
    }

    /// Ends the token and every question still open under it.
    func revoke(_ token: String) {
        let grant = grants.removeValue(forKey: token)
        for (id, client) in clients where client.token == token {
            drop(id)
            grant?.gone(id)
        }
    }

    private func accept(_ listening: Int32) {
        #if canImport(Darwin)
        let fd = Darwin.accept(listening, nil, nil)
        #else
        let fd = Glibc.accept(listening, nil, nil)
        #endif
        guard fd >= 0 else { return }
        _ = fcntl(fd, F_SETFD, FD_CLOEXEC)
        _ = fcntl(fd, F_SETFL, O_NONBLOCK)
        guard clients.count < 8, Self.peer(fd)?.uid == getuid() else {
            _ = close(fd)
            return
        }
        lastID += 1
        let id = lastID
        let source = DispatchSource.makeReadSource(fileDescriptor: fd, queue: queue)
        source.setEventHandler { [weak self] in self?.receive(id) }
        source.setCancelHandler { _ = close(fd) }
        clients[id] = Client(fd: fd, source: source)
        source.resume()
    }

    private func drop(_ id: Int) {
        clients.removeValue(forKey: id)?.source.cancel()
    }

    private func receive(_ id: Int) {
        guard let client = clients[id] else { return }
        var chunk = [UInt8](repeating: 0, count: 4096)
        let count = read(client.fd, &chunk, chunk.count)
        if count < 0 && (errno == EAGAIN || errno == EINTR) { return }
        if count <= 0 {
            // The helper went away, so the question is moot.
            let token = client.token
            drop(id)
            if let token { grants[token]?.gone(id) }
            return
        }
        // Only one request per connection.
        guard client.token == nil else { return }
        client.buffer += chunk[..<count]
        guard client.buffer.count <= AskPassProtocol.maxRequest else { return drop(id) }
        guard client.buffer.last == 0 else { return }
        let parts = client.buffer.dropLast().split(separator: UInt8(ascii: "\n"), maxSplits: 2,
                                                   omittingEmptySubsequences: false)
        guard parts.count == 3 else { return drop(id) }
        let token = String(decoding: parts[0], as: UTF8.self)
        guard let grant = grants[token], grant.pid > 0, let peer = Self.peer(client.fd),
              Self.descends(peer.pid, from: grant.pid)
        else { return drop(id) }
        client.token = token
        client.buffer = []
        grant.ask(AskPassRequest(
            id: id, type: String(decoding: parts[1], as: UTF8.self),
            prompt: String(decoding: parts[2], as: UTF8.self),
            reply: { [weak self, queue] answer in queue.async { self?.answer(id, answer) } }))
    }

    private func answer(_ id: Int, _ answer: String?) {
        guard let client = clients[id] else { return }
        let bytes = answer.map { [UInt8(ascii: "+")] + Array($0.utf8) } ?? [UInt8(ascii: "-")]
        _ = AskPassProtocol.writeAll(client.fd, bytes)
        drop(id)
    }

    static func peer(_ fd: Int32) -> (uid: uid_t, pid: Int32)? {
        #if canImport(Darwin)
        var uid = uid_t(), gid = gid_t()
        var pid: pid_t = 0
        var size = socklen_t(MemoryLayout<pid_t>.size)
        guard getpeereid(fd, &uid, &gid) == 0, getsockopt(fd, SOL_LOCAL, LOCAL_PEERPID, &pid, &size) == 0
        else { return nil }
        return (uid, pid)
        #else
        // struct ucred: pid, uid, gid.
        var credentials: [Int32] = [0, 0, 0]
        var size = socklen_t(MemoryLayout<Int32>.size * 3)
        guard getsockopt(fd, SOL_SOCKET, SO_PEERCRED, &credentials, &size) == 0 else { return nil }
        return (uid_t(credentials[1]), credentials[0])
        #endif
    }

    static func parent(of pid: Int32) -> Int32? {
        #if canImport(Darwin)
        var info = kinfo_proc()
        var size = MemoryLayout<kinfo_proc>.stride
        var name: [Int32] = [CTL_KERN, KERN_PROC, KERN_PROC_PID, pid]
        guard sysctl(&name, 4, &info, &size, nil, 0) == 0, size > 0 else { return nil }
        return info.kp_eproc.e_ppid
        #else
        guard let stat = try? String(contentsOfFile: "/proc/\(pid)/stat", encoding: .utf8),
              let end = stat.lastIndex(of: ")") else { return nil }
        let fields = stat[stat.index(after: end)...].split(separator: " ")
        return fields.count > 1 ? Int32(fields[1]) : nil
        #endif
    }

    /// `ssh` runs the helper itself, or through the `ssh` of a jump host.
    static func descends(_ pid: Int32, from ancestor: Int32) -> Bool {
        var current = pid
        for _ in 0..<8 {
            if current == ancestor { return true }
            guard let next = parent(of: current), next > 1 else { return false }
            current = next
        }
        return false
    }
}
