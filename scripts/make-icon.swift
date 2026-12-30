// Run pnpm icon to regenerate both OpenArc masters and the macOS icon set.
// Usage: make-icon.swift <output.png> [hologram|classic]
import AppKit

let space = CGColorSpace(name: CGColorSpace.sRGB)!
let ctx = CGContext(data: nil, width: 1024, height: 1024, bitsPerComponent: 8, bytesPerRow: 0, space: space, bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue)!
ctx.translateBy(x: 0, y: 1024)
ctx.scaleBy(x: 1, y: -1)

func color(_ rgb: Int, _ alpha: CGFloat = 1) -> CGColor {
  CGColor(srgbRed: CGFloat(rgb >> 16) / 255, green: CGFloat(rgb >> 8 & 255) / 255, blue: CGFloat(rgb & 255) / 255, alpha: alpha)
}

func fill(_ path: CGPath, _ paint: CGColor) {
  ctx.addPath(path)
  ctx.setFillColor(paint)
  ctx.fillPath()
}

func band(_ path: CGPath, _ width: CGFloat) -> CGPath {
  path.copy(strokingWithWidth: width, lineCap: .round, lineJoin: .round, miterLimit: 1)
}

func rounded(_ rect: CGRect, _ radius: CGFloat) -> CGPath {
  CGPath(roundedRect: rect, cornerWidth: radius, cornerHeight: radius, transform: nil)
}

// The tile is 824 px, centered in a 1024 px canvas. ArcMod's icon has the same plain round corners.
let tileRect = CGRect(x: 100, y: 100, width: 824, height: 824)
let tile = rounded(tileRect, 184)

ctx.saveGState()
ctx.addRect(CGRect(x: 0, y: 0, width: 1024, height: 1024))
ctx.addPath(tile)
ctx.clip(using: .evenOdd)
ctx.setShadow(offset: CGSize(width: 0, height: -12), blur: 24, color: color(0, 0.30))
fill(tile, color(0, 1))
ctx.restoreGState()

let cx: CGFloat = 512
let apex = CGPoint(x: cx, y: 260)
let leftFoot = CGPoint(x: cx - 181, y: 736)
let rightFoot = CGPoint(x: cx + 181, y: 736)
let legW: CGFloat = 128
let circleR: CGFloat = 238
let ringW: CGFloat = 92
// Keep the lower crossing at y=727 so the base of the A stays in the exact same position.
let circleCY: CGFloat = 727 - ringW / 2 - circleR
let borderW: CGFloat = 29

let letter = CGMutablePath()
letter.move(to: leftFoot)
letter.addLine(to: apex)
letter.addLine(to: rightFoot)

let leftLegLine = CGMutablePath()
leftLegLine.move(to: leftFoot)
leftLegLine.addLine(to: apex)

let rightLegLine = CGMutablePath()
rightLegLine.move(to: apex)
rightLegLine.addLine(to: rightFoot)

let circle = CGPath(ellipseIn: CGRect(x: cx - circleR, y: circleCY - circleR, width: circleR * 2, height: circleR * 2), transform: nil)
// Expanding the inset stroke also rounds the inner corner of the A.
let insetLegs = band(letter, legW - 12)
let legs = insetLegs.union(band(insetLegs, 12))
let leftLeg = band(leftLegLine, legW)
let rightLeg = band(rightLegLine, legW)
let ring = band(circle, ringW)

// White sticker with the colored mark.
func drawClassic() {
  // Arc-matched translucent frosted glass.
  let innerTile = rounded(tileRect.insetBy(dx: 22, dy: 22), 162)
  ctx.saveGState()
  ctx.addPath(tile)
  ctx.clip()
  let glass = CGGradient(colorsSpace: space, colors: [color(0xffffff, 0.51), color(0xffffff, 0.75)] as CFArray, locations: [0, 1])!
  ctx.drawLinearGradient(glass, start: CGPoint(x: 512, y: 100), end: CGPoint(x: 512, y: 924), options: [])
  ctx.addPath(tile)
  ctx.addPath(innerTile)
  ctx.setFillColor(color(0xffffff, 0.17))
  ctx.fillPath(using: .evenOdd)
  ctx.restoreGState()


  // Solid white die-cut sticker backing with a single outer drop shadow.
  ctx.saveGState()
  ctx.setShadow(offset: CGSize(width: 0, height: -14), blur: 36, color: color(0, 0.24))
  ctx.beginTransparencyLayer(auxiliaryInfo: nil)
  fill(circle, color(0xffffff))
  fill(band(letter, legW + borderW * 2), color(0xffffff))
  fill(band(circle, ringW + borderW * 2), color(0xffffff))
  ctx.endTransparencyLayer()
  ctx.restoreGState()

  let coral = color(0xff6378)
  let indigo = color(0x1a007f)
  let blue = color(0x1942cd)
  let blueOverlap = color(0x0229c0)
  let pinkCurve = color(0xff9396)
  let coralOverlap = color(0xed4a5f)

  // Color split on the ring is hidden behind the coral apex at top and right leg at bottom.
  let rightHalfSplit = CGMutablePath()
  rightHalfSplit.move(to: CGPoint(x: cx, y: 0))
  rightHalfSplit.addLine(to: apex)
  rightHalfSplit.addLine(to: rightFoot)
  rightHalfSplit.addLine(to: CGPoint(x: 1024, y: 1024))
  rightHalfSplit.addLine(to: CGPoint(x: 1024, y: 0))
  rightHalfSplit.closeSubpath()

  // Slice through the open white crescents (above both lower crossings) so no mask edge touches an overlap.
  let splitY: CGFloat = 440

  let lowerLeftMask = CGMutablePath()
  lowerLeftMask.addRect(CGRect(x: 0, y: splitY, width: cx, height: 1024 - splitY))

  let lowerRightMask = CGMutablePath()
  lowerRightMask.addRect(CGRect(x: cx, y: splitY, width: 1024 - cx, height: 1024 - splitY))

  let notLowerLeft = CGMutablePath()
  notLowerLeft.addRect(CGRect(x: 0, y: 0, width: 1024, height: splitY))
  notLowerLeft.addRect(CGRect(x: cx, y: splitY, width: 1024 - cx, height: 1024 - splitY))

  fill(ring, blue)
  ctx.saveGState()
  ctx.addPath(rightHalfSplit)
  ctx.clip()
  fill(ring, pinkCurve)
  ctx.restoreGState()

  // Smoothly blend blue to salmon across the upper arc arching above the coral apex.
  ctx.saveGState()
  ctx.addPath(ring)
  ctx.clip()
  ctx.clip(to: CGRect(x: 0, y: 0, width: 1024, height: circleCY))
  let topBlend = CGGradient(colorsSpace: space, colors: [blue, pinkCurve] as CFArray, locations: [0, 1])!
  ctx.drawLinearGradient(topBlend, start: CGPoint(x: cx - 75, y: 200), end: CGPoint(x: cx + 75, y: 200), options: [.drawsBeforeStartLocation, .drawsAfterEndLocation])
  ctx.restoreGState()

  // Soft shadow cast by the coral apex and right leg onto the ring behind them.
  ctx.saveGState()
  ctx.addPath(ring)
  ctx.clip()
  ctx.addPath(notLowerLeft)
  ctx.clip()
  ctx.setShadow(offset: CGSize(width: -5, height: -8), blur: 20, color: color(0x5a0018, 0.22))
  fill(legs, coral)
  ctx.restoreGState()

  // Full A: coral everywhere except the indigo lower-left foot outside the circle.
  ctx.saveGState()
  ctx.addPath(legs)
  ctx.clip()
  ctx.setFillColor(coral)
  ctx.fill(CGRect(x: 0, y: 0, width: 1024, height: 1024))
  ctx.saveGState()
  ctx.addPath(lowerLeftMask)
  ctx.clip()
  ctx.addRect(CGRect(x: 0, y: 0, width: 1024, height: 1024))
  ctx.addPath(circle)
  ctx.clip(using: .evenOdd)
  ctx.setFillColor(indigo)
  ctx.fill(CGRect(x: 0, y: 0, width: 1024, height: 1024))
  ctx.restoreGState()
  ctx.restoreGState()

  // Translucent deeper-coral overlap where the right leg crosses in front of the ring.
  ctx.saveGState()
  ctx.addPath(rightLeg)
  ctx.clip()
  ctx.addPath(lowerRightMask)
  ctx.clip()
  ctx.setShadow(offset: .zero, blur: 5, color: color(0xed4a5f, 0.45))
  fill(ring, coralOverlap)
  ctx.restoreGState()

  // Soft shadow cast by the lower-left blue arc onto the left leg behind it.
  ctx.saveGState()
  ctx.addPath(leftLeg)
  ctx.clip()
  ctx.addPath(lowerLeftMask)
  ctx.clip()
  ctx.setShadow(offset: CGSize(width: 2, height: -6), blur: 16, color: color(0x000a44, 0.25))
  fill(ring, blue)
  ctx.restoreGState()

  // Lower-left blue arc passes in front of the left leg with a translucent cobalt overlap.
  ctx.saveGState()
  ctx.addPath(lowerLeftMask)
  ctx.clip()
  fill(ring, blue)
  ctx.addPath(ring)
  ctx.clip()
  ctx.setShadow(offset: .zero, blur: 5, color: color(0x0229c0, 0.5))
  fill(leftLeg, blueOverlap)
  ctx.restoreGState()
}

// Dark line art of the same mark over iridescent foil.
func drawHologram() {
  func foil() {
    let base = CGGradient(colorsSpace: space, colors: [color(0x9fe6d2), color(0xe9f3ee), color(0xf6dfe2), color(0xaee6cb), color(0x8fd3dc)] as CFArray, locations: [0, 0.3, 0.52, 0.74, 1])!
    ctx.drawLinearGradient(base, start: CGPoint(x: 130, y: 200), end: CGPoint(x: 900, y: 860), options: [.drawsBeforeStartLocation, .drawsAfterEndLocation])
    let pools: [(CGFloat, CGFloat, CGFloat, Int, CGFloat)] = [
      (850, 150, 380, 0xffb9c6, 0.95), (380, 330, 330, 0xf4f1f1, 0.85), (900, 520, 260, 0x86dfb4, 0.75), (190, 880, 430, 0x7ea4f2, 0.95),
      (560, 930, 300, 0x5fcdb4, 0.8), (930, 850, 280, 0xe59db4, 0.9), (110, 430, 260, 0x7fe0c4, 0.7), (520, 640, 230, 0x93dcec, 0.7)
    ]
    for (x, y, radius, rgb, alpha) in pools {
      let pool = CGGradient(colorsSpace: space, colors: [color(rgb, alpha), color(rgb, alpha * 0.55), color(rgb, 0)] as CFArray, locations: [0, 0.45, 1])!
      ctx.drawRadialGradient(pool, startCenter: CGPoint(x: x, y: y), startRadius: 0, endCenter: CGPoint(x: x, y: y), endRadius: radius, options: [])
    }
  }
  let ink = color(0x101214)
  let line: CGFloat = 24

  ctx.saveGState()
  ctx.addPath(tile)
  ctx.clip()
  foil()
  ctx.restoreGState()

  // The rim outside the frame is a shade deeper, like a cut foil edge.
  let frame = rounded(tileRect.insetBy(dx: 38, dy: 38), 150)
  ctx.saveGState()
  ctx.addPath(tile)
  ctx.addPath(frame)
  ctx.clip(using: .evenOdd)
  ctx.setBlendMode(.multiply)
  ctx.setFillColor(color(0x9bb7b4, 0.42))
  ctx.fill(tileRect)
  ctx.restoreGState()
  fill(band(frame, line - 2), ink)

  // Classic's A with a ring as thick as its legs. The ring grows outward and keeps its lower edge.
  let radius: CGFloat = 241
  let center = 727 - legW / 2 - radius
  let ring = band(CGPath(ellipseIn: CGRect(x: cx - radius, y: center - radius, width: radius * 2, height: radius * 2), transform: nil), legW)
  var place = CGAffineTransform(translationX: 512, y: 512).scaledBy(x: 0.86, y: 0.86).translatedBy(x: -512, y: -462.5)
  func outlined(_ path: CGPath) {
    let shape = path.copy(using: &place)!
    ctx.saveGState()
    ctx.addPath(shape)
    ctx.clip()
    foil()
    ctx.restoreGState()
    fill(band(shape, line), ink)
  }
  outlined(ring)
  outlined(legs)
  // The ring passes in front of the left leg. Whole pixels keep the clip edge invisible.
  ctx.saveGState()
  ctx.clip(to: CGRect(x: 0, y: 477, width: 512, height: 547))
  outlined(ring)
  ctx.restoreGState()

  ctx.saveGState()
  ctx.addPath(tile)
  ctx.clip()
  let sheen = CGGradient(colorsSpace: space, colors: [color(0xffffff, 0.24), color(0xffffff, 0)] as CFArray, locations: [0, 1])!
  ctx.drawLinearGradient(sheen, start: CGPoint(x: 512, y: 100), end: CGPoint(x: 512, y: 560), options: [])
  ctx.restoreGState()
}

if CommandLine.arguments.dropFirst(2).first == "classic" { drawClassic() } else { drawHologram() }

let rep = NSBitmapImageRep(cgImage: ctx.makeImage()!)
let png = rep.representation(using: .png, properties: [:])!
let out = URL(fileURLWithPath: CommandLine.arguments.count > 1 ? CommandLine.arguments[1] : "build/icon.png")
try FileManager.default.createDirectory(at: out.deletingLastPathComponent(), withIntermediateDirectories: true)
try png.write(to: out)
print("wrote \(out.path)")
