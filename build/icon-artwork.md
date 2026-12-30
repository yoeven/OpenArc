# OpenArc app icon

Run `pnpm icon` on macOS to draw both icons in `scripts/make-icon.swift`. It writes `build/icon.png` and `build/icon.icns` (Hologram, the default) and `build/icon-classic.png` (Classic). Both share the tile and the A with its full ring.

## Hologram

Dark 24 px line art over iridescent foil, with a 22 px frame inset 38 px and a deeper rim. The A is Classic’s at 86%. The ring is as thick as its legs (128 px before scaling, 241 px radius), the proportion measured in ArcMod’s Hologram icon, where both are 59 px of 512. The ring passes behind the A and in front of its left leg. The finish follows the style of ArcMod’s Hologram icon. The artwork and mark are OpenArc’s own. Do not copy icon files from Arc or ArcMod.

## Classic

The drawing renders at 1024×1024 on an 824 px continuous macOS squircle matching Arc's translucent frosted glass tile (`white` 0.51 → 0.75 with a 22 px inner glass rim at 0.17 alpha) and solid white die-cut sticker backing (`29 px` outer border).

The coral A has 128 px legs and a rounded inner corner. Its crossbar is a full circle with a 238 px radius and a 92 px stroke (`circleCY = 443`), with its lower outer edge pinned at `y = 727` so both feet remain in their original visible position below the ring while leaving wider open space around the A. The ring blends smoothly from blue to salmon across the upper arc, passes behind the apex and right leg, and crosses in front of the left leg above the indigo foot.

Settings and the About page use the generated PNGs. The app bundle uses the icon set. Check both after rebuilding. Other Dock variants are independent.

The earlier concept with an oval crossbar is a local reference. The source archive includes only the Swift artwork, its generated PNGs and the icon set.
