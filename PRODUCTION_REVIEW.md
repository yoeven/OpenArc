# OpenArc distribution review · 29 December 2026

## OpenArc 0.1.8 · Local build

The [local installation and upgrade checks](BROWSER_JOURNEYS.md#local-upgrade-018) cover Apple Silicon. Follow the [distribution guide](docs/distribution.md) for signing and packaging.

### Unreleased browser changes

[Cache compression checks](BROWSER_JOURNEYS.md#verification-log) cover compressing idle website code while the Mac is unused, and offline files after quitting. The quit run was observed in a local install. The idle trigger there has not been.

[Privacy warning checks](BROWSER_JOURNEYS.md#verification-log) cover light and dark appearance, certificate details, the request to open the native certificate sheet, a simulated network portal, certificate retry, Proceed (unsafe) and its removal in the development build. A live captive network and the native sheet itself remain unverified.

[Profile storage checks](BROWSER_JOURNEYS.md#verification-log) cover per-profile disk estimates, cache-only clearing and APFS sharing of identical extension files in the development build. The 512 MiB trial exceeded the repeat-download threshold. Production cache sizing is unchanged.

The [release review](BROWSER_JOURNEYS.md#release-review-018) covers the whole browser, its fixes, a full run and a comparison of the previous and current builds. The [release files](BROWSER_JOURNEYS.md#release-review-018) come from `a009722`. An earlier candidate with the previous icon passed on fresh Apple Silicon and Intel runners. The runners also showed the macOS warnings from [BETA.md](BETA.md) as far as the password request. Before publishing, have one person finish that first open on another Mac.

The [29 December browser review](BROWSER_JOURNEYS.md#browser-review) covers 264 fixtures across the source build and targeted follow-ups. Separate isolated windows passed native HTML and video fullscreen transitions. These changes have not been packaged for distribution.

The [integrated checks](BROWSER_JOURNEYS.md#routing-automation-and-browser-controls) cover the source build and a disposable ad-hoc Apple Silicon package, including the revised scripting dictionary, editable site searches and source application routing. The live sender check used disposable macOS applications. A separate two-launch test on the ad-hoc package verified routing from the Command Bar and launch arguments, independent website storage and profile-specific recent tabs. Two repeat runs recorded intermediate frames on every restored sidebar slide. A [three-launch offline check](BROWSER_JOURNEYS.md#routing-automation-and-browser-controls) on an ad-hoc Apple Silicon package verified synthetic ArcMod archive migration, profile boundaries, extension eligibility and skipped installation. The packaged history worker found international domains after restart and kept legacy visits in Default. The subsequent site-search refresh and read-only username checks used synthetic pages in development. The installed app and beta downloads are unchanged. Before distribution, verify a real source profile and Web Store reinstallation with disposable data, Apple events against the distribution signature, and the packaged password prompts with a test account.

The [automation checks](BROWSER_JOURNEYS.md#routing-automation-and-browser-controls) used a disposable app for window properties and an external sender for tab creation, navigation and location changes. Explicit normal window creation, private mode rejection, tab ordering and CLI and MCP placement in a folder passed in isolation. The disposable app also passed draft cancellation, live preview retention, cross-profile window selection and temporary Little OpenArc preview exclusion checks. Local Apple events in the disposable app also verified navigation during address edits and rejected a location change and close during an inline rename. A worker inside the disposable app received real Apple event replies for tab navigation, URL and location setters, Split View, Space focus, list and close. Scripted Back preserved an independent address draft when the next step would close both copies. The same native test checked that script navigation clears stale address fields even through a background tab reference in another window and that rejected Split View changes preserve the picker. The full external run on `259e2cb67769f771` passed after macOS Automation consent. It verified window reads, tab placement, location changes, draft protection, Split View, selection, Back, retries after dismissal and Little OpenArc preview exclusion. Repeat with the distribution signature.

Regular pinned Peek was compared with Arc in two Spaces using white, dark and gradient links. An explicit light blue Space also confirmed the control tint and 30% transmission with a dark preview. Other custom light palettes and hover colors remain estimates.

Local [threat warnings](docs/safe-browsing.md) update automatically. Verify provider eligibility and live lookups separately if enabling Google Safe Browsing. For [automatic updates](docs/distribution.md#automatic-updates), run a signed upgrade and rollback against the approved release feed on both architectures. The manual beta has no feed.

### Password manager in development

[Password manager checks](BROWSER_JOURNEYS.md#password-manager-checks) cover the source build after the local install. Check the packaged save and fill flow with a disposable account. The manager supports direct browser migration and excludes password file import and export. Apple Passwords lookup is manual. Native bulk transfer requires an [Apple Credential Exchange receiver](https://developer.apple.com/documentation/authenticationservices/ascredentialimportmanager) and the [AutoFill Credential Provider capability](https://developer.apple.com/documentation/bundleresources/entitlements/com.apple.developer.authentication-services.autofill-credential-provider) on both the app and its credential provider extension. The current package has neither the extension nor its entitlements.

### Website data and notifications

The [per-site storage import checks](BROWSER_JOURNEYS.md#site-isolation-and-selective-retry) cover copy failures, rollback and selective retry using synthetic data. The verified 0.1.7 downloads predate this importer. Verify cross-engine migration and restart on a disposable test Mac before distributing the new build.

[Direct Google delivery](BROWSER_JOURNEYS.md#google-fcm-built-in-by-default) passed on the development build. Check the packaged macOS banner and click destination separately and confirm [transport access](docs/web-push.md#firebase-and-chromium) for public distribution.

## OpenArc 0.1.7 · Private macOS prerelease

Use the [verified 0.1.7 downloads](BROWSER_JOURNEYS.md#manual-downloads-017) from `v0.1.7-beta.1` at `92c3ac5`. The Apple Silicon and Intel images share the verified application code, appear alongside their matching source archive and include Google Web Push. See [BETA.md](BETA.md) for installation. These ad-hoc images have no Apple notarization or automatic updates.

The [Space slide and display preference checks](BROWSER_JOURNEYS.md#space-slides-and-site-settings-017) passed in isolated profiles. Keep a physical trackpad comparison and live provider data separate from these results.

## OpenArc 0.1.6 · Previous private prerelease

The [verified 0.1.6 downloads](BROWSER_JOURNEYS.md#manual-downloads-016) are published as `v0.1.6-beta.1` in the private repository at `4fb3ef2`. Keep the Apple Silicon and Intel disk images, source, guide and checksums together. This [manual beta](BETA.md) has ad-hoc signatures and no notarization. Both architectures include standalone Google Web Push. The prior drafts remain private.

[Browser import checks](BROWSER_JOURNEYS.md#browser-imports-016) cover ArcMod, repeat imports, selected display preferences and manual password import. Keep unencrypted exports outside the repository. The browser test uses synthetic site data and the vault checks use mock authentication. Chrome for Testing confirmed the export popup and JSON download on a synthetic HTTPS page. Live personal migration and the native notification click remain unverified.

## OpenArc 0.1.5 · Earlier draft

The [0.1.5 checks](BROWSER_JOURNEYS.md#manual-downloads-015) identify the two native images, matching source archive, guide and checksums from `1a8aeee`. Keep them together. The Apple Silicon Finder test required separate approval for the downloaded DMG and for the copied app. Both architectures passed native install tests. First open on clean Macs remains a separate public distribution check.

Both images contain the [standalone Google Web Push receiver](docs/web-push.md#web-push). The 0.1.4 downloads omit it. [Production delivery to public site workers](BROWSER_JOURNEYS.md#web-push-on-public-sites) ran on a development build with simulated alerts. The packaged tests check the built-in provider with external delivery disabled. See the separate [macOS notification results](BROWSER_JOURNEYS.md#macos-notification-delivery).

Use the [verification log](BROWSER_JOURNEYS.md#verification-log) for closed issues. The targeted application checks for the 0.1.7 downloads have no open reproducible blocker. Reopen a closed item only on a regression, a change to that code or a new requirement.

The [0.1.4 desktop review](BROWSER_JOURNEYS.md#desktop-review-014) includes the window, sidebar and keyboard changes that followed the [0.1.3 downloads](BROWSER_JOURNEYS.md#manual-downloads-013). The [0.1.4 draft verification](BROWSER_JOURNEYS.md#manual-downloads-014) records both native installs, the upgrade from the previous disk image and the five files checked against `f5af198`. See the [release notes](CHANGELOG.md) for user-visible changes. Match the source revision and artifact digest before attributing a fix to a download.

## Artifact checks

1. The [clean build](.github/workflows/ci.yml) checks the pinned engine, universal helper, source export, privacy rules, types, compilation and affected regressions.
2. The [download workflow](.github/workflows/dmg.yml) packages once and gives separate native Apple Silicon and Intel runners the same files. Use the same provider choice throughout. Check both jobs, then compare the release target and all five asset digests before and after publication. See [testing](.agents/skills/openarc-browser-dev/testing.md#production-build).
3. The [first-open guide](BETA.md) covers both macOS warnings. A direct install on a runner checks the application. A browser download with quarantine and a person opening it in Finder checks the warnings. Keep Gatekeeper enabled.

[Developer ID distribution](docs/distribution.md#share-a-dmg) and [automatic updates](docs/distribution.md#configure-a-release-candidate) have their own requirements. Keep those checks in their release paths. Use the [source distribution guidance](docs/distribution.md#preparing-a-source-distribution) before changing repository visibility.

## Historical evidence

The entries below describe earlier builds and test boundaries. For a routine fix, use the [focused loop](.agents/skills/openarc-browser-dev/testing.md#loop).

## Earlier local verification · 22 December

The [earlier browser results](BROWSER_JOURNEYS.md#earlier-local-build--22-december) cover 197 suites, including separate on-device checks for the two simulated fullscreen suites. There is a remaining risk of rising native memory during repeated private sessions. The signed Intel app ran under Rosetta.

Each local ZIP and DMG matched all 121 entries in the corresponding Apple Silicon or Intel app. All four update blockmaps verified against the archives. Both apps passed local signature, architecture, runtime fuse, third-party notice and privacy checks. Local Apple Development signing does not establish distribution eligibility. The final VMP check rejected both packages. A successful test stream cannot override this release gate.

The source export passed an offline installation with the lockfile, both TypeScript checks and a fresh build, then reproduced the same source bytes. The release process checks for source changes during packaging and requires notarization of both the app and disk image. Production and full dependency audits returned zero known advisories. The offline release checks correctly rejected an environment without configured public service endpoints, signing team, notarization access or release repository.

The current source and older Git blobs were scanned for common private key and token patterns. No such keys or tokens were found. Older objects still contain account references and local paths. Keep development history private, use the reviewed source archive and start a fresh distribution repository. Do not distribute the local development packages.

## Previous local verification · 21 December

The 21 December local arm64 package used castLabs Electron `44.9.3+wvcus` and Chromium 152. The native helper was rebuilt for both architectures. Both TypeScript projects, Electron Vite, the hardened runtime checks and strict Apple signature verification passed. The pnpm audits for the full dependency tree and the production subset returned zero known advisories. These checks apply to the signed local build. The dated sections below describe earlier snapshots. Both installed arm64 copies match the [verified build](BROWSER_JOURNEYS.md#results-for-the-local-build).

- **Browser interactions.** In the signed package, entering a second profile from either direction preserved focus, typed text and the original window. Choosing a tab through New Tab preserved the scroll position and the selected row’s vertical position. Restart restored search results. Back handled child links and a source already displayed in another window. Multi-selection, nested folder disclosure, moves and Undo passed. See the [browser journey results](BROWSER_JOURNEYS.md) for the test boundaries and [site permissions](PERMISSION_COVERAGE.md) for the full permission inventory.
- **Screen sharing.** On an earlier signed build, the locked desktop returned no monitors. The picker kept Share disabled and passed Retry, recovery and cancellation. With the desktop unlocked the 21 December build opened a 3600 × 2338 Entire Screen stream on a loopback page without audio. The test immediately stopped the track and verified that it ended. Nothing was saved or sent to a meeting. macOS also showed a separate system prompt for direct screen and audio access. The testing process did not approve that prompt. Screen audio and a successful live conference remain unverified.
- **Fullscreen and picture-in-picture.** An isolated development window passed 13 checks across ten native macOS fullscreen transitions. Covering the test window opened the document panel. Returning to it closed the panel. The test restored the previous app. Physical Escape and multi-monitor changes still require validation.
- **Window lifetime.** The 70-cycle fixture opened and closed 70 regular and 70 private windows. It finished with four renderers, four views, no extension relay, no extra listeners and no retained objects among the weak references it checked. Main private memory rose from 68 MiB after the first cycle to 124 MiB after 70. JavaScript heap rose from 8 to 10 MiB. An earlier run with an extension relay rose from 142 to 197 MiB in main private memory. In a separate 18-cycle diagnostic, the nine rejected messages came from closing shells reporting layout after their UI privileges had been revoked. The sender checks stayed in place. [Electron retains native browser contexts](https://github.com/electron/electron/blob/v44.9.3/shell/browser/electron_browser_context.cc#L312-L317). The production memory impact of many private sessions remains open. OpenArc reuses cleared UI contexts while keeping a fresh website partition for each new private session.
- **Protected playback.** The isolated public Widevine sample on the signed Apple Silicon package returned error 6001 on the first load. After a ten-second installation window and a reload, it reported a usable key, 155 frames and zero drops over 6.2 seconds. The final castLabs VMP signature check returned `InvalidSignature`. A public sample does not establish access to commercial streaming services.
- **Intel package.** The x86_64 build passed strict Apple signature verification and had the same `app.asar` as arm64. Under Rosetta, three setup launches, search and storage after restart, link history, notification recovery and extension relay passed. The cold protected sample returned error 6001. After a ten-second wait for Widevine installation and a reload, it produced a usable key and 149 frames with zero drops in six seconds. See the [graphics observations](BROWSER_JOURNEYS.md#graphics-and-webassembly) for the measured translation cost. Physical Intel hardware remains unverified.
- **Distribution.** The release configuration check requires a repository, GitHub credential and Apple notarization profile. The package used a development identity. The distribution checks remain blocked.

## Findings addressed

| Area | Change and verification |
| --- | --- |
| Development dependency | The initial pnpm audit identified GHSA-p4f5-76q4-ffq7 in Vite 8.3.5. Updated to 8.4.4. Both full and production-only audits returned no known vulnerabilities. The castLabs build stayed at 44.9.3+wvcus. |
| Updates | Removed the placeholder GitHub feed. Verified that the local app contains no update configuration and that the distribution guard rejects its development signature. The updater now awaits the download promise so failures are handled. |
| Search privacy | Providers without a suggestions API previously fell back to Google. Requests now use the selected provider and profile, omit credentials and suppress recognizable paths, addresses and email input. A local HTTPS interceptor checked ordinary queries, fallback suppression and direct navigation. Suggestions still send eligible partial searches when enabled. |
| Files and startup | Download confirmations now show control characters visibly and recheck file metadata before opening. This narrows the replacement window. Launch handling ignores switches, resolves relative files against the sender's working directory and deduplicates cold-start links. |
| Session integrity | Invalid archive intervals now skip expiration. Existing archive retention still runs. Tested a damaged setting, backup recovery, undo, profile isolation, 1,000-tab bulk operations and asynchronous saves racing quit. |
| Interaction | Preserved the requesting Peek page through permission prompts. Tested declining geolocation and returning to the same preview. Rapid sidebar toggles now respect the final requested state, with both split panes visible. |
| Motion and rendering | Applied macOS Reduce Motion to additional shell, overlay and picture-in-picture transitions. Removed extra Command Bar and popover travel using the [recording measurements](reference/design-tokens.md). Avoided reordering native layers on geometry-only updates, processing stale backdrop captures and allocating a live tab list on each picture-in-picture poll. |

## Earlier follow-up review and production gates

The follow-up reviews used focused agent assignments, independent inspection and integrated testing. The Codex concurrency setting is separate from OpenArc. The results below distinguish page behavior from operating-system and service behavior.

| Area | Evidence and remaining gaps |
| --- | --- |
| Notification dialog | Measured Arc on a local HTTP origin. OpenArc now uses a 236×119 pt card, a 32 pt bell tile and two 104×32 pt buttons. “Not Now” denied access on a second visit to that origin in Arc. Tested dismissal, denial, grant, reload, callbacks, live changes, long domains, both sidebar positions and private denial. Arc may retain the loopback test origin in history and its denied notification list. |
| Notification delivery | A silent local website notification in the signed arm64 test app emitted show and close. No independent visual confirmation of a macOS banner or click-through. Extension notification creation, updates, clear and unload were tested with mocks. An open page, an extension and a service worker have separate lifecycles. |
| Web Push | **Earlier build without a provider.** In a fresh or reset site the document reported default but worker permission and PushManager.permissionState reported denied. After approval the worker reported granted. Native `getNotifications()` stayed pending. OpenArc now returns a bounded error on this engine. See the [notification limits](PERMISSION_COVERAGE.md#recovery-and-notification-limits). No push provider or end-to-end background subscription was established. The [subsequent Google build](BROWSER_JOURNEYS.md#web-push-on-public-sites) verified closed-tab delivery. |
| Media and sharing | Physical camera and mic each returned one live track on an isolated local page in the signed arm64 candidate. Each was stopped immediately and verified ended. No recording or transmission. Simulated tests covered partial grants, revocation, cloned tracks, resetting during macOS authorization, document PiP dismissal, removal and navigation of requesting frames, and explicit opt-in to screen audio. Real screen capture, system audio and cross-origin track revocation are unverified. The top-level track hook is not an engine-level guarantee. |
| Conferencing | Two synthetic local WebRTC peers exchanged audio, video and data, with mute, unmute and cleanup checks. The authorized Google Meet session reached guest entry in both development and signed isolated profiles with camera and microphone denied. Both returned “You can’t join this video call”. No live call admission, remote stream or live call PiP was verified. |
| DRM | On arm64 a [Shaka Widevine sample](https://shaka-project.github.io/shaka-player/docs/api/tutorial-license-server-auth.html) opened during a first install failed with 6001. After reloading the same tab, usable Widevine keys and 185 frames at 7.5 seconds confirmed playback. A late installation now suggests reloading open sites. First navigation can still fail before installation finishes. No commercial-service entitlement was tested. |
| Intel | An earlier x86_64 package passed the four-launch test under Rosetta with a longer timeout and an Intel candidate played the protected sample for 176 frames at 7.2 seconds. Production VMP signing failed for x64 because the signing service lacked credentials. Native Intel hardware, native updater selection and commercial DRM still need validation. |
| Privacy and site data | Private windows in the same profile share a temporary permission map until the last one closes. The UI partition is separate from web storage. Per-site deletion handles live custom ports and avoids clearing unrelated sites. The signed restart test also listed and deleted a closed localStorage-only site on a custom port and verified the data stayed gone. |
| Search and history | IME composition stays local until committed. History deletion invalidates stale searches and preserves older visits when an imported visit falls inside the deletion range. Checked cold reopen and legacy history separately by profile. |
| Tabs and performance | Aborted navigations, HTTP 204 and cancelled or unrelated submissions retain draft protection. A same-document save may keep a tab awake until replacement. Interrupted video PiP restores throttling. The collapsed Library transition uses one capture. With 1,000 synthetic tabs the serialized HUD state was 1,947 bytes compared to 521,726 for the shell. This measures message size only. |
| Setup and interaction | Checked minimum-size first run, import and default-browser skips, the post-setup Command Bar, direct URL editing, narrow Developer Mode, clipped pins, correct transfer selection, native dialog return values and keyboard shortcuts. Modified punctuation bindings recorded by an older version may require re-recording. The Help menu now opens the shortcut pane. |
| Remaining visual review | Arc’s site cards and USB, HID and serial chooser geometry were measured in dark mode. Light mode, Bluetooth, native system recovery and other unmeasured browser prompts still require direct comparison. See the [permission UI checks](PERMISSION_COVERAGE.md#permission-ui-checks). |

### New Tab review

I checked Arc’s live Command Bar without submitting the test queries. Complete addresses such as youtube.com and github.com led the list, followed by the literal search. With a matching localhost:3000 tab, Arc kept the tab first until the full port was typed. OpenArc now applies this rule to local ports. An explicitly typed valid domain such as github.co still wins over a longer completion. Arc can extend that prefix. On an empty query OpenArc offers up to five eligible recent tabs. Arc showed four and a support action that has no OpenArc destination. Personalized results and provider ordering can differ.

- Prefixes of a hostname now rank ahead of title-only matches before either result limit. The history worker handles www prefixes, Unicode normalization and encoded paths. Tests cover profile boundaries, recently restored tabs, literal paths, archive results and deduplicated suggestions.
- A selected suffix used to disappear on 23 of 122 sampled frames. The final localhost run observed zero flashes in 127 sampled frames, with the same focused input throughout. The tests distinguish editing a selection, deleting the completion and entering the last digit even when the displayed string stays identical.
- An early Down or Enter now acts on the current query. A search explicitly selected before a matching host arrives stays selected after reordering. Repeated openings retire hidden inputs. Local fixtures checked site search, modifier keys, wrapping, action availability and navigation.
- The repeated Copy Link motion test passed on the final build. The background Widevine install notice is now skipped while another message is active. Earlier parallel runs intermittently failed card position, count or expiry checks. The timing cause has not been isolated. The new input and ranking checks passed independently.

- A local interception test caught partial IP addresses reaching online suggestions. The final version suppressed those requests for eight IPv4, IPv6 and local development inputs, and still requested ordinary suggestions. Dotted numeric fragments can also suppress suggestions while typing decimal numbers. Enter still searches for the literal input.

### Multiple windows

File → New Window in Arc kept a loopback page selected in the first window. The second window had no active tab, a focused Command Bar with Switch to Tab choices and a 29 pt cascade on both axes. Explicitly selecting the same tab in the second window made one live document available across both windows, with a dimmed still in the first. Temporary Arc windows and tabs were closed. Local test addresses may remain in history.

The original OpenArc build failed all eight initial checks for command and Dock creation. It copied the saved tab selection into the new window, then moved the native page to that window. User-created windows now start empty in the same Space, with the picker open. Opening a new address does not claim the other window’s page. Automatic fallback after closing a tab excludes pages displayed elsewhere, including split panes. Deliberately selecting a shared tab hands off one live page. The preview is temporary and depends on a successful Chromium capture.

The expanded isolated fixture passed 22 checks covering the original draft and live view, blank selection, background tab creation in either window, input focus, independent navigation, shared previews, resizing, closing, session selection, split panes and a collapsed sidebar. Window focus changes were simulated in the desktop fixture. Physical multi-display switching and full-screen Spaces remain unverified.

### Blank sidebar and Command Bar

On 17 Dec 2026, Arc kept the picker focused while the exposed sidebar scrolled in both directions. An exposed page also scrolled independently. Clicking a visible tab dismissed the picker and selected the tab. The first measurement showed a floating sidebar with a 5 pt inset. The follow-up measured an anchored sidebar on Default and a second Space. Its 228 pt panel began at the window edge and met the pane directly, leaving 10 pt around the three outside edges. OpenArc uses the flush layout while pinned. The unpinned sidebar sits 5 pt inside the blank window with a 1 pt outline. Both remain interactive until a page is selected. Empty Incognito retains its inset. A selected page retains the normal layout.

Three isolated fixtures passed 66 checks. These covered sidebar scrolling on both sides at 720 and 1360 pt, overlapping results, typed text, click selection, resize, Escape, blank and selected frames, single pages and split panes. During packaging, one development run lost its shell assets to the rebuild and passed again once the files were available. The motion regression caught a 14 pt offset on entering an empty Space. Positioning the track by percentage brought both final offsets to zero. A background page could also be promoted by extension registration while a second window was empty. Both command and Dock creation now have regression checks for this. Physical trackpad momentum, modified gestures and exact light and custom theme colors remain unverified.

### Swipe review

On 17 Dec 2026, simulated horizontal wheels in a disposable Arc window crossed all four Spaces. The New Tab picker updated its rows while remaining open. A separate round trip retained a typed prefix and completion. At the last Space, further motion kept the picker in place. Moving past the first Space opened Library and dismissed the picker. Reversing returned to the first Space.

OpenArc reproduced a dismissal on profile change before the fix. In the development build, 56 checks covered the same input node, profile-specific rows, left and right sidebars, live pages, direction changes, short and vertical gestures, held touches and momentum, Library, and the original window. The 13 history checks used trusted Chromium wheels over a local page and a cross-origin iframe, including carousels and overscroll containment. Explicitly supplied phase messages tested hold, cancel and release. Physical trackpad feel, system three-finger gestures and pinch remain unverified.

### Additional release checklist

Before public release, verify cold and interrupted installs, migration from prior production builds, signed update and rollback, Intel hardware, wake and sleep, offline and captive portal recovery, PAC and enterprise proxies, low disk space, large extension sets, long sessions, mixed-DPI displays, keyboard-only use, VoiceOver, RTL and localized layouts. Exercise third-party sign-in redirects, payment sheets, external protocols, passkeys, real peripherals, screen sharing with audio, notification clicks and push after closing the site. Use dedicated test accounts and disposable profiles. These items remain validation targets.

## Earlier performance measurements and scope

The review covered the main process, preload bridges, renderer, shared code, native integration, package settings, dependency lockfile and regression tooling. IPC, session boundaries, navigation and packaged fuses were checked against the [Electron security guidance](https://www.electronjs.org/docs/latest/tutorial/security). The packaged fuse values confirmed cookie encryption, ASAR integrity and ASAR-only loading. RunAsNode, NODE_OPTIONS, CLI inspection and extra file privileges were off.

Both TypeScript projects and the Electron Vite build passed. The [test guide](.agents/skills/openarc-browser-dev/testing.md) describes the disposable-profile fixtures. The desktop run covered sidebar rows, motion, silent toasts, private windows and Dock callbacks, address entry, web dialogs, developer tools, tab lifecycle, Spaces menus, profiles, restore, downloads and recovery, browser compatibility, security, video, document and call picture-in-picture, and both simulated Meet layouts. All 29 extension download cases matched the recorded Chrome 152 responses after normalizing the local server port. The Dock test exercises application callbacks, not the system’s own menu items.

The signed package passed four launches in one disposable profile, including Default-only legacy history, search, Control-Tab, split focus, restore and Developer Mode address editing. A local URL supplied through both Launch Services and argv opened exactly once, retaining the encoded query and fragment.

The visual review used the supplied screenshots, Arc measurements from this session and isolated OpenArc captures. In the final repeated Copy Link test, one card remained anchored, reached 50% to 104.4% of its settled width and produced 211 sampled frames with a 9.1 ms 95th-percentile frame interval. These are renderer samples. They do not measure physical display latency.

| Measurement | Earlier build | Reviewed build |
| --- | ---: | ---: |
| Median window shown | 318 ms | 291 ms |
| Median shell first paint | 1,338 ms | 1,314 ms |
| Median total process footprint | 407 MB | 406 MB |

Each column uses three warm launches after a warmup in a disposable desktop-level development instance. Other tests ran during the second sample. Treat small differences as noise. Two separate empty-profile live loads returned HTTP 200 with zero initial cache bytes. IANA’s first contentful paint was 663 ms and W3C’s was 1,331 ms. Each was a single observation with network variability.

This is a targeted engineering review across the repository. It cannot certify every website, theme, JavaScript API, hardware configuration or extension, or establish complete Arc and Chrome parity.

## End-to-end regression pass

On 17 Dec 2026 all 44 isolated development fixtures completed. 37 reported 761 named checks, all true. The other seven use inline assertions, transfer results or lifecycle observations. Counts below exclude those seven, standalone Node checks and extension tests. A successful fixture does not imply parity outside its assertions. The Web Push probe records additional gaps listed above.

| Area | Named checks | Fixtures |
| --- | ---: | --- |
| Windows, sidebar and gestures | 274 | `new-window`, `empty-pane`, `window-gestures`, `motion`, `sidebar-rows`, `silent-toasts`, `space-swipe`, `history-swipe`, `sidebar-overlay`, `bar-page-scroll`, `private-dock` |
| Search, editing and developer tools | 149 | `address-entry`, `input-stability`, `search-ranking`, `bar-keys`, `bar-actions`, `find-workflow`, `developer-mode` |
| Session, storage and tab actions | 74 | `tab-workflows`, `tab-lifecycle`, `space-menu`, `profile-tabs`, `restore-tabs`, `download-flow`, `download-recovery` |
| First run, settings and privacy | 114 | `onboarding`, `shortcut-settings`, `internal-routes`, `vault-isolation`, `security` |
| Website behavior and notifications | 111 | `browser-compat`, `web-dialogs`, `notifications`, `permission-controls`, `popup-geometry`, `web-push` |
| Media, sharing and calls | 39 | `media-permissions`, `screen-share`, `webrtc-loopback`, `call-pip`, `document-pip`, `meet-pip`, `meet-compact`, `video-pip` |

The last sidebar adjustments were followed by reruns of `new-window`, `empty-pane`, `window-gestures`, `motion`, `sidebar-rows`, `sidebar-overlay`, `space-swipe`, `bar-page-scroll` and `private-dock`. The standalone state, security and release policy tests passed, as did both TypeScript builds, the Electron build and the dependency audit. The release policy tests validate how checks work. Actual distribution configuration still fails `pnpm check:release`.

### Reproduced issues and changes

- **Blank windows and pinning.** A new window takes the source window’s sidebar preference. With no selected page both modes remain visible. Pinned has a flush edge. Unpinned floats 5 pt inside the window. Direct ⌘S key events verified both states with the picker focused on both sides. Picking a page applies the preference and closing the last page brings the sidebar back. Arc’s live Default Space probe left the blank picker flush on ⌘S. The visible toggle in OpenArc follows the user's requested behavior and uses the two previously measured layouts.
- **Slide timing.** Four live Arc toggles on a white loopback page moved the edge between 9 and 227 pt. Visible travel from the first changed frame to rest was 71–81 ms. The OpenArc interpolation uses 90 ms including the first interval. The final split-pane sample first moved at 31 ms and settled at 114 ms. The quick reversal used one capture per pane, restored the native controls and left no snapshot onscreen. These are individual samples. They do not bound latency under load.
- **Input routing.** Back and forward swipes now target the attached pane, including Peek. A hidden view cannot navigate a sibling’s live tab. Escape cancels the tab switcher even if Control is released while it exits. A held mouse click no longer closes it before selection. Find uses the owning page and latest request, repeats in the expected direction and dismisses on pane or Space changes. Wheel, phase, three-finger and pointer events were synthetic.
- **State and navigation.** Duplicate tabs keep their adjacent position. Opening a nested folder reveals a collapsed pinned section. Stopping a navigation or receiving 204 leaves the committed address in place. A failed loopback connection, Reload and Back exercised recovery. Internal links now resolve site data and search engines correctly. Settings and Library searches display empty states, and malformed site details fall back to All sites.
- **Privacy.** Disposable passkey, address and card metadata reproduced cross-profile access in browser settings. Access now checks the sender, session and record ownership. The fixture verifies isolation and legitimate changes without reading real secrets. Private autofill choices skip usage accounting. Open pages re-evaluate notification permissions after extension rule changes or unload.
- **Extensions.** The initial cold fixture stopped before profile creation. The runner now waits for a profile and distinguishes a fresh install from migration. Local tests passed 168/168 in the full fixture, including all 164 shared cases against the saved Chrome 152 baseline, and 13/13 in the MV2 fixture. Minimal permissions and activeTab matched the saved reports. Browser-control comparison found 78 field differences across alternate error pages, password saving, Safe Browsing, extended reporting, spelling service and related website sets. No other fields differed in that comparison. This is a recorded reference, not a live Chrome run.

For reproduction, use the [isolated fixture guide](.agents/skills/openarc-browser-dev/testing.md#isolated-regression-runner) and [extension comparison scripts](.agents/skills/openarc-browser-dev/scripts/ext-conformance). The matrix omits exhaustive testing of arbitrary sites, hardware trackpad and pinch input, physical Intel machines, signed distribution, live conferencing and provider-backed Web Push. Earlier live and device observations above remain separate from these isolated runs.

## Earlier local installation

The staged `release/review-full17/mac-arm64/OpenArc.app`, standard `release/mac-arm64/OpenArc.app` and actual Dock target `release/developer-mode/mac-arm64/OpenArc.app` passed signature verification with identical bundle contents. The verified app.asar SHA-256 is `803c550e64379eb6564f8cafe60cec1188847749508060c3a8c4a01cc13b66b7`. OpenArc quit normally and reopened from the Dock target. Its process, Dock entry and Launch Services resolved to the same path.

The packaged restart test passed search, Control-Tab, close and restore, Spaces, profiles, legacy history, split focus, reopen-closed and developer URL editing. Signed smoke runs used separate disposable profiles on both the staged and installed copies. The installed build had no focus or selection problems across 82 sampled input frames. The original tab stayed selected when the new window opened blank. After 23 background tabs, the sidebar scrolled from 0 to 137 and back to 67. Unpinning, swiping across profiles and back and repinning preserved the query, picker focus and source window preference. The new window showed only the relevant profile’s matches.

The staged macOS log included a sandbox warning for a missing OpenArc Helper.app/Contents/Resources directory. No corresponding functional failure was observed. Keep this on the clean-install checklist. The package was signed for development with a cached streaming signature. Notarization was skipped.


## Sidebar selection and engine follow-up, 17 December 2026

The initial second-window test reproduced a 415 px to 0 px reset in the hover sidebar. The corrected [selection fixture](.agents/skills/openarc-browser-dev/scripts/sidebar-selection.cjs) passed 27 checks. Frame samples covered direct clicks, picker clicks, and switching between live tabs. The list retained 415 px on reveal, then 269 px on repin. A synthetic selection in the same task as a further right-side scroll preserved 304 px. The staged application kept 67 px and row Y 298 through a picker click after a round trip between Spaces. These are simulated inputs on Apple Silicon.

The [gesture fixture](.agents/skills/openarc-browser-dev/scripts/history-swipe.cjs) passed 17 checks including canceled canvas wheels in a top-level page and a cross-origin frame. The page kept control of canvas drags in the top 14 pt while ordinary blank space still moved the window.

### Graphics and JavaScript

On this M4 Pro, [the local workload](.agents/skills/openarc-browser-dev/testing.md#measuring-performance) passed WebGL 2 and WebGPU pixel checks in OpenArc, Arc and Chrome. Each reported Apple Metal hardware and about 120 animation callbacks/s for 100 sampled intervals per API. Two module workers exercised shared WebAssembly memory, SIMD and atomics with five 10-million-iteration trials per worker. The per-worker medians across browsers ranged from 4.9 to 5.2 ms. OffscreenCanvas, streamed gzip, module imports, iterator helpers, BigInt and Object.groupBy passed.

The signed build and Chrome loaded the public demos below from fresh profiles at 1280 × 720 CSS pixels and scale factor 2. Each sample covered 180 animation intervals. The numbers are requestAnimationFrame callbacks per second, rounded to the nearest integer.

| Demo | OpenArc | Chrome |
| --- | ---: | ---: |
| [Three.js dynamic instancing](https://threejs.org/examples/webgl_instancing_dynamic.html) | 120 | 120 |
| [Three.js WebGPU compute](https://threejs.org/examples/webgpu_compute_particles.html) | 120 | 120 |
| [Three.js skinning and morphing](https://threejs.org/examples/webgl_animation_skinning_morph.html) | 120 | 120 |
| [Babylon.js AssetsManager](https://www.babylonjs.com/Demos/AssetsManager/) | 120 | 120 |

Babylon.js initially showed a blank Chrome frame despite active callbacks. The table uses a fresh run in each browser with an additional loading interval and visible model rotation after the same drag. The Three.js captures showed changing scenes. No uncaught runtime exceptions appeared in these samples. Only the local workload ran in live Arc. The installed browsers reported different Chromium versions. Background test windows ran with throttling disabled. These short checks do not establish sustained frame delivery, universal engine compatibility or performance on Intel.

### Installation after the graphics review

The signed `release/review-scroll17/mac-arm64/OpenArc.app`, standard build and Dock copy all verified with app.asar SHA-256 `8ed593e7fd571a2af238aab28383d1459bc8a3d202af652169832d18963f4b48`. The Dock, macOS bundle lookup and reopened process agree on `release/developer-mode/mac-arm64/OpenArc.app`. Its disposable profile retained scroll 67 and row Y 298 after selection. All 84 sampled address input frames passed. The local development build skipped notarization.


## Cross-profile sidebar regression, 18 December 2026

The older signed build lost the unpinned sidebar entering the only Space with a selected tab. The [restored session check](.agents/skills/openarc-browser-dev/scripts/restored-sidebar.mjs) reproduced it from both neighbors with four synthetic profiles and 733 tabs. Both routes passed in development and in the signed replacement. No website addresses or user tab contents were used in that fixture.

The shell now hands visibility and the consumed gesture to the hover sidebar. Returning to a blank Space keeps the user’s unpinned preference. The first attempted repair still began 272 px offscreen with a 240 px sidebar and advanced twice during a held swipe. The final [transition test](.agents/skills/openarc-browser-dev/scripts/sidebar-handoff.cjs) measured zero horizontal displacement from the first visible frame, kept the picker focused, preserved list offsets across different Favorites heights and verified dismissal after the pointer left.

Both TypeScript checks, the Electron Vite build, state regression and 319 checks in 11 isolated suites passed. The transition suite also passed on repeat. Inputs used Chromium wheels with simulated native phases and pointer position. A physical trackpad was not exercised. Both the older and replacement four-profile launches reported a web-contents-created listener count warning. It did not track the sidebar failure. Check listener lifetime separately during repeated profile creation and removal.

### Installation after the first sidebar handoff fix

The signed stage, standard build and Dock target all verified with app.asar SHA-256 `a92b08e9d83c3e01781c31ad597436ed7e59c928315630124a48b1035d7e85a0`. The installed Dock copy passed the synthetic restore test from both sides and the packaged new-window and picker checks. OpenArc reopened from `release/developer-mode/mac-arm64/OpenArc.app`. This local development build was not notarized.


## Sidebar interaction review, 18 December 2026

In a temporary Arc window, one click on the next Space dot dismissed the centered picker and selected that Space. With an unpinned sidebar and a local page selected in the second Space, macOS pixel-scroll events kept the sidebar visible on entry from both sides. The window was closed and focus restored. The loopback page may appear in Arc history.

OpenArc now keeps a held gesture consumed through Library transitions and ignores residual motion after losing focus. The vertical scroll check covers a horizontal twitch before the main movement. A blank Space gets pointer input immediately instead of waiting for the invisible native sidebar to detach. The picker forwards Space dots and cannot steal a tab release as its view shrinks. The address editor uses the right sidebar’s window coordinates. Favorite activation and duplication resolve to a Space in the owning profile. Changing profiles dismisses Peek before it can expand into the destination.

Both TypeScript checks, Electron Vite, the state and release configuration checks, and [18 isolated suites](.agents/skills/openarc-browser-dev/testing.md#sidebar-and-window-regressions) with 445 checks passed on their final runs. Tests included first-frame and native hit testing, two windows sharing a local page with an unsaved field, popup alignment, query retention, and menu and keyboard actions. In a separate 733-tab restore fixture, both neighbors reached the selected middle Space with the sidebar visible. The fixtures use generated data, Chromium input and simulated native phases. Physical trackpad behavior and the user’s live OpenArc profile were not tested.

The first concurrent run produced an intermittent unintended Back on a horizontal carousel in an embedded page. Repetition reproduced the same failure in the top document. The [single-tick regression](.agents/skills/openarc-browser-dev/scripts/history-swipe.cjs) isolated it in both origins before the fix. Chromium had already applied the scroll but delivered its scroll event after the wheel. Both paths now cancel pending history navigation on that matching scroll. Repeated tests passed, including an extra run with an immediate simulated lift.

### Installation after the sidebar interaction review

The Apple Development signed stage, standard bundle and Dock bundle verified with app.asar SHA-256 `2ce4d1262ddfd7aaa46660111a93709cb191da6b5c2b57371241422a4b3cb8d8`. The Dock, macOS lookup and reopened process point to `release/developer-mode/mac-arm64/OpenArc.app`. The installed copy passed the large restore from both directions, one-click Space navigation, selection without scroll displacement, and query retention across profiles in isolated windows. A rollback copy was preserved. The build is for local testing and lacks notarization. The four-profile listener-count warning seen here was addressed in the next review.


## Profile lifetime and navigation review, 18 December 2026

### Resource cleanup

The old build had seven app-level web contents listeners with one profile, 13 with four profiles, and 25 after creating and deleting nine profiles. Each retired session still had 40 extension load and unload listeners. The [profile regression](.agents/skills/openarc-browser-dev/scripts/profile-lifetime.cjs) now measures six app listeners throughout 18 temporary profiles, including 13 profiles open at once. All retired sessions matched the two listeners on an unused Electron partition. No listener warning appeared and the app threshold stayed at ten.

The first teardown fix restored listener counts but left callbacks reachable from a session lookup. After explicitly clearing it, two forced collections released all 270 sampled extension callbacks. [Six-profile extension tests](.agents/skills/openarc-browser-dev/scripts/extension-lifetime.cjs) checked tab and window APIs with a surviving local extension. Incognito close, Peek, direct window destruction and sleeping-tab removal were checked separately.

The synthetic renderer regression went from retaining 200 discarded forms and two stale callbacks to retaining none of those objects. Service fixtures exercised 500 failed upgrades, 500 autofill submissions and 100 superseded translations. The app now limits pending work and releases superseded handlers. This pass did not measure long-running native or GPU heap growth, production profile memory or all third-party extensions.

### Navigation

In Arc on Default, a temporary loopback link opened a second tab. Back and Forward first navigated the second tab. Back at its root reduced the tab count to one and selected the source. Two nested script opens unwound from three tabs to two to one. These observations used mouse clicks, ⌘[ and ⌘]. The user reported the enabled toolbar Back button. The comparison window and test tabs were closed.

OpenArc now records source IDs for website links for the current session. This keeps Chromium’s own history, opener restrictions, redirects and POST behavior intact. Returning goes through cancellable tab close. The [47 link checks](.agents/skills/openarc-browser-dev/scripts/link-history.cjs) cover nested links, redirects, drafts, intervening selections, cancelled closes, source removal, short and full swipes, ⌘-click, pinned reset, sleeping pages and cross-profile Undo. [Editing checks](.agents/skills/openarc-browser-dev/scripts/editing-history.cjs) use emulated focus and synthetic shortcuts. Physical trackpad gestures, closed shadow trees and Arc’s behavior for every tab arrangement remain unverified.

The development pass covered 31 isolated suites, including 596 named checks plus assertion-based download and media fixtures. Both TypeScript projects, the Electron Vite build and standalone state, policy and lifetime checks passed. A video pop-out intermittently exited without pausing. The close handler now pauses and exits together. Three isolated reruns and the original timing test passed. A separate local clip launch stalled before the page committed. The fixture now bounds that wait and records playback events. Long-term launch reliability remains unproven.

### Navigation review installation

The signed stage, standard bundle and Dock bundle all verified with app.asar SHA-256 `bec24ca4eaa5f01a1eef709f36d97889861987b87b2f67dc6e0b0651970c6ca9`. The Dock, macOS lookup and reopened process pointed to `release/developer-mode/mac-arm64/OpenArc.app`. OpenArc quit normally before replacement. The previous bundles were retained for rollback. This build uses Apple Development signing and lacks notarization.

Both the stage and installed Dock copy passed [packaged link history](.agents/skills/openarc-browser-dev/scripts/packaged-history.mjs), including the source held in a different window and a separate private link chain. The 733-tab fixture reached the second Space from both sides without a listener warning on both builds. The installed copy also passed the new-window, picker, sidebar scroll and cross-profile selection checks. Tests used disposable profiles.

## Sidebar folders and selection, 18 December 2026

### Comparison with Arc

In a temporary Arc window, single clicks toggled a folder. Double-clicking the name or glyph returned it to the original state without a rename field. Command-click selected folders without opening them. The folder menu included Rename… and Change Icon… and the mixed menu disabled Open in Split View. The test left the user's names and ordering unchanged. OpenArc shares links through macOS. Arc's hosted folder sharing is outside the project scope.

When opening a three-row folder, the next sibling moved 123 points in about 210 ms. Closing took about 220 ms. OpenArc uses an ease-out fit. The new [frame test](.agents/skills/openarc-browser-dev/scripts/folder-motion.cjs) measured 208 and 217 ms between first movement and rest, respectively. It also exposed an extra closing animation when enabling Reduce Motion while a folder was open. The sidebar, Space transitions and Peek now subscribe to live preference changes. The follow-up test observed no intermediate frames in either direction with Reduce Motion enabled.

### Regression coverage

- [Rename and disclosure](.agents/skills/openarc-browser-dev/scripts/folder-rename.cjs) cover both sidebar modes, release over a different target, icon and label double-clicks, editing, blank names, cancellation, selection inside the field and clicks through New Tab. The fixture intercepts native menu presentation and invokes its real items. It does not establish a pixel match for the native editor in Arc.
- [Mixed selection](.agents/skills/openarc-browser-dev/scripts/sidebar-mixed.cjs) checks visible ranges, nested splits and dragging in both directions. A tab-led mixed drag previously inserted an empty Favorites area that moved the destination by 51 points. The destination now stays fixed.
- [Folder menus](.agents/skills/openarc-browser-dev/scripts/folder-menu.cjs) and [mixed menus](.agents/skills/openarc-browser-dev/scripts/sidebar-mixed-menu.cjs) cover subtree duplication, partial and canceled operations, retaining split panes, grouping, conversion to a Space and Undo. Undo preserves a new Space if it has since been renamed or gained content.
- [Folder data](.agents/skills/openarc-browser-dev/scripts/folder-data.cjs) and [move validation](.agents/skills/openarc-browser-dev/scripts/sidebar-move.cjs) exercise invalid destinations, cross-profile confirmation, changes during confirmation and recovery. Profile reassignment clears stale undo history.

### Verification and limits

Both TypeScript projects, Electron Vite and the standalone renderer lifetime, service lifetime, state, security and release policy checks passed. The final development build passed 63 [isolated browser suites](.agents/skills/openarc-browser-dev/testing.md#isolated-regression-runner). They reported 1,145 named checks across 56 suites. Seven more used assertions or recorded results for onboarding, downloads and picture-in-picture. The media and meeting checks used synthetic sources and local pages. The Web Push probe does not establish delivery.

During parallel packaging and tests, one rename run could not find a nested row after rapid clicks. The parent was closed. The retry, three additional runs and 96 further clicks at varied intervals produced no incorrect names or disclosure states. The initial failure remains unexplained. Exhaustive Arc equivalence and the release prerequisites above remain open.

### Sidebar review installation

OpenArc quit normally. The stage and both installed bundles verified with app.asar SHA-256 `f288190fb2963d055e75b619faf29f09886793a113dc7bf19717d499f3602320`. The Dock, macOS lookup and reopened process all resolved to `release/developer-mode/mac-arm64/OpenArc.app`. The standard copy is at `release/mac-arm64/OpenArc.app`. The previous bundles were retained for rollback.

Isolated launches of the stage and the installed Dock copy passed folder disclosure, multi-selection, move and Undo, the 733-tab profile test from both sides, packaged history, independent windows, scrolling through the picker, profile gestures and search after reopening. The installed address fixture observed zero focus or completion errors across 81 frames. All 63 final development logs were free of listener-limit warnings, unhandled promise rejection warnings and uncaught exception markers. This is an Apple Development build for local use. Notarization was skipped.

## Screen sharing, 18 December 2026

OpenArc now separates tab, window and monitor sharing. The dark picker follows the measured Arc layout. Window and Entire Screen check macOS access before listing sources. Blocked access offers System Settings, Retry and Restart OpenArc. Restricted access explains the administrator policy. The user must start sharing again after restart. Video-only replies omit the audio field, including when a site requests both tracks.

Both TypeScript projects, Electron Vite, 14 isolated browser suites and standalone state, security, release and relaunch checks passed. Simulated desktop tests included denial, revocation, restrictions, cancellation and recovery. Chromium shared a generated slide between local tabs with and without audio. The signed app opened a 1040 × 704 test window stream. The stage and installed Dock app both opened a live 3600 × 2338 monitor stream with zero audio tracks after a local page requested audio and video. Tests stopped the streams immediately.

The Mac already allowed recording. First-time macOS authorization, system audio loopback, light appearance and delivery to a meeting participant remain unverified. The guest prejoin check reached Meet's Present option with camera and microphone blocked. No meeting was joined or sent a stream.

### Screen sharing installation

The signed stage, Dock copy and standard copy passed signature and content checks with app.asar SHA-256 `6ae2e0338ab757149fefc622f44ea1152dda2a9d737355a76e7a29df5a912704`. OpenArc quit normally and reopened at `release/developer-mode/mac-arm64/OpenArc.app`, matching the Dock and macOS lookup. Both previous bundles were retained. Isolated checks passed for session restore, history, window independence, search, folder operations and returning to the second Space from either side with 733 tabs. This is a local Apple Development build without notarization.

## Permission review, 18 December 2026

The [permission inventory](PERMISSION_COVERAGE.md) covers the 45 named values and the unknown fallback in the installed castLabs Electron declarations. The session policy tests use synthetic events. All 31 settings pages passed block and reset checks. OS denial, Retry, cancellation, location shutdown, pending revocation and navigation used simulated system state. The local WebRTC fixture needs a simulated app grant as well as the site microphone grant for local ICE candidate resolution. It passed with both in place.

Chromium reported an Allow policy in a loopback experiment. OpenArc now checks recognized local destinations before sending requests. A synthetic HTTPS page triggered one prompt for concurrent requests to a real loopback listener. Blocking and revocation prevented delivery. This does not verify DNS-resolved private destinations, all transports or actual LAN devices. Settings links opened the camera, microphone, location, Bluetooth, notification, clipboard, file and screen panes on this Mac. The Local Network shortcut opens Privacy & Security and the browser shows the remaining step.

Both type checks and the Electron Vite build passed. The final 26 isolated suites included 508 named checks across 24 suites plus two assertion-based runs. No listener-limit, unhandled-rejection, uncaught-exception or webRequest stage failure markers appeared in those logs. Hardware Bluetooth, USB, HID, serial, XR, physical location and live Web Push delivery remain unverified. The worker probe still reported separate initial and reset states and a timeout when reading notifications.

### Initial permission review installation

On the signed stage the camera and microphone each returned a live physical track in an isolated loopback page. Both were immediately stopped and verified ended. No recording or transmission took place. With macOS notification authorization denied, the stage and installed Dock copy both displayed recovery and returned denial on cancellation. No macOS authorization was changed.

The staged bundle, Dock target and standard copy passed signature and content verification with app.asar SHA-256 `8d2797c29f33cda9caa3c612b0fd62d065cd96e8ce7b4ec97d882a68f2b500d1`. OpenArc quit normally and reopened at `release/developer-mode/mac-arm64/OpenArc.app`, matching the Dock and macOS lookup. The standard copy is at `release/mac-arm64/OpenArc.app`. Rollback copies were retained. This is an Apple Development build with cached VMP signing. Notarization was skipped.


## Permission UI review, 18 December 2026

Temporary Arc regular and Incognito windows used a different HTTP loopback origin for each request. See [permission UI checks](PERMISSION_COVERAGE.md#permission-ui-checks) for measured behavior and extrapolations. The review corrected the combined camera and microphone prompt height, serial heading wrap, file access refusal and default settings route, stale queued decisions, device selection after disconnect and clipped display names in short sharing windows.

Both TypeScript checks and the renderer build passed. The 27 isolated suites included 971 named checks across 25 suites plus two assertion-based runs. No listener-limit, unhandled-rejection, uncaught-exception or request-stage failure markers appeared in the isolated logs. The Web Push worker still reported denial at initial state and after reset, and timed out reading notifications after approval. This remains a release gap.

### Installation after the permission UI review

In an isolated signed build, Not Now on a combined camera and microphone request denied the next camera request. After reset, Allow on each separate site card opened one live physical track and the test immediately stopped it. Both reported ended. No recording or transmission took place. The Mac already allowed camera and microphone and denied notifications. The signed stage and installed copy both showed notification recovery, returned denial on Cancel and opened local network settings. These tests left macOS authorization unchanged.

The 733-tab restore, history, window, sidebar, picker, folder and search checks passed. Both launch targets matched the staged app with app.asar SHA-256 `e1664ff0f545ed437158b3207b16f8f549ba6b2ebe13792cbb16e6506f634e6e`. The Dock, macOS lookup and reopened process point to `release/developer-mode/mac-arm64/OpenArc.app`. The standard copy is at `release/mac-arm64/OpenArc.app`. Apple Development signature verification passed. This local arm64 build is not notarized.
