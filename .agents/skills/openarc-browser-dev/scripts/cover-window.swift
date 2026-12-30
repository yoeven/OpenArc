// Used only by the visible PiP fixture. A translucent Electron cover may count
// as occluding a window for only one frame on macOS.
import AppKit

let args = CommandLine.arguments
guard args.count == 6, let owner = Int32(args[1]), owner == getppid(),
      let x = Double(args[2]), let y = Double(args[3]),
      let width = Double(args[4]), let height = Double(args[5]),
      NSWorkspace.shared.frontmostApplication?.processIdentifier == owner else { exit(1) }

let app = NSApplication.shared
app.setActivationPolicy(.accessory)
guard let screen = NSScreen.screens.first else { exit(1) }
let rect = NSRect(x: x, y: screen.frame.maxY - y - height, width: width, height: height).insetBy(dx: -16, dy: -16)
let cover = NSWindow(contentRect: rect, styleMask: .borderless, backing: .buffered, defer: false)
cover.isOpaque = true
cover.backgroundColor = .windowBackgroundColor
cover.hasShadow = false
cover.ignoresMouseEvents = true
cover.level = .floating
cover.animationBehavior = .none
let message = NSTextField(labelWithString: "OpenArc · Checking automatic picture-in-picture…")
message.sizeToFit()
message.setFrameOrigin(NSPoint(x: (rect.width - message.frame.width) / 2, y: rect.height / 2))
cover.contentView?.addSubview(message)
cover.orderFrontRegardless()

// NSApplication.run can activate the helper and turn this into a blur test.
let end = ProcessInfo.processInfo.systemUptime + 5
while ProcessInfo.processInfo.systemUptime < end && getppid() == owner &&
      NSWorkspace.shared.frontmostApplication?.processIdentifier == owner {
  RunLoop.current.run(until: Date().addingTimeInterval(0.1))
}
cover.orderOut(nil)
