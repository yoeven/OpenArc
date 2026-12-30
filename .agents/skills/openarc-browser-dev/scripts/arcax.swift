import Cocoa
import ApplicationServices

// Read only the frame of a separately verified disposable ArcMod window.
func refuse(_ reason: String) -> Never {
  print("REFUSED: \(reason)")
  exit(2)
}

let args = CommandLine.arguments
guard args.count == 4, let pid = pid_t(args[1]), pid > 1, args[3] == "check",
      ["bigBrowserWindow-", "littleBrowserWindow-"].contains(where: { args[2].hasPrefix($0) && args[2].count > $0.count }) else {
  refuse("expected arcax <PID> <full AXIdentifier> check")
}
let identifier = "company.thebrowser.Browser.mod"
let path = "/Applications/ArcMod.app"
let matches = NSRunningApplication.runningApplications(withBundleIdentifier: identifier)
guard matches.count == 1, let arcMod = matches.first, arcMod.bundleIdentifier == identifier, arcMod.processIdentifier == pid,
      arcMod.bundleURL?.resolvingSymlinksInPath().path == path,
      arcMod.executableURL?.resolvingSymlinksInPath().path == path + "/Contents/MacOS/Arc",
      arcMod.isFinishedLaunching, !arcMod.isTerminated, arcMod.isActive,
      NSWorkspace.shared.frontmostApplication?.processIdentifier == pid else {
  refuse("expected a single frontmost ArcMod process at the designated path")
}
guard AXIsProcessTrusted() else { refuse("accessibility unavailable") }

func attribute(_ element: AXUIElement, _ name: String) -> CFTypeRef? {
  var value: CFTypeRef?
  guard AXUIElementCopyAttributeValue(element, name as CFString, &value) == .success else { return nil }
  return value
}

let app = AXUIElementCreateApplication(pid)
guard let main = attribute(app, kAXMainWindowAttribute), CFGetTypeID(main) == AXUIElementGetTypeID(),
      let focused = attribute(app, kAXFocusedWindowAttribute), CFEqual(main, focused) else {
  refuse("expected a focused main window")
}
let window = main as! AXUIElement
guard attribute(window, kAXIdentifierAttribute) as? String == args[2],
      attribute(window, kAXMinimizedAttribute) as? Bool == false else {
  refuse("the requested window is unavailable")
}

var origin = CGPoint.zero
var size = CGSize.zero
guard let position = attribute(window, kAXPositionAttribute), CFGetTypeID(position) == AXValueGetTypeID(),
      let dimensions = attribute(window, kAXSizeAttribute), CFGetTypeID(dimensions) == AXValueGetTypeID(),
      AXValueGetValue(position as! AXValue, .cgPoint, &origin),
      AXValueGetValue(dimensions as! AXValue, .cgSize, &size),
      !arcMod.isTerminated, NSWorkspace.shared.frontmostApplication?.processIdentifier == pid,
      let current = attribute(app, kAXMainWindowAttribute), CFEqual(main, current),
      let focus = attribute(app, kAXFocusedWindowAttribute), CFEqual(main, focus) else {
  refuse("window changed or frame unavailable")
}
print(String(format: "pid=%d frame=(%.1f,%.1f %.1fx%.1f)", pid, origin.x, origin.y, size.width, size.height))
