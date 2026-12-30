// Run pnpm icon to regenerate the OpenArc icon and the macOS icon set.
// Usage: make-icon.swift <output.png>
import SwiftUI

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

func tileShape(_ radius: CGFloat) -> CGPath {
  RoundedRectangle(cornerRadius: radius, style: .continuous).path(in: tileRect).cgPath
}

// The tile is 824 px, centered in a 1024 px canvas. macOS 26 and later crop app icons to `cropped`.
// The tile reaches past its corners, or the shadow shows there as a dark edge at Dock sizes.
let tileRect = CGRect(x: 100, y: 100, width: 824, height: 824)
let cropped = tileShape(214)
let tile = tileShape(196)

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

let letter = CGMutablePath()
letter.move(to: leftFoot)
letter.addLine(to: apex)
letter.addLine(to: rightFoot)

// Expanding the inset stroke also rounds the inner corner of the A.
let insetLegs = band(letter, legW - 12)
let legs = insetLegs.union(band(insetLegs, 12))

// Dark line art over iridescent foil.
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
  let frame = cropped.subtracting(band(cropped, 76))
  ctx.saveGState()
  ctx.addPath(tile)
  ctx.addPath(frame)
  ctx.clip(using: .evenOdd)
  ctx.setBlendMode(.multiply)
  ctx.setFillColor(color(0x9bb7b4, 0.42))
  ctx.fill(tileRect)
  ctx.restoreGState()
  fill(band(frame, line - 2), ink)

  // The ring is as thick as the legs of the A.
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

drawHologram()

let rep = NSBitmapImageRep(cgImage: ctx.makeImage()!)
let png = rep.representation(using: .png, properties: [:])!
let out = URL(fileURLWithPath: CommandLine.arguments.count > 1 ? CommandLine.arguments[1] : "build/icon.png")
try FileManager.default.createDirectory(at: out.deletingLastPathComponent(), withIntermediateDirectories: true)
try png.write(to: out)
print("wrote \(out.path)")
