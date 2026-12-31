import Foundation
#if canImport(Glibc)
import Glibc
#elseif canImport(Darwin)
import Darwin
#endif

/// The private channel between `foo-askpass`, which `ssh` runs, and the app.
/// Compiled into both. A request is `token\ntype\nprompt\0`; the reply is `+`
/// and the answer, or `-`, and then the end of the stream. Answers cross only
/// this socket and the pipe to `ssh`: never arguments, the environment or disk.
enum AskPassProtocol {
    static let socketVariable = "FOO_ASKPASS_SOCKET"
    /// Identifies which `ssh` is asking. Not a secret of the user's.
    static let tokenVariable = "FOO_ASKPASS_TOKEN"
    static let maxRequest = 16 << 10

    static func address(_ path: String) -> sockaddr_un? {
        var address = sockaddr_un()
        address.sun_family = sa_family_t(AF_UNIX)
        let bytes = Array(path.utf8)
        let size = MemoryLayout.size(ofValue: address.sun_path)
        guard bytes.count < size else { return nil }
        withUnsafeMutableBytes(of: &address.sun_path) { $0.copyBytes(from: bytes) }
        return address
    }

    static func unixSocket() -> Int32 {
        #if canImport(Darwin)
        let fd = socket(AF_UNIX, SOCK_STREAM, 0)
        var on: Int32 = 1
        _ = setsockopt(fd, SOL_SOCKET, SO_NOSIGPIPE, &on, socklen_t(MemoryLayout<Int32>.size))
        #else
        let fd = socket(AF_UNIX, Int32(SOCK_STREAM.rawValue), 0)
        #endif
        if fd >= 0 { _ = fcntl(fd, F_SETFD, FD_CLOEXEC) }
        return fd
    }

    static func withAddress<T>(_ address: sockaddr_un, _ body: (UnsafePointer<sockaddr>, socklen_t) -> T) -> T {
        var address = address
        return withUnsafePointer(to: &address) {
            $0.withMemoryRebound(to: sockaddr.self, capacity: 1) {
                body($0, socklen_t(MemoryLayout<sockaddr_un>.size))
            }
        }
    }

    static func writeAll(_ fd: Int32, _ bytes: [UInt8]) -> Bool {
        var offset = 0
        while offset < bytes.count {
            let sent = bytes.withUnsafeBytes {
                write(fd, $0.baseAddress! + offset, bytes.count - offset)
            }
            if sent < 0 && errno == EINTR { continue }
            if sent <= 0 { return false }
            offset += sent
        }
        return true
    }

    /// The helper's side. Blocks until the app answers; nil when it refuses.
    static func ask(socketPath: String, token: String, type: String, prompt: String) -> String? {
        guard let address = address(socketPath) else { return nil }
        let fd = unixSocket()
        guard fd >= 0 else { return nil }
        defer { _ = close(fd) }
        guard withAddress(address, { connect(fd, $0, $1) }) == 0,
              writeAll(fd, Array("\(token)\n\(type)\n".utf8) + Array(prompt.utf8.prefix(maxRequest - 256)) + [0])
        else { return nil }
        var reply: [UInt8] = []
        var chunk = [UInt8](repeating: 0, count: 4096)
        while reply.count < maxRequest {
            let count = read(fd, &chunk, chunk.count)
            if count < 0 && errno == EINTR { continue }
            if count <= 0 { break }
            reply += chunk[..<count]
        }
        guard reply.first == UInt8(ascii: "+") else { return nil }
        return String(decoding: reply.dropFirst(), as: UTF8.self)
    }

    /// `foo-askpass`: `ssh` passes the prompt as the only argument.
    static func runHelper() -> Never {
        let environment = ProcessInfo.processInfo.environment
        guard CommandLine.arguments.count == 2, let path = environment[socketVariable],
              let token = environment[tokenVariable],
              let answer = ask(socketPath: path, token: token, type: environment["SSH_ASKPASS_PROMPT"] ?? "",
                               prompt: CommandLine.arguments[1])
        else { exit(1) }
        _ = writeAll(1, Array(answer.utf8) + [UInt8(ascii: "\n")])
        exit(0)
    }
}
