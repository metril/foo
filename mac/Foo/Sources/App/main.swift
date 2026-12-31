import AppKit

// Handlers that do nothing, not SIG_IGN, which `ssh` would inherit: writing to
// a child that has gone must fail, not end the app.
signal(SIGPIPE, { _ in })

// The self-test runs the app itself as its fake `ssh`, before any AppKit.
if CommandLine.arguments.count > 1, CommandLine.arguments[1] == FakeSSH.flag {
    FakeSSH.run(Array(CommandLine.arguments.dropFirst(2)))
}

MainActor.assumeIsolated {
    let application = NSApplication.shared
    let delegate = FooApp()
    // NSApplication does not retain its delegate.
    withExtendedLifetime(delegate) {
        application.delegate = delegate
        application.setActivationPolicy(.regular)
        application.run()
    }
}
