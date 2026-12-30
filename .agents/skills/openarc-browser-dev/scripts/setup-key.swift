// Send a fixed test key to a verified, frontmost, isolated OpenArc process only.
import AppKit
import CoreGraphics

let args = CommandLine.arguments
guard args.count == 4, let pid = Int32(args[1]), pid > 0,
      let code = ["tab": 48, "enter": 36, "escape": 53, "down": 125, "a": 0][args[3]],
      let front = NSWorkspace.shared.frontmostApplication,
      front.processIdentifier == pid, front.bundleIdentifier == "com.openarc.browser",
      let bundle = front.bundleURL?.resolvingSymlinksInPath(),
      bundle.path == URL(fileURLWithPath: args[2]).resolvingSymlinksInPath().path,
      CGPreflightPostEventAccess(),
      let source = CGEventSource(stateID: .privateState) else { exit(2) }

for down in [true, false] {
  guard NSWorkspace.shared.frontmostApplication?.processIdentifier == pid,
        let event = CGEvent(keyboardEventSource: source, virtualKey: CGKeyCode(code), keyDown: down) else { exit(3) }
  event.flags = []
  event.postToPid(pid)
  usleep(32000)
}
