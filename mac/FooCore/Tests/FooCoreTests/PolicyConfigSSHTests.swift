import Foundation
import XCTest

@testable import FooCore

final class SSHConfigTests: XCTestCase {
    func testParsesForwardingRules() {
        let ssh = SSHConfig(output: """
            host t
            hostname box.example
            user u
            port 2222
            forwardagent yes
            forwardx11 no
            compression yes
            localforward 8080 [localhost]:80
            localforward 9090 [localhost]:90
            remoteforward [127.0.0.1]:9000 [localhost]:22
            dynamicforward 1080
            """)
        XCTAssertEqual(ssh.hostName, "box.example")
        XCTAssertEqual(ssh.user, "u")
        XCTAssertEqual(ssh.port, 2222)
        XCTAssertTrue(ssh.forwardAgent)
        XCTAssertFalse(ssh.forwardX11)
        XCTAssertTrue(ssh.compression)
        XCTAssertEqual(ssh.localForwards, ["8080 [localhost]:80", "9090 [localhost]:90"])
        XCTAssertEqual(ssh.remoteForwards, ["[127.0.0.1]:9000 [localhost]:22"])
        XCTAssertEqual(ssh.dynamicForwards, ["1080"])
        XCTAssertTrue(ssh.forwardsPorts)
    }

    func testAgentSocketAndDefaults() {
        XCTAssertTrue(SSHConfig(output: "forwardagent $SSH_AUTH_SOCK\n").forwardAgent)
        let none = SSHConfig(output: "forwardagent no\nforwardx11 no\n")
        XCTAssertFalse(none.forwardAgent)
        XCTAssertFalse(none.forwardsPorts)
    }
}

final class PolicyEngineTests: XCTestCase {
    func engine(_ toml: String, saved: SavedAnswers = SavedAnswers(), canPrompt: Bool = false) throws -> PolicyEngine {
        PolicyEngine(config: try Config.parse(toml), saved: saved, canPrompt: canPrompt)
    }

    func testEverythingUnresolvedIsDeniedWithoutPrompts() throws {
        let policy = try engine("")
        for category in PermissionCategory.allCases {
            XCTAssertEqual(policy.decide(category, host: "h"), .init(.deny, .noPrompts))
        }
        XCTAssertEqual(try engine("", canPrompt: true).decide(.openLinks, host: "h"), .init(.ask, .unresolved))
        XCTAssertEqual(PermissionCategory.allCases.count, 14)
    }

    func testOrder() throws {
        var saved = SavedAnswers()
        saved.set(.deny, for: .agentForwarding, host: "h")
        saved.set(.allow, for: .clipboardRead, host: "h")
        let ssh = SSHConfig(output: "forwardagent yes\nlocalforward 1 [a]:2\n")
        let policy = try engine(
            """
            [permissions]
            open_links = "allow"
            clipboard_write = "allow"
            clipboard_read = "deny"
            [hosts.h.permissions]
            clipboard_write = "deny"
            [hosts.asks.permissions]
            port_forwarding = "ask"
            """, saved: saved)
        XCTAssertEqual(policy.decide(.clipboardWrite, host: "h", ssh: ssh), .init(.deny, .hostRule))
        XCTAssertEqual(policy.decide(.clipboardWrite, host: "x", ssh: ssh), .init(.allow, .globalRule))
        XCTAssertEqual(policy.decide(.clipboardRead, host: "h"), .init(.deny, .globalRule))
        XCTAssertEqual(policy.decide(.agentForwarding, host: "h", ssh: ssh), .init(.allow, .sshConfig))
        XCTAssertEqual(policy.decide(.agentForwarding, host: "h"), .init(.deny, .savedAnswer))
        XCTAssertEqual(policy.decide(.portForwarding, host: "h", ssh: ssh), .init(.allow, .sshConfig))
        XCTAssertEqual(policy.decide(.portForwarding, host: "asks", ssh: ssh), .init(.deny, .noPrompts))
        XCTAssertEqual(policy.decide(.openLinks, host: "h", ssh: ssh), .init(.allow, .globalRule))
    }

    func testSSHConfigOnlyCoversForwarding() throws {
        let ssh = SSHConfig(output: "forwardagent yes\nforwardx11 yes\n")
        let policy = try engine("")
        XCTAssertEqual(policy.decide(.clipboardRead, host: "h", ssh: ssh), .init(.deny, .noPrompts))
        XCTAssertEqual(policy.decide(.portForwarding, host: "h", ssh: ssh), .init(.allow, .sshConfig))
    }

    func testUnknownWireCategoryIsDenied() throws {
        let policy = try engine("", canPrompt: true)
        XCTAssertEqual(policy.decide(wireCategory: "launch_rockets", host: "h"), .init(.deny, .unknownCategory))
        XCTAssertEqual(policy.decide(wireCategory: "clipboard_write", host: "h"), .init(.ask, .unresolved))
    }

    func testSavedAnswersFile() throws {
        let file = try scratchDirectory().appendingPathComponent("state/answers.json")
        XCTAssertEqual(try SavedAnswers.load(file), SavedAnswers())
        var saved = SavedAnswers()
        saved.set(.allow, for: .notifications, host: "h")
        try saved.save(file)
        XCTAssertEqual(try SavedAnswers.load(file), saved)
        let mode = try FileManager.default.attributesOfItem(atPath: file.path)[.posixPermissions] as? Int
        XCTAssertEqual(mode, 0o600)
        saved.set(nil, for: .notifications, host: "h")
        try saved.save(file)
        XCTAssertNil(try SavedAnswers.load(file).answer(for: .notifications, host: "h"))
        try Data("junk".utf8).write(to: file)
        XCTAssertThrowsError(try SavedAnswers.load(file))
    }
}

final class ConfigTests: XCTestCase {
    func testDefaults() throws {
        let file = try scratchDirectory().appendingPathComponent("config.toml")
        let config = try Config.load(file)
        let host = config.settings(for: "h")
        XCTAssertFalse(host.autoReconnect)
        XCTAssertEqual(host.scrollbackLines, .lines(100_000))
        XCTAssertEqual(host.history, .memory)
        XCTAssertEqual(host.historyLines, 0)
        XCTAssertEqual(host.remotePath, ".local/bin/foo")
        XCTAssertFalse(FileManager.default.fileExists(atPath: file.path))
    }

    func testGlobalAndHostValues() throws {
        let file = try scratchDirectory().appendingPathComponent("config.toml")
        let text = """
            # comment
            auto_reconnect = true   # trailing
            scrollback_lines = 5_000

            [hosts."user@box.example"]
            auto_reconnect = false
            scrollback_lines = "unlimited"
            history = 'disk'
            history_lines = 200
            remote_path = "/opt/foo/bin/foo"

            [hosts.other]
            """
        try Data(text.utf8).write(to: file)
        let config = try Config.load(file)
        XCTAssertTrue(config.settings(for: "nobody").autoReconnect)
        XCTAssertEqual(config.settings(for: "other").scrollbackLines, .lines(5000))
        let box = config.settings(for: "user@box.example")
        XCTAssertFalse(box.autoReconnect)
        XCTAssertEqual(box.scrollbackLines, .unlimited)
        XCTAssertEqual(box.history, .disk)
        XCTAssertEqual(box.historyLines, 200)
        XCTAssertEqual(box.remotePath, "/opt/foo/bin/foo")
        XCTAssertEqual(config.warnings, [])
        XCTAssertEqual(try Data(contentsOf: file), Data(text.utf8), "never rewritten")
    }

    func testUnknownKeysAreReportedNotFatal() throws {
        let config = try Config.parse(
            """
            colour = "red"
            auto_reconnect = true
            [openers.code]
            command = ["code", "--new",
              "x"]  # multi-line
            args = { a = 1, b = [true, -2, 1.5] }
            [permissions]
            teleport = "allow"
            [hosts.h]
            nope = 1
            """)
        XCTAssertTrue(config.settings(for: "h").autoReconnect)
        XCTAssertEqual(config.warnings.map(\.line), [1, 3, 8, 10])
        XCTAssertTrue(config.warnings[0].message.contains("colour"))
    }

    func testErrorsCarryLineNumbers() {
        let cases: [(String, Int)] = [
            ("auto_reconnect = yes", 1),
            ("\n\nauto_reconnect = 1", 3),
            ("a = 1\nb = \"open", 2),
            ("[hosts.h\n", 1),
            ("x = 1\nx = 2", 2),
            ("[permissions]\nopen_links = \"sometimes\"", 2),
            ("history = \"cloud\"", 1),
            ("scrollback_lines = -1", 1),
            ("remote_path = \"a; rm -rf\"", 1),
            ("remote_path = \"f\u{e9}\"", 1),
            ("[permissions]\n[permissions]", 2),
            ("key value", 1),
            ("a = [1,\n2", 2),
            ("hosts = 3", 1),
            ("a = 1 b = 2", 1),
        ]
        for (text, line) in cases {
            XCTAssertThrowsError(try Config.parse(text), text) { error in
                XCTAssertEqual((error as? ConfigError)?.line, line, "\(text): \(error)")
            }
        }
    }

    func testDeeplyNestedInputIsAnErrorNotACrash() {
        XCTAssertThrowsError(try Config.parse("a = " + String(repeating: "[", count: 100_000)))
    }
}

final class SSHCommandTests: XCTestCase {
    let command = try! SSHCommand(controlDirectory: "/var/folders/ab/0123456789012345678901234567/T/foo")
    let deny = PolicyDecision(.deny, .noPrompts)
    let fromSSH = PolicyDecision(.allow, .sshConfig)

    func options(_ arguments: [String]) -> [String] {
        arguments.indices.dropLast().filter { arguments[$0] == "-o" }.map { arguments[$0 + 1] }
    }

    func testSessionArguments() throws {
        let arguments = try command.session(host: "box", agent: deny, ports: deny)
        XCTAssertEqual(Array(arguments.suffix(4)), ["--", "box", ".local/bin/foo", "connect"])
        XCTAssertEqual(arguments[0], "-T")
        let set = options(arguments)
        for option in [
            "ControlMaster=auto", "ControlPersist=no", "ServerAliveInterval=5", "ServerAliveCountMax=3",
            "ForwardAgent=no", "ForwardX11=no", "ClearAllForwardings=yes", "RemoteCommand=none", "ConnectTimeout=10",
        ] {
            XCTAssertTrue(set.contains(option), option)
        }
        XCTAssertTrue(set.contains("ControlPath=\(try command.controlPath(host: "box"))"))
        XCTAssertFalse(set.contains("BatchMode=yes"))
    }

    func testForwardingFollowsDecisions() throws {
        let config = options(try command.session(host: "box", agent: fromSSH, ports: fromSSH))
        XCTAssertFalse(config.contains { $0.hasPrefix("Forward") || $0.hasPrefix("ClearAll") })
        let again = options(try command.session(host: "box", reusesMaster: true, agent: fromSSH, ports: fromSSH))
        XCTAssertTrue(again.contains("ClearAllForwardings=yes"))
        let rule = options(try command.session(
            host: "box", interactive: false, agent: .init(.allow, .hostRule), ports: fromSSH))
        XCTAssertTrue(rule.contains("ForwardAgent=yes"))
        XCTAssertTrue(rule.contains("BatchMode=yes"))
    }

    func testHostsCannotBecomeOptions() {
        for host in ["-oProxyCommand=x", "", "a b", "a\nb", "-"] {
            XCTAssertThrowsError(try command.session(host: host, agent: deny, ports: deny), host)
            XCTAssertThrowsError(try command.resolve(host: host), host)
            XCTAssertThrowsError(try command.control(host: host, .exit), host)
        }
        XCTAssertEqual(try command.resolve(host: "u@h"), ["-G", "--", "u@h"])
    }

    func testRemoteWordsCannotCarryShellSyntax() throws {
        for word in ["foo;id", "f\u{e9}", "a b", "$(x)", "~/x"] {
            XCTAssertThrowsError(try command.session(host: "h", remote: [word], agent: deny, ports: deny), word)
        }
        XCTAssertThrowsError(try command.session(host: "h", remote: ["-x"], agent: deny, ports: deny))
        XCTAssertThrowsError(try command.session(host: "h", remote: [], agent: deny, ports: deny))
        XCTAssertEqual(
            try command.session(host: "h", remote: ["sh", "-s"], agent: deny, ports: deny).suffix(2), ["sh", "-s"])
    }

    func testControlPathFitsTheSocketLimit() throws {
        let long = String(repeating: "h", count: 500)
        let path = try command.controlPath(host: long)
        // ssh adds a 17 byte suffix while creating the socket; the limit counts the NUL.
        XCTAssertLessThanOrEqual(path.utf8.count + 17 + 1, 104)
        XCTAssertNotEqual(path, try command.controlPath(host: "other"))
        XCTAssertThrowsError(try SSHCommand(controlDirectory: "/" + String(repeating: "d", count: 70)))
        for bad in ["/a b", "/a%h", "relative", "/a\"b", "/a$b"] {
            XCTAssertThrowsError(try SSHCommand(controlDirectory: bad), bad)
        }
    }

    func testControlAndForward() throws {
        let path = try command.controlPath(host: "h")
        XCTAssertEqual(try command.control(host: "h", .check), ["-F", "none", "-S", path, "-O", "check", "--", "h"])
        XCTAssertEqual(
            try command.control(host: "h", .forward(.local, "8080:localhost:80")),
            ["-F", "none", "-S", path, "-O", "forward", "-L", "8080:localhost:80", "--", "h"])
    }
}
