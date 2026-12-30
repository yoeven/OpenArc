import Cocoa
// curprobe <x0> <y0> <x1> <y1> [stepPx=1] [msPerStep=35]: glides the real pointer along the line in small moves (each
// carrying its delta) and prints, per step, the position and the cursor showing as <image size>@<hot spot>.
// On macOS 27: arrow 28x40@5,5, east-west resize 24x18@12,9, north-south 18x28@9,14, either diagonal 22x22@11,11.
let a = CommandLine.arguments.dropFirst().map { Double($0)! }
let from = CGPoint(x: a[0], y: a[1]), to = CGPoint(x: a[2], y: a[3])
let step = a.count > 4 ? a[4] : 1, ms = a.count > 5 ? a[5] : 35
let src = CGEventSource(stateID: .hidSystemState)
func move(_ p: CGPoint, _ d: CGPoint) {
  let e = CGEvent(mouseEventSource: src, mouseType: .mouseMoved, mouseCursorPosition: p, mouseButton: .left)!
  e.setIntegerValueField(.mouseEventDeltaX, value: Int64(d.x.rounded())); e.setIntegerValueField(.mouseEventDeltaY, value: Int64(d.y.rounded()))
  e.post(tap: .cghidEventTap)
}
func sig() -> String {
  guard let c = NSCursor.currentSystem else { return "none" }
  return "\(Int(c.image.size.width))x\(Int(c.image.size.height))@\(Int(c.hotSpot.x)),\(Int(c.hotSpot.y))"
}
let dist = hypot(to.x - from.x, to.y - from.y), n = max(1, Int(dist / step))
var last = from
move(CGPoint(x: from.x - (to.x - from.x) / Double(n) * 3, y: from.y - (to.y - from.y) / Double(n) * 3), .zero); usleep(60000)
for i in 0...n {
  let p = CGPoint(x: from.x + (to.x - from.x) * Double(i) / Double(n), y: from.y + (to.y - from.y) * Double(i) / Double(n))
  move(p, CGPoint(x: p.x - last.x, y: p.y - last.y)); last = p
  usleep(UInt32(ms * 1000))
  print(String(format: "%.1f %.1f", p.x, p.y), sig())
}
