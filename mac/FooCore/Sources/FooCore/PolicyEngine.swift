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
}

public struct PolicyDecision: Equatable, Sendable {
    public enum Verdict: Sendable { case allow, deny, ask }

    public enum Source: Sendable {
        case hostRule, globalRule, sshConfig, savedAnswer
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

/// Decides every request a host makes, in this order: host rule, global rule,
/// `ssh_config` (forwarding only), saved answer, then ask.
public struct PolicyEngine: Sendable {
    public var config: Config
    public var saved: SavedAnswers
    public var canPrompt: Bool

    public init(config: Config, saved: SavedAnswers = SavedAnswers(), canPrompt: Bool = false) {
        self.config = config
        self.saved = saved
        self.canPrompt = canPrompt
    }

    public func decide(_ category: PermissionCategory, host: String, ssh: SSHConfig? = nil) -> PolicyDecision {
        let explicit: (PermissionRule, PolicyDecision.Source)? =
            if let rule = config.hosts[host]?.permissions[category] {
                (rule, .hostRule)
            } else if let rule = config.global.permissions[category] {
                (rule, .globalRule)
            } else {
                nil
            }
        if let (rule, source) = explicit {
            if rule != .ask { return PolicyDecision(rule == .allow ? .allow : .deny, source) }
        } else if let ssh, category == .agentForwarding && ssh.forwardAgent
            || category == .portForwarding && ssh.forwardsPorts
        {
            return PolicyDecision(.allow, .sshConfig)
        }
        if let answer = saved.answer(for: category, host: host) {
            return PolicyDecision(answer == .allow ? .allow : .deny, .savedAnswer)
        }
        return canPrompt ? PolicyDecision(.ask, .unresolved) : PolicyDecision(.deny, .noPrompts)
    }

    /// For `PolicyRequest.category`. Unknown names are denied.
    public func decide(wireCategory: String, host: String, ssh: SSHConfig? = nil) -> PolicyDecision {
        guard let category = PermissionCategory(rawValue: wireCategory) else {
            return PolicyDecision(.deny, .unknownCategory)
        }
        return decide(category, host: host, ssh: ssh)
    }
}
