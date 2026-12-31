/// The values Foo needs from `ssh -G host`.
public struct SSHConfig: Equatable, Sendable {
    public var hostName = ""
    public var user = ""
    public var port = 22
    public var forwardAgent = false
    public var forwardX11 = false
    public var compression = false
    public var localForwards: [String] = []
    public var remoteForwards: [String] = []
    public var dynamicForwards: [String] = []

    public var forwardsPorts: Bool {
        forwardX11 || !(localForwards.isEmpty && remoteForwards.isEmpty && dynamicForwards.isEmpty)
    }

    public init(output: String) {
        for line in output.split(whereSeparator: \.isNewline) {
            let parts = line.split(separator: " ", maxSplits: 1)
            guard parts.count == 2 else { continue }
            let value = String(parts[1])
            switch parts[0].lowercased() {
            case "hostname": hostName = value
            case "user": user = value
            case "port": port = Int(value) ?? port
            // Also a socket path or variable, which forwards that agent.
            case "forwardagent": forwardAgent = value != "no"
            case "forwardx11": forwardX11 = value == "yes"
            case "compression": compression = value == "yes"
            case "localforward": localForwards.append(value)
            case "remoteforward": remoteForwards.append(value)
            case "dynamicforward": dynamicForwards.append(value)
            default: break
            }
        }
    }
}
