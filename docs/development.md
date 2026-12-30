# Developing OpenArc

## Quick start

Use Node.js 22.21 or later in the 22.x line and pnpm 12.15.0 on a Mac. These commands work in a checkout or an extracted [source archive](distribution.md#preparing-a-source-distribution). The universal native helper is included. To rebuild it after editing [its source](../native/windows.m), install the Xcode Command Line Tools and run `sh scripts/build-native.sh` after installing dependencies.

```bash
pnpm install --frozen-lockfile
node build/check-engine.cjs  # expect 45.5.0+wvcus
pnpm typecheck
pnpm build
```

**Running `pnpm dev` or launching a local app can open your normal OpenArc data.** Use the [isolated test runner](../.agents/skills/openarc-browser-dev/testing.md#isolated-regression-runner) for QA. Read the [Keychain safeguards](../.agents/skills/openarc-browser-dev/testing.md#test-identity-and-keychain) before browser comparisons. For interactive development, `pnpm dev` reloads the UI automatically. Restart it after main-process changes.

To package a local app, `pnpm dist:dir` builds into `release/mac-arm64/OpenArc.app` for Apple Silicon and `release/mac/OpenArc.app` for Intel. It uses the signing identities available on your Mac. Review the [browser journey results](../BROWSER_JOURNEYS.md) and [site permission inventory](../PERMISSION_COVERAGE.md) before distribution.

## Commands

| Script | What it does |
| --- | --- |
| `pnpm dev` | Development build with Vite dev server |
| `pnpm build` | Production bundle into `out/` |
| `pnpm typecheck` | Type-checks main, preload and renderer |
| `pnpm test` | After building, check test isolation, tab restoration and tab actions. Add fixture names for the fix, e.g. `pnpm test storage-pair`. |
| `pnpm test:full` | Explicit full local regression run. Public-site and long stability tests are separate. |
| `pnpm dist:dir` | Local app in `release/mac-arm64/OpenArc.app` on Apple silicon. Signing depends on the configured identity |
| `pnpm dist` | Local test DMGs and ZIPs. Use `pnpm dmg` for direct distribution. |
| `pnpm dmg:beta` | Build local ad-hoc beta images for Apple Silicon and Intel, with matching source, instructions and checksums. |
| `pnpm check:dmg` | Check the source, Xcode tools and Developer ID signing setup locally. |
| `pnpm dmg` | Build Apple Silicon and Intel DMGs for [manual distribution](distribution.md#share-a-dmg), with matching source and checksums. |
| `pnpm check:privacy` | Scan distribution inputs. Pass the path to a packaged OpenArc.app to also scan its contents. |
| `node build/source.cjs --check` | Verify a previously exported archive against current inputs. Omit `--check` for the initial export. |
| `pnpm check:candidate` | Check the source and signing configuration offline without a GitHub token. |
| `pnpm release:candidate` | Build and verify signed, notarized packages for both Mac architectures without publishing. |
| `pnpm check:release` | Run the offline candidate checks and require a GitHub token. |
| `pnpm release` | Build a fresh release and publish it to GitHub Releases for automatic updates. |
| `pnpm icon` | Regenerates `build/icon.png` and `build/icon.icns` from `scripts/make-icon.swift` |
| `pnpm reference:frames` | Extracts keyframes from `video_samples/` into `reference/frames/` |

## Architecture

Each window is a `BaseWindow` holding several `WebContentsView`s, bottom to top:

1. **Shell** (`src/renderer/src/shell`): the sidebar and the frame around the page. It is transparent: the window is macOS glass (`vibrancy`), and the Space theme is a tint painted over it.
2. **Pages**: one view per live tab, positioned from rectangles the shell measures and reports (`layout.slots`).
3. **Overlay** (`src/renderer/src/overlay`): transparent view shown only for the Command Bar, popovers, Peek and the hover sidebar.
4. **HUDs** (`src/renderer/src/hud`): small views for the link status bubble, toasts and the find bar.

Animations that move page content (sidebar dock/undock, drag-to-split) capture each page, show the screenshot in the shell, hide the live view, animate, then restore it (`src/renderer/src/lib/layout.ts`).

The main process owns browser state in `src/main/store.ts`. Renderers receive state patches and call typed actions declared in `src/shared/actions.ts`. Session saves keep the preceding `state.json` as `state.json.bak`. Each profile has a SQLite history database. [The architecture map](../.agents/skills/openarc-browser-dev/architecture.md#profiles-and-session-data) explains where these files live and how recovery works.

The separate macOS window helper ships as `resources/native/openarc-windows.node`. After editing `native/windows.m`, run `sh scripts/build-native.sh` before testing or packaging.

Internal pages (`openarc://history`, `library`, `extensions`, `settings`) are served by a custom protocol from the same renderer bundle.

Design measurements and animation timings taken from the reference recordings are in `reference/design-tokens.md`, and the motion presets are in `src/renderer/src/shell/motion.ts`.

## Restore Data

Choose **Help → Restore Data** or type **Restore Data** in the Command Bar. Choose a date and profile, check the item counts and confirm. From Incognito or Little OpenArc, continue in a regular window. For a single Today tab, use **Reopen Last Closed Tab** or the Archive.

OpenArc remembers removed items when you delete a Space, folder, pin or Favorite, or close a group of tabs. The list starts with deletions made in this build. Restoration adds missing items in their original profile without replacing existing items. Restored pages load when selected. Only HTTP and HTTPS addresses without embedded credentials qualify. Pins return to their saved addresses. Complete split groups retain their layout.

These records stay in the local session file and are excluded from data exports. OpenArc keeps up to ten recovery points for up to 30 days, with a combined 2 MiB limit. Oversized deletions can exceed this limit. Clearing history or the Archive also clears recovery points for the selected profile and time range. Deleting an individual address removes matching tabs from recovery. Deleting a profile removes its recovery points.

## AppleScript and browser automation

The packaged Mac app includes the [AppleScript dictionary](../resources/OpenArc.sdef). A trusted client with macOS Automation permission can see regular and Little OpenArc window titles, Space names and web addresses, including queries and fragments. Treat those values as private and untrusted. Only grant access to a client you trust to act in your signed-in profiles. Incognito windows, embedded credentials, password vaults, cookies and page script execution are excluded.

For example, this reads the active Space and page in a regular front window.

```applescript
tell application id "com.openarc.browser"
  return {title of active space of window 1, URL of active tab of window 1}
end tell
```

Creation returns a reference that follows the new window or tab even when focus changes. A tab needs an HTTP or HTTPS address. A window can start empty. Use a window’s returned reference when changing the stacking order. Set its `index` to 1 to bring it to the front of the browser windows on that desktop. Both windows must be visible and outside full screen, with no modal sheet. Set `visible` to false to hide the window and true to show it again. You can also set `minimized` and `zoomed`.

```applescript
tell application id "com.openarc.browser"
  set w to make new window with properties {mode:"normal"}
  set t to make new tab at end of tabs of w with properties {URL:"https://example.test/", location:"pinned"}
  make new tab at after t with properties {URL:"https://example.test/next"}
  set location of t to "topApp"
  select t
  return {id of w, id of t, URL of t}
end tell
```

For regular tabs, `location` accepts `unpinned` (Today), `pinned` and `topApp` (Favorites). A Favorite belongs to a profile. Use a window in that profile when making an existing tab a Favorite. Moving it back to a Space uses the active Space or the one holding its Split View. Little OpenArc tabs keep their existing location.

Use `at beginning of tabs of w` or `at end of tabs of w` to choose the first or last position in the selected section. Use `at before t` or `at after t` to inherit a tab’s Space, section and folder. A conflicting location or a missing neighbor cancels creation. The tab list starts with Favorites, then shows each saved Space’s pins, including the contents of collapsed folders, followed by its Today tabs.

Automation lists only saved Spaces. If a window is creating a Space, its active Space ID is empty. Opening a background tab leaves Peek visible. Temporary Peek pages stay out of tab lists in regular and Little OpenArc windows. Opening, selecting or focusing a foreground tab moves an open preview into Today with its page state intact.

While the user is typing in the Command Bar, editing a sidebar name, naming a new Space or answering a browser prompt, a foreground `open` without a window or neighboring tab uses a new window. Targeted foreground opens, selection, Space focus and split changes that would interrupt the edit return an error. A script cannot close the editing window, set the URL of the page being edited, reload it, stop loading or go back or forward. The same protection covers its split panes. You can still navigate a background page or an independent copy in another window. If a window shows only a still image of a page, target the window with the live page. Closing a tab or moving it to another Space can affect several windows, so OpenArc checks for edits in every window showing the tab, including Split View. While a tab or Split View is being renamed, scripts cannot close, move, pin, unpin or regroup that row from another window, even when it is in the background. Moving a Favorite into a single Space also checks the windows that would lose it. Retry when editing ends. Use `open --background` to add a tab without changing the selection.

The [command line client](../scripts/openarc.mjs) sends structured Apple events. Use `node scripts/openarc.mjs list` to find window, Space and tab IDs. Use `node scripts/openarc.mjs new-window [url]` for a separate window. Open a site with `node scripts/openarc.mjs open https://example.test/ --space SPACE_ID`. With no regular window, `open` creates one in the requested Space or the last regular Space. An explicit closed window ID fails. Without a window ID, `open` and `focus` prefer a regular window already showing the requested Space. Opening beside a tab uses its Space, or its profile for a Favorite. Use `--window` to override that choice. Supply each argument once. The CLI rejects conflicting targets before contacting the app. Add `--location pinned` to `open` to create a pin. Run `node scripts/openarc.mjs set-location TAB_ID unpinned --window WINDOW_ID` to send it to Today. Move an existing tab with `node scripts/openarc.mjs move TAB_ID SPACE_ID --window WINDOW_ID`. Moves stay inside the same profile. Close requests follow normal browser prompts. Run `node scripts/openarc.mjs --help` for all actions.

When you omit `--window` on a tab command, OpenArc prefers the most recently used regular window showing that tab, then one in its Space or profile. Two windows can show different pages for the same Today tab. Use `--window` or the MCP `window` field to choose a particular copy. Little OpenArc tabs require their window ID.

When a link opens in a new Today tab, Back first follows the target window’s history. At the first entry, returning to the opener can close the tab in every window. OpenArc rejects that step if another window is editing the tab. Finish or dismiss the edit, then retry Back. The targeted window handles the close.

If macOS requires Automation consent, run `node scripts/openarc.mjs list` interactively from the same sending app. Check that the prompt names the intended client and OpenArc. If access was denied, review the client in **System Settings → Privacy & Security → Automation**.

The CLI and MCP accept HTTP and HTTPS addresses without embedded credentials or raw control characters. Invalid addresses fail before the client starts AppleScript.

Use a fresh string or safe integer request ID for each [MCP request](https://modelcontextprotocol.io/specification/2025-06-18/basic#requests). The server remembers IDs for the life of the process, including requests that timed out. Starting another process starts a new session.

If a command times out, check the browser and any pending macOS Automation prompt before retrying. A request may still complete after the client stops waiting. The CLI and MCP never retry automatically.

When a script changes a page’s address, OpenArc dismisses the unedited address field for that copy of the tab. A tab listed in one window can still point to the document shown in another. The address field closes where that document is displayed. A separate copy or an unrelated page keeps its own field. A successful Space selection or Split View change also dismisses an empty New Tab picker in the target window. A rejected request leaves the picker in place.

Use `split TAB_ID WITH_TAB_ID` to add a pane and `unsplit TAB_ID` to take a tab out of Split View. Pass `--side left`, `--side right`, `--side top` or `--side bottom` to position the second tab. MCP and the AppleScript `browser request` command accept the same values in the `side` field. With no side specified, OpenArc appends to the group or starts a side-by-side pair. Existing groups accept left and right when side by side, or top and bottom when stacked. A conflicting side leaves the group and any open Peek unchanged.

OpenArc prefers a window already showing the Space that holds the panes. A group of Favorites can use any regular window in its profile. An explicit `--window` must be compatible. A successful change keeps an open Peek in Today. A rejected request leaves Peek open. OpenArc checks both rows for edits in other windows before adding a pane. It also protects the group during removal. A selected site, Actions filter or explicit Command Bar result counts as an edit even with an empty query. In CLI and MCP `list` results, each window's `splits` array gives the group ID, ordered tab IDs, direction and size fractions for groups whose tabs are all listed.

For `open`, pass `--position beginning`, `--position end`, `--before TAB_ID` or `--after TAB_ID`. Add `--background` to keep the current selection. In MCP, set `position` to `beginning`, `end`, `before` or `after`. Supply a tab ID in `relativeTo` only for `before` and `after`.

For a trusted local MCP client, use Node as the executable with the absolute path to `scripts/openarc.mjs` and `mcp` as arguments. This exposes the same actions over standard input and output. No network listener is needed. The client targets the registered OpenArc bundle and may launch it. Use the [isolated test procedure](../.agents/skills/openarc-browser-dev/testing.md#production-build) for testing instead.

## Contributing

Start with the [project rules](../AGENTS.md) and the [architecture map](../.agents/skills/openarc-browser-dev/architecture.md). The [browser development guide](../.agents/skills/openarc-browser-dev/SKILL.md) maps common regressions to fixtures. The [verification log](../BROWSER_JOURNEYS.md#verification-log) records what was tested and what still needs a live device or account.

Follow [the measuring guide](../.agents/skills/openarc-browser-dev/testing.md#measuring-arcmod) for new comparisons with Arc. Keep personal profiles and credentials out of tests. Follow the [maintenance checklist](../.agents/skills/maintain-openarc-skills/SKILL.md) when updating shared guidance.
