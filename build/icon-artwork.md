# OpenArc app icon

OpenArc has one icon. Run `pnpm icon` on macOS to draw it with `scripts/make-icon.swift`. This writes `build/icon.png` and `build/icon.icns`.

macOS 26 and later crop app icons to an 824 px square with continuous 214 px corners. The frame is an even offset of that shape, so the rim stays the same width all round. The tile has 196 px corners, which reach just past the crop. A tile that ends exactly at the crop shows its shadow as dark corners at Dock sizes. Arc keeps plain round corners because its bundle carries a custom Finder icon, which macOS does not crop. After changing the shape, draw `NSWorkspace.shared.icon(forFile:)` for the built app at 16 to 128 pt.

The mark is dark 24 px line art over iridescent foil, with a 22 px frame inset 38 px and a deeper rim. The A is drawn with 128 px legs, then scaled to 86%. The ring is as thick as its legs (241 px radius before scaling), the proportion measured in Arc’s Hologram icon, where both are 59 px of 512. The ring passes behind the A and in front of its left leg. The finish follows the style of Arc’s Hologram icon. The artwork and mark are OpenArc’s own. Do not copy icon files from Arc or ArcMod.

The About page, settings and the welcome screen use the PNG through `AppIcon.tsx`. The app bundle uses the icon set. Check both after rebuilding.

`swift scripts/make-dmg-background.swift` draws `build/dmg-background.tiff`, the arrow in the installer window. Its height and arrow must match the `dmg` section of `electron-builder.yml`.

`swift scripts/make-banner.swift build/icon.png docs/banner.png` draws the README banner: the icon and slogan on warm white, one bold blue and a realistic window with made-up sites. Keep it original, without Arc’s logo or typeface. It needs macOS 15 or later. Run it again after changing the icon.
