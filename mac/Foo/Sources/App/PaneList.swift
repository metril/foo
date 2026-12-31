import AppKit
import FooCore
import SwiftUI

/// The sheet listing a host's panes.
@MainActor
final class PanePicker {
    private var sheet: NSWindow?

    func show(_ panes: [Foo_V1_PaneInfo], in window: NSWindow, attach: @escaping (UInt32) -> Void,
              create: @escaping () -> Void) {
        close()
        let view = PaneList(
            panes: panes,
            attach: { [weak self] in self?.close(); attach($0) },
            create: { [weak self] in self?.close(); create() },
            cancel: { [weak self] in self?.close() })
        let sheet = NSWindow(contentViewController: NSHostingController(rootView: view))
        sheet.preventsApplicationTerminationWhenModal = false
        self.sheet = sheet
        window.beginSheet(sheet)
    }

    func close() {
        guard let sheet else { return }
        self.sheet = nil
        sheet.sheetParent?.endSheet(sheet)
    }
}

private struct PaneList: View {
    let panes: [Foo_V1_PaneInfo]
    let attach: (UInt32) -> Void
    let create: () -> Void
    let cancel: () -> Void
    @State private var selection: UInt32?

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            Text(panes.isEmpty ? "No panes yet" : "Attach to a pane").font(.headline)
            if !panes.isEmpty {
                List(panes, id: \.pane, selection: $selection) { pane in
                    VStack(alignment: .leading) {
                        Text(title(pane))
                        Text(displayText(pane.cwd, limit: 200, newlines: false))
                            .font(.caption).foregroundStyle(.secondary)
                    }
                    .accessibilityElement(children: .combine)
                }
                .contextMenu(forSelectionType: UInt32.self, menu: { _ in EmptyView() },
                             primaryAction: { ids in
                    if let id = ids.first { attach(id) }
                })
                .frame(height: 220)
            }
            HStack {
                Button("New Pane", action: create)
                    .keyboardShortcut(panes.isEmpty ? .defaultAction : KeyboardShortcut("n"))
                Spacer()
                Button("Cancel", role: .cancel, action: cancel).keyboardShortcut(.cancelAction)
                if !panes.isEmpty {
                    Button("Attach") {
                        if let selection { attach(selection) }
                    }
                        .keyboardShortcut(.defaultAction)
                        .disabled(selection == nil)
                }
            }
        }
        .padding(16)
        .frame(width: 420)
        .onAppear { selection = panes.first?.pane }
    }

    private func title(_ pane: Foo_V1_PaneInfo) -> String {
        let name = [pane.name, pane.title].first { !$0.isEmpty } ?? "Pane \(pane.pane)"
        return displayText(name, limit: 200, newlines: false)
    }
}
