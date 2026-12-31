import Foundation
import XCTest

@testable import FooCore

/// Runs the install command as the remote login shell would.
final class InstallTests: XCTestCase {
    /// Larger than a pipe's buffer, so it arrives in pieces.
    let binary = Data((0..<200_000).map { UInt8(truncatingIfNeeded: $0 &* 31) })

    func run(_ program: String, _ arguments: [String], input: Data, home: URL, path: String? = nil) throws -> (Int32, String) {
        // A file, not a pipe: a script that stops early must not kill the test.
        let inputFile = try scratchDirectory().appendingPathComponent("input")
        try input.write(to: inputFile)
        let process = Process()
        process.executableURL = URL(fileURLWithPath: program)
        process.arguments = arguments
        process.environment = ["HOME": home.path, "PATH": (path.map { $0 + ":" } ?? "") + "/usr/bin:/bin:/usr/sbin:/sbin"]
        process.currentDirectoryURL = home
        let output = Pipe()
        process.standardInput = try FileHandle(forReadingFrom: inputFile)
        process.standardOutput = output
        process.standardError = output
        try process.run()
        let text = output.fileHandleForReading.readDataToEndOfFile()
        process.waitUntilExit()
        return (process.terminationStatus, String(decoding: text, as: UTF8.self))
    }

    func sha256(_ data: Data, home: URL) throws -> String {
        String(try run("/usr/bin/env", ["sha256sum"], input: data, home: home).1.prefix(64))
    }

    func install(_ sent: Data, sha256: String, target: String, home: URL, path: String? = nil) throws -> (Int32, String) {
        let command = try SSHCommand(controlDirectory: "/tmp/foo")
        let forwarding = Forwarding(agent: .init(.deny, .noPrompts), ports: .init(.deny, .noPrompts))
        let remote = try XCTUnwrap(try command.install(host: "h", forwarding: forwarding).last)
        let header = try SSHCommand.installHeader(sha256: sha256, target: target)
        return try run("/bin/sh", ["-c", remote], input: header + sent, home: home, path: path)
    }

    func files(in directory: URL) throws -> [String] {
        try FileManager.default.contentsOfDirectory(atPath: directory.path).sorted()
    }

    func testInstallsWithMode0700AndReplaces() throws {
        let home = try scratchDirectory()
        let target = home.appendingPathComponent(".local/bin/foo")
        for contents in [binary, Data("#!/bin/sh\n".utf8)] {
            let (status, output) = try install(
                contents, sha256: sha256(contents, home: home), target: ".local/bin/foo", home: home)
            XCTAssertEqual(status, 0, output)
            XCTAssertEqual(try? Data(contentsOf: target), contents)
            let mode = try? FileManager.default.attributesOfItem(atPath: target.path)[.posixPermissions] as? Int
            XCTAssertEqual(mode, 0o700)
            XCTAssertEqual(try? files(in: target.deletingLastPathComponent()), ["foo"])
        }
    }

    func testTruncatedUploadAndWrongHashLeaveTheOldBinary() throws {
        let home = try scratchDirectory()
        let target = home.appendingPathComponent("foo")
        try Data("old".utf8).write(to: target)
        let good = try sha256(binary, home: home)
        for (sent, sum) in [
            (Data(binary.prefix(1000)), good), (Data(), good), (binary, String(repeating: "0", count: 64)),
        ] {
            let (status, output) = try install(sent, sha256: sum, target: target.path, home: home)
            XCTAssertNotEqual(status, 0)
            XCTAssertTrue(output.contains("checksum mismatch"), output)
            XCTAssertEqual(try Data(contentsOf: target), Data("old".utf8))
            XCTAssertEqual(try files(in: home), ["foo"])
        }
    }

    func testTheTargetIsNeverShellText() throws {
        let home = try scratchDirectory()
        let name = "a b';$(touch pwned)`touch pwned`"
        let (status, output) = try install(binary, sha256: sha256(binary, home: home), target: name, home: home)
        XCTAssertEqual(status, 0, output)
        XCTAssertEqual(try files(in: home), [name])
    }

    func testADirectoryInTheWayFails() throws {
        let home = try scratchDirectory()
        try FileManager.default.createDirectory(
            at: home.appendingPathComponent("foo"), withIntermediateDirectories: false)
        let (status, _) = try install(binary, sha256: sha256(binary, home: home), target: "foo", home: home)
        XCTAssertNotEqual(status, 0)
        XCTAssertEqual(try files(in: home), ["foo"])
        XCTAssertEqual(try files(in: home.appendingPathComponent("foo")), [])
    }

    func testAnotherSystemIsNamedAndNothingIsWritten() throws {
        for (system, machine) in [("Darwin", "arm64"), ("Linux", "aarch64"), ("FreeBSD", "x86_64")] {
            let home = try scratchDirectory()
            let tools = try scratchDirectory()
            let uname = tools.appendingPathComponent("uname")
            try Data("#!/bin/sh\ncase $1 in -s) echo \(system) ;; -m) echo \(machine) ;; esac\n".utf8).write(to: uname)
            try FileManager.default.setAttributes([.posixPermissions: 0o755], ofItemAtPath: uname.path)
            let (status, output) = try install(
                binary, sha256: sha256(binary, home: home), target: ".local/bin/foo", home: home, path: tools.path)
            XCTAssertNotEqual(status, 0)
            XCTAssertTrue(output.contains("\(system) \(machine)"), output)
            XCTAssertEqual(try files(in: home), [])
        }
    }

    /// The script has to survive the quoting of any login shell.
    func testScriptNeedsNoEscaping() {
        XCTAssertFalse(SSHCommand.installScript.contains { "'\\!\n".contains($0) })
    }

    func testHeaderRejectsBadValues() {
        let sum = String(repeating: "a", count: 64)
        XCTAssertThrowsError(try SSHCommand.installHeader(sha256: "abc", target: "foo"))
        XCTAssertThrowsError(try SSHCommand.installHeader(sha256: sum, target: "a\nb"))
        XCTAssertThrowsError(try SSHCommand.installHeader(sha256: sum, target: ""))
    }
}
