// Draws the README banner. Needs macOS 15 or later.
// Usage: swift scripts/make-banner.swift build/icon.png docs/banner.png
import ImageIO
import SwiftUI

let size = CGSize(width: 1280, height: 480)
let paper = Color(hex: 0xfffdf5)
let blue = Color(hex: 0x3139fb)
let ink = Color(hex: 0x17162b)

extension Color {
  init(hex: UInt32) {
    self.init(.sRGB, red: Double(hex >> 16 & 255) / 255, green: Double(hex >> 8 & 255) / 255, blue: Double(hex & 255) / 255)
  }
}

// Seeded, so every run draws the same file
struct Grain: View {
  static let tile: CGImage = {
    var seed: UInt64 = 7
    let bytes = (0..<256 * 256).map { _ -> UInt8 in
      seed = seed &* 6364136223846793005 &+ 1442695040888963407
      return UInt8(seed >> 56)
    }
    return CGImage(width: 256, height: 256, bitsPerComponent: 8, bitsPerPixel: 8, bytesPerRow: 256, space: CGColorSpaceCreateDeviceGray(), bitmapInfo: [], provider: CGDataProvider(data: Data(bytes) as CFData)!, decode: nil, shouldInterpolate: false, intent: .defaultIntent)!
  }()
  var opacity = 0.1
  var body: some View { Image(decorative: Grain.tile, scale: 1.6).resizable(resizingMode: .tile).blendMode(.overlay).opacity(opacity) }
}

struct Scallops: Shape {
  func path(in rect: CGRect) -> Path {
    let step = 16.0
    var path = Path()
    path.move(to: CGPoint(x: 0, y: rect.maxY))
    path.addLine(to: CGPoint(x: 0, y: step / 2))
    for x in stride(from: 0.0, to: rect.maxX, by: step) {
      path.addArc(center: CGPoint(x: x + step / 2, y: step / 2), radius: step / 2, startAngle: .degrees(180), endAngle: .degrees(0), clockwise: false)
    }
    path.addLine(to: CGPoint(x: rect.maxX, y: rect.maxY))
    path.closeSubpath()
    return path
  }
}

struct Hill: Shape {
  var points: [Double]
  func path(in rect: CGRect) -> Path {
    let step = rect.width / Double(points.count - 1)
    let at = { (i: Int) in CGPoint(x: Double(i) * step, y: points[i] * rect.height) }
    var path = Path()
    path.move(to: at(0))
    for i in 1..<points.count {
      let from = at(i - 1), to = at(i)
      path.addCurve(to: to, control1: CGPoint(x: from.x + step / 2, y: from.y), control2: CGPoint(x: to.x - step / 2, y: to.y))
    }
    path.addLine(to: CGPoint(x: rect.maxX, y: rect.maxY))
    path.addLine(to: CGPoint(x: 0, y: rect.maxY))
    path.closeSubpath()
    return path
  }
}

struct Landscape: View {
  func hill(_ points: [Double], _ top: UInt32, _ bottom: UInt32) -> some View {
    Hill(points: points).fill(LinearGradient(colors: [Color(hex: top), Color(hex: bottom)], startPoint: UnitPoint(x: 0.5, y: 0.4), endPoint: .bottom))
  }
  var body: some View {
    ZStack {
      LinearGradient(stops: [.init(color: Color(hex: 0x5b8cff), location: 0), .init(color: Color(hex: 0xa9c3ff), location: 0.3), .init(color: Color(hex: 0xffd3c9), location: 0.56), .init(color: Color(hex: 0xffb199), location: 0.72)], startPoint: .top, endPoint: .bottom)
      Circle().fill(RadialGradient(colors: [Color(hex: 0xfff3d6).opacity(0.9), Color(hex: 0xffd9b8).opacity(0)], center: .center, startRadius: 20, endRadius: 170)).frame(width: 340).position(x: 306, y: 232)
      Circle().fill(Color(hex: 0xfff6e2)).frame(width: 84).position(x: 306, y: 232)
      hill([0.60, 0.50, 0.59, 0.51], 0xc9a3e6, 0xf2a9b4)
      hill([0.58, 0.68, 0.61, 0.69], 0x8d7bf0, 0xc08ae0)
      hill([0.79, 0.69, 0.80, 0.70], 0x4a4df5, 0x7a5fe8)
      hill([0.79, 0.90, 0.80, 0.90], 0x2404aa, 0x1b0480)
      Grain(opacity: 0.12)
    }
  }
}

struct Folder: View {
  var color: Color
  var body: some View {
    ZStack(alignment: .topLeading) {
      RoundedRectangle(cornerRadius: 2, style: .continuous).fill(color).frame(width: 8, height: 6)
      RoundedRectangle(cornerRadius: 3, style: .continuous).fill(color).frame(width: 17, height: 11).offset(y: 2.5)
    }
    .frame(width: 17, height: 14, alignment: .topLeading)
  }
}

// Made-up site icons
struct Favicon: View {
  var kind: Int
  var side = 17.0
  let colors: [UInt32] = [0xfb3a4d, 0x3139fb, 0x12b886, 0xffb020, 0x17162b, 0xf25e9b]
  var body: some View {
    ZStack {
      RoundedRectangle(cornerRadius: side * 0.27, style: .continuous).fill(Color(hex: colors[kind]))
      switch kind {
      case 0: Circle().fill(.white).padding(side * 0.27)
      case 1: Circle().trim(from: 0.5, to: 1).stroke(.white, style: StrokeStyle(lineWidth: side * 0.15, lineCap: .round)).padding(side * 0.25).offset(y: side * 0.13)
      case 2: RoundedRectangle(cornerRadius: side * 0.08).fill(.white).padding(side * 0.29).rotationEffect(.degrees(45))
      case 3: HStack(spacing: side * 0.1) { ForEach([0.3, 0.54, 0.4], id: \.self) { Capsule().fill(.white).frame(width: side * 0.12, height: side * $0) } }
      case 4: Circle().strokeBorder(.white, lineWidth: side * 0.13).padding(side * 0.23)
      default: VStack(spacing: side * 0.11) { ForEach([0.52, 0.36], id: \.self) { Capsule().fill(.white).frame(width: side * $0, height: side * 0.12) } }
      }
    }
    .frame(width: side, height: side)
  }
}

struct Row<Icon: View>: View {
  var title: String
  var indent = 0.0
  var selected = false
  @ViewBuilder var icon: Icon
  var body: some View {
    HStack(spacing: 9) {
      icon.frame(width: 17)
      Text(title).font(.system(size: 13, weight: .medium)).foregroundStyle(ink.opacity(selected ? 1 : 0.8))
      Spacer(minLength: 0)
    }
    .padding(.leading, 10 + indent)
    .frame(width: 188, height: 33)
    .background { if selected { RoundedRectangle(cornerRadius: 9, style: .continuous).fill(.white.opacity(0.95)).shadow(color: ink.opacity(0.14), radius: 2, y: 1) } }
  }
}

struct Sidebar: View {
  var body: some View {
    VStack(alignment: .leading, spacing: 0) {
      HStack(spacing: 7) {
        ForEach([0xff5f57, 0xfebc2e, 0x28c840] as [UInt32], id: \.self) { Circle().fill(Color(hex: $0)).frame(width: 11, height: 11) }
      }
      .padding(.leading, 6).frame(height: 24)
      Text("example.com").font(.system(size: 13, weight: .medium)).foregroundStyle(ink.opacity(0.62)).padding(.leading, 12)
        .frame(width: 188, height: 34, alignment: .leading).background(RoundedRectangle(cornerRadius: 10, style: .continuous).fill(.white.opacity(0.34))).padding(.top, 9)
      HStack(spacing: 6) {
        ForEach([0, 3, 2, 4], id: \.self) { Favicon(kind: $0).frame(width: 42.5, height: 38).background(RoundedRectangle(cornerRadius: 10, style: .continuous).fill(.white.opacity(0.4))) }
      }
      .padding(.top, 7)
      Text("Personal").font(.system(size: 12, weight: .semibold)).foregroundStyle(ink.opacity(0.48)).padding(.leading, 10).padding(.top, 15).padding(.bottom, 5)
      Row(title: "Weekend plans") { Folder(color: blue) }
      Row(title: "Cabins", indent: 18) { Favicon(kind: 5) }
      Row(title: "Trail maps", indent: 18) { Favicon(kind: 2) }
      Row(title: "Recipes") { Folder(color: Color(hex: 0xfb3a4d)) }
      Rectangle().fill(ink.opacity(0.13)).frame(width: 168, height: 1).padding(.leading, 10).padding(.vertical, 8)
      Row(title: "Golden hour", selected: true) { Favicon(kind: 1) }
      Row(title: "Reading list") { Favicon(kind: 4) }
    }
  }
}

struct CommandBar: View {
  var body: some View {
    HStack(spacing: 12) {
      ZStack {
        Circle().strokeBorder(ink.opacity(0.55), lineWidth: 2).frame(width: 14, height: 14).offset(x: -1.5, y: -1.5)
        Capsule().fill(ink.opacity(0.55)).frame(width: 2, height: 7).rotationEffect(.degrees(-45)).offset(x: 6, y: 6)
      }
      .frame(width: 18, height: 18)
      HStack(spacing: 3) {
        Capsule().fill(blue).frame(width: 2, height: 21)
        Text("Search or Enter URL…").font(.system(size: 17, weight: .regular)).foregroundStyle(ink.opacity(0.42))
      }
      Spacer(minLength: 0)
    }
    .padding(.horizontal, 18)
    .frame(width: 330, height: 54)
    .background(RoundedRectangle(cornerRadius: 15, style: .continuous).fill(.white.opacity(0.97)))
    .overlay(RoundedRectangle(cornerRadius: 15, style: .continuous).strokeBorder(ink.opacity(0.07), lineWidth: 1))
    .shadow(color: Color(hex: 0x1b0480).opacity(0.3), radius: 22, y: 12)
  }
}

struct Window: View {
  let shape = RoundedRectangle(cornerRadius: 18, style: .continuous)
  var body: some View {
    HStack(alignment: .top, spacing: 10) {
      Sidebar().padding(.top, 2)
      ZStack {
        Landscape()
        CommandBar().position(x: 219, y: 116)
      }
      .frame(width: 438, height: 440)
      .clipShape(RoundedRectangle(cornerRadius: 11, style: .continuous))
      .shadow(color: ink.opacity(0.2), radius: 5, y: 1)
    }
    .padding(10)
    .background {
      ZStack {
        MeshGradient(width: 3, height: 3, points: [[0, 0], [0.5, 0], [1, 0], [0, 0.5], [0.4, 0.5], [1, 0.5], [0, 1], [0.5, 1], [1, 1]], colors: [
          Color(hex: 0xffc4b5), Color(hex: 0xffc9d6), Color(hex: 0xb9ccff),
          Color(hex: 0xf3b6da), Color(hex: 0xd5b8f5), Color(hex: 0x9db6ff),
          Color(hex: 0xb3a8fb), Color(hex: 0x9aa5ff), Color(hex: 0x8fa0ff)
        ])
        Grain()
      }
    }
    .clipShape(shape)
    .overlay(shape.strokeBorder(.white.opacity(0.4), lineWidth: 1))
    .background(shape.fill(.white).shadow(color: Color(hex: 0x1b0480).opacity(0.3), radius: 34, y: 16))
  }
}

struct Banner: View {
  let icon: CGImage
  var body: some View {
    ZStack(alignment: .topLeading) {
      paper
      ZStack { blue; Grain(opacity: 0.14) }.frame(width: size.width, height: 58).clipShape(Scallops()).offset(y: size.height - 58)
      Window().offset(x: 566, y: 50)
      VStack(alignment: .leading, spacing: 0) {
        // The artwork has a transparent margin.
        Image(decorative: icon, scale: 1).resizable().interpolation(.high).frame(width: 124, height: 124).padding(.leading, -12)
          .shadow(color: ink.opacity(0.14), radius: 9, y: 5)
        Text("OpenArc").font(.system(size: 104, weight: .black)).tracking(-3.6).foregroundStyle(blue).padding(.top, -2)
        Text("The Open Arc browser").font(.system(size: 31, weight: .bold)).tracking(-0.7).foregroundStyle(ink).padding(.top, 2)
      }
      .frame(height: size.height - 58)
      .padding(.leading, 72)
    }
    .frame(width: size.width, height: size.height, alignment: .topLeading)
    .clipShape(RoundedRectangle(cornerRadius: 28, style: .continuous))
    .environment(\.colorScheme, .light)
  }
}

let args = CommandLine.arguments
guard args.count == 3, let source = CGImageSourceCreateWithURL(URL(fileURLWithPath: args[1]) as CFURL, nil), let icon = CGImageSourceCreateImageAtIndex(source, 0, nil) else {
  print("Usage: swift scripts/make-banner.swift build/icon.png docs/banner.png")
  exit(1)
}
MainActor.assumeIsolated {
  let renderer = ImageRenderer(content: Banner(icon: icon))
  renderer.scale = 1.6
  guard let image = renderer.cgImage, let out = CGImageDestinationCreateWithURL(URL(fileURLWithPath: args[2]) as CFURL, "public.png" as CFString, 1, nil) else { exit(1) }
  CGImageDestinationAddImage(out, image, nil)
  exit(CGImageDestinationFinalize(out) ? 0 : 1)
}
