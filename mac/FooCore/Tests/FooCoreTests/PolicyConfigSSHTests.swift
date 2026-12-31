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
        XCTAssertEqual(policy.decide(.clipboardWrite, host: "h"), .init(.deny, .hostRule))
        XCTAssertEqual(policy.decide(.clipboardWrite, host: "x"), .init(.allow, .globalRule))
        XCTAssertEqual(policy.decide(.clipboardRead, host: "h"), .init(.deny, .globalRule))
        XCTAssertEqual(policy.decide(.agentForwarding, host: "h"), .init(.deny, .savedAnswer))
        XCTAssertEqual(policy.forwarding(host: "h", ssh: ssh).agent, .init(.allow, .sshConfig))
        XCTAssertEqual(policy.forwarding(host: "h", ssh: ssh).ports, .init(.allow, .sshConfig))
        XCTAssertEqual(policy.forwarding(host: "h", ssh: SSHConfig(output: "")).agent, .init(.deny, .savedAnswer))
        XCTAssertEqual(policy.forwarding(host: "asks", ssh: ssh).ports, .init(.deny, .noPrompts))
    }

    func testSSHConfigOnlyCoversForwarding() throws {
        let ssh = SSHConfig(output: "forwardagent yes\nforwardx11 yes\n")
        let policy = try engine("")
        XCTAssertEqual(policy.decide(.clipboardRead, host: "h"), .init(.deny, .noPrompts))
        XCTAssertEqual(policy.forwarding(host: "h", ssh: ssh).ports, .init(.allow, .sshConfig))
    }

    func testForwardingUsesTheUserSSHResolves() throws {
        let policy = try engine("[hosts.\"me@box\".permissions]\nagent_forwarding = \"deny\"")
        let ssh = SSHConfig(output: "user me\nforwardagent yes\n")
        XCTAssertEqual(policy.forwarding(host: "Box", ssh: ssh).agent, .init(.deny, .hostRule))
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

final class PolicyFindingTests: XCTestCase {
    /// The wire entry point takes no `ssh_config` at all.
    func testSSHConfigNeverApprovesAWireRequest() throws {
        let policy = PolicyEngine(config: try Config.parse(""))
        let ssh = SSHConfig(output: "forwardagent yes\nlocalforward 1 [a]:2\n")
        XCTAssertEqual(policy.forwarding(host: "h", ssh: ssh).agent.verdict, .allow)
        for name in ["port_forwarding", "agent_forwarding"] {
            XCTAssertEqual(policy.decide(wireCategory: name, host: "h").verdict, .deny)
        }
    }

    func testHostRulesIgnoreSpellingAndPreferTheUser() throws {
        let policy = PolicyEngine(config: try Config.parse(
            """
            [permissions]
            open_links = "allow"
            clipboard_read = "allow"
            [hosts.Box.permissions]
            open_links = "deny"
            clipboard_read = "deny"
            [hosts."Me@BOX".permissions]
            clipboard_read = "allow"
            [hosts.two.permissions]
            notifications = "allow"
            [hosts.TWO.permissions]
            notifications = "deny"
            """))
        XCTAssertEqual(policy.decide(.openLinks, host: "box").verdict, .deny)
        XCTAssertEqual(policy.decide(.openLinks, host: "me@box").verdict, .deny)
        XCTAssertEqual(policy.decide(.clipboardRead, host: "ME@box").verdict, .allow)
        XCTAssertEqual(policy.decide(.clipboardRead, host: "you@box").verdict, .deny)
        XCTAssertEqual(policy.decide(.notifications, host: "Two").verdict, .deny)
    }

    func testSavedAnswersIgnoreSpellingAndPreferTheUser() throws {
        let file = try scratchDirectory().appendingPathComponent("a.json")
        try Data(#"{"version":1,"hosts":{"Box":{"notifications":"allow"},"BOX":{"notifications":"deny"},"me@Box":{"open_links":"allow"},"box":{"open_links":"deny"}}}"#.utf8)
            .write(to: file)
        let saved = try SavedAnswers.load(file)
        XCTAssertEqual(saved.answer(for: .notifications, host: "box"), .deny)
        XCTAssertEqual(saved.answer(for: .openLinks, host: "Me@box"), .allow)
        XCTAssertEqual(saved.answer(for: .openLinks, host: "you@box"), .deny)
        var changed = saved
        changed.set(.allow, for: .notifications, host: "bOx")
        XCTAssertEqual(changed.answer(for: .notifications, host: "box"), .allow)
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
    let none = Forwarding(agent: .init(.deny, .noPrompts), ports: .init(.deny, .noPrompts))
    let configured = Forwarding(agent: .init(.allow, .sshConfig), ports: .init(.allow, .sshConfig))

    func options(_ arguments: [String]) -> [String] {
        arguments.indices.dropLast().filter { arguments[$0] == "-o" }.map { arguments[$0 + 1] }
    }

    func testMasterArguments() throws {
        let arguments = try command.master(host: "box", forwarding: none)
        XCTAssertEqual(Array(arguments.prefix(2)), ["-N", "-M"])
        XCTAssertEqual(Array(arguments.suffix(2)), ["--", "box"])
        let set = options(arguments)
        for option in [
            "ControlPersist=no", "ServerAliveInterval=5", "ServerAliveCountMax=2", "LogLevel=INFO",
            "ForwardAgent=no", "ForwardX11=no", "ClearAllForwardings=yes", "RemoteCommand=none",
            "PermitLocalCommand=yes", "LocalCommand=echo FOO-MASTER",
        ] {
            XCTAssertTrue(set.contains(option), option)
        }
        XCTAssertTrue(set.contains("ControlPath=\(try command.controlPath(host: "box"))"))
        XCTAssertFalse(set.contains("BatchMode=yes"))
        let automatic = options(try command.master(host: "box", interactive: false, forwarding: none))
        XCTAssertTrue(automatic.contains("BatchMode=yes"))
        // It would count the time the user takes to answer a jump host.
        XCTAssertFalse(set.contains("ConnectTimeout=10"))
        XCTAssertTrue(automatic.contains("ConnectTimeout=10"))
    }

    func testClientArgumentsNeverLogInOrForwardPorts() throws {
        let arguments = try command.client(host: "box", forwarding: configured)
        XCTAssertEqual(Array(arguments.suffix(4)), ["--", "box", ".local/bin/foo", "connect"])
        XCTAssertEqual(arguments[0], "-T")
        let set = options(arguments)
        for option in [
            "ControlMaster=no", "BatchMode=yes", "ProxyCommand=false", "ClearAllForwardings=yes",
            "ServerAliveCountMax=2", "LogLevel=INFO", "ControlPath=\(try command.controlPath(host: "box"))",
        ] {
            XCTAssertTrue(set.contains(option), option)
        }
    }

    func testForwardsAreOpenedByTheMasterOnly() throws {
        let master = options(try command.master(host: "box", forwarding: configured))
        XCTAssertFalse(master.contains { $0.hasPrefix("Forward") || $0.hasPrefix("ClearAll") })
        let rule = Forwarding(agent: .init(.allow, .hostRule), ports: configured.ports)
        XCTAssertTrue(options(try command.master(host: "box", forwarding: rule)).contains("ForwardAgent=yes"))
        XCTAssertTrue(options(try command.client(host: "box", forwarding: rule)).contains("ForwardAgent=yes"))
    }

    func testHostsCannotBecomeOptions() {
        for host in ["-oProxyCommand=x", "", "a b", "a\nb", "-"] {
            XCTAssertThrowsError(try command.master(host: host, forwarding: none), host)
            XCTAssertThrowsError(try command.resolve(host: host), host)
            XCTAssertThrowsError(try command.control(host: host, .exit), host)
        }
        XCTAssertEqual(try command.resolve(host: "u@h"), ["-G", "--", "u@h"])
    }

    func testRemoteWordsCannotCarryShellSyntax() throws {
        for word in ["foo;id", "f\u{e9}", "a b", "$(x)", "~/x"] {
            XCTAssertThrowsError(try command.client(host: "h", remote: [word], forwarding: none), word)
        }
        XCTAssertThrowsError(try command.client(host: "h", remote: ["-x"], forwarding: none))
        XCTAssertThrowsError(try command.client(host: "h", remote: [], forwarding: none))
        XCTAssertEqual(try command.client(host: "h", remote: ["sh", "-s"], forwarding: none).suffix(2), ["sh", "-s"])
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
