# OpenArc: rules for agents

OpenArc is a 1:1 Electron clone of the Arc browser (macOS). The goal is exact Arc parity in features, animation, style and behaviour, except for: AI features, cloud sync, Boosts, Easels, Notes, Capture and Live Folders.

Shared project skills live in [`.agents/skills/`](.agents/skills/). Before working, read [OpenArc browser development](.agents/skills/openarc-browser-dev/SKILL.md). It covers the workflow, architecture map, past mistakes, parity specs and test scripts.

## Working preferences

- **Follow the latest clarification.** Keep the original goal and any compatible earlier requests. Reproduce the exact route the user took, including the starting Space, active window and input method. See [product preferences](.agents/skills/openarc-browser-dev/arc-parity.md#product-preferences) for recurring examples.
- **Look one step further.** Trace the cause to other callers and check the closest cases that could break in the same way. Add a regression that fails on the old behavior. Keep routine checks focused. When the user requests a broad parallel review, give each agent a distinct issue and combine the evidence before building.
- **Finish the task before handing it back.** Answer direct questions first. Keep progress updates brief. In the final answer, say what changed, what passed and what remains uncertain. Distinguish a local install from a private branch, a draft release and a published download. The repository is public. Publish a release only when the owner asks.
- **Keep shared notes useful and impersonal.** Record the reusable preference or decision and the evidence behind it. Leave out personal identifiers, account details, private URLs, signing material and one-time approvals. Follow the [maintenance checklist](.agents/skills/maintain-openarc-skills/SKILL.md) when a correction changes the guidance.

## Always

- **Name:**
  - Product: **OpenArc**, never "Arc" or "Open Arc". The one exception is the slogan on the README banner, "The Open Arc browser". The mini window is "Little OpenArc".
  - Publishing a GitHub release [builds it and sends it to everyone](docs/distribution.md#releases-on-github). Pushes never publish. The tag, `version` in `package.json` and a `CHANGELOG.md` section must match.
  - Versions are plain `X.Y.Z` in tags, titles, file names and release notes. Never add `beta.1` or another suffix.
  - Bundle id `com.openarc.browser`, user data `~/Library/Application Support/OpenArc`, internal scheme `openarc://`.
- **Reference:**
  - Use **ArcMod** for every new live Arc comparison. Follow [Measuring ArcMod](.agents/skills/openarc-browser-dev/testing.md#measuring-arcmod). Verify `/Applications/ArcMod.app` and `company.thebrowser.Browser.mod`. Both browsers can run as `Arc`. Never select by name or fall back to stock Arc.
  - **Call it Arc in every comparison** in the README, release notes, docs, code comments and replies. Name ArcMod only where the app itself matters: import choices, how to measure, and the internal test records that say which build was measured.
  - Preserve the source of historical Arc measurements, supplied screenshots, `video_samples/` and `reference/design-tokens.md`. Label new results with the version and conditions. Leave unmeasured values explicit.
  - Check the disposable ArcMod window’s Space and distinguish an explicitly selected theme from the default appearance. Where the reference shows Chrome's UI (context menus, error pages, settings, Memory Saver), match Chrome.
- **Protect live browser sessions.** Leave stock Arc alone. Use the documented native Computer Use tools and a verified disposable ArcMod window. Restore the Space, sidebar, main window and frontmost app afterwards.
- **Engine:** castLabs Electron `45.5.0+wvcus` (Widevine DRM).
  - Never swap it for stock Electron.
  - After any `pnpm install` or `pnpm patch-commit`, check that `cat node_modules/electron/dist/version` still prints `45.5.0+wvcus`.
- **Code style:**
  - No semicolons, single quotes, 2-space indent; long lines are fine.
  - Match the surrounding code. Comments only for constraints the code can't show.
  - Never run Prettier with its defaults (it rewrote a whole file with semicolons). If needed: `npx prettier --no-semi --single-quote --print-width 200 --trailing-comma none`.
- **Library patches:** `electron-chrome-extensions` is patched through `patches/` (pnpm patch flow). Edit patches with `pnpm patch` / `pnpm patch-commit`, never node_modules directly.
- **Verify app changes once per batch.** Run `npx tsc --noEmit -p tsconfig.node.json`, `npx tsc --noEmit -p tsconfig.web.json`, `npx electron-vite build`, then check it visually in an isolated test instance (skill → `testing.md`). Never test in the user's real profile or running app.
- **Isolate browser tests.** Follow the [Keychain and test identity checks](.agents/skills/openarc-browser-dev/testing.md#test-identity-and-keychain). Use the guarded launchers with fresh temporary profiles and unused ports. A temporary HOME or data directory alone cannot prevent Keychain prompts. Never reset the user’s Keychain or disable encryption in a regular build.
- **Profile history** — Keep the legacy `history.sqlite` searchable in Default only. Other profiles start fresh. Use the [state and download checks](.agents/skills/openarc-browser-dev/testing.md#state-and-download-checks) for changes to profile boundaries, persistence, tab actions or transfers.
- **Test records** — Read the [verification log](BROWSER_JOURNEYS.md#verification-log) and recent entries in `release/TEST_RUNS.md` when present before selecting checks. Update it in the same change with the fix, build, fixtures, results, retries and limits. Reuse applicable passes and rerun only when the behavior, dependencies or test conditions changed.
- **Regression testing** — For routine fixes, test the reported behavior and the few paths the change could affect. Run `pnpm test <affected fixtures>` once for the batch. This includes three quick checks. On a retry, rerun only the failed or affected fixtures. Check only links and wording for documentation edits. Reserve the full suite, soaks, public-site sweeps and cross-architecture release checks for explicit requests or a directly relevant issue. Reuse passing results for unaffected code. Use the [skill’s test guide](.agents/skills/openarc-browser-dev/SKILL.md#choosing-a-regression-test). Use a fresh process and empty profile per URL for cold loads. For calls, test a site-supplied document and the Meet fallback separately. Label synthetic results and any remaining live-site gaps.
- **Sidebar regressions** — For sidebar, Space or profile navigation changes, run the [mixed selection and restored sidebar checks](.agents/skills/openarc-browser-dev/testing.md#sidebar-and-window-regressions) before replacing a build. Verify entry from both sides of a Space with a selected tab.
- **Native changes** — After editing `native/windows.m`, rebuild the checked-in helper with `sh scripts/build-native.sh` before the app build.
- **Shipping** — For an authorized local update, install the latest verified build where OpenArc actually launches. [Check the Dock, macOS bundle lookup and running path](.agents/skills/openarc-browser-dev/testing.md#production-build) before staging separately. After isolated testing, gracefully quit OpenArc if running, update `/Applications/OpenArc.app` and any other verified launch target, then verify them. Reopen it if it was running. Respect quit cancellations and never force quit the user's app. Don't build while a subagent is still editing.
- **After an interrupted turn:** run `git diff --stat` before continuing. Interruptions have left half-finished features and one file reformatted with semicolons and double quotes.
- **Maintain project skills** — Before each handoff, apply [maintain-openarc-skills](.agents/skills/maintain-openarc-skills/SKILL.md) to feedback, fixes, test findings and workflow changes. Update affected guidance in the same task and remove stale advice.
- **Honesty about Electron:** Electron lacks Chrome's browser layer (settings page, password manager, Safe Browsing, Translate, Web Push, error pages, context menus). Check what OpenArc has implemented, including [Web Push](docs/web-push.md#web-push). Explain any gaps and never ship toggles that do nothing.

## Never

- `webContents.setUserAgent()` during navigation (crashes on redirects). Rewrite headers in `session.webRequest` instead.
- Shell hit targets under page views; native views always sit above the shell.
- `store.update` / `settings.update` on every mousemove. Keep live values in renderer state and commit on release.
- Separators at the start of a `Menu.buildFromTemplate` template (they're dropped), or a single `&` in menu labels (write `&&`).
- A guessed number where ArcMod can be measured (a "little" scroll buffer was guessed at 34 px and historically measured in Arc at 120 pt).
- Changing how every theme is derived to fit one reference measurement. Scope a fit to what was measured (`SpaceTheme.arc`) and say what is extrapolated.
- A native menu opened from the sidebar with `menu.popup()` directly; use `win.popupMenu()` so the hover sidebar stays open.
- Changing the user's default browser, joining a real call or patching a third-party installation as a side effect of regression tests. Use isolated fixtures.
- `pkill -f oa-test`, `pkill Electron`, or reusing another agent's test port, profile or `/tmp` helper files.
