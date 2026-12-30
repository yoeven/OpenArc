# OpenArc design tokens

The original measurements come from local reference recordings (Retina, 3600x2338 px = 1800x1169 pt, 2x scale).
On 29 Dec 2026 the recordings of stock Arc from 22 Oct 2026 were measured again, one 60 Hz frame at a time. Rows marked **22 Oct** use those values and give the earlier reading. They cover a hidden sidebar and dark Spaces. A current Arc build has not confirmed them yet.
Dimensions are in points (CSS px). The tables distinguish live measurements from OpenArc design choices. With local recordings in `video_samples/`, regenerate frames with `pnpm reference:frames`.

## Window

| Token | Value | Notes |
| --- | --- | --- |
| Window outer padding around the page card | 7 | OpenArc override. Zero in full screen. Supersedes the original 8. |
| Loading indicator | 42–48 × 4 | Pulse every 1.6 s in the top gap, centred on the window. Keep it still with reduced motion. |
| Page card corner radius | 10 | OpenArc override. See [window frame](../.agents/skills/openarc-browser-dev/arc-parity.md#window-frame). |
| Window corner radius | 12 | native macOS |
| Traffic lights | x 16, y 18 | positioned inside the sidebar top row |
| Traffic lights, unpinned sidebar | x 18, y 22 | **22 Oct.** Red light centre at (25, 29), over a page and in a blank Space. |

## Sidebar

| Token | Value | Notes |
| --- | --- | --- |
| Folder indentation | 16 per level | 18 Dec, uncustomized Space. Includes split rows. |
| Folder disclosure | ~210 ms open, ~220 ms close | Three child rows, 123 pt travel in Arc. Ease-out fit. |
| Closed folder fill | #2d4afc | sRGB sample, Arc default theme in dark mode. |
| Default width | 242 | resizable 180–420 |
| Top row height | 46 | **22 Oct.** First read as 40. Traffic lights, sidebar toggle, back/forward/reload. |
| Unpinned sidebar | 5 from each window edge | **22 Oct.** Radius 12, 1 pt outline at 25 to 28% white, shadow close to `0 0 8px rgba(0,0,0,0.2)`. Same over a page and in a blank Space. Earlier notes had it flush over a page. |
| Side inset | 8 | content 224 wide in a 240 sidebar |
| URL pill height | 36 | continuous sidebar corners, bg `rgba(255,255,255,0.1)` on dark |
| Copy URL and Site Controls | 22 × 22 | Keep Copy URL visible whenever the tab has a nonblank URL. |
| Pinned extension | 16 in a 22 button | The bar width and pin count choose the row. Fade overflowing text over the last 20 px. |
| Favorites tile | 69 x 47 | continuous sidebar corners, gap 8, 3 per row, favicon 16 |
| Selected Favorite | favicon blurred into a rim | see `arc-parity.md` › Sidebar |
| Tab row pitch | 41 | 36 tall, 14px label at 500 weight and -0.16px tracking, favicon 16 |
| Sidebar corners | 15.5 CSS px, superellipse(1.36) | Retina fit for rows, URL field and Favorites |
| Active tab | 17% white (dark) / 78% white (light) | Flat fill without shadow |
| Tab close control | 24 × 24 | On hover, centred 18 from the right edge |
| Hover tab | bg `rgba(255,255,255,0.09)` | |
| Section divider | 0.5px `rgba(255,255,255,0.12)` (**22 Oct**, first read as 0.08) with a down arrow and "Clear" 10px bold, faint | 17 tall block |
| Space name row | 13px semibold, dim 60% | emoji icon left |
| Bottom bar | 48 tall | library button, space icons/dots, "+" |
| Background (dark purple space) | `#0e0a19` | derived from space theme |

See [URL pill and Command Bar](../.agents/skills/openarc-browser-dev/arc-parity.md#url-pill-and-command-bar) for the measured width examples and the inferred cutoff.

## Little OpenArc and picture in picture

These are distinct surfaces. The Little OpenArc window hosts a regular page. The call window hosts a website document or a temporary live Meet view. Measurements below come from Arc and the December reference images.

| Surface | Dimensions | Notes |
| --- | --- | --- |
| Little OpenArc | 47 toolbar, 31 address field | Page begins at y 47. The Space picker is 244 wide with 46 pt rows. |
| Call window | 54 header, 4 side and bottom inset | Page starts at y 63. Bar `#212122`, rim `#2F2F30`, body `#131314`. |
| Call header controls | 28 tall, 6 radius | Back 28 wide when compact, Close 72.5 wide, chat 24 × 24 on Meet. |
| Meet portrait reference | 300 × 528 outer, 292 × 461 page | Solo video tile 276 × 357 at (8, 40) relative to the page. |
| Meet portrait controls | 54, 54, 54, 26, 54 wide | Height 44, gap 8, bottom inset 8. Leave ends at x 283 in the page. |

Apply the Meet dimensions only to its compact fallback. Sites control their own content and requested size. See [picture in picture](../.agents/skills/openarc-browser-dev/arc-parity.md#picture-in-picture) for resize, placement and video controls.

## Command Bar

| Token | Value |
| --- | --- |
| Width | 760 (clamped to window width - 80) |
| Input row | 62 tall, 19px text, search icon left |
| Result row | 50 tall, 13.5px text, radius 8, 8px inset |
| Selected row | theme accent, measured `#383fd1` |
| Background | `#161616` dark / `#ffffff` light, 1px border `rgba(255,255,255,0.12)`, radius 12 |
| Shadow | `0 30px 80px rgba(0,0,0,0.55)` |
| Position | horizontally centered, ~20% from top |

## Split view

| Token | Value |
| --- | --- |
| Pane gap | 8 |
| Pane toolbar | 30 tall, centered URL, close button right |
| Focused pane | 2px ring in space accent color |

## Motion

The first pass stepped through the recording by eye. Rows marked **22 Oct** replace it with one sample per 60 Hz frame.

| Interaction | Timing |
| --- | --- |
| Command Bar open | **22 Oct.** Complete on its first frame, centred and compact. Arc 1.168.0 did the same at 60 fps on 29 Dec. First read as a ~110 ms fade and scale. |
| Command Bar close | **22 Oct.** Gone on the next frame, also in Arc 1.168.0 on 29 Dec. First read as a ~80 ms fade. |
| Sidebar hover reveal | **22 Oct.** Slides in over ~250 ms and passes its resting edge by 4 pt. Slides out in ~117 ms. The traffic lights move with it. Samples in shared/motion.ts. First read as a ~180 ms spring (520/42). |
| Sidebar dock/undock | ~90 ms including the first frame, 17 Dec live trace in shared/motion.ts |
| Space swipe | follows finger, release spring (stiffness 300, damping 32) |
| Tab archive | ~220ms height collapse + fade |
| Site Controls, theme picker | **22 Oct.** Grow from nothing at the pointer tip with a spring (stiffness 404, damping 32), peaking at ~102%. Arc 1.168.0 on 29 Dec peaked at 101.7% and settled after ~400 ms. Opacity follows the scale. Site Controls shrinks back into the pointer in ~250 ms, ~200 of them visible. First read as a ~140 ms fade from 0.96. |
| Popovers without a pointer | ~140 ms fade + scale from 0.96, origin top-left | First reading, not measured again. |
| Peek | Live measurement 17 Dec 2026, centred scale ~0.5 to 1, near full size by 200 ms, settles by 300 ms. Shrink and fade over ~200 ms on close. |
| Copy Link repeat | Top centre stays fixed. Shrink to ~49% by 105 ms, rebound to ~104% near 300 ms. |
