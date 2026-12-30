import Cocoa
// ptr click <x> <y> | ptr drag <x0> <y0> <x1> <y1> [ms=600] [holdMs=150]: real pointer input with movement deltas.
let a = CommandLine.arguments
let src = CGEventSource(stateID: .hidSystemState)
func post(_ t: CGEventType, _ p: CGPoint, _ d: CGPoint = .zero) {
  let e = CGEvent(mouseEventSource: src, mouseType: t, mouseCursorPosition: p, mouseButton: .left)!
  e.setIntegerValueField(.mouseEventDeltaX, value: Int64(d.x.rounded())); e.setIntegerValueField(.mouseEventDeltaY, value: Int64(d.y.rounded()))
  if t == .leftMouseDown || t == .leftMouseUp { e.setIntegerValueField(.mouseEventClickState, value: 1) }
  e.post(tap: .cghidEventTap)
}
func glide(_ from: CGPoint, _ to: CGPoint, _ ms: Double, _ t: CGEventType) {
  let n = max(2, Int(ms / 8)); var last = from
  for i in 1...n {
    let k = Double(i) / Double(n)
    let p = CGPoint(x: from.x + (to.x - from.x) * k, y: from.y + (to.y - from.y) * k)
    post(t, p, CGPoint(x: p.x - last.x, y: p.y - last.y)); last = p; usleep(8000)
  }
}
let n = a.dropFirst(2).map { Double($0)! }
if a[1] == "click" {
  let p = CGPoint(x: n[0], y: n[1])
  post(.mouseMoved, CGPoint(x: p.x - 2, y: p.y - 2)); usleep(40000); post(.mouseMoved, p, CGPoint(x: 2, y: 2)); usleep(80000)
  post(.leftMouseDown, p); usleep(60000); post(.leftMouseUp, p); usleep(60000)
} else if a[1] == "drag" {
  let from = CGPoint(x: n[0], y: n[1]), to = CGPoint(x: n[2], y: n[3])
  let ms = n.count > 4 ? n[4] : 600, hold = n.count > 5 ? n[5] : 150
  glide(CGPoint(x: from.x - 6, y: from.y - 6), from, 120, .mouseMoved); usleep(150000)
  post(.leftMouseDown, from); usleep(120000)
  glide(from, to, ms, .leftMouseDragged); usleep(UInt32(hold * 1000))
  post(.leftMouseUp, to); usleep(80000)
}
