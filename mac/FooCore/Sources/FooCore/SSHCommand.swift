import Foundation

public enum SSHCommandError: Error, Equatable {
    case invalidHost(String)
    case invalidRemoteCommand(String)
    case invalidForward(String)
    case invalidControlDirectory(String)
}

/// Argument lists for `/usr/bin/ssh`, without the program name. Nothing here is
/// ever interpreted by a local shell.
public struct SSHCommand: Sendable {
    public enum ForwardKind: String, Sendable {
        case local = "-L"
        case remote = "-R"
        case dynamic = "-D"
    }

    public enum Control: Sendable {
        case check
        case exit
        case forward(ForwardKind, String)
        case cancel(ForwardKind, String)
    }

    /// `sun_path` on macOS, less the NUL and the ".XXXXXXXXXXXXXXXX" that ssh
    /// appends while creating the socket.
    static let maxControlPath = 104 - 1 - 17

    private let controlDirectory: String

    /// `controlDirectory` must be private to the user and short.
    public init(controlDirectory: String) throws {
        let forbidden: Set<Character> = ["%", "$", "\"", "'", "\\", "#", "="]
        guard controlDirectory.hasPrefix("/"),
            !controlDirectory.contains(where: { $0.isWhitespace || forbidden.contains($0) }),
            controlDirectory.utf8.count + 1 + 16 <= Self.maxControlPath
        else { throw SSHCommandError.invalidControlDirectory(controlDirectory) }
        self.controlDirectory = controlDirectory
    }

    public func controlPath(host: String) throws -> String {
        try check(host: host)
        // FNV-1a: stable between launches, which `Hasher` is not.
        let hash = host.utf8.reduce(0xcbf2_9ce4_8422_2325 as UInt64) { ($0 ^ UInt64($1)) &* 0x100_0000_01b3 }
        let name = String(hash, radix: 16)
        return controlDirectory + "/" + String(repeating: "0", count: 16 - name.count) + name
    }

    /// Prints the effective configuration, for `SSHConfig`.
    public func resolve(host: String) throws -> [String] {
        try check(host: host)
        return ["-G", "--", host]
    }

    /// A session on Foo's own shared connection, running `remote` on the host.
    ///
    /// - Parameters:
    ///   - interactive: false for automatic retries, which must never prompt.
    ///   - reusesMaster: another session holds the connection, so forwards from
    ///     `ssh_config` are already open.
    ///   - agent: the decision for `agent_forwarding`.
    ///   - ports: the decision for `port_forwarding`, which also covers X11.
    public func session(
        host: String, remote: [String] = [".local/bin/foo", "connect"], interactive: Bool = true,
        reusesMaster: Bool = false, agent: PolicyDecision, ports: PolicyDecision
    ) throws -> [String] {
        try Self.check(remote: remote)
        var options = [
            "ControlMaster=auto",
            "ControlPath=\(try controlPath(host: host))",
            "ControlPersist=no",
            "ServerAliveInterval=5",
            "ServerAliveCountMax=3",
            "ConnectTimeout=10",
            "RemoteCommand=none",
        ]
        if !interactive { options.append("BatchMode=yes") }
        if agent.verdict != .allow {
            options.append("ForwardAgent=no")
        } else if agent.source != .sshConfig {
            options.append("ForwardAgent=yes")
        }
        if ports.verdict != .allow { options.append("ForwardX11=no") }
        if ports.verdict != .allow || reusesMaster { options.append("ClearAllForwardings=yes") }
        return ["-T"] + options.flatMap { ["-o", $0] } + ["--", host] + remote
    }

    /// Talks to Foo's running connection without reading `ssh_config`.
    public func control(host: String, _ command: Control) throws -> [String] {
        var arguments = ["-F", "none", "-S", try controlPath(host: host), "-O"]
        switch command {
        case .check: arguments.append("check")
        case .exit: arguments.append("exit")
        case .forward(let kind, let spec): arguments += ["forward", kind.rawValue, try Self.check(forward: spec)]
        case .cancel(let kind, let spec): arguments += ["cancel", kind.rawValue, try Self.check(forward: spec)]
        }
        return arguments + ["--", host]
    }

    private func check(host: String) throws {
        let bad = host.unicodeScalars.contains { $0.properties.isWhitespace || $0.properties.generalCategory == .control }
        guard !host.isEmpty, !host.hasPrefix("-"), !bad else { throw SSHCommandError.invalidHost(host) }
    }

    private static func check(forward: String) throws -> String {
        guard !forward.isEmpty, !forward.hasPrefix("-"),
            !forward.unicodeScalars.contains(where: { $0.properties.generalCategory == .control })
        else { throw SSHCommandError.invalidForward(forward) }
        return forward
    }

    /// The remote side runs these through the login shell, so only characters no
    /// shell gives a meaning to are let through.
    static func isShellSafe(_ word: String) -> Bool {
        !word.isEmpty && word.utf8.allSatisfy { byte in
            switch byte {
            case UInt8(ascii: "a")...UInt8(ascii: "z"), UInt8(ascii: "A")...UInt8(ascii: "Z"),
                UInt8(ascii: "0")...UInt8(ascii: "9"):
                true
            default: "_./+-,:@".utf8.contains(byte)
            }
        }
    }

    private static func check(remote: [String]) throws {
        guard let program = remote.first, !program.hasPrefix("-"), remote.allSatisfy(isShellSafe) else {
            throw SSHCommandError.invalidRemoteCommand(remote.joined(separator: " "))
        }
    }
}
