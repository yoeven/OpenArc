# Arc and Chrome parity specs

The user selected **ArcMod** for all new live Arc comparisons on 25 December 2026. Earlier measurements labelled Arc describe stock Arc. Keep those results and intentional OpenArc differences distinct from ArcMod measurements, especially across browser versions. Measurements are CSS px unless specified (Retina recordings are 2x). For general tokens see `reference/design-tokens.md`.

See [ArcMod comparison results](testing.md#arcmod-comparison-results) for the current build, site permission card, native prompt and live Web Push observations.

## Product preferences

These are OpenArc requirements from user feedback. Keep them separate from measured ArcMod behavior.

- Importing ArcMod or Arc again should add missing items to matching Spaces without duplicating them. Preserve local edits, separate profiles and intentional copies. Check setup and both Settings entry points. See [import rules](electron-gotchas.md#importers-srcmainimportersts).
- Website data imports should continue past a failed site. Keep each site’s IndexedDB files together, handle Chromium’s shared stores separately and offer a targeted retry for skipped entries.
- Keep OpenArc standalone. Web Push must work through OpenArc's own connection to its configured service. Never require, launch or bundle a second browser for delivery. Use the [direct Google checks](testing.md#public-worker-checks) for Chromium protocol changes. The [Chrome receiver comparison](testing.md#public-worker-checks) is an explicit development test only.
- Match the entire interaction. Check the default, first use, repeated input, dismissal and what gets the next keystroke. Look for flashing text, scroll jumps, leftover page insets and animation restarts. Preserve unrelated drafts and selections.
- Keep browser interactions silent and preserve website and call audio. Keep [Portrait Mode](#developer-mode) out of the toolbar. Preserve the ordinary screenshot tool.
- For a missing tab, distinguish [direct navigation](#url-pill-and-command-bar) from choosing Switch to Tab. After switching, check the selected sidebar row, including [folded folders](#sidebar). For rapid close and undo, check the Closed filter in Archived Tabs separately from browsing history and text-field undo.
- For a cookie popup, identify who drew it. Check the [browser's embedded storage prompt](#arcmod-permission-and-cookie-comparison) separately from the site's consent banner. Keep regular and private defaults distinct.
- When a user reports a problem in window 2, start with different drafts in both windows. Repeat on a shared Today row when relevant. Verify the visible result, keyboard destination and untouched sibling window.

## How to get the reference

- Optional local recordings in `video_samples/*.mov` (Retina 3600x2338). Extract frames: `ffmpeg -v error -ss <sec> -i "<file>" -frames:v 1 -vf "scale=900:-1" out.jpg`, or crop at full resolution for detail (`-vf "crop=w:h:x:y"`).
- Use reference screenshots supplied with the task. Match the layout, colours, wording and states. Keep private screenshots outside the repository.
- For missing values, follow [Measuring ArcMod](testing.md#measuring-arcmod). Verify the exact ArcMod bundle and disposable window before input or capture. Leave the value unmeasured if that check fails. Never substitute stock Arc.
- Where Arc simply shows Chrome's UI (context menus, error pages, `chrome://settings`, Memory Saver), copy Chrome's exact strings and rules.

## Dock and Incognito

- December 2026 reference screenshots. The app group has New Window, New Incognito Window, Show Little OpenArc Windows and Close Little OpenArc Windows. Disable both Little actions while none exist. macOS supplies Options and the system actions.
- The empty private window has an inset dark sidebar (5 pt inset, 228 pt width in the reference), 36 pt URL pill, 22 pt crossed-eye Incognito badge, highlighted New Tab, Library and plus. Sampled sidebar #0d0f13, empty area #262729, selection #4248cf. The older reference screenshot shows five initial rows and a migration banner.
- **ArcMod 1.168.0 (88413), 27 December 2026.** Two disposable Incognito windows in dark mode on the built-in Retina display showed four initial links. Both opened with the sidebar unpinned, the input focused and New Tab highlighted. ⌘S kept the field focused while the sidebar changed from inset to flush. The information button expanded a footer below the list with Search Settings… and Dismiss. Dismiss kept the input focused and hid the button even after closing and reopening the picker in that window. Persistence across launches was not measured. OpenArc uses four local shortcuts and describes its own local suggestions. It keeps the dismissal in the window and omits Arc promotional content.
- On a loopback root in that private window, entering the already open IPv4 host and port showed direct navigation followed by literal search. Return opened a second tab. A partial title matching both tabs then showed search followed by one Switch to Tab result. The active tab was omitted. Back from a child link closed the child and restored keyboard focus to the link. This observation covers private windows with that local page.
- **Incognito lifetime.** On 20 December 2026 three temporary Arc windows visited a single fresh HTTP loopback origin. Window 1 started empty and set a cookie, localStorage and sessionStorage. A separate tab in window 2 saw the cookie and localStorage only. After both windows closed, window 3 saw none. In a second loopback test, pressing “Not Now” on a camera card changed the first Arc window’s camera query from prompt to denied. The other private window reported denied without a second card. After the last private window closed, another private visit to the very same origin returned prompt again. These measurements did not compare profiles or permission defaults. OpenArc shares private website state only within the originating profile.

## New Window

- Live Arc measurement, 17 Dec 2026. File → New Window kept a loopback page selected in the source window. The second window was in the same Space, no active tab, with a focused Command Bar and four Switch to Tab rows. Arc cascaded 1200 × 800 pt windows by 29 pt in each direction on the reference display. OpenArc wraps the position at the display work area.
- A deliberate selection of that same tab in the second Arc window left the same URL selected in both, with one document request and a dimmed still in the inactive window. That was the historical Arc result. A resize, automatic fallback after closing a page or creation of a second window must never take an existing view.
- **ArcMod 1.168.0 (88413), 27 Dec 2026.** Two temporary regular 1800 × 1065 pt windows in the Default Space used loopback HTTP pages with caching disabled, unique document IDs and counters. ⌘N opened a blank window in the same Space with the Command Bar focused. Both windows saw new Today rows immediately and ⌘S worked independently. Choosing the same row via Switch to Tab or a sidebar click loaded a second document. Focus changes and a trip to an unselected Space and back preserved each counter. Closing the selected row in one window closed both documents, restored the initiating window’s prior selection and left the other blank. Selecting an earlier row there resumed its own counter. Apply this observation to ordinary Today pages. Pins, Favorites, splits, form submissions, live calls, appearance, display scale and zoom were not measured in this run.

### Window focus in OpenArc

The [signed OpenArc checks](../../../BROWSER_JOURNEYS.md#native-window-keyboard-focus) establish the following behavior on macOS. The ArcMod comparison above covered document lifetime and sidebar state.

- After cycling windows, typing continues in the destination's field. Escape from New Tab returns to the prior page when one was selected. Closing window 2 returns typing to window 1 in the two-window case.
- Save Image As stays attached to its source window while the other window accepts input. Return to the sheet and cancel it, then check the first character typed on the original page.
- A Settings tab participates in normal tab navigation. In standalone Settings, ⌘W and ⇧⌘W each close only Settings. Reload and numbered tab shortcuts must leave the browser behind it alone. After dismissal, preserve both windows' selections and drafts.

### Empty sidebar and picker interactions

- Keep the clicked tab in place when selecting from a scrolled new window. Preserve each window’s position independently for each Space through the first selection, hover reveal and repin. Keep deliberate Reveal Tab and Reveal Folder scrolling available.

- ArcMod 1.168.0 (88413), 26 Dec 2026. A disposable 1800 × 1065 pt regular window opened on Default with an unpinned left sidebar and the empty Command Bar focused. A vertical wheel moved only the list. Horizontal scrolls from the first Space through the third and back kept the sidebar inset and the search field focused. The suggestions changed when switching Spaces. The second Space retained the same vertical position on both visits.
- In that window, ⌘S changed the inset sidebar to flush and back. The blank pane kept the same tint, the Command Bar stayed centered and the vertical scroll value returned to its original position. Escape dismissed only the picker. The pinned pane began near x=228 pt with a top gap of about 10 pt. The floating sidebar had an inset of about 5 pt. These are approximate measurements from a scaled capture. See [comparison conditions](testing.md#arcmod-comparison-results).

- Live Arc measurement on 17 Dec 2026. Check the source window's sidebar mode. With an anchored sidebar, the 1800 × 1065 pt New Window on Default and a second Space had a flush sidebar at x=0, width 228 pt. The pane began at x=228 with 10 pt top, bottom and far margins. At y=350 the Default surround and pane measured approximately RGB (124,125,146) and (138,138,158). The second Space measured (37,36,54) and (60,58,75). The pane tint is about 10% white over the surround. Preserve the saved sidebar width. The earlier 5 pt inset with a 1 pt outline is the unpinned presentation. Preserve the saved width there too. Keep the inset for empty Incognito. A selected about:blank is a real page. Light and custom themes are derived.
- Arc retained the Command Bar and updated its suggestions on horizontal wheels between Spaces in a blank window, including a typed “git” with a github.com completion. At the last of four Spaces, further motion stopped with the field visible. Swiping outward at the first opened Library and dismissed the field. Swiping back from Library returned to the first Space with the picker closed. These were synthetic pixel scrolls in Arc, not physical trackpad recordings.
- A 137 pt wheel over the exposed sidebar moved its accessibility scroll value from 0.53776 to 0.85126 with the picker field still present. Reverse scrolling worked too. On an active page the docked sidebar remained scrollable and a 143 pt wheel over an exposed loopback page moved that page by 143 pt. Clicking an exposed tab in a blank window selected it and dismissed the picker in one click.

## Window frame

- During a page load, Arc pulses a pill at the horizontal centre of the **window** in the top gap. In the 22 Oct 12.00.14 PM recording at 54.4–57 s it is 4 pt high, expands from about 42 to 48 pt and fades from clear to white at about 70% opacity. Peaks at 55.2 and 56.8 s give a 1.6 s cycle. This is indeterminate. OpenArc centres it in the 7 pt gap, inverts the tint for light mode (inferred), and holds it still for reduced motion.
- OpenArc uses a 7 pt gap around the page card with either sidebar state (0 in fullscreen) and a 10 pt page radius. The live Arc measurement was 10/6 and the original recording showed 8/8. The [design reference](../../../reference/design-tokens.md#window) records the intentional override.

## Sidebar

Use the 17 Dec live Default Space trace for dock and undock. Four ⌘S toggles on a local white page moved the edge between x=9 and 227. The last opening sampled 61, 102, 137, 166, 187, 203, 214, 221, 226 and 227 pt over 81 ms from the first changed frame. Allow one frame before the first change, about 90 ms in total. The 22 Oct 12.00.14 PM recording at 173.88 s and 178.08 s shows a similar duration. Apply the same travel to the native traffic lights. A quick reversal reuses one set of page snapshots. Space swipe release uses 300 stiffness and 32 damping.

- **Width:** default 242, min 180, max 420.
  - Docked: the 8 px resize handle sits inside the sidebar's right padding. Hover sidebar: the handle straddles the edge. Double-click resets to 242.
  - Live width while dragging, saved on release.
- **Hover sidebar** (sidebar hidden): floats 5 pt in from the window on every side, over a page exactly as in a blank Space, with 12 pt corners, a 1 pt outline and a soft shadow. It slides from the window edge, passes its resting place by 4 pt and settles after about 250 ms, and leaves in about 117 ms. The macOS traffic lights move with it. Measured frame by frame in the stock Arc recordings of 22 Oct 2026 ([values](../../../reference/design-tokens.md#sidebar)). Until 0.1.8 OpenArc drew it flush over a page, with 180 ms in and 160 ms out. Those timings were OpenArc's own. The right side mirrors the left and Incognito keeps its narrower panel by inference.
  - ArcMod 1.168.0 on 29 Dec 2026 gave the same 5 pt gap and (86,87,90) outline, both blank and over a page, in a dark Incognito window. Its reveal needs a real pointer and was not timed there.
  - It is pre-mounted offscreen in the overlay view and slid with GPU-composited `translate3d`. `setWindowButtonPosition` follows the same samples from `shared/motion.ts`. It stays open while the pointer is inside, including after clicking a tab or opening a new tab, and is resizable.
  - It stays open while a native menu opened from it is showing (tab, multi-tab, split, folder, Space, profile, `+`, site, reload and extension menus), even with the cursor outside. It closes as usual once the menu is gone.
- **Changing Spaces in the sidebar** (OpenArc behaviour, 18 Dec 2026). An unpinned sidebar stays under the pointer when swiping from a blank Space into one with a selected page, from either side. Do not replay the edge reveal or change the pin preference. The selected page keeps its normal layout. Leaving the strip dismisses the hover view. Returning to a blank Space restores the inset sidebar. Keep a centered New Tab picker focused and update its matches for the destination profile.
- **Intermittent profile switch snap** (OpenArc feedback, 28 Dec 2026). Keep the list sliding across the change from inset to floating and back, including Space dots and swipes alongside the centered picker. A second swipe, shortcut or Spaces menu choice should reverse the current motion from the visible position. A slow first paint should preserve the slide. Keep a row pressed before the first paint under the pointer. Use Reduce Motion for immediate changes. No new ArcMod timing was measured.
- **Theme blending during a swipe.** The shell and floating sidebar blend the two themes bordering the current position on the Space track. A jump over several Spaces temporarily prepares the crossed themes so the blend can keep moving during a slow renderer frame. Ordinary alpha blending darkens or lightens the midpoint because it exposes more of the desktop. The grain and inactive tint belong to each Space. This is an OpenArc compositing correction, with no new reference measurement.
- **Return to a blank Space** (OpenArc feedback and [regression check](../../../BROWSER_JOURNEYS.md#space-slides-and-site-settings-017), 27 Dec 2026). With the sidebar unpinned, swipe from a selected page to a Space with no selection. Continue the horizontal slide as the floating list becomes inset. Use selected → selected as the control. Keep Reduce Motion instant. No new ArcMod timing was measured.
  - Live Arc check, 18 Dec 2026. In a temporary unpinned window, one click on the second Space dot dismissed the centered picker and selected that Space. With a page selected there, injected macOS pixel-scroll events over the revealed sidebar kept it visible when entering the second Space from either neighbor. This measured the visible result only. Test physical trackpad timing separately.
- **Sidebar on the right:** the macOS window buttons sit at the top left of the sidebar on either side (`x = 16` on the left, `windowWidth - sidebarWidth + 16` on the right, and 18 pt in from the window or 13 pt in from the panel while unpinned), follow resizing, and slide off the nearer window edge with the sidebar. The page frame is the same 7 pt on both sides.
- **End of the tab list:** scrolled to the end, 120 pt of empty space below the last tab (see "Sidebar scroll end").
- **Pinned tabs** — Click the Space name to collapse the section. Keep the active pinned tab visible even if it belongs to a folder. Double-click the name to edit it.
- **Switch to Tab in folded folders.** On 26 December 2026 in a temporary dark ArcMod 1.168.0 (88413) window, a selected pin appeared just under its folded folder with a three-dot indicator. The row stayed after switching away. Clicking the folder dismissed the inactive row. Folding its outer ancestor moved the row under that ancestor. With two closed ancestors, one first switch opened only the outer folder and left the pin hidden. OpenArc deliberately exposes the selected row on that first switch. Its minimum row width of 108 pt for deep nesting follows its split controls and remains unmeasured in ArcMod.
- **Folder clicks.** In a temporary Arc window on an uncustomized Space on 18 Dec 2026, one click toggled disclosure. Two clicks on either icon or name returned to the original state without an editor. Use the native Rename… action. Keep the Space label and tab-title double-click actions separate. Editing must survive mouse selection inside the field. Escape cancels, Enter and blur finish once, and a blank folder name preserves its previous value.
  - ⌘-click highlighted folders without toggling. The mixed menu offered Copy Links, Share N Items…, disabled Open in Split View, Move to, New Folder with N Items and Delete. Count selected rows once and operate on whole splits and subtrees. OpenArc shares links through macOS because cloud folder sharing is excluded.
  - Frame samples for a three-row folder moved the next folder 123 pt in approximately 210 ms opening and 220 ms closing. The ease-out fit is approximate. Honor Reduce Motion and exclude exiting children from hit testing and range selection.
- **Selecting several tabs:** ⌘-click adds or removes a tab; ⇧-click selects the run from the last clicked tab, as in Finder. Selected rows use the active-tab highlight.
  - A plain click, Esc, switching Space, or choosing a menu action clears the selection. Closing the menu without choosing keeps it.
  - Right-clicking a selected tab opens the multi-tab menu: Copy Links, Share N Items…, Mute, Open in Split View, Duplicate, Move to, New Folder with N Items, Archive Tabs, Archive Tabs Below. Change Icon… is greyed out.
- **Empty Space** (no tabs): the content area is an empty card (no "Open a new tab" prompt). The sidebar stays visible. The toolbar button and ⌘S change the preference even before a page is selected. Pinned is flush, unpinned is inset 5 pt over the pane. Keep a mounted New Tab picker focused. Inherit the source preference in a new window, retain it across empty Spaces and apply it when a page is selected. The 17 Dec 2026 stock Arc probe showed no visual change from flush with the picker open. [ArcMod showed both states](#empty-sidebar-and-picker-interactions) on 26 Dec starting from inset.
- **Measured against Arc's own window** (Retina screenshots and Arc's accessibility frames, sidebar 240 wide). Keep these in px classes, never rem ones: `html { font-size: 13px }` turns `h-10` into 32.5 px and `gap-2` into 6.5 px.
  - 8 pt inset on both sides (`SIDEBAR_INSET`), so content is 224 wide and every icon column starts 16 pt from the window edge.
  - Toolbar: sidebar toggle is a rounded rectangle with a left pane (18×14), back / forward / reload arrows 23 px at 1.7 stroke.
  - URL pill: 36 tall, same continuous corners as the tab rows, `pl-[13px] pr-[7px]`, 14 px host in the early measurement. The current implementation uses a 13 px label and 22 × 22 buttons. Keep Copy URL visible for a nonblank URL and follow the [updated layout](#url-pill-and-command-bar).
  - Favorites: tiles 47 tall, same continuous corners as the tab rows, 8 pt gaps, 16 px favicon, three per row.
  - Space title row: 39 tall, 17 px icon, 13 px semibold in `.oa-mid`. It stays put while the tabs scroll under it, with a hairline below once scrolled.
  - Clear divider: 17 pt block, a half-point hairline, then a small down arrow and a 10 px bold "Clear".
  - Bottom bar: 48 tall, Library icon 18 px, `+` 21 px.
  - **"+" menu**, read once from the stock Arc recordings of 22 Oct 2026 in a dark Space: 210 wide, 40 pt rows, solid (12,12,15), highlight (60,59,68) inset 8, plain 20 pt icons, separators between groups and a pointer at the button. The "+" turns into a cross while it is open and New Split is dimmed without a page. It fades in over about 3 frames while rising 9.5 pt, without scaling. Where the groups split, the pointer's shape, the cross's turn and the closing fade are OpenArc's choices.
  - **"+" in Incognito** has no menu. ArcMod 1.168.0 opened the centred New Tab field at once, on 29 Dec 2026 with a page showing.
  - Dark colours: tiles and the URL pill `rgba(255,255,255,0.1)`, row hover `0.09`, text `#dfdfff` on Arc's default theme.
- **Selected Favorite:** no flat white box and no drop shadow. Arc rims the tile with the tab's own favicon blown up and blurred, so Gmail's rim runs red, yellow, green and blue.
  - `Favorites.tsx`: the favicon as an `<img>` filling the tile with `filter: blur(13.5px) saturate(2.4)` and `transform: scale(1.5)`, clipped to the tile corners, over `--oa-tile-active`.
  - On top, a 2 pt inset tile (`--oa-tile-fill`, radius 13.5) covers the middle so only the rim shows. Dark fill `rgba(135,135,141,0.8)`; within 0.3 of Arc's pixels in every channel.
  - A Favorite with a custom icon or no favicon gets the plain `--oa-tile-active` rim.
- **Folders & rows:**
  - Keep selected rows flat. In the 12.04.30 PM recording at 2 s the red channel at the bottom of the row steps from 72 to 35 and stays at 35. The 8.18.22 PM recording at 56 s shows the same clean edge on a picked theme. No shadow under a row, including in Incognito, multi-selection and Split View. The single page card has no diffuse shadow into the sidebar either. Keep overlays and focus outlines separate.
  - Uniform 41 px row pitch with 36 px hover/active pills for folders, tabs, and `+ New Tab`. In the empty inset private sidebar the New Tab row starts at y=129 and its full 36 px must fit inside the scrollport.
  - Match the corner contour of the selected row, URL field and Favorites with `.oa-sidebar-tile` / `.oa-row`. A 15.5 px CSS radius and superellipse(1.36) fit the Retina scans within about one pixel. This is an Electron approximation of the native curve.
  - The folder glyph has a tinted tab and a foreground outline. The closed pocket is upright, the open pocket angles to the right. On the dark Arc default theme the closed pocket sampled #2d4afc in sRGB. Other themes use their selection color as an approximation.
  - Explicit `h-[20px] w-[20px]` icon slot (never `h-5 w-5`, which evaluates to `16.25px` under `html { font-size: 13px }`) with `paddingLeft: 8 + depth*16` and `gap-[8px]` so folder icons, 16 px favicons, and 14 px translucent rounded-square missing-favicon placeholders share the exact same icon centre and label column.
  - 14 px semibold folder name without a chevron. Match the recorded 14 px tab label in Chromium with 500 weight and -0.16 px tracking. Compare title truncation at a 246 pt sidebar width in the 12.04.30 PM recording at 2.17 s.
  - The close (×) or unload (−) button is 24×24, centred 18 pt from the highlight edge, and exists only while the row is hovered, so a resting title runs to the row's edge. `.oa-icon-btn` is unlayered CSS and beats Tailwind's layered utilities: size the row control with `size-[24px]!` and hide it with `hidden! group-hover:flex!`.
- **Space icons:**
  - Bottom switcher bar (`48 px` tall): Space buttons spaced `34 px` centre-to-centre (`28×28` hit targets with `6 px` gap for up to 5 Spaces, tightening gracefully for more), full-size `15 px` icons dimmed to ~`42%` when inactive, and `8×8 px` dots for icon-less Spaces.
  - OpenArc keeps excess Space buttons reachable when the row is narrower than their combined minimum widths. The active Space scrolls into view. Use the vertical wheel over the row to browse, or move focus with the arrow keys and select with Space or Return.
  - Picker with Emoji / Icon tabs (system-blue selected segment), a trash button (remove icon), search, an emoji grid in Apple's category order with a category bar, and only emoji up to version 15.0.
  - From the switcher it opens above the Space's dot with a pointer; from the top of the sidebar it opens beside it.
  - Storage: an emoji, `icon:<LucideName>` (`SPACE_GLYPHS`), or `●` for none. Plain-text labels must use `spaceLabel()` / `spaceIconText()`.
  - Opened by double-clicking a switcher dot, right-click → Change Space Icon… (anchored), or clicking the Space name row icon.

### Update notices

From two supplied screenshots of stock Arc, not measured live. **New Arc Version Available** is a full-width pill above the bottom bar: about 32 pt high, white at roughly 14% with a lighter 1 px edge. After the update, a near-black card says **Arc updated!** with a small plus, a close button and **What’s new →**. OpenArc leaves out **Gift Arc**. Its 13 px text is smaller than Arc’s so the longer name fits the default sidebar. Light themes are extrapolated. Clicking the pill asks before restarting, since macOS then wants a password for the Keychain.

## URL pill and Command Bar

- **URL pill:** plain. Developer Mode doesn't tint it. Shows the link and sliders (Site Controls) buttons.
  - **Copy URL stays visible** whenever there is a page URL. Choose the extension row by the bar width and number of pinned icons only. Long addresses fade at the right edge. The reference shows one icon inline in a 210 pt bar and four inline at 326 pt, below at 224 pt. The cutoff is extrapolated from 210 pt plus 28 pt per extra icon. Icons are 16 pt inside 22 pt buttons. The second row is 28 pt tall with 8 pt gaps and 8 pt above it. OpenArc caps the grid at four columns and fades the last 20 px of clipped text. Arc’s wrapping beyond four icons remains unmeasured.
- **Editing the URL** from the pill, or ⌘L while the sidebar shows: a compact Command Bar anchored over the pill.
  - Width `clamp(320, pill*1.55, 480)`, left `pill.x-4`, top `pill.y-4`.
  - Top row: favicon, selected URL, ⓘ (opens Site Controls).
  - Up to 5 rows, 40 px tall, title only.
  - OpenArc applies the centered field’s editing behavior here. Arrows wrap and replace an inline suffix with the chosen row, moving the caret to the end. Hover leaves that choice intact. The Tab hint and site picker follow the centered layout. When switching sites, keep the visible search term, including a previous query selected by keyboard. This is an adaptation pending a separate compact ArcMod measurement.
  - With the sidebar hidden, ⌘L opens the centred bar.
- **Compact selection** uses the accent background, white semibold text and a favicon on a white 22 pt rounded tile. The centred field uses a 24 pt tile with an 11.5 pt divider inset, based on the historical Arc reference at 2×.

- **Centred Command Bar** (⌘T, or ⌘L with the sidebar hidden) follows the Arc reference.
  - After quitting and reopening, ⌘T must immediately offer the previous recent tabs, excluding the current one. An empty query uses the current profile. Show “Switch to Tab” for the same Space and the destination Space name for another Space. The 12.00.14 PM recording at 1.75 s and the 8.18.22 PM recording at 29.75 s show the two labels. Arc shows four tabs and its support link there. OpenArc uses up to five eligible tabs and has no Contact the Team endpoint.
  - Switching between ⌘L and ⌘T starts a new edit with the right selection and focus. Refreshing a backdrop or revealing the sidebar must leave the current text alone.
  - Dark frosted glass (`rgba(28,28,30,0.91)` in dark mode) over a blurred snapshot of the page, so the site's colours show through faintly. A dark hairline border, no bright halo.
  - No section headers, no "— Search Google" suffix, no trailing ↵, history or archive icons.
  - Selected row: the theme accent, favicon on a white tile (a globe when there is none). Open tabs show "Switch to Tab" with an arrow button.
  - Checked in Arc on 17 Dec 2026 using the command field's accessibility value without submitting. Both youtube.com and github.com led with the domain, followed by a search for the same text. A matching open YouTube tab came later. In OpenArc keep explicit valid addresses first even if another host starts with the same letters. Short names can still complete to tabs.
  - Live Arc check on 17 Dec 2026, using accessibility without submission. With a localhost:3000 tab, localhost and partial ports continued the selected host. At the complete port the address led, then literal search and the open tab. Apply that exception only to matching local ports. Arc can extend a partial domain like github.co. OpenArc respects a valid explicitly typed domain.
  - Inline autocomplete keeps the port (`localh` → `localhost:3000`) and puts the matched site's favicon in the input. Subtitles are short display URLs, truncated in the middle. Search suggestions are skipped while a URL or `localhost` is being typed.
  - In OpenArc, Right Arrow or a click that collapses the suggested suffix accepts a complete web address. Treat it as if the user entered the same address in full. Keep the caret where they placed it. Return on a still-selected suffix continues to use the highlighted result. This distinction is an OpenArc editing decision. The matching ArcMod gesture is unmeasured.
- **Measured on the live Arc, 2 Dec 2026** (an 1800 x 1065 window, captures over black and white pages, accessibility dumps), and built in `overlay/CommandBar.tsx` and `overlay/barActions.ts`. These are Arc's numbers; the code's values were then fitted against captures of both (row corners are 6.5 under the global superellipse, for one), so where the two differ trust the code:
  - **Card:** 765 wide, corners 12, fill `rgb(24,24,24)` at 87%, a 1 pt inner border of 23% white. Input row 62.5 pt with an 18 pt icon and the text from 52.5 pt in; a hairline under it; the list shows 5 rows of 50 pt (250) and scrolls through up to 15.
  - **Row:** a 46 pt highlight with corners 5 in the theme accent, 10 pt in from the card. Hover is the same shape in 5% white and does not select. Title 13 px at 80% white (white when selected). Subtitle "— host/path" at 33% (50% selected), truncated in the middle.
    - Icon tile 24 pt, corners 3.5: action rows always have one (5% white; white when selected). Favicon rows get the white tile only when selected.
    - Shortcut keycap 34.5 x 23 at the right; "Switch to Tab" at 33% white with a 21 pt arrow tile.
  - **Actions** are listed with pages (113 in Arc's catalogue). Some take an argument, shown as a pill 7 pt after the title: 24 pt high, 5% white (12.5% selected), text at 66%. A Space pill has the Space's icon; a folder pill has its path ("A / B / name").
    - Dynamic ones: Pin to <Space> or <folder>, Move to Today in <Space>, Focus on <Space>, Open <folder>.
    - Pin or Move to a Space on another Profile shows the Move tab sheet. Afterwards the window shows that Space with the tab active.
    - Open <folder> with the sidebar hidden makes the sidebar peek for about 2 s.
  - **Site search:** typing a site or search engine shows "Search Google" and a "Tab" keycap at the right of the input row. Tab turns the input into a search of that site: a 24 pt capsule with its name in the site's brand colour ((129,98,60) for Google, with a soft glow), the placeholder "Search…", the selected row in the brand colour, and that site's past searches as rows. Backspace in the empty field leaves the mode.
  - **Arrow keys:** the selection wraps. Arrowing to a row mirrors it into the field with the caret at the end: a suggestion's text, an action's title plus argument ("Pin to Default"), a page's display URL, with the row's icon as the input icon. Row 0 by default is not mirrored.
- **Keys in the Command Bar:** ↩ opens the row (an open tab's row switches to it), ⌘↩ opens a new tab, ⇧↩ opens it in Split View beside the current tab, ⌥↩ in Peek, ⌥⌘↩ in Little OpenArc.

### Command Bar action coverage

OpenArc treats Peek as the current page in the picker. Offer Close Peek, Open as Tab and, when the parent has room, Open in Split View. Keep actions that would rename or move the page behind it out of the results. This is an OpenArc behavior check. Live ArcMod ranking over a preview is unmeasured.

ArcMod 1.168.0 bundled command metadata, inspected on 28 December 2026 without opening a browser window, includes folder collapse, moving to a new folder, removing Favorites, split conversion, unmuting all tabs, search settings, Air Traffic Control, calculation results and suggestion deletion. The same bundle lists “Move to Top Apps”, “Unpin from Top Apps”, “Copy current tab”, “Flip to vertical split view”, “Clean up Folders” and “Reveal All Folders”. These are alternate queries for existing actions. Their live ranking and every keyboard gesture have not been measured. [Arc’s macOS release notes](https://resources.arc.net/hc/en-us/articles/20498377604887-Arc-for-macOS-2023-Release-Notes) document ⌘L followed by Return as refresh. Keeping the same preview alive on refresh is an OpenArc decision. The history grouping list is from the bundle’s `command_bar_behavior.json`. Preserve separate open tab choices and explicit addresses when grouping repeat history results.

[Arc’s macOS release notes](https://resources.arc.net/hc/en-us/articles/20498293324823-Arc-for-macOS-2024-2026-Release-Notes) document Tab immediately after ⌘T for actions. In OpenArc, an empty New Tab field enters the Actions filter. A typed site hint still takes precedence. Clicking the Actions capsule also leaves the filter in OpenArc.

**ArcMod 1.168.0 (88413), 29 Dec 2026.** A new Incognito window with no site open, dark appearance and inset left sidebar, 1800 × 1065 pt, captured at 1280 × 757 in sRGB. Tab in the initial focused field showed a glowing Actions capsule without a visible close glyph, the placeholder “Search…” and five visible results. The capsule measured about 67 × 24 pt with fill near #434ade. The selected row was near #4248d7. No match left only the input row, about 64 pt tall. Escape with text cleared the filter and draft. Backspace in the empty filter also returned to the focused New Tab field. The first five entries were New Google Doc, Open Task Manager, Restore Data, New Notion Page and Open Profile Preferences. OpenArc offers all five entries in that order and keeps an empty result announcement for assistive technology. Restore Data asks before continuing in a regular window. The recovery scope, limits and confirmation are OpenArc choices. ArcMod’s recovery dialog and retention policy were not measured. Keep the sampled colour and initial ordering specific to this private case. Applying the capsule shape to regular windows is an extrapolation. Regular ranking, typed order and the historical slash shortcut are not established by this measurement.

Use `bar-actions` for available actions, folders, splits and the [slash followed by space filter](https://resources.arc.net/hc/en-us/articles/20498417809815-Arc-for-macOS-2022-Release-Notes). An empty action match must never become a web search. Use `bar-keys` for immediate Enter before history replies, changing search provider with text present, and deleting a single history suggestion. Use `bar-journey` for the compact editor and overlay layout. Check `bar-keys` and `state-regression` for custom sites using encoded or repeated query keys. Only the search term belongs in the suggestion list. Keep commands that require a real account or an unsupported Arc service out of the bar.

OpenArc accepts `Open Parent/Folder` and `Pin to Space/Parent/Folder`, including a partial last name. Treat the path syntax and ordering as OpenArc behavior until measured in ArcMod.

## Links and new tabs

**Little OpenArc.** Measured in a temporary Little Arc window with the Default Space active on 15 Dec. The observed window was 892 × 609 pt with a 47 pt toolbar, traffic-light centres at x = 17, 40, 63 and y = 23.5 pt. Page x = 0, y = 47, full width and flush to the bottom. The 31 pt address surface starts at (83, 8), with a 22 pt Profile capsule at x = 91, domain alone in the centre, extensions and copy on the right. While loading, the domain shrinks and the loading mark appears below it. The separate Open in [Space] button shows ⌘O. Its chevron opens a searchable 244 pt picker 4 pt from top and right, with a 46 pt search row and 46 pt Space rows, 26 pt icons. The link hover preview is a rounded 24 pt pill inset 10 pt at the bottom left. **Size and placement** were measured in ArcMod 1.168.0 on 29 Dec 2026 with loopback links, one 1800 × 1169 pt display and a work area of 1800 × 1065 pt. The last size is remembered and position is not. With no Little window open, the next is centered on the pointer, kept 20 pt inside the work area and shrunk to fit it. With one open, the next copies its size 30 pt right and down, within the same margin. Treat 892 × 609 pt as the size observed on 15 Dec and OpenArc's first-run default. New Incognito Window copied the front window's size and stepped 29 pt. OpenArc applies that step to blank windows and links opened in a new window by inference, and starts at the pointer when the open Little window is on another display. ArcMod saved the size when a window moved. A size set last through accessibility, or on one of several open windows, was not always kept. OpenArc saves the last change to any Little window. The small-width layout, light colours and animation timings are inferred.

- **JavaScript prompt** (reference screenshot, December 2026). The native sheet shows the site followed by “says”, the page message, one selected text field, Cancel and OK. The two-line example measures 311 × 178 pt at 2×. An AppKit sheet with a 279 × 24 pt accessory matches that size. In an isolated Chrome 157 reference, OK with no text returned an empty string and Cancel returned null.
- **A link that opens a new tab** (`target=_blank`, `window.open` after a click) opens next to the current tab and switches to it.
- **Back from a link tab.** Measured in a disposable Arc window in Default on 18 Dec 2026. From a local target-blank link, ⌘[ and ⌘] traversed the child’s own history. At its first page, another ⌘[ took the window from two local tabs to one and returned to the source. Two nested `window.open` calls unwound from three tabs to two to one. This measured shortcuts and tab counts. The enabled Back button was reported separately and remains unmeasured. Orphaned tabs, saved tabs, split panes and unrelated intervening selections follow OpenArc safeguards and were not measured in Arc.
- **⌘-click and "Open Link in New Tab"** open it in the background next to the current tab and show the toast "New Tab Created". The view doesn't switch.
- **Restoring tabs in OpenArc.** Check ⇧⌘T after quitting, after restoring from the Library and after clearing an archive entry. Keep the current profile and restore the original Space when it still belongs to that profile. Returning to a split preserves the selected pane.
- **Closing a tab** activates the most recently used tab of that Space, so closing a just-opened tab returns to where the user was.
- **From a pinned or favorite tab,** a link to another site opens in Peek. ⇧-click opens Peek and ⌥⌘-click opens Little OpenArc when those Links settings are on (`src/preload/pageExtras.ts`).
- Compare like source tabs before changing automatic Peek. With Peek enabled, the same cross-site target-blank redirect opens a full tab from Today and a preview from a pinned tab or Favorite. Cover these and explicit Shift-click with `peek-links`. Do not add per-site exceptions for differences in pin state.

## Peek

- When submitting over Peek, only apply Air Traffic Control rules to explicit addresses. Search and history suggestions stay in the current profile, consistent with the normal Command Bar. The `peek-bar` regression sends the same destination through both paths.

- **Supplied ArcMod screenshot, 28 Dec 2026.** A 1800 × 1065 pt window at 2×, dark page, sidebar hidden, Display P3. The exact theme selection is unknown. The source frame is inset 19 pt. Black page pixels under the overlay retain about 70% of the adjacent gradient colour. The preview has an approximately 8 pt radius. Control bounds are 34.5 × 33.5 pt with a 10 pt gap. See the [comparison and limits](../../../BROWSER_JOURNEYS.md#routing-automation-and-browser-controls). Keep these colours specific to the dark default Peek. Other Spaces use their own gradient.
- **ArcMod 1.168.0 (88413), 28 Dec 2026.** Regular pinned loopback page with the sidebar hidden, development toolbar visible, 1800 × 1065 pt at 2×. Light, dark and gradient links preserved the same control colours and approximately 30% parent transmission within each of two Spaces. The dark gradient had navy controls. On a slate frame around #7d7d95 the controls were near #0d0d12 with pale glyphs, sampled from a downscaled sRGB capture. The imported custom dark treatment fits that sample. The precise picked theme, zoom, hover colours, other hues and an explicit light Space appearance are unverified.
- **ArcMod 1.168.0 (88413), 29 Dec 2026.** In a temporary regular Space, chose the blue preset (eighth on the first page) and the sun icon. Hidden sidebar, development toolbar, 1800 × 1065 pt, 3600 × 2130 Color LCD JPEG. Pinned loopback contrast chart, cross-host dark preview, viewport 1440 × 1041 at 2×. Mean RGB in 16 px blocks on the frame, black and white bands and close control was (164,201,221), (114,140,153), (191,217,230) and (242,247,251). The 77-level difference agrees with 30% page transmission. Fit custom light fills to the sampled hue at about 96.6% lightness. Hover and other light hues are extrapolated. Zoom was inferred from viewport size.

- In a disposable Arc private window on 18 Dec, both ⌘L and ⌘T opened over the existing Peek. ⌘L selected the preview’s full URL. Wheel input in the exposed preview moved its own document by 113 and 138 px in the two samples. Neither the parent page nor the input moved. Outside the preview, the wheel did nothing. Escape restored the same scrolled preview. Submitting a new local address dismissed it and selected the destination in a separate tab, preserving the parent. The measured displacements are observations for those events, not animation constants.

- Measured on 17 Dec 2026 in Arc on a second Space with a white local page and a blue preview. In 1800 × 1065 and 1200 × 800 pt windows the card is centred, 80% wide, 12 pt from the top and bottom. No header. The three buttons start 13 pt outside the right edge and 7.5 pt below the top, are about 34.5 × 33.5 pt and spaced 43.5 pt centre to centre. OpenArc reserves space for them at narrow widths. The default dark appearance was measured. Other themes are inferred.
- Scale is about 0.5 at the start, approaches 1 by 200 ms and settles near 300 ms. The exit shrinks towards 0.5 and fades in about 200 ms. Clicking outside or pressing Escape closes it. Open as Tab promotes the preview. Open in Split View keeps the source and preview together.

## Downloads

[Arc’s macOS release notes](https://resources.arc.net/hc/en-us/articles/20498377604887-Arc-for-macOS-2023-Release-Notes) describe sidebar progress and Library access. Use these [OpenArc checks](testing.md#state-and-download-checks) when comparing the flow.

- Each active transfer has a row at the bottom of the sidebar. Show total size and an ETA when available. For an unknown total, show bytes received and indeterminate progress. Keep Cancel accessible and paused transfers visible.
- Click the transfer for controls. Hover Library for recent downloads. Click Library to open it, or use ⇧⌘J for Downloads. Check simultaneous transfers and reduced motion separately.
- **Measurement gap** — The sidebar disappeared during a local Arc transfer on 16 Dec 2026. The fly-in path, spring and hover delay are OpenArc approximations. Use an isolated local download fixture to check them.

## Library › Spaces

- Every Space is a column: a smaller copy of its sidebar in its own theme colours. The header has the icon, name, a profile chip and a pencil; then pinned tabs and folders, the Clear divider and the Today tabs; the footer has a reorder handle and a "…" menu. A "+" after the last column starts a new Space.
- Each column scrolls on its own, and the row of columns scrolls sideways when there are more Spaces than fit.
- The Library pushes the page to the right at full size; it doesn't squeeze it.
- Tabs and folders drag between columns, and columns reorder by the bottom-left handle.
- **Moving to a Space on another profile asks first:** the profile's face, "Move tab to …?", "Don't ask again", Cancel (ESC) and Move it (↵). Moves within one profile happen at once. The same prompt appears for "Move to" in the tab, multi-tab and split menus (`moveConfirm.ts`, `MoveTabDialog.tsx`, setting `confirmProfileMove`).

## Settings window

- **Advanced** omits the old sound effects switch. Its controls cover restore windows, drag the window from the top 14 px of webpages, show the full URL in the toolbar, Shared Quotes (a "Copy Quote" pill on selected text and ⌃⇧⌘C, copying a `#:~:text=` link), automatic Picture in Picture, and "Allow websites to get your theme data" (injects Arc's `--arc-palette-*` CSS variables).
  - OpenArc-only options (URL bar in the sidebar, sidebar position, Memory Saver, updates, Developer Mode on localhost) live behind "More Settings…" in `openarc://browser-settings`.
- **Links** has the global ⌥⌘N shortcut for Little OpenArc (`littleArcShortcut.ts`), ⌥⌘-click → Little OpenArc, the Little OpenArc archive delay and ⇧-click Peek. [Arc’s 2023 release notes](https://resources.arc.net/hc/en-us/articles/20498377604887-Arc-for-macOS-2023-Release-Notes) describe resurfacing an existing Little window on a repeated external link. Match the current URL within the destination Profile. ⌘O opens in the main window and [⇧⌘O chooses a Space](https://resources.arc.net/hc/en-us/articles/20498417809815-Arc-for-macOS-2022-Release-Notes). The Archive has a [Little OpenArc filter](https://resources.arc.net/hc/en-us/articles/20498293324823-Arc-for-macOS-2024-2026-Release-Notes).

## Interaction checks across overlapping views

In a temporary dark Arc window on macOS on 18 December 2026, with local pages containing both a scrollable document and an inner scroller, these were distinct interactions.

- The Command Bar and Find kept keyboard focus while wheel input over the exposed page scrolled the target under the pointer. The Site Settings and Extensions popovers also allowed outside page scrolling. The USB device chooser and native split menu blocked that scrolling. Peek accepted scrolling on its own content and inner scroller without scrolling the page behind it.
- Opening Find with a 14-character selection started with an empty field in the measured window. After a search, Escape left the match selected. ⌘G continued finding with the bar closed. Verify both an empty and an active search.
- Duplicate opened a background tab with its own Back chain. A new window started without a selected tab. Selecting a shared page explicitly could transfer its live view. Do not clear it just because the selected Space was activated again.
- An HTTP authentication sheet measured 413 × 257 pt on the test origin. The native permission chooser, a browser popover and a site JavaScript sheet have different input behavior. Compare each against its own reference.

## Site Controls popover

- **Card:** 236 wide, radius 20, its top 27.5 pt below the middle of the sliders button. Measured in the stock Arc recordings of 22 Oct 2026, as are the sizes below. An earlier note had 252 wide, 13 px headings and 30 px circles.
  - It grows out of the pointer tip and shrinks back into it. The theme picker opens the same way. See [Motion](../../../reference/design-tokens.md#motion).
  - **ArcMod 1.168.0 (88413), 29 Dec 2026**, a disposable 1200 × 800 pt dark Incognito window at 2×. Opening at 60 fps grew from the pointer, peaked at 1.7% over its width and settled after about 400 ms, which fits the 404/32 spring. The close was not captured.
  - In that window the card read (44,45,49) at the top and (42,43,47) at the bottom over the sidebar. Over the page's black stripe it read about 46, and over white about 126, so roughly a third of a blurred backdrop shows through. The 27% white rim is on the top and bottom edges only.
  - OpenArc uses `rgba(43,43,49,0.93)`, the value measured in ArcMod on 26 Dec. The page is a separate native view, so CSS cannot blur it and sharp page text showed through at lower opacity. Over a white page ArcMod's card is therefore lighter than OpenArc's.
  - The 22 Oct recordings of stock Arc showed a darker card, (22,20,31) over a dark sidebar. Prefer the live values.
  - All light values here and in the "+" menu are extrapolated.
  - Centred under the sliders icon.
- **Top row:** 4 tiles of 48 × 32, 8 apart (Share, Copy Link, Capture, Capture Full Page). In dark mode they are opaque and neutral, from `#262626` at the top to `#161616` at the bottom, with a fine light top edge (86,86,86) and a dark rim.
- **Headings:** "Extensions" / "Settings" in near-white 14 px semibold. "Manage" / "More" links appear on hover.
- **Extension tiles** and the Secure pill are 4% white, slightly lighter than the card. A pinned extension has a badge (white circle with a dark pin).
- **Setting rows** (colours from an earlier reading): 32 px icon circle, solid (`#f2f2f2` with a dark icon) when On/Allowed, dim (`rgba(255,255,255,0.13)` with a light icon) when Off/Blocked/Ask. The recordings show a dim circle near 25% white with a dark icon instead. Check it in ArcMod before changing it.
- **Developer Mode row** toggles the current host. Local servers start from `developerModeOnLocalhost`. OpenArc stores individual local exceptions in `localDevModeOverrides` and keeps Incognito toggles inside the window.
- **Footer:** Secure / Not Secure pill and a round "…" button (`#444444`, opaque) under a 17% white hairline, with a menu (Clear Cache, Clear Cookies, Manage/Add Extensions, All Site Settings).

### ArcMod permission and cookie comparison

Measured 26 December 2026 in ArcMod 1.168.0 (88413), dark appearance, 1800 × 1065 pt at 2×. Use disposable windows and fresh loopback origins.

- The 236 pt wide permission card pointed to Site Controls. Its top was at y91 pinned and y96 floating, with an 11 pt pointer above it. The reference sample reached about 28% scale by 80 ms, 65% by 129 ms, 96% by 203 ms and 102% by 305 ms, settling by about 513 ms. Allow stayed disabled through the opening motion. OpenArc approximates this with a spring and a 600 ms approval delay. Preserve the same request and deadline through a sidebar toggle.
- The Third-party cookies page had a 56 pt header, 692 × 36 pt settings search field and 680 pt card. The Add site dialog measured 512 × 198 pt, or 228 pt high with the current Incognito session checkbox. The default regular choice allowed third-party cookies. A temporary exception belonged to the open private session.
- In a separate Incognito window with the floating sidebar and default dark private appearance, a loopback test set a Secure, SameSite=None cookie on localhost and embedded that site under 127.0.0.1. The frame saw only its partitioned cookie through the network, document.cookie and Cookie Store. Storage access returned false. A trusted click after the first-party interaction showed the permission card. Native controls could not focus its approval button. Approval, zoom and the underlying Space theme were unmeasured.
- Context’s sign-in and sign-up forms loaded without a browser storage prompt in both regular and private windows. The website’s own privacy banner was visible. In the loopback comparison, regular access succeeded without a grant. Incognito rejected an automatic request. Clicking the embedded control before any top-level interaction with its site also failed silently. After direct interaction with that site, a new click in the embed triggered the card. The reference incorrectly described this as access to sensors. OpenArc names both origins and the actual data requested, so its text may need more lines.

## Developer Mode

- **Root addresses, 27 December 2026.** In the [dark ArcMod Incognito comparison](#dock-and-incognito), the resting strip omitted the final slash from the loopback origin. ⌘L selected the complete address including the slash. The current page title led the list. Escape restored focus to the previously focused link. Use the full address for the shortcut and the compact address for the idle strip.

- **Strip measurements, 17 Dec 2026.** See the 12.00.14 PM Arc recording at 24.2 s, 26 s and 26.98 s. The strip measures 80 device pixels at 2×. Use 40 pt height, a diagonal stripe period of about 45 pt across the bar and 28 pt tool spacing. The blue base measures around RGB (52,59,204) in that recording. The picked-theme reference measures #5f6070 and #626373 in the two stripe bands. Imported single-colour dark themes extrapolate from #666789. Other themes fall back to the selection colour. The strip spans all panes in a split.
- **Loading correction, 17 Dec 2026.** End the stripes and their solid base at 40 pt, even before the page paints. Keep the area behind the page transparent. The inline editor follows the page’s top corner radius, including custom settings and full screen.
- **Address** starts 41 pt into the strip. Show a monospaced address with scheme, host, port, path, query and fragment, independent of the general full URL preference. Arc omits a bare root slash. Clicking selects the address in place. Keep the tools visible until typing, then show a full-width suggestion list below the same field, five 50 pt rows at most. In ArcMod 1.168.0 (88413) on 26 December 2026, ⌘L opened the full-width list immediately with the current page title selected first. This held with the sidebar pinned and hidden in a dark Incognito window on a 2× display. The first highlight spanned 46 pt. We saw four Arc links below the title on an otherwise empty private window. OpenArc uses private shortcuts in the remaining slots and keeps recent tabs within the window’s scope. Regular-window ordering is unmeasured. Escape cancels and Return navigates the focused pane.
- **Toolbar correction, 17 Dec 2026.** Measured with Arc accessibility on a temporary localhost page in Default. The 28 × 28 pt Site Settings button starts 8 pt in. The OpenArc buttons on the right are Copy Link, Capture, Toggle Console, Toggle Network Panel, Inspect Element, Extensions Menu, pinned extensions, Split View Menu. The gap after Copy Link measures 28 pt. After Capture and Inspect it measures 16.5 pt. The final button ends 5 pt before the edge. Console and Network switch panels and close an already selected panel. Inspect activates the element picker. Keep DevTools docking and ⌥⌘I available.
- **Split View Menu** opens a native menu with Add Right Split, Add Left Split, a separator, Add Top Split and Add Bottom Split. In existing splits OpenArc offers additions on the current axis, conversion, removal and separation. The Command Bar follows the same axis rule. The latter menu remains unmeasured in Arc.
- **Extensions Menu** shows a profile header, 234 × 40 pt rows with 6 pt gaps, a dedicated pin control, Add Extension… and Manage Extensions… in a scrolling popover. The profile name and available extensions must follow the current tab.
- **OpenArc feature scope.** Omit Capture Window (Portrait Mode), including the watermark, colour slider and Option-click shortcut. Keep the ordinary camera for drag selection, Escape to cancel and full-page capture in Site Settings.
- **Reload button** in the sidebar gains a ⌄ menu: Normal Reload, Hard Reload, Empty Cache and Hard Reload.
- **Sidebar row:** the active tab of a Developer Mode site has a 2 pt dashed outline, 6 pt of yellow (254,215,2) then 6 pt of dark (51,43,9), over the usual row fill with no yellow wash, and shows its host on a second line in the dim text colour (measured on Arc; `DevOutline` in `TabRow.tsx`).

## Split View

- **Panes:** up to 4.
  - Add them by dropping a tab on the page edge zones or on a split's sidebar row (centre band), or with the menu's Add Tab….
  - Direction: row or column via "Convert to Vertical/Horizontal Split View".
- **Pane bar** (28 px): ← →, then the centred lock and host (the full URL when `showFullUrlInToolbar` is on; click to edit that pane's URL), then × (remove from split). The focused pane has a 1.5 px outline in the text colour at 55%, not an accent ring.
- **Split row menu:**
  - Share Split View… / Separate All Tabs / Add Tab… (disabled at 4) / Convert…
  - "Tab Options" header plus a submenu per tab (that tab's menu)
  - Change Icon… / Rename… / Duplicate / Move to ▸ / Archive Item / Archive Tabs Below
- A renamed split shows overlapping favicons plus the title. The regular split row has separate 28 pt segments with 4 pt gaps and insets. Its remove buttons only occupy space on hover (12.04.30 PM recording at 8.83 s).

## Theme picker and new Space

- Edits preview live on the window background and sidebar, including for a draft Space. With Reduce Motion enabled, creating a Space skips the celebration delay. Site, icon and theme popovers pivot at their pointers and become inert while exiting.
- Draft "Create a Space" panel: icon, name, Profile, Choose a Theme, Create / Cancel.

## Document viewers

On 22 December 2026, Arc 1.178.1 opened a generated three-page PDF over loopback in its Chromium viewer. Check the page selector, thumbnails, zoom, fit, rotation, drawing, print and download controls. Arc also showed Add Text and Save to Drive. On 26 December 2026, ArcMod 1.168.0 (88413) in a dark 1800 × 1065 pt Incognito window at 2× displayed Add Text, drawing, Download, Print and the overflow menu at 100% zoom on a three-page loopback PDF. Save to Drive was absent from that toolbar. No regular Space theme was selected.

OpenArc adds text through the built-in editor in top-level PDFs. Reopen the edited download in a fresh viewer. New edits retain Chromium Ink2 text metadata. Reopen, revise, remove and undo an annotation. Older flattened copies remain flat. Lines outside the standard encoding use rasterized glyphs with search metadata. In a regular tab only, [Save to Google Drive](../../../docs/guide.md#saving-a-pdf-to-google-drive) uses desktop sync or an explicitly configured OAuth build. The regular Drive path is an OpenArc implementation. Its live account UI has not been compared.

Chrome for Testing 153 and OpenArc on Chromium 152 made the same view-or-download decision for 55 generated cases covering local paths, HTTP and explicit attachment disposition. A JSON checkbox tint and a one-device-pixel XML offset differed. These checks cover the supplied samples. They do not establish identical appearance for every OS, codec or document.

## Chrome behaviours to copy exactly

- **Context menus** (`contextMenu.ts`):
  - Page: Back/Forward/Reload | Save As…/Print…/Share | View Page Source/Inspect.
  - Link: Open in New Tab / Split View / Little OpenArc / Peek / New Window / Incognito | Save Link As… / Copy Link Address / Copy Link Text.
  - Image: Open Image in New Tab / Save Image As… / Copy Image / Copy Image Address / Search Image with Google.
  - Video/audio: Loop / Show Controls / Picture in Picture | Open / Save / Copy address.
  - Selected text: Copy / Copy Link to Highlight / Search {engine} for "…" / Print… | Look Up / Speech.
  - Text field: spelling suggestions / Add to Dictionary | Emoji && Symbols | Undo/Redo | Cut/Copy/Paste/Paste and Match Style/Select All.
  - Extension items, then Inspect, at the end.
- **Error pages** (`errorPages.ts`):
  - "Your connection is not private" with NET::ERR_CERT_*. Advanced explains the certificate error. Back to safety goes back or closes the tab. “Proceed to host (unsafe)” follows [Chrome’s exception rules](electron-gotchas.md): one profile, host, certificate and error for a week. HSTS sites and revoked or malformed certificates show Chromium’s explanation with Reload and no Proceed. A page opened this way stays Not Secure, without password filling. Site Controls → ⋯ → Turn On Warnings, clearing history or a valid certificate from that host ends the exception. No Proceed after a form submission, because Electron has no resubmission prompt.
  - Match [Arc’s light Incognito warning](testing.md#arcmod-comparison-results) with the error code under Advanced, gray links in light mode and blue links in dark mode. Expand the code for certificate details. View Certificate uses the same macOS sheet as Site Controls. Arc showed Proceed for an untrusted local certificate. OpenArc also offers “Open Wi-Fi sign-in page” in a separate tab and “Retry connection” for a failed GET in the original tab.
  - "This site can't be reached / Check if there is a typo in host. / DNS_PROBE_FINISHED_NXDOMAIN" with Reload; Chrome wording for refused, timed out, reset, no internet, SSL, too many redirects, empty response.
  - An HTTP 4xx or 5xx without a body shows Chrome's page with “HTTP ERROR” and the status. The strings match the ones in Chromium's own `locale.pak`. Any body, even a space, is left alone.
  - Auto-reload when the connection returns, for connection errors only.
- **Pop-ups:** blocked without a click or keypress in the last 5 s. The toast says "Pop-up blocked", and Site Controls then shows "Pop-ups and Redirects" so the site can be allowed.
- **Site permission cards.** Measured Arc 1.178.1 on 18 Dec 2026 using fresh HTTP loopback origins in temporary regular (non-Default Space) and Incognito windows. The card sits at y96, centered at x206 in a 238 pt sidebar, pointing to Site Controls. It is 236 pt wide with 10 pt padding, a 32 pt circular tile, an 8 pt gap and a text column up to 168 pt wide. The two 104×32 pt buttons sit 16 pt below the message with an 8 pt gap. The right button uses a lighter neutral fill in dark mode.
  - For a loopback IP and five-digit port the camera, mic, location, notifications, clipboard, local fonts and MIDI prompts measured 119 pt high. Combined “camera, microphone” and window management measured 136 pt. Let text wrap naturally. HTTP can break after the scheme. HTTPS, approximate location and light mode remain extrapolated. The cross-view backdrop approximates native vibrancy.
  - “Not Now” denied a second request for camera and location in Incognito and notifications in a regular window. “Allow” permitted a second font request. Outside dismissal returned default for a regular notification request. Escape alone left the Arc camera prompt up in Incognito. OpenArc keeps Escape as a dismissal without saving a choice. Private tabs deny notifications.
  - On 22 December, fresh loopback origins in temporary regular and Incognito Arc windows both reported `Notification.permission` as `default` in a document and `denied` in its worker. Permissions queries for notifications and visible push reported `prompt` in both. `PushManager.permissionState` rejected omitted and false `userVisibleOnly` with `NotSupportedError`. In a private window, pressing a real button returned `denied` for an initial notification request after 1.8 s. A separate private origin got `AbortError` from a valid subscription after 1.3–1.8 s. Both then reported `denied`. A silent subscription failed immediately and left the origin undecided.
  - Arc used the same wording for MIDI and SysEx. OpenArc distinguishes device reprogramming. Keep explicit scope for file access, network access and other unmeasured Chrome fallback prompts. Cancel on a file applies to that request only. Never start preview capture before consent. macOS recovery follows site consent separately.
- **Device chooser.** In Arc Incognito on macOS, USB, HID and serial were centered 50 pt below the top of the window, 448 pt wide with a 408×280 pt list. The one-line USB title produced a 420 pt dialog. HID and serial wrapped to two lines for the same loopback host and measured 444 pt. Rows are 38 pt high. Cancel and Connect measured 85×36 pt each. Bluetooth and light mode are extrapolated.
- **External apps.** OpenArc asks before opening eligible links through a separate application. Only remember an explicit choice scoped to the requesting origin and scheme.
- **Memory Saver "never put to sleep":**
  - on screen;
  - audible, or audible within the last 60 s;
  - camera or microphone;
  - screen sharing;
  - USB/HID/Serial/Bluetooth device;
  - Picture in Picture;
  - unsubmitted form edits;
  - DevTools open;
  - a site with the notifications permission;
  - `keepActiveSites`.

  Pinned tabs are not exempt (Arc sleeps them). Sleeping tabs keep their back/forward history (`navigationHistory.restore`) and show a dotted ring around the favicon. All sleeping must go through `tabs.sleep` and `tabs.sleepBlocker`.

## Keyboard shortcuts

Source: [Arc Help Center › Keyboard Shortcuts](https://resources.arc.net/hc/en-us/articles/20595231349911-Keyboard-Shortcuts), plus the standard menu keys Arc and Chrome add on macOS. Every command with a key lives in `src/shared/commands.ts`, so it shows in the menus, the Command Bar and Settings › Shortcuts, and users can remap it. Never hardcode a key elsewhere.

- Arc's list: ⌘T, ⌘N, ⇧⌘N, ⌘W, ⌥⌘N (Little OpenArc), ⇧⌘T, ⌘D (pin), ⇧⌘C, ⌥⇧⌘C (Markdown), ⌘L, ⌘S, ⇧⌘K, ⌘1–9 (tabs), ⌃1–9 (Spaces), ⌃Tab (recent tabs; ⌃⇧Tab backwards), ⌥⌘↑/↓ (tabs), ⌥⌘←/→ (Spaces), ⌘[ ⌘] and ⌘← ⌘→ (history), ⌃⇧= / ⌃⇧- (add/close split), ⌃⇧1–4 (split focus), ⌘Y, ⌘+ ⌘- ⌘0, ⌘R, ⌘F.
- Menu keys: ⌘Z / ⇧⌘Z (undo/redo tab actions), ⌘G / ⇧⌘G, ⇧⌘R, ⌥⌘I, ⌥⌘J (console), ⌥⌘U (view source), ⌃⌘F, ⌘P, ⇧⌘S, ⌘O, ⇧⌘J (downloads), ⇧⌘⌫ (clear browsing data), ⌘M, ⇧⌘W, ⌘,.
- **The page gets a key first, and OpenArc acts only if the page leaves it alone.** The few keys in `RESERVED` (`src/main/shortcuts.ts`) are the exception. Give a new command a menu key and leave it out of `RESERVED` unless ArcMod reserves it.
  - Measured in ArcMod 1.168.0 on 30 December 2026, with native keys sent to a disposable copy's regular window and a page that did or did not call `preventDefault`.
  - **Never reached the page:** ⌘T, ⌘L, ⌘N, ⌘W, ⇧⌘W, ⇧⌘T, ⇧⌘N, ⌥⌘N, ⌥⌘↑, ⌥⌘↓, ⌃Tab, ⇧⌘C, ⌥⇧⌘C.
  - **Reached the page, and ArcMod did nothing when the page used them:** ⌘Z, ⇧⌘Z, ⌘D, ⌘S, ⌘Y, ⌘F, ⌘R, ⌘P, ⌘K, ⌘E, ⌘., ⌘,, ⌘[, ⌘], ⌘←, ⌘→, ⌘1, ⌃1, ⌃D, ⇧⌘D, ⇧⌘J, ⇧⌘K, ⌥⌘←, ⌥⌘→, ⌥⌘C, ⌥⌘I, ⌥⌘J, ⌃⇧=, ⌃⇧-, ⌃⇧1.
  - When the page ignored them, ⌘D pinned the tab and ⇧⌘J opened Downloads. The other keys' fallback is unmeasured.
  - **Unmeasured:** ⌘0, ⌘=, ⌘G, ⇧⌘R, ⇧⌘S, ⇧⌘O, ⌃⇧Tab, ⌥⌘U and ⌘O in Little Arc. OpenArc reserves ⌃⇧Tab to match ⌃Tab, takes ⌘O in Little OpenArc first and gives pages the rest.
- ⌘Z, ⇧⌘Z, ⌘←/→ and ⌃D edit text in a focused field (`src/preload/editing.ts`) and are browser actions elsewhere. Edit › Undo and Redo hold ⌘Z and ⇧⌘Z for both meanings.
- **Rapid tab close and restore.** In disposable ArcMod 1.168.0 (88413) windows on 26 December 2026, closing two distinct loopback tabs with ⌘W then pressing ⇧⌘T twice restored the last closed page first in regular and Incognito windows. With page content focused, ⌘Z produced no visible restoration. The regular window also showed this result with foreground key delivery. The checks used separate, verified actions. Timing between keys and theme settings were unmeasured. OpenArc retains the requested ⌘Z undo for regular Today tabs. Keep Incognito entries out of the saved Archive.
- ⇧⌘Z reverses the last ⌘Z. When ⌘Z had nothing to undo and reopened a closed tab instead, `store.pushRedo` makes ⇧⌘Z close it again.
- Synthetic CDP key events (`scripts/cdp-key.mjs`) reach `before-input-event`. Invoking `command.run` tests the command handler directly. For a menu accelerator or the destination of a real keystroke, use the [foreground window check](testing.md#cross-window-and-asynchronous-regressions).

## Gestures

- **Two-finger swipe on a page:** back/forward with Chrome's history-swipe arrow (`src/preload/swipeNav.ts`, then `swipeNavigate()`, then the `swipe` HUD).
  - History navigation starts on clearly horizontal motion the page cannot consume. A canceled wheel belongs to the page or embedded frame even when the canvas has no scrollable overflow. For the root, respect `overflow-x: hidden|clip` on html/body. Many sites are wider than the window but hide the overflow, and counting them as scrollable broke forward swipes.
  - Arc's indicator is a large dark half-circle (84 px radius) sliding out of the page edge with a bold white arrow. It brightens at the threshold. OpenArc uses 260 px of travel, up from 150 px. The hidden setting `swipeThreshold` overrides it for live tuning; pages read it on load.
  - After a swipe ends, ignore residual wheel events until a fresh touch or the end of momentum. Use 260 ms of quiet as the fallback. Otherwise macOS's momentum tail restarts the gesture and the arrow blinks in and out, or navigates twice.
  - Updates go at most once per frame. The HUD view is only moved or shown when something changes, and is cleared to `null` before hiding.
  - Release (idle or decaying momentum) navigates, and only if there's history in that direction.
- **Two-finger swipe in the sidebar** switches one Space per gesture. `sidebarSwipe.ts` tracks a passive wheel stream with a 16 px commit threshold. Native `sidebarPhase` events reach both shell and overlay through `windows.ts`. Holding past 250 ms keeps the same gesture. Momentum cannot commit again. A new touch immediately unlocks, and wheels without phases use a 250 ms quiet period.
- **Pinch:** zooms pages (`setVisualZoomLevelLimits(1, 3)`; Electron disables it by default).
- **Three-finger swipe** (macOS "Swipe between pages" set to three fingers): `BaseWindow` `swipe` event, back/forward.
- **Mouse side buttons:** back/forward.

## Extension popups

- Arc shows an action popup as a small titled window: red close button, greyed minimize/zoom, no title text, content sized below the title bar. This comes from the patched `PopupView` in `electron-chrome-extensions`. Don't make it frameless.

## Extensions in Arc (what was found without running one in it)

These findings come from Arc 1.174.2 binaries and third-party reports. Chromium lives in `Frameworks/ArcCore.framework` and the Swift interface in `MacOS/Arc`. Live extension behaviour remains unverified. Use an isolated profile for extension tests.

- **`activeTab`, optional permissions, the WebAuthn proxy:** Chromium's own code, present in ArcCore (its error strings are there). OpenArc follows Chrome 152, measured.
- **Tab groups:** ArcCore hands the calls to the app (`onCreateTabGroup`, `onAddTabsToGroup`, `onUpdateTabGroup`, `onMoveTabGroup`, `onGetAllTabGroups` in the Swift binary). Three third-party projects that patch extensions for Arc report that `chrome.tabs.group()` never answers there and nothing is drawn ([claude-arc-patch](https://github.com/quardianwolf/claude-arc-patch), [arc-sidepanel-api](https://github.com/NishantEC/arc-sidepanel-api), [arc-browser-use](https://github.com/brianlzhou/arc-browser-use)). OpenArc rejects at once instead of hanging.
- **Host access requests** (`permissions.addHostAccessRequest`): Chrome 152 shows them in its toolbar ("enhanced site controls" are on there). The Swift binary has no string for them or for site access; ArcCore has Chrome's button class, which belongs to the toolbar Arc does not use. Whether `arc://extensions` offers "Site access: On click / On specific sites" was not looked at.
- **Side panel:** none in Arc (already in OpenArc: the panel opens as a window).

## Toasts

Measured on the live Arc, 2 Dec 2026 (window captures of both themes, a 26 fps pixel track of the entrance, and one real click on the Share button). The earlier "pill in the Space accent, 13 px text, icon chip" came from a screenshot and was wrong.

- **Card:** 41.5 pt high, as wide as its text (ink 13 pt from each side: "110%" is 59.5 wide, "100%" 62). No icon. 8 pt inside the top right of the focused pane.
  - Corners are continuous and about 12 pt. In OpenArc that is `borderRadius: 14` under the global `corner-shape: superellipse(1.4)`.
  - Text 15 px. Weight 440 with -0.36 px tracking puts every letter within 0.5 pt of Arc's and gives the same ink (500 reads 12% heavier on the dark card).
- **Colours follow the Space theme** (`toast*` in `resolveTheme`, `--oa-toast*`):
  - Arc's default theme: a deep purple card, raw capture (38,19,77) down to (29,15,58), white text. CSS `rgb(41,18,79)` to `rgb(33,14,63)` reads the same in a capture.
  - A picked colour (`#666786`): a light card in its hue, (151,152,209) to (119,121,195), black text, a darker lip on the bottom row. Other colours and the light appearance follow that one fit (saturation times 2.85 at lightness 0.706 and 0.616) and are not measured.
- **Share button:** only on "Copied Current URL". The card is 46.5 pt high and 195 wide with it.
  - 31 x 27 pt, 12 pt from the right and 8 pt after the text, corners 7.5. Default theme: 20% white with a 10% white outline. Picked colour: 57% white with a 16% black outline. Both have a brighter 3 pt band along the top.
  - The mark is SF Symbols' square.and.arrow.up, 11.5 x 15 pt of ink (`ShareGlyph` in `HudApp.tsx`).
  - A click opens the macOS share menu with its top left at the button's centre. No hover state.
- **Motion:** grows from nothing at its top centre, reaches full size after about 190 ms, peaks 4.3% over at 250 ms and is back within 0.5% by 410 ms (a spring: stiffness 300, damping 24.5). It stays 5 s and shrinks away in about 180 ms.
- **Repeated clicks, 17 Dec 2026.** In Arc, eight Copy Link presses on the local fixture left the horizontal centre fixed. On a settled card, width went from 391 to 191 device pixels in about 105 ms, back to 408 at about 300 ms and settled at 391. At 150 ms intervals the low point was 158–182. Keep the latest Share target, restart the 5 s timeout and draw the overlapping scales as one card. Arc gave each toast a separate window. In ArcMod, include a toast in the capture only if it belongs to the disposable test window.
- **When:**
  - "Copied Current URL" (⇧⌘C) and the zoom level ("110%", the number alone) always show.
  - "New Tab Created", "Pinned Tab to “Space”" and "Un-Pinned Tab from “Space”" (curly quotes) show only while the sidebar is hidden. With the sidebar showing Arc says nothing.
  - "Copied URL as Quote" needs a selection. Without one Arc copies nothing and shows nothing.
- Toasts are silent, including New Tab Created and zoom changes. Keep the visual animation and timing. Keep all OpenArc interaction sounds off regardless of Arc's optional sound effects. Leave website and call audio under user control.
- Other wordings come from Arc's binary strings and have not been seen live: "Copied item links" (multi-selection), "Screenshot Copied to Clipboard", "Cannot Add New Pane" (a fifth split pane), "Pinned to “list”" (used here for a folder), "New Tab Created in <Space>", "Tab restored to <Space>", "Folder restored to <Space>. Click to view.". OpenArc's own ("Pop-up blocked", "Cleared cookies", downloads, …) have no Arc counterpart that was checked.

## Screen sharing

Measured in a temporary Arc window on macOS in dark appearance with the default Space styling, 18 Dec 2026. The centered dialog measured 610 × 610 pt with 20 pt padding. The tab list sits beside the preview. Window uses three columns and Entire Screen uses two. Arc selected the single available display. Tab audio started on and system audio started off when the site requested audio. The primary button reflected whether audio was selected. OpenArc uses its own product name. Light appearance and window-specific audio remain unverified.

## Recording dot and audio mark

Measured on the live Arc (accessibility frames, 26 fps samples of the pixels, a real Google Meet call and a page calling `getUserMedia` for each device on its own).

- **When the dot shows:** once camera and microphone are both live. Camera alone shows nothing and microphone alone shows nothing; neither does screen sharing. Once on, it stays until the camera stops, even with the microphone muted or stopped. It shows on a background tab too. (The first reading, "while the camera is on", came from Meet, where the microphone was live as well.)
  - `Tab.recording` is `'camera' | null`, set in `tabs.ts` from `PageLiveState.camera` and `.microphone` (live `getUserMedia` tracks, `preload/liveState.ts`).
- **Look:** an 8 pt white disc with a 6 pt pure red (`#ff0000`) core whose opacity runs 1 → 0.4 → 1 every 1.5 s with ease-in-out (`oa-rec-pulse`, 0.75 s alternate). A single still catches any shade from red to pale pink; don't read a colour off one.
- **Place on a tab row:** 9 pt from the row highlight's left edge, vertically centred. The favicon and title both move right by 14 pt (Arc's frames: favicon 17 → 31, title 43 → 57 in the 240 pt sidebar).
- **Place on a Favorite tile:** the bottom right corner, 6 pt in from both edges.
- OpenArc measured the same in a test instance: raw display colours (234,51,35) to (246,173,166) against Arc's (234,51,35) to (247,173,166), peaks 1.50 s apart, title 36 → 50.
- Not measured: the dot on a split-view row.
- **Audio mark:** static, not an animated equaliser (26 fps of pixels showed no change; the `MusicSprite` images in Arc's bundle are not what the tab row draws).
  - SF Symbols' speaker with three waves, 17.5 x 12.5 pt of ink; muted, the speaker with a slash, 15 x 14.5 pt (`components/SpeakerIcon.tsx`).
  - It sits between the favicon and the title, not at the row's right end: a 26 pt button at x 41..67 in the 240 pt sidebar, title from 69. Hover shows a 20 pt tile with 5 pt corners. Tooltips "Mute this tab" / "Unmute this tab".
  - A Favorite tile shows no audio mark.

## Fullscreen ownership

On 22 December 2026, a disposable Arc window on an 1800 × 1130 pt display reported a focused 1800 × 1010 CSS px viewport in browser fullscreen. Entering HTML fullscreen expanded the page to 1800 × 1130. Escape removed HTML fullscreen, restored the prior 1800 × 1010 viewport and kept the browser fullscreen and the page focused. The page received `fullscreenchange` before the final resize in each direction. Compare the restored bounds to the starting viewport on the same display. The outer size alone cannot establish which fullscreen mode is active. Use the [foreground tests](testing.md#native-fullscreen-and-display-sizes) to check the same sequence in OpenArc.

## Picture in picture

Identify the popup type before comparing screenshots.

| Surface | What owns the content | Expected return behaviour |
| --- | --- | --- |
| Ordinary video | Chromium renders the video. OpenArc draws controls in a separate overlay. | Returning to the tab closes the popup. Minimize keeps playing. Close pauses. |
| Website document | The site owns content and buttons. OpenArc supplies the bar and rim. | An untouched automatic window closes on return. A clicked or manually opened one stays open. Back explicitly returns to the tab. |
| Joined Meet fallback | The actual call view temporarily moves to the panel when no usable site document arrives. | Returning always restores the borrowed tab, including after a click. Closing the panel keeps the call alive. |

OpenArc intentionally adds focus-loss and desktop triggers beyond Arc’s measured video trigger. The [test guide](testing.md#picture-in-picture-regression-tests) distinguishes local fixtures from a real call.

Measured on the live Arc with real pointer input, 2 Dec 2026 (a fresh Arc window, flat black and white test videos, per-window captures, a real Google Meet call). Built to these numbers in `main/pip.ts` and `renderer/src/pip/PipApp.tsx`.

Video pop-out:

- **When it pops out in Arc:** only when another tab or Space is shown, within 200 ms, and only for a video that is making sound (a muted one stays in its tab). Switching to another app, minimising, hiding Arc or covering the window did not pop it out. Returning to the tab closes it at once.
  - OpenArc also pops out when the window loses focus, is minimised, hidden, fully covered or left behind on another macOS desktop. A translucent window can take focus without causing occlusion.
  - The pop-out shows on every desktop and over full-screen windows, and stays put while the user moves between them. Returning focus to the visible tab closes it.
  - **On by default, as in Arc.** Arc automatically opened video panels with no saved override. Its binary pairs `autoPipGloballyDisabled` / `disableAutoPipGlobally` with “Enable Picture in Picture when you leave a video tab”. OpenArc sets `DEFAULT_SETTINGS.autoPip` to `true` and preserves a saved `false`.
  - All of this needs "Automatic picture-in-picture" on (`settings.autoPip`; Settings › Privacy, Settings › Advanced and the Site Controls popover). A saved false value previously explained a missing popup. Check the setting before diagnosing timing problems. Preserve the user's choice and reproduce changes in an isolated profile.
- **Window:** 6 pt continuous corners and a 1 pt inner border of 12% white, drawn idle too. Default 224 pt wide at the top left, 10 pt inside the work area.
  - Dropped anywhere, it stays there: no corner snapping. Past the work area it follows the pointer at about 0.6 of the distance and eases back inside in about 400 ms on release.
  - **OpenArc resize targets.** Use 6 px along each side and 14 px squares in the corners, with resize cursors visible before clicking. Use a 4 px rim around a call page. A side keeps the opposite side and the top or left where they are; a corner keeps the opposite corner and follows the axis the pointer moved farther along. Arc's own grab depth and its anchoring on a side drag are still to measure.
  - Resizing from a corner keeps the shape. Never narrower than 224 nor shorter than 126 (21:9 is at least 294 x 126, 9:16 at least 224 x 398). As tall as the work area less 20. The widest seen was 1111 on an 1800 pt screen (0.617 of it); the rule behind that is unknown.
  - Size and place are remembered. A new video is fitted inside the remembered box, then grown to the minimum.
  - Double-click on the picture goes back to the tab. A single click does nothing.
- **Controls on hover:** a 33% black scrim over the whole picture, fading in and out in 180 ms; they hide after 3 s without pointer movement, paused or not.
  - Tiles 28 pt high, corners 6, fill `rgba(194,194,194,.129)`, hovered `rgba(204,204,204,.18)`. Labels white semibold 13 px.
  - Under about 283 pt wide: padding 12, icons only (Back 28 x 28 top left, Minimize and Close 29 x 28 top right, 8 apart), no skip buttons, pause bars 7 x 42.
  - 288 to about 400: padding 16, Minimize (91.5) and Close (72.5) labelled, Back still an icon, skip buttons 51 pt either side of centre, pause bars 7 x 44.
  - From about 409: "Back to Tab" labelled (109), skip buttons 77.5 pt either side, pause bars 10.5 x 66.
  - Title: the host, centred, white medium 13 px. Clicking it goes back to the tab.
  - Progress bar 5 pt high (10 under the pointer), white on 30% white, 12 or 16 pt in from the sides.
- **Scrubbing:** everything but the title, a label and the bar hides. The label reads "Drag upwards to seek precisely", then "Seeking at 2× precision", 4×, 8×, 16× at 27, 87, 147 and 207 pt above the point where the press began. Seek per point = duration / track width / precision.
- **Buttons:** Close pauses the video and closes the pop-out. Minimize sends the video back into its tab, still playing. Either way the tab doesn't pop out again until it has been shown.
  - In this Arc build Minimize left an empty dark panel with the controls behind. That looks like a bug and is not copied.
- Arc's pop-out only answers pointer events that carry movement deltas, and only after one real click in Arc. Synthetic moves without deltas show nothing.

### Call pop-out and Google Meet

- **When:** leaving the call's tab. It appears about 200 ms later and slides in from the left edge to its place over about 430 ms (ease-out).
  - Returning to the tab closes a site-provided automatic panel only if it was never clicked. Hover alone doesn't count. A non-activating macOS panel can receive real clicks without taking focus. Check page input, too.
  - Chrome's Document Picture-in-Picture API lets a site resize the panel after a user gesture. The page cannot move the panel. In OpenArc one click can resize once within the panel limits. The site can query display mode with matchMedia and use PiP media queries in accessible stylesheets. See [Chrome’s document PiP documentation](https://developer.chrome.com/docs/web-platform/document-picture-in-picture).
  - Let the website populate its Document Picture-in-Picture window with its own layout, styles, participant feeds and controls. Only the bar and rim belong to OpenArc. Respect the site's preferred initial placement and request to omit Back. Track loss of window focus as well as desktop changes.
  - If Meet has no automatic response, try its Shift+M shortcut first. If no usable document appears, borrow the call view. The 16 Dec reference screenshot shows the full meeting page clips Leave at 300 × 528 pt. In the reference the 292 × 461 pt content area has no clock strip. Gemini sits above the stage on the right. The solo tile starts at (8,40), measures 276 × 357 pt and contains the whole feed. The five controls across the bottom are 54, 54, 54, 26 and 54 pt wide, 44 pt high with 8 pt gaps. Apply temporary layout rules only to the borrowed view and preserve multi-participant grids. The tab returns when the panel closes or the user returns to the tab, including after interaction. Keep the call running when Close is pressed.
- **Size** — Arc’s earlier site-provided Meet window requested 300 × 356 pt. The 16 Dec fallback reference is 300 × 528 pt. The request supplies the starting size unless a saved size applies. The minimum is the smaller of requested and starting size per axis. The maximum is the work area less the margins. With `preferInitialWindowPlacement`, ignore saved placement and leave it unchanged for the next site.
- **Chrome:** window fill `#131314`, 1 pt border `#2F2F30`, 6 pt continuous corners. A 54 pt top bar in `#212122` with no divider. The page sits 4 pt in from the sides and the bottom and 9 pt under the bar, with square corners.
- **Bar:** tiles 28 pt high in `#373738`, corners 6, at y 13. Back (28 x 28; "Back to Tab" 109 wide from about 400 pt) at x 13, Close (72.5) 13 from the right, a 24 pt chat button 8 pt left of Close, and the host in white semibold 13 px between them.
  - The chat button toggles Meet's in-call chat inside the pop-out. Arc shows it for every site; OpenArc shows it for `meet.google.com` only, where it does something.
- Close closes the pop-out and the call goes on. Back selects the tab and closes the pop-out.

### Verification limits

On 16 Dec, generated video covered the 300 × 528 layout, a separate two-feed page with its own buttons, and continued playback through a macOS Control-Arrow desktop change. The source window returned to its starting desktop and the panel closed. The signed app passed separate simulated single- and two-feed checks. Real signed-in calls, regional toolbar changes, multi-party layouts and trackpad desktop swipes still need direct observation. See [Electron limitations](electron-gotchas.md#document-picture-in-picture).

## Translate and autofill (built 8 Dec 2026; translate measured in Arc on 9 Dec 2026, autofill not)

**Translate, measured in Arc** (a second window on a Space with the default theme, dark appearance; frames from accessibility, colours from window captures):

- **The line under the address.** The sidebar's URL pill keeps its height and gains a second line: "Translation Available" while there is an offer (and while translating), "Translated" once done. 12 pt regular, at 80% of white where the address is at 60%. Text only, no icon; it truncates when the pill's buttons show on hover. Arc's two lines sit 16.25 pt apart, the address 8 pt below the pill's top edge.
  - There is no translate button in the pill and none in the Developer Mode toolbar.
  - Arc's pill measured 34 pt tall here; OpenArc's is 36 (an older measurement). Not changed.
- **The bubble** opens from that line: a system popover (blurred glass, with an arrow under the middle of the line, 45° sides, about 11 pt tall).
  - Body 236 pt wide, 100 pt tall with one line of text and 102 with two; 20 pt corners; its top 11.5 pt below the line.
  - 10 pt padding. A 32 pt circle with the SF Symbol `textformat.alt` ("Aa", 16.5 x 10 pt), 8 pt, then the text at 14 pt regular (17 pt lines): "Translate this page to English?" breaks after "page"; "Translated from French." is one line.
  - 16 pt below, two buttons of 104 x 32, 8 pt apart, 14 pt medium-to-semibold: **Options on the left** (barely lighter than the body) and the action on the right (about 23% white, with a light top edge): "Translate", or **"Use Original"** on a translated page.
  - Colours over the default dark theme: sidebar (37,37,54), body (76,76,94), Options (84,83,101), action (117,116,131) to (109,108,124), text (194,193,200). OpenArc paints the body opaque (26% white over `--oa-bg`): a view above the page cannot blur what is under it.
  - Options opens a native menu at the pointer: "Choose Another Language" (submenu), "Never Translate This Site", a separator, "Language Settings".
- **Toasts.** Translating shows none, from the bubble or for a page reached from a translated one. "Use Original" shows "Translated back to French! Use ⌘Z to undo." with ⌘Z on a chip, and ⌘Z then translates the page again.
  - Where Arc shows "Translated to %@" (a string in its binary) was not found. OpenArc shows it only for the page menu's "Translate to …" while the sidebar is hidden, which is OpenArc's own choice.
  - "Translation error (%@)" was never seen in Arc; the words in the brackets are OpenArc's.
- **Sidebar hidden:** nothing about translation shows in the window. A page reached from a translated one is still translated, silently; the line is in the sidebar when it is hovered open.
- **Not measured:** the light appearance (OpenArc's light colours for the bubble are guesses), other themes, the "translating" moment (Arc's line still read "Translation Available" a quarter of a second in), and the shorter title Arc has for a narrow sidebar.

**Autofill, not measured.** Arc showed no save prompt and stored nothing (its `Web Data` had no address, card or form history afterwards) for the test order typed with real keys into `http://127.0.0.1:9513/checkout`, three times, with and without a card, sidebar shown and hidden. Whether that is the plain-http page or Arc was not found out. So the save sheet and the suggestion list are still OpenArc's own design.

- **From Arc's binary** (`strings` on `Arc.app/Contents/MacOS/Arc`): save prompts are dialogs (`showSaveAddressEntryPrompt`, `showSaveCreditCardPrompt`): for an address "Saved addresses will appear in auto-fill next time you order something.", for a card "That way, it can be auto-filled next time". Their titles and button labels were not recovered: "Save this address?", "Save this card?" (after Arc's "Save this password?") and "Not Now" / "Save" are OpenArc's. Arc draws its own suggestion list (`arc/browser/ui/autofill_popup_view.cc`).
- Use an isolated HTTPS test form with synthetic data to measure the save prompt and suggestion list. Exercise saving only in an isolated profile. Leave personal browser profiles unchanged.
- **Chrome's, copied:** the "Google Translate" card on the Languages page, "Payment methods" and "Addresses and more" under Autofill and passwords, the wording of their switches, and the "Translate to <language>" item in the page menu.

## Known gaps (tell the user honestly)

- Native page views have circular corners, not Arc's continuous curves. The UI itself uses CSS `corner-shape` (see "Theming and CSS" in [electron-gotchas.md](electron-gotchas.md)).
- OpenArc can [save, import, manage and fill HTTPS passwords](../../../docs/guide.md#manage-passwords) on request. Keep password CSV import and export unavailable across setup and settings. Preserve direct, consent-based migration from supported browsers. Regular same-origin HTTPS forms offer save or update after explicit submission. Account suggestions require authentication. [Local domain protection and optional Google Safe Browsing](../../../docs/safe-browsing.md) are separate. There is no Chrome sync. Web Push requires a configured [provider](../../../docs/web-push.md#web-push). iCloud Passwords needs Developer ID signing.
- Translate follows Arc as measured in the dark appearance; its bubble is opaque where Arc's is blurred glass. Autofill's save sheet and suggestion list are OpenArc's own design: Arc never showed its own (see "Translate and autofill").
- Passkeys work only through OpenArc's own Touch ID vault or an extension (password managers answer through `chrome.webAuthenticationProxy`, which OpenArc has in full). Passkeys in iCloud Keychain or on a phone can't be used.
- Translucency is matched for two measured themes in the dark appearance only (see "Window translucency").

## Window translucency (measured on macOS 27, dark appearance)

Verify the disposable [ArcMod window](testing.md#measuring-arcmod) and its active Space before measuring. The first Arc calibration took a window on an unthemed Space for the `#666789` theme and matched the wrong colours.

- **Arc's default theme** (a Space with no `windowTheme` in `StorableSidebar.json`): a gradient to the bottom right that stops changing 78% of the way, with 13.3% of the blurred desktop mixed in.
  - Active, over a black / white backdrop: `(14,13,32)` / `(48,47,65)` at the top left, `(29,13,32)` / `(62,46,65)` from 78% on.
  - Inactive: flat, no desktop showing, `(11,10,29)` to `(25,10,28)`.
- **A picked theme** (`#666789`, `contentOverBackgroundAppearance: dark`, `translucencyStyle: light`, intensity 0.884): the colour as picked, flat (no gradient), at about 63% over a light glass, with 16.5% of the desktop.
  - Active, over black / white: `(91,90,113)` / `(133,132,154)`.
  - Inactive: flat `(136,135,158)`, lighter than the active window.
- **A window is "inactive"** unless it is Arc's main window while Arc is frontmost; a second Arc window is inactive too.
- **OpenArc:** `vibrancy: 'hud'` on the window. `SpaceTheme.arc` (`default` / `custom`, set by the Arc importer) selects these measured looks in `resolveTheme` (`shared/theme.ts`); themes picked in OpenArc keep OpenArc's own shading. OpenArc measures within 1 level of Arc on black and white for both themes, and 3-4 on mid grey (Arc's two glasses curve in opposite directions, `hud` sits between).
- **Not measured:** the light appearance (the default theme's light colours are a guess), other intensities (`arcGlassShare()` assumes the colour turns opaque at full intensity) and multi-colour gradients.
- **Blur:** Arc's is a little tighter (10-90% edge width 57 pt against 71 pt for `hud`) with longer tails; Electron can't set the material's radius.

## Sidebar scroll end

- Scrolled to the end, Arc leaves 120 pt of empty space between the last tab row and the bottom of the tab list's scroll area (measured from Arc's accessibility frames: 41 pt rows, last row ends 120 pt above the scroll area's bottom edge). `TodayList` in `Sidebar.tsx` uses `pb-[120px]`.

## App icon

OpenArc has one icon, its own mark in dark line art on iridescent foil. It follows the style of ArcMod’s Hologram icon without using its artwork. The owner asked to remove every other Dock icon and the **Settings → Icon** pane, so don't bring them back for Arc parity. See the [artwork notes](../../../build/icon-artwork.md).

## Welcome screen and installer

- The first setup page is light: the icon’s foil colors in slow, soft washes with grain, heavy dark type and one dark button. The reference is Arc’s welcome page (a 2023 press screenshot) and the glow and grain layers in ArcMod 1.168.0. ArcMod’s live first run was not opened, since that needs a signed-out profile. The owner rejected the earlier dark purple page with an orb.
- ArcMod 0.4.0’s disk image is a plain 920 × 436 pt Finder window with no picture. The owner chose a centered layout with an arrow for OpenArc instead. The app and Applications sit at equal distances from the middle, level with the arrow.
