import AppKit

MainActor.assumeIsolated {
    let application = NSApplication.shared
    let delegate = SpikeApp()
    // NSApplication does not retain its delegate.
    withExtendedLifetime(delegate) {
        application.delegate = delegate
        application.setActivationPolicy(.regular)
        application.run()
    }
}
