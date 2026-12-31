import AppKit

/// Native sheets on the one window. A secret lives only in its field and on the
/// way to `ssh`.
@MainActor
final class Prompts {
    private let window: NSWindow
    private var open: [Int: NSAlert] = [:]
    /// Ended by us, so their answers mean nothing.
    private var withdrawn: Set<Int> = []

    init(window: NSWindow) {
        self.window = window
    }

    /// `cancelled` runs when the user gives up on connecting.
    func ask(host: String, _ request: AskPassRequest, cancelled: @escaping () -> Void) {
        let prompt = displayText(request.prompt)
        let alert = NSAlert()
        let field = NSSecureTextField(frame: NSRect(x: 0, y: 0, width: 300, height: 24))
        let kind = PromptKind(type: request.type, prompt: request.prompt)
        alert.informativeText = prompt
        switch kind {
        case .secret(let title):
            alert.messageText = "\(title) for \(host)"
            field.setAccessibilityLabel("\(title) for \(host)")
            alert.accessoryView = field
            alert.addButton(withTitle: "OK")
            alert.addButton(withTitle: "Cancel")
            alert.window.initialFirstResponder = field
        case .hostKey:
            alert.messageText = "Connect to the unknown host \(host)?"
            // The safe choice is the default.
            alert.addButton(withTitle: "Cancel")
            alert.addButton(withTitle: "Connect")
        case .confirm:
            alert.messageText = "ssh asks about \(host)"
            alert.addButton(withTitle: "Deny")
            alert.addButton(withTitle: "Allow")
        case .notice:
            alert.messageText = "Waiting for you: \(host)"
            alert.addButton(withTitle: "Cancel")
        }
        let id = request.id
        open[id] = alert
        begin(alert) { [weak self] response in
            guard let self else { return }
            self.open[id] = nil
            if self.withdrawn.remove(id) != nil { return }
            let first = response == .alertFirstButtonReturn
            let answer: String? = switch kind {
            case .secret: first ? field.stringValue : nil
            case .hostKey, .confirm: first ? nil : "yes"
            case .notice: nil
            }
            field.stringValue = ""
            request.reply(answer)
            if answer == nil && kind != .confirm { cancelled() }
        }
    }

    func dismiss(_ id: Int) {
        guard let alert = open.removeValue(forKey: id) else { return }
        withdrawn.insert(id)
        window.endSheet(alert.window, returnCode: .cancel)
    }

    /// No sheet may hold up quitting.
    private func begin(_ alert: NSAlert, completion: (@MainActor (NSApplication.ModalResponse) -> Void)? = nil) {
        alert.window.preventsApplicationTerminationWhenModal = false
        alert.beginSheetModal(for: window) { response in
            MainActor.assumeIsolated { completion?(response) }
        }
    }

    func dismissAll() {
        Array(open.keys).forEach(dismiss)
    }

    func warn(_ title: String, _ text: String) {
        let alert = NSAlert()
        alert.alertStyle = .warning
        alert.messageText = title
        alert.informativeText = displayText(text)
        alert.addButton(withTitle: "OK")
        begin(alert)
    }

    func confirm(_ title: String, _ text: String, button: String, action: @escaping @MainActor () -> Void) {
        let alert = NSAlert()
        alert.messageText = title
        alert.informativeText = text
        alert.addButton(withTitle: button)
        alert.addButton(withTitle: "Cancel")
        begin(alert) { response in
            if response == .alertFirstButtonReturn { action() }
        }
    }

    /// Benchmark results.
    func report(_ results: String) {
        let scroll = NSTextView.scrollableTextView()
        scroll.frame = NSRect(x: 0, y: 0, width: 620, height: 340)
        if let text = scroll.documentView as? NSTextView {
            text.isEditable = false
            text.font = .monospacedSystemFont(ofSize: 11, weight: .regular)
            text.string = results
        }
        let alert = NSAlert()
        alert.messageText = "Benchmark results"
        alert.accessoryView = scroll
        alert.addButton(withTitle: "Copy")
        alert.addButton(withTitle: "Close")
        begin(alert) { response in
            guard response == .alertFirstButtonReturn else { return }
            NSPasteboard.general.clearContents()
            NSPasteboard.general.setString(results, forType: .string)
        }
    }
}
