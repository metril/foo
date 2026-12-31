import Foundation

public struct ConfigError: Error, Equatable, CustomStringConvertible, Sendable {
    public var line: Int
    public var message: String
    public var description: String { "config.toml:\(line): \(message)" }
}

public struct ConfigWarning: Equatable, Sendable {
    public var line: Int
    public var message: String
}

public enum Scrollback: Equatable, Sendable {
    case lines(Int)
    case unlimited
}

public enum HistoryMode: String, Sendable {
    case memory, disk
}

/// `~/.config/foo/config.toml`. It belongs to the user and is only ever read.
public struct Config: Equatable, Sendable {
    /// Values as written, globally or for one host.
    public struct Values: Equatable, Sendable {
        public var autoReconnect: Bool?
        public var scrollbackLines: Scrollback?
        public var history: HistoryMode?
        public var historyLines: UInt32?
        public var remotePath: String?
        public var permissions: [PermissionCategory: PermissionRule] = [:]
    }

    /// Values in effect for a host.
    public struct Settings: Equatable, Sendable {
        public var autoReconnect: Bool
        public var scrollbackLines: Scrollback
        public var history: HistoryMode
        /// Scrollback asked for on attach; zero is the server's default.
        public var historyLines: UInt32
        /// Where `foo` is on the host, relative to the home directory or absolute.
        public var remotePath: String
    }

    public var global = Values()
    public var hosts: [String: Values] = [:]
    public var warnings: [ConfigWarning] = []

    public init() {}

    /// The host tables whose name is `name` but for case.
    func values(named name: String) -> [Values] {
        hosts.keys.filter { $0.lowercased() == name }.sorted().map { hosts[$0]! }
    }

    public func settings(for host: HostID) -> Settings {
        var own = Values()
        for values in host.names.flatMap(values(named:)).reversed() {
            own.autoReconnect = values.autoReconnect ?? own.autoReconnect
            own.scrollbackLines = values.scrollbackLines ?? own.scrollbackLines
            own.history = values.history ?? own.history
            own.historyLines = values.historyLines ?? own.historyLines
            own.remotePath = values.remotePath ?? own.remotePath
        }
        return Settings(
            autoReconnect: own.autoReconnect ?? global.autoReconnect ?? false,
            scrollbackLines: own.scrollbackLines ?? global.scrollbackLines ?? .lines(100_000),
            history: own.history ?? global.history ?? .memory,
            historyLines: own.historyLines ?? global.historyLines ?? 0,
            remotePath: own.remotePath ?? global.remotePath ?? ".local/bin/foo")
    }

    /// The defaults when the file does not exist.
    public static func load(_ file: URL) throws -> Config {
        guard FileManager.default.fileExists(atPath: file.path) else { return Config() }
        return try parse(String(decoding: Data(contentsOf: file), as: UTF8.self))
    }

    public static func parse(_ text: String) throws -> Config {
        var config = Config()
        var reported: Set<[String]> = []
        for entry in try TOML.parse(text) {
            try config.apply(entry, reported: &reported)
        }
        return config
    }

    private mutating func apply(_ entry: TOML.Entry, reported: inout Set<[String]>) throws {
        var path = entry.path[...]
        var host: String?
        if path.first == "hosts" {
            path = path.dropFirst()
            if let name = path.popFirst() { host = name }
            if path.isEmpty { return try requireTable(entry) }
        }
        var values = host.map { hosts[$0] ?? Values() } ?? global
        defer {
            if let host { hosts[host] = values } else { global = values }
        }
        let key = path.first!

        func unknown(_ length: Int, _ what: String) {
            let prefix = Array(entry.path.prefix(length))
            if reported.insert(prefix).inserted {
                warnings.append(ConfigWarning(line: entry.line, message: "unknown \(what) \"\(prefix.joined(separator: "."))\""))
            }
        }
        func fail(_ expected: String) -> ConfigError {
            ConfigError(line: entry.line, message: "\(entry.path.joined(separator: ".")) must be \(expected)")
        }
        func count() throws -> Int {
            guard case .integer(let value) = entry.value, value >= 0 else { throw fail("a number, 0 or more") }
            return value
        }

        if key == "permissions" {
            if path.count == 1 { return try requireTable(entry) }
            guard path.count == 2, let category = PermissionCategory(rawValue: path.last!) else {
                return unknown(entry.path.count - path.count + 2, "permission")
            }
            guard case .string(let text) = entry.value, let rule = PermissionRule(rawValue: text) else {
                throw fail("\"allow\", \"deny\" or \"ask\"")
            }
            values.permissions[category] = rule
            return
        }
        guard path.count == 1 else { return unknown(entry.path.count - path.count + 1, "table") }
        switch key {
        case "auto_reconnect":
            guard case .boolean(let value) = entry.value else { throw fail("true or false") }
            values.autoReconnect = value
        case "scrollback_lines":
            if entry.value == .string("unlimited") {
                values.scrollbackLines = .unlimited
            } else {
                values.scrollbackLines = .lines(try count())
            }
        case "history":
            guard case .string(let text) = entry.value, let mode = HistoryMode(rawValue: text) else {
                throw fail("\"memory\" or \"disk\"")
            }
            values.history = mode
        case "history_lines":
            guard let value = UInt32(exactly: try count()) else { throw fail("smaller") }
            values.historyLines = value
        case "remote_path":
            guard case .string(let text) = entry.value, SSHCommand.isShellSafe(text), !text.hasPrefix("-") else {
                throw fail("a path without spaces or shell characters")
            }
            values.remotePath = text
        default:
            unknown(entry.path.count, entry.value == .table ? "table" : "key")
        }
    }

    private func requireTable(_ entry: TOML.Entry) throws {
        if entry.value != .table {
            throw ConfigError(line: entry.line, message: "\(entry.path.joined(separator: ".")) must be a table")
        }
    }
}
