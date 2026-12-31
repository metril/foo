import FooCore
import Foundation
#if canImport(Glibc)
import Glibc
#elseif canImport(Darwin)
import Darwin
#endif

/// Most recent first, without duplicates.
struct RecentHosts: Equatable {
    static let limit = 10
    private(set) var hosts: [String]

    init(_ hosts: [String] = []) { self.hosts = Array(hosts.prefix(Self.limit)) }

    mutating func add(_ host: String) {
        hosts.removeAll { $0 == host }
        hosts.insert(host, at: 0)
        hosts = Array(hosts.prefix(Self.limit))
    }
}

/// Text from a host or from `ssh`, made safe to show: no control or formatting
/// characters but newlines, and bounded.
func displayText(_ text: String, limit: Int = 4000, newlines: Bool = true) -> String {
    var result = String.UnicodeScalarView()
    for scalar in text.unicodeScalars.suffix(limit) {
        if scalar == "\n" {
            result.append(newlines ? scalar : " ")
        } else if scalar.properties.generalCategory != .control && scalar.properties.generalCategory != .format {
            result.append(scalar)
        }
    }
    return String(result)
}

/// What `ssh` said about a host key that is not the known one, or nil. With
/// `StrictHostKeyChecking no` it says so and carries on.
func hostKeyWarning(in errors: String) -> String? {
    let lines = errors.split(separator: "\n", omittingEmptySubsequences: false)
    guard let found = lines.firstIndex(where: { line in
        line.contains("REMOTE HOST IDENTIFICATION HAS CHANGED") || line.contains("POSSIBLE DNS SPOOFING DETECTED")
    }) else { return nil }
    // With the row of `@` above it.
    let start = found > 0 && lines[found - 1].hasPrefix("@") ? found - 1 : found
    return displayText(lines[start...].joined(separator: "\n"), limit: 4000)
        .trimmingCharacters(in: .whitespacesAndNewlines)
}

/// How to ask the user what `ssh` is asking.
enum PromptKind: Equatable {
    /// A password, passphrase or code, typed hidden.
    case secret(title: String)
    /// An unknown host key: connect or not.
    case hostKey
    case confirm
    /// Nothing to type, such as "touch your security key".
    case notice

    init(type: String, prompt: String) {
        let text = prompt.lowercased()
        if type == "none" {
            self = .notice
        } else if type == "confirm" {
            self = .confirm
        } else if text.contains("continue connecting") {
            self = .hostKey
        } else if text.contains("passphrase") {
            self = .secret(title: "Passphrase")
        } else if text.contains("verification code") || text.contains("one-time") || text.contains("otp")
                    || text.contains("duo") {
            self = .secret(title: "Verification code")
        } else if text.contains("password") {
            self = .secret(title: "Password")
        } else {
            self = .secret(title: "Authentication")
        }
    }
}

extension Connection.DisconnectReason {
    /// One line for the status bar and the dimmed pane. SSH's own words follow.
    var summary: String {
        switch self {
        case .notConnected: "Not connected"
        case .userRequested: "Disconnected"
        case .authenticationRequired(let stderr):
            stderr.contains("REMOTE HOST IDENTIFICATION HAS CHANGED") ? "The host key changed" : "Authentication needed"
        case .noServer: "No Foo server is running on the host"
        case .notInstalled: "Foo is not installed on the host"
        case .versionMismatch(let client, let server):
            "Version mismatch: this app speaks protocol \(client), the server is \(displayText(server, limit: 40, newlines: false))"
        case .protocolError(let detail): "Protocol error: \(displayText(detail, limit: 200, newlines: false))"
        case .helloTimeout: "The server did not answer"
        case .connectTimeout: "Connecting timed out"
        case .transport: "Connection lost"
        }
    }

    var details: String {
        switch self {
        case .authenticationRequired(let stderr), .noServer(let stderr), .notInstalled(let stderr),
             .transport(_, let stderr):
            displayText(stderr).trimmingCharacters(in: .whitespacesAndNewlines)
        default: ""
        }
    }

    /// Whether the shared connection is still good, for installing over it.
    var keepsMaster: Bool {
        switch self {
        case .noServer, .notInstalled, .versionMismatch: true
        default: false
        }
    }
}

/// A directory for control sockets: private, short and without spaces, so not
/// under Application Support.
enum ControlDirectory {
    static func temporaryBase() -> String {
        #if canImport(Darwin)
        var buffer = [CChar](repeating: 0, count: 1024)
        if confstr(_CS_DARWIN_USER_TEMP_DIR, &buffer, buffer.count) > 0 { return String(cString: buffer) }
        #endif
        return "/tmp"
    }

    /// Held while the app runs, so that another copy leaves its sockets alone.
    final class Lock {
        private let descriptor: Int32
        fileprivate init(_ descriptor: Int32) { self.descriptor = descriptor }
        deinit { close(descriptor) }
    }

    /// Nil when another copy holds it. The kernel drops it when this one dies,
    /// and no child inherits it.
    static func lock(_ directory: String) -> Lock? {
        let descriptor = open(directory + "/lock", O_CREAT | O_RDWR | O_CLOEXEC, 0o600)
        guard descriptor >= 0 else { return nil }
        guard flock(descriptor, LOCK_EX | LOCK_NB) == 0 else {
            close(descriptor)
            return nil
        }
        return Lock(descriptor)
    }

    /// Creates `base`/`name` for this user only, or returns nil if what is
    /// there is not ours.
    static func prepare(base: String = temporaryBase(), name: String = "foo-\(getuid())") -> String? {
        var base = base
        while base.count > 1 && base.hasSuffix("/") { base.removeLast() }
        let path = base + "/" + name
        if mkdir(path, 0o700) != 0 && errno != EEXIST { return nil }
        var info = stat()
        guard lstat(path, &info) == 0, info.st_mode & S_IFMT == S_IFDIR, info.st_uid == getuid(),
              info.st_mode & 0o077 == 0 || chmod(path, 0o700) == 0
        else { return nil }
        return path
    }
}

/// What the app offers when the host has no usable server.
struct ServerOffer: Equatable {
    static let defaultPath = ".local/bin/foo"
    let host: String
    /// `remote_path`, relative to the home directory or absolute.
    let path: String

    var displayPath: String { path.hasPrefix("/") ? path : "~/" + path }

    /// Also writes the terminfo entry, which `foo server install` only does for
    /// its own default location.
    var installsTerminfo: Bool { path == Self.defaultPath }

    var installText: String {
        var text = "Foo will copy its server program to \(displayPath) on \(host), over this connection, "
            + "and check it by SHA-256."
        if installsTerminfo { text += " It also adds its terminal description to ~/.terminfo." }
        return text + " Nothing else is changed, root is not needed, and nothing is started yet."
    }

    var startText: String {
        "Foo will run \(displayPath) server start on \(host). The server keeps your sessions running after you disconnect."
    }
}
