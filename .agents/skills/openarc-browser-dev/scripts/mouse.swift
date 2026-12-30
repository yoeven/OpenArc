import Cocoa
// mouse pos | mouse move <x> <y> | mouse front
let a = CommandLine.arguments
func pos() -> CGPoint { CGEvent(source: nil)!.location }
if a.count >= 2 && a[1] == "pos" { let p = pos(); print("\(Int(p.x)) \(Int(p.y))"); exit(0) }
if a.count >= 4 && a[1] == "move" {
  let to = CGPoint(x: Double(a[2])!, y: Double(a[3])!)
  let e = CGEvent(mouseEventSource: CGEventSource(stateID: .hidSystemState), mouseType: .mouseMoved, mouseCursorPosition: to, mouseButton: .left)!
  e.post(tap: .cghidEventTap); usleep(30000); exit(0)
}
if a.count >= 2 && a[1] == "front" { print(NSWorkspace.shared.frontmostApplication?.bundleIdentifier ?? "?"); exit(0) }
