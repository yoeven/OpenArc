// Draws the README banner in the icon's style. Needs macOS 15 or later.
// Usage: swift scripts/make-banner.swift build/icon.png docs/banner.png
import ImageIO
import SwiftUI

let size = CGSize(width: 1280, height: 480)
let ink = LinearGradient(colors: [Color(hex: 0x3a3b3d), Color(hex: 0x111214)], startPoint: .top, endPoint: .bottom)
let line = 5.0

extension Color {
  init(hex: UInt32) {
    self.init(.sRGB, red: Double(hex >> 16 & 255) / 255, green: Double(hex >> 8 & 255) / 255, blue: Double(hex & 255) / 255)
  }
}

struct Wash: View {
  var body: some View {
    MeshGradient(width: 4, height: 3, points: [
      [0, 0], [0.3, 0], [0.7, 0], [1, 0],
      [0, 0.5], [0.34, 0.45], [0.66, 0.55], [1, 0.45],
      [0, 1], [0.3, 1], [0.68, 1], [1, 1]
    ], colors: [
      Color(hex: 0xc4efe0), Color(hex: 0xf4f3f1), Color(hex: 0xfbe3e6), Color(hex: 0xffc6d1),
      Color(hex: 0xd3ecea), Color(hex: 0xf3f1f3), Color(hex: 0xc9e6ea), Color(hex: 0xa0e6c1),
      Color(hex: 0x9db3f3), Color(hex: 0xc6d3f1), Color(hex: 0x9fdcdc), Color(hex: 0x86dcbb)
    ])
  }
}

struct Outlined: ViewModifier {
  var radius: Double
  var fill: Color
  var width = line
  func body(content: Content) -> some View {
    let shape = RoundedRectangle(cornerRadius: radius, style: .continuous)
    content.background(shape.fill(fill)).clipShape(shape).overlay(shape.strokeBorder(ink, lineWidth: width))
  }
}

struct Bar: View {
  var width: Double
  var opacity = 1.0
  var body: some View { Capsule().fill(ink).opacity(opacity).frame(width: width, height: 6) }
}

struct Tab: View {
  var color: Color
  var width: Double
  var selected = false
  var body: some View {
    HStack(spacing: 11) {
      Circle().fill(color).overlay(Circle().strokeBorder(ink, lineWidth: 3.5)).frame(width: 20, height: 20)
      Bar(width: width, opacity: selected ? 1 : 0.55)
      Spacer(minLength: 0)
    }
    .padding(.horizontal, 11)
    .frame(width: 176, height: 38)
    .background {
      if selected { RoundedRectangle(cornerRadius: 12, style: .continuous).fill(.white).overlay(RoundedRectangle(cornerRadius: 12, style: .continuous).strokeBorder(ink, lineWidth: 3.5)) }
    }
  }
}

struct Sidebar: View {
  let tiles = [0xffc6d1, 0xa0e6c1, 0x9db3f3].map { Color(hex: $0) }
  var body: some View {
    VStack(alignment: .leading, spacing: 0) {
      HStack(spacing: 8) {
        ForEach(0..<3, id: \.self) { _ in Circle().strokeBorder(ink, lineWidth: 3.5).frame(width: 15, height: 15) }
      }
      .padding(.leading, 6)
      Bar(width: 78, opacity: 0.55).padding(.leading, 13).frame(width: 176, height: 36, alignment: .leading)
        .modifier(Outlined(radius: 12, fill: .white.opacity(0.45), width: 3.5)).padding(.top, 17)
      HStack(spacing: 10) {
        ForEach(0..<3, id: \.self) { i in
          Circle().fill(tiles[i]).overlay(Circle().strokeBorder(ink, lineWidth: 3.5)).frame(width: 20, height: 20)
            .frame(width: 52, height: 44).modifier(Outlined(radius: 12, fill: .white.opacity(0.6), width: 3.5))
        }
      }
      .padding(.top, 10)
      VStack(spacing: 3) {
        Tab(color: Color(hex: 0xa5dcea), width: 92)
        Tab(color: Color(hex: 0xffc6d1), width: 70)
      }
      .padding(.top, 10)
      Capsule().fill(ink).opacity(0.22).frame(width: 154, height: 3).padding(.leading, 11).padding(.vertical, 9)
      VStack(spacing: 3) {
        Tab(color: Color(hex: 0xa0e6c1), width: 98, selected: true)
        Tab(color: Color(hex: 0x9db3f3), width: 80)
        Tab(color: .white, width: 104)
      }
    }
  }
}

// Concentric open arcs, like the ring in the icon
struct Page: View {
  let bands = [0xffc6d1, 0xf6f1f0, 0xa0e6c1, 0xa5dcea, 0x9db3f3].map { Color(hex: $0) }
  var body: some View {
    ZStack {
      Color.white
      ForEach(0..<5, id: \.self) { i in
        let side = 376.0 - Double(i) * 66
        Circle().fill(bands[i]).overlay(Circle().strokeBorder(ink, lineWidth: line)).frame(width: side, height: side).position(x: 207, y: 304)
      }
    }
  }
}

struct CommandBar: View {
  var body: some View {
    HStack(spacing: 14) {
      ZStack {
        Circle().strokeBorder(ink, lineWidth: 4).frame(width: 20, height: 20).offset(x: -2, y: -2)
        Capsule().fill(ink).frame(width: 4, height: 13).rotationEffect(.degrees(-45)).offset(x: 8, y: 8)
      }
      .frame(width: 26, height: 26)
      Bar(width: 112)
      Capsule().fill(Color(hex: 0x5b7cf0)).frame(width: 4, height: 24).padding(.leading, -6)
      Spacer(minLength: 0)
    }
    .padding(.horizontal, 20)
    .frame(width: 316, height: 60)
    .modifier(Outlined(radius: 20, fill: .white))
    .shadow(color: .black.opacity(0.16), radius: 16, y: 9)
  }
}

struct Window: View {
  var body: some View {
    HStack(alignment: .top, spacing: 16) {
      Sidebar().padding(.top, 6)
      ZStack {
        Page()
        CommandBar().position(x: 207, y: 112)
      }
      .frame(width: 414, height: 500)
      .modifier(Outlined(radius: 18, fill: .white, width: 4))
    }
    .padding(17)
    .background(.white.opacity(0.5))
    .modifier(Outlined(radius: 32, fill: .clear))
    .background(RoundedRectangle(cornerRadius: 32, style: .continuous).fill(.white.opacity(0.4)).shadow(color: Color(hex: 0x2a3a66).opacity(0.28), radius: 30, y: 16))
  }
}

struct Banner: View {
  let icon: CGImage
  var body: some View {
    ZStack(alignment: .topLeading) {
      Wash()
      Window().offset(x: 580, y: 58)
      VStack(alignment: .leading, spacing: 0) {
        // The artwork has a transparent margin.
        Image(decorative: icon, scale: 1).resizable().interpolation(.high).frame(width: 164, height: 164).padding(.leading, -16)
          .shadow(color: Color(hex: 0x2a3a66).opacity(0.2), radius: 12, y: 7)
        Text("OpenArc").font(.system(size: 92, weight: .bold)).tracking(-3.2)
        Text("The Open Arc browser").font(.system(size: 34, weight: .medium)).tracking(-0.3).opacity(0.78).padding(.top, 4)
      }
      .foregroundStyle(Color(hex: 0x111214))
      .frame(height: size.height)
      .padding(.leading, 72)
    }
    .frame(width: size.width, height: size.height, alignment: .topLeading)
    .clipShape(RoundedRectangle(cornerRadius: 36, style: .continuous))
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
