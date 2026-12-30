// Draws the disk image window's background: swift scripts/make-dmg-background.swift
// It is 32 pt shorter than the window in electron-builder.yml, the height of Finder's title bar. A taller picture makes Finder scroll.
import AppKit

let size = CGSize(width: 540, height: 348)
// The icons sit at x 140 and 400 on this line, so the arrow is centered between them.
let center = CGPoint(x: size.width / 2, y: 160)

func draw(_ scale: CGFloat) -> NSBitmapImageRep {
  let ctx = CGContext(data: nil, width: Int(size.width * scale), height: Int(size.height * scale), bitsPerComponent: 8, bytesPerRow: 0, space: CGColorSpace(name: CGColorSpace.sRGB)!, bitmapInfo: CGImageAlphaInfo.noneSkipLast.rawValue)!
  ctx.scaleBy(x: scale, y: scale)
  ctx.translateBy(x: 0, y: size.height)
  ctx.scaleBy(x: 1, y: -1)
  ctx.setFillColor(CGColor(srgbRed: 0.945, green: 0.945, blue: 0.953, alpha: 1))
  ctx.fill(CGRect(origin: .zero, size: size))
  ctx.setStrokeColor(CGColor(srgbRed: 0.56, green: 0.57, blue: 0.6, alpha: 1))
  ctx.setLineWidth(3.5)
  ctx.setLineCap(.round)
  ctx.setLineJoin(.round)
  ctx.move(to: CGPoint(x: center.x - 24, y: center.y))
  ctx.addLine(to: CGPoint(x: center.x + 24, y: center.y))
  ctx.move(to: CGPoint(x: center.x + 11, y: center.y - 13))
  ctx.addLine(to: CGPoint(x: center.x + 24, y: center.y))
  ctx.addLine(to: CGPoint(x: center.x + 11, y: center.y + 13))
  ctx.strokePath()
  let rep = NSBitmapImageRep(cgImage: ctx.makeImage()!)
  rep.size = size
  return rep
}

let data = NSBitmapImageRep.representationOfImageReps(in: [draw(1), draw(2)], using: .tiff, properties: [.compressionMethod: NSBitmapImageRep.TIFFCompression.lzw.rawValue])!
try data.write(to: URL(fileURLWithPath: "build/dmg-background.tiff"))
