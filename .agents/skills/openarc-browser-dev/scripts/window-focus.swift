// Only operate on the foreground packaged fixture. Never post keyboard events system-wide.
import AppKit
import CoreGraphics

let args = CommandLine.arguments
guard args.count == 6, let pid = Int32(args[1]), pid > 1, UInt16(args[4]) != nil,
      let front = NSWorkspace.shared.frontmostApplication,
      front.processIdentifier == pid, front.bundleIdentifier == "com.openarc.browser",
      front.bundleURL?.resolvingSymlinksInPath().path == URL(fileURLWithPath: args[2]).resolvingSymlinksInPath().path,
      CGPreflightPostEventAccess(), AXIsProcessTrusted() else { exit(2) }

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

func foreground() {
  guard NSWorkspace.shared.frontmostApplication?.processIdentifier == pid else { exit(4) }
}
func get(_ el: AXUIElement, _ attr: String) -> CFTypeRef? {
  var value: CFTypeRef?
  AXUIElementCopyAttributeValue(el, attr as CFString, &value)
  return value
}
let app = AXUIElementCreateApplication(pid)
let action = args[5]
foreground()
if action.hasPrefix("raise-") {
  let title = "Focus " + action.dropFirst(6)
  let windows = get(app, "AXWindows") as? [AXUIElement] ?? []
  guard let window = windows.first(where: { get($0, "AXTitle") as? String == title }) else { exit(5) }
  foreground()
  guard AXUIElementPerformAction(window, kAXRaiseAction as CFString) == .success else { exit(6) }
} else if action == "cancel" {
  guard let f = get(app, "AXFocusedWindow") else { exit(9) }
  let sheet = f as! AXUIElement
  guard get(sheet, "AXRole") as? String == "AXSheet" else { exit(10) }
  func cancelButton(_ el: AXUIElement, _ depth: Int) -> AXUIElement? {
    if depth > 8 { return nil }
    let role = get(el, "AXRole") as? String ?? ""
    if role == "AXButton" && get(el, "AXTitle") as? String == "Cancel" { return el }
    if !["AXSheet", "AXGroup", "AXSplitGroup", "AXDialog", "AXWindow"].contains(role) { return nil }
    for child in get(el, "AXChildren") as? [AXUIElement] ?? [] {
      if let button = cancelButton(child, depth + 1) { return button }
    }
    return nil
  }
  if let button = cancelButton(sheet, 0) {
    foreground()
    guard AXUIElementPerformAction(button, kAXPressAction as CFString) == .success else { exit(11) }
  } else {
    foreground()
    guard AXUIElementPerformAction(sheet, kAXCancelAction as CFString) == .success else { exit(12) }
  }
} else if action == "status" {
  if let f = get(app, "AXFocusedWindow") {
    let el = f as! AXUIElement
    print("key", get(el, "AXRole") ?? "?" as CFString)
  }
  for w in get(app, "AXWindows") as? [AXUIElement] ?? [] {
    let title = get(w, "AXTitle") as? String ?? ""
    let label = ["Focus A", "Focus B", "Focus C", "Settings"].contains(title) ? title : "other"
    let active = get(w, "AXMain") as? Bool ?? false
    let sheet = (get(w, "AXChildren") as? [AXUIElement] ?? []).contains { get($0, "AXRole") as? String == "AXSheet" }
    print(label, active, sheet)
  }
} else if action == "image" || action == "delete" {
  let title = action == "image" ? "Save Image As…" : "Delete Space"
  var roots = get(app, "AXChildren") as? [AXUIElement] ?? []
  for field in ["AXFocusedUIElement", "AXFocusedWindow", "AXShownMenuUIElement"] {
    if let f = get(app,field) { roots.append(f as! AXUIElement) }
  }
  var menus = [AXUIElement]()
  for el in roots {
    let role = get(el, "AXRole") as? String ?? ""
    if role == "AXMenu" { menus.append(el) }
    if role == "AXMenuItem", let parent = get(el, "AXParent") { menus.append(parent as! AXUIElement) }
    if let menu = get(el, "AXShownMenuUIElement") { menus.append(menu as! AXUIElement) }
    for c in get(el, "AXChildren") as? [AXUIElement] ?? [] {
      if get(c, "AXRole") as? String == "AXMenu" { menus.append(c) }
    }
  }
  for menu in menus {
    for item in get(menu, "AXChildren") as? [AXUIElement] ?? [] {
      if get(item, "AXTitle") as? String == title {
        foreground()
        guard AXUIElementPerformAction(item, kAXPressAction as CFString) == .success else { exit(13) }
        print("selected")
        exit(0)
      }
    }
  }
  print("missing")
} else {
  let keys: [String: (CGKeyCode, CGEventFlags)] = [
    "x": (7, []), "y": (16, []), "z": (6, []), "escape": (53, []),
    "new": (45, .maskCommand), "tab": (17, .maskCommand), "cycle": (50, .maskCommand), "save": (1, [.maskCommand, .maskShift]),
    "settings": (43, .maskCommand), "next": (48, []), "reload": (15, .maskCommand),
    "first-tab": (18, .maskCommand), "last-tab": (25, .maskCommand),
    "close": (13, .maskCommand), "close-window": (13, [.maskCommand, .maskShift])
  ]
  guard let (code, flags) = keys[action], let source = CGEventSource(stateID: .privateState) else { exit(7) }
  for down in [true, false] {
    foreground()
    guard let event = CGEvent(keyboardEventSource: source, virtualKey: code, keyDown: down) else { exit(8) }
    event.flags = flags
    event.postToPid(pid)
    usleep(30000)
  }
}
