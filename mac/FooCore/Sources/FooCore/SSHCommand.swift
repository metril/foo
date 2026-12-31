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

    /// Printed on the master's standard output once it has authenticated and
    /// clients can use it.
    public static let masterReady = "FOO-MASTER"

    /// Foo's own shared connection to a host, which runs nothing. Keep it
    /// running while the host is in use; it is the only process that logs in and
    /// the only one that opens the forwards in `ssh_config`. Remove a socket
    /// left at `controlPath` first, or ssh will not listen.
    ///
    /// - Parameter interactive: false for automatic retries, which must never
    ///   prompt.
    public func master(host: String, interactive: Bool = true, forwarding: Forwarding) throws -> [String] {
        var options = try common(host: host, forwarding: forwarding)
        options += ["ControlPersist=no", "PermitLocalCommand=yes", "LocalCommand=echo \(Self.masterReady)"]
        // `ConnectTimeout` also counts the time the user takes to answer a jump
        // host's prompt. Someone who is asked can cancel instead.
        if !interactive { options += ["BatchMode=yes", Self.connectTimeout] }
        if forwarding.ports.verdict != .allow { options.append("ClearAllForwardings=yes") }
        return ["-N", "-M"] + options.flatMap { ["-o", $0] } + ["--", host]
    }

    /// Runs `remote` on the host over the master's connection.
    public func client(
        host: String, remote: [String] = [".local/bin/foo", "connect"], forwarding: Forwarding
    ) throws -> [String] {
        try Self.check(remote: remote)
        return try client(host: host, forwarding: forwarding) + remote
    }

    /// Installs the server over the master's connection. Write `installHeader`
    /// and then the binary to its standard input, and close it.
    public func install(host: String, forwarding: Forwarding) throws -> [String] {
        try client(host: host, forwarding: forwarding) + ["exec sh -c '\(Self.installScript)'"]
    }

    /// What precedes the binary. `target` is absolute, or relative to the home
    /// directory. Both are read as data, never as part of the script.
    public static func installHeader(sha256: String, target: String) throws -> Data {
        guard sha256.utf8.count == 64, sha256.allSatisfy({ "0123456789abcdef".contains($0) }),
            !target.isEmpty, !target.utf8.contains(where: { $0 == 0 || $0 == 10 })
        else { throw SSHCommandError.invalidRemoteCommand(target) }
        return Data("\(sha256)\n\(target)\n".utf8)
    }

    /// Constant, and free of quotes, backslashes, `!` and newlines, so that any
    /// login shell passes it to `sh` unchanged.
    static let installScript = [
        "set -eu",
        "IFS= read -r sum",
        "IFS= read -r target",
        "system=\"$(uname -s) $(uname -m)\"",
        "[ \"$system\" = \"Linux x86_64\" ] || { echo \"foo: the server needs Linux x86_64; this host is $system\" >&2; exit 1; }",
        "case $target in /*) ;; *) target=$HOME/$target ;; esac",
        "dir=$(dirname -- \"$target\")",
        "umask 077",
        "mkdir -p -- \"$dir\"",
        "tmp=$(mktemp \"$dir/.foo.XXXXXX\")",
        "cleanup() { rm -f -- \"$tmp\"; }",
        "trap cleanup EXIT",
        "trap \"exit 1\" HUP INT TERM PIPE",
        "chmod 700 \"$tmp\"",
        "cat >\"$tmp\"",
        "actual=$(sha256sum <\"$tmp\")",
        "[ \"${actual%% *}\" = \"$sum\" ] || { echo \"foo: checksum mismatch, nothing installed\" >&2; exit 1; }",
        "[ -d \"$target\" ] && { echo \"foo: the target is a directory\" >&2; exit 1; }",
        "mv -f -- \"$tmp\" \"$target\"",
        "trap - EXIT",
    ].joined(separator: "; ")

    private func client(host: String, forwarding: Forwarding) throws -> [String] {
        var options = try common(host: host, forwarding: forwarding)
        // Without the master, ssh would log in by itself; the failing proxy
        // stops it.
        options += [
            "ControlMaster=no", "BatchMode=yes", "ProxyCommand=false", "PermitLocalCommand=no",
            "ClearAllForwardings=yes",
            Self.connectTimeout,
        ]
        return ["-T"] + options.flatMap { ["-o", $0] } + ["--", host]
    }

    private static let connectTimeout = "ConnectTimeout=10"

    private func common(host: String, forwarding: Forwarding) throws -> [String] {
        var options = [
            "ControlPath=\(try controlPath(host: host))",
            "ServerAliveInterval=5",
            "ServerAliveCountMax=2",
            "RemoteCommand=none",
            // `ssh_config` could hide the messages that say why ssh failed.
            "LogLevel=INFO",
        ]
        if forwarding.agent.verdict != .allow {
            options.append("ForwardAgent=no")
        } else if forwarding.agent.source != .sshConfig {
            options.append("ForwardAgent=yes")
        }
        if forwarding.ports.verdict != .allow { options.append("ForwardX11=no") }
        return options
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
