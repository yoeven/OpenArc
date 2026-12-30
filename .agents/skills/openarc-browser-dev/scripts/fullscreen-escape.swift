// Development-only helper. Never post keys system-wide or to another Electron app.
import AppKit
import CoreGraphics

let args = CommandLine.arguments
guard args.count == 6, let code = ["escape": 53, "enter": 36][args[5]], let pid = Int32(args[1]), pid > 1, UInt16(args[4]) != nil,
      let front = NSWorkspace.shared.frontmostApplication,
      front.processIdentifier == pid, front.bundleIdentifier == "com.github.Electron",
      front.bundleURL?.resolvingSymlinksInPath().path == URL(fileURLWithPath: args[2]).resolvingSymlinksInPath().path,
      CGPreflightPostEventAccess(), let source = CGEventSource(stateID: .privateState) else { exit(2) }

let process = Process()
let output = Pipe()
process.executableURL = URL(fileURLWithPath: "/bin/ps")
process.arguments = ["-ww", "-p", String(pid), "-o", "command="]
process.standardOutput = output
try process.run()
let command = String(decoding: output.fileHandleForReading.readDataToEndOfFile(), as: UTF8.self)
process.waitUntilExit()
guard process.terminationStatus == 0, command.contains(" --oa-isolated-test "),
      command.contains(" --use-mock-keychain "), command.contains(" --oa-visible-test=" + args[4] + " "),
      command.contains(" --remote-debugging-port=" + args[4] + " "),
      command.contains(" --user-data-dir=" + args[3] + " ") else { exit(3) }

for down in [true, false] {
  guard NSWorkspace.shared.frontmostApplication?.processIdentifier == pid,
        let event = CGEvent(keyboardEventSource: source, virtualKey: CGKeyCode(code), keyDown: down) else { exit(4) }
  event.flags = []
  event.postToPid(pid)
  usleep(32000)
}
