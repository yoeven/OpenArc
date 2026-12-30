import Cocoa

// allwins <isolated PID> <profile directory> — OpenArc PiP window geometry only.
let args = CommandLine.arguments
guard args.count == 3, let pid = pid_t(args[1]), pid > 1, args[2].hasPrefix("/"),
      let app = NSRunningApplication(processIdentifier: pid),
      let bundle = app.bundleIdentifier, ["com.openarc.browser", "com.github.Electron"].contains(bundle) else {
  print("REFUSED: expected an isolated OpenArc PID and absolute profile directory")
  exit(2)
}

let process = Process()
let output = Pipe()
process.executableURL = URL(fileURLWithPath: "/bin/ps")
process.arguments = ["-ww", "-p", String(pid), "-o", "command="]
process.standardOutput = output
try process.run()
let command = String(decoding: output.fileHandleForReading.readDataToEndOfFile(), as: UTF8.self).trimmingCharacters(in: .newlines) + " "
process.waitUntilExit()
guard process.terminationStatus == 0, command.contains(" --oa-isolated-test "),
      command.contains(" --use-mock-keychain "), command.contains(" --user-data-dir=" + args[2] + " "),
      !command.contains(" --type="), !app.isTerminated,
      let list = CGWindowListCopyWindowInfo(.optionAll, kCGNullWindowID) as? [[String: Any]] else {
  print("REFUSED: unable to verify the isolated process or its windows")
  exit(2)
}
for window in list where window[kCGWindowOwnerPID as String] as? pid_t == pid {
  guard !app.isTerminated, let id = window[kCGWindowNumber as String] as? Int,
        let layer = window[kCGWindowLayer as String] as? Int,
        let bounds = window[kCGWindowBounds as String] as? [String: Double] else { continue }
  let visible = window[kCGWindowIsOnscreen as String] as? Bool ?? false
  print(id, layer, visible, Int(bounds["X"] ?? 0), Int(bounds["Y"] ?? 0), Int(bounds["Width"] ?? 0), Int(bounds["Height"] ?? 0))
}
