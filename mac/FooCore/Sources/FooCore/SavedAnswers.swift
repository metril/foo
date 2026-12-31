import Foundation

/// "Always" and "never" answers, in a file the app manages. "Once" is not saved.
public struct SavedAnswers: Equatable, Codable, Sendable {
    private var version = 1
    /// Host, then category name. Unknown names are kept.
    private var hosts: [String: [String: String]] = [:]

    public init() {}

    public func answer(for category: PermissionCategory, host: String) -> PermissionRule? {
        hosts[host]?[category.rawValue].flatMap(PermissionRule.init(rawValue:))
    }

    public mutating func set(_ answer: PermissionRule?, for category: PermissionCategory, host: String) {
        hosts[host, default: [:]][category.rawValue] = answer?.rawValue
        if hosts[host]?.isEmpty == true { hosts[host] = nil }
    }

    /// Empty when the file does not exist; throws when it cannot be read.
    public static func load(_ file: URL) throws -> SavedAnswers {
        guard FileManager.default.fileExists(atPath: file.path) else { return SavedAnswers() }
        return try JSONDecoder().decode(SavedAnswers.self, from: Data(contentsOf: file))
    }

    /// Replaces the file atomically, readable by the user only.
    public func save(_ file: URL) throws {
        let files = FileManager.default
        let directory = file.deletingLastPathComponent()
        try files.createDirectory(
            at: directory, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
        let encoder = JSONEncoder()
        encoder.outputFormatting = [.prettyPrinted, .sortedKeys]
        let temporary = directory.appendingPathComponent(".\(file.lastPathComponent).\(UUID().uuidString)")
        guard files.createFile(
            atPath: temporary.path, contents: try encoder.encode(self), attributes: [.posixPermissions: 0o600])
        else { throw CocoaError(.fileWriteUnknown) }
        guard rename(temporary.path, file.path) == 0 else {
            try? files.removeItem(at: temporary)
            throw CocoaError(.fileWriteUnknown)
        }
    }
}
