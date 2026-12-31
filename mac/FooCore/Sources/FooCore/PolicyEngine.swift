/// The raw value is the name used in the config file, saved answers and
/// `PolicyRequest.category`.
public enum PermissionCategory: String, CaseIterable, Sendable {
    case clipboardRead = "clipboard_read"
    case clipboardWrite = "clipboard_write"
    case sendFilesToMac = "send_files_to_mac"
    case readFilesFromMac = "read_files_from_mac"
    case openLinks = "open_links"
    case openInApps = "open_in_apps"
    case portForwarding = "port_forwarding"
    case agentForwarding = "agent_forwarding"
    case notifications
    case focusWindow = "focus_window"
    case attachFromTab = "attach_from_tab"
    case controlLayout = "control_layout"
    case typeIntoPanes = "type_into_panes"
    case reachHosts = "reach_hosts"
}

public enum PermissionRule: String, Sendable {
    case allow, deny, ask

    /// What applies when several entries match equally: deny wins.
    static func strictest(_ rules: [PermissionRule]) -> PermissionRule? {
        [.deny, .ask, .allow].first(where: rules.contains)
    }
}

/// Who a rule or answer is for: the destination given to `ssh`, with the user
/// from `ssh -G` when known. Matching ignores case.
public struct HostID: Hashable, Sendable, ExpressibleByStringLiteral {
    public var user: String?
    public var host: String

    public init(_ destination: String, user: String? = nil) {
        if let at = destination.lastIndex(of: "@") {
            self.user = String(destination[..<at])
            host = String(destination[destination.index(after: at)...])
        } else {
            self.user = user.flatMap { $0.isEmpty ? nil : $0 }
            host = destination
        }
    }

    public init(stringLiteral value: String) {
        self.init(value)
    }

    /// Lower-cased names to look up, most specific first.
    var names: [String] {
        (user.map { ["\($0)@\(host)".lowercased()] } ?? []) + [host.lowercased()]
    }
}

/// The answer to a request a host makes over the wire.
public struct PolicyDecision: Equatable, Sendable {
    public enum Verdict: Sendable { case allow, deny, ask }

    public enum Source: Sendable {
        case hostRule, globalRule, savedAnswer
        /// Nothing decides it, so the user is asked.
        case unresolved
        /// Nothing decides it and there are no prompts yet.
        case noPrompts
        case unknownCategory
    }

    public var verdict: Verdict
    public var source: Source

    public init(_ verdict: Verdict, _ source: Source) {
        self.verdict = verdict
        self.source = source
    }
}

/// Whether `ssh` itself may set up one kind of forwarding. It is not an answer
/// to anything a host asks.
public struct ForwardingDecision: Equatable, Sendable {
    public enum Source: Sendable {
        case hostRule, globalRule, sshConfig, savedAnswer, unresolved, noPrompts
    }

    public var verdict: PolicyDecision.Verdict
    public var source: Source

    init(_ verdict: PolicyDecision.Verdict, _ source: Source) {
        self.verdict = verdict
        self.source = source
    }
}

/// What `SSHCommand` sets up.
public struct Forwarding: Equatable, Sendable {
    public let agent: ForwardingDecision
    /// Port forwards and X11.
    public let ports: ForwardingDecision
}

/// Decides every request a host makes, in this order: host rule, global rule,
/// saved answer, then ask. For what `ssh` forwards, `ssh_config` comes after the
/// rules.
public struct PolicyEngine: Sendable {
    public var config: Config
    public var saved: SavedAnswers
    public var canPrompt: Bool

    public init(config: Config, saved: SavedAnswers = SavedAnswers(), canPrompt: Bool = false) {
        self.config = config
        self.saved = saved
        self.canPrompt = canPrompt
    }

    public func decide(_ category: PermissionCategory, host: HostID) -> PolicyDecision {
        if let (rule, source) = rule(category, host: host), rule != .ask {
            return PolicyDecision(rule == .allow ? .allow : .deny, source)
        }
        if let answer = saved.answer(for: category, host: host) {
            return PolicyDecision(answer == .allow ? .allow : .deny, .savedAnswer)
        }
        return canPrompt ? PolicyDecision(.ask, .unresolved) : PolicyDecision(.deny, .noPrompts)
    }

    /// For `PolicyRequest.category`. Unknown names are denied.
    public func decide(wireCategory: String, host: HostID) -> PolicyDecision {
        guard let category = PermissionCategory(rawValue: wireCategory) else {
            return PolicyDecision(.deny, .unknownCategory)
        }
        return decide(category, host: host)
    }

    public func forwarding(host: HostID, ssh: SSHConfig) -> Forwarding {
        var host = host
        if host.user == nil, !ssh.user.isEmpty { host.user = ssh.user }
        func resolve(_ category: PermissionCategory, configured: Bool) -> ForwardingDecision {
            if configured, rule(category, host: host) == nil { return ForwardingDecision(.allow, .sshConfig) }
            let decision = decide(category, host: host)
            let source: ForwardingDecision.Source =
                switch decision.source {
                case .hostRule: .hostRule
                case .globalRule: .globalRule
                case .savedAnswer: .savedAnswer
                case .unresolved: .unresolved
                case .noPrompts, .unknownCategory: .noPrompts
                }
            return ForwardingDecision(decision.verdict, source)
        }
        return Forwarding(
            agent: resolve(.agentForwarding, configured: ssh.forwardAgent),
            ports: resolve(.portForwarding, configured: ssh.forwardsPorts))
    }

    private func rule(_ category: PermissionCategory, host: HostID) -> (PermissionRule, PolicyDecision.Source)? {
        for name in host.names {
            let rules = config.values(named: name).compactMap { $0.permissions[category] }
            if let rule = PermissionRule.strictest(rules) { return (rule, .hostRule) }
        }
        return config.global.permissions[category].map { ($0, .globalRule) }
    }
}
