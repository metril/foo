import AppKit

let application = NSApplication.shared
let delegate = SpikeApp()
application.delegate = delegate
application.setActivationPolicy(.regular)
application.run()
