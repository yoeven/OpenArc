# OpenArc release notes

## 1.0.2

- **Use less disk space.** OpenArc compresses website code that hasn’t been used for two days while your Mac is plugged in and you’re away. After you quit, it compresses offline website files too. Nothing is deleted, so sites load as before and you stay signed in.
- **Continue past a certificate warning.** Expand **Advanced** and choose **Proceed to … (unsafe)** to open a router, a development server or another site whose certificate you accept. As in Chrome, this applies to that site and certificate in the current profile for a week. The site stays marked Not Secure. To undo it, choose **Turn On Warnings** from the ⋯ menu in Site Controls. Sites that require a secure connection (HSTS) and revoked certificates can’t be skipped.
- **Inspect a certificate warning.** Expand **Advanced** and click the error code to see the issuer, expiry date and certificate chain. **View Certificate** opens the macOS certificate sheet.
- **Sign in to Wi-Fi from a privacy warning.** Expand **Advanced** and choose **Open Wi-Fi sign-in page**. After signing in, return to the original tab and choose **Retry connection**. OpenArc checks the certificate again.

## 1.0.1

- **See what uses disk space.** Go to **Settings → Profiles → Privacy and Security → Profile storage** to see how much space websites, caches and extensions use. Clear cached images and files for one profile while keeping your sign-ins and offline data.
- **Save space across profiles.** On APFS, OpenArc can share identical large files when several profiles use the same version of a Web Store extension. Each profile keeps its own settings, updates and extension data.

## 1.0.0

- **OpenArc updates itself.** It downloads a new version in the background and checks its signature. **New OpenArc Version Available** then appears at the bottom of the sidebar. Click it to restart, or it installs when you quit. Turn this off in **Settings → General**. Coming from an earlier version, install 1.0.0 once by hand.
- macOS asks about **OpenArc Safe Storage** after each update. Enter your Mac password and choose **Always Allow** to stay signed in to your sites.

## 0.1.10

- **Importing from Chrome, Brave or Edge brings your open tabs.** They go into Today, and tabs you pinned there are pinned here.
- **Imported bookmarks are pinned tabs.** They used to sit inside one “Imported from Chrome” folder. Import again to open out a folder from an earlier version.
- **One Terminal command downloads, installs and opens OpenArc**, without the two macOS warnings. Run it again to update.
- **OpenArc is now under the MIT License.** The built app also includes a GPL-3.0 library, so the GPL still applies to the app itself.

## 0.1.9

- **Websites get their own shortcuts first.** ⌘Z, ⌘S, ⌘D, ⌘1 and most others go to the page you’re using. OpenArc acts only if the page has no use for them. ⌘T, ⌘W, ⌘L and a few more always belong to OpenArc.
- OpenArc uses about 30 MB less memory per window, and more in large windows.
- The app icon has smoother corners and an even rim in the Dock on macOS 26 and later.

## 0.1.8

### New

- **Air Traffic Control** sends links to a Space and profile by address or by the app they came from. Test a link in **Settings → Links** before saving.
- **Import more from Arc, ArcMod, Chrome, Brave and Edge.** Preview and choose logins, saved HTTPS passwords and website data. Arc and ArcMod can also bring over archived tabs and reinstall Chrome Web Store extensions. Retry a skipped site before restarting.
- **Passwords.** OpenArc offers to save and update HTTPS logins. Pick an account from the login field after Touch ID or your Mac password.
- **Restore Data** in the Help menu brings back recently deleted Spaces, folders, pinned tabs, Favorites and groups of closed tabs.
- **Command Bar.** Press ⌘T and then Tab to search actions. You can also calculate, move a whole Split View to another Space and add your own site searches.
- **AppleScript** can open, move and arrange tabs, windows and Split Views. The source also includes a command line and MCP client. They are not in the download.

### Changed

- OpenArc has a new icon, and it’s the only one. **Settings → Icon** is gone.
- The first setup page and the installer window have a new look. The installer no longer scrolls.
- **Importing from Chrome, Brave or Edge on macOS 27** now asks for access to that browser’s data. Before, macOS blocked it and the import failed.
- **Check for Updates…** tells you when a newer version is on the releases page and links to it. OpenArc never downloads it for you.
- New Little OpenArc windows use the last size you chose. Incognito windows and links opened in a new window match the window you came from.
- In Manage Spaces, drag tabs onto a tab in another column to make a Split View there. Rename a Space from the Command Bar without switching to it.
- Peek and its buttons follow the color of the Space, including imported themes.
- Undo asks before it closes a page you are using. Redo brings that page back.
- Pages you open in Little OpenArc and Peek appear in History.
- The hidden sidebar, Command Bar, Site Controls and **New…** menu look and move more like Arc. In Incognito, **+** opens New Tab directly.
- Extension updates wait until you close the extension’s tabs, popup and side panel. Extension downloads follow your proxy setting.
- Phishing and malware warnings now update their list from GitHub automatically. You can turn this off in **Privacy and security → Security**.
- Passwords can no longer be imported from CSV files. Import them directly from the other browser.

### Safer browsing

- Page alerts, popup windows and full screen pages name their site. An alert closes with its tab. A new tab no longer shows an address before that site has loaded.
- Autofill gives a page your details only after you pick them.
- An address typed as `name:password@site` opens the site instead of a web search. A password that contains a space, `/`, `?` or `#` is still searched.
- Clear History removes the addresses from disk, and a damaged history file no longer stops browsing.
- Clearing all site data or deleting a profile also removes the website data an import had set aside.
- Extensions no longer see or change requests OpenArc makes for itself, such as search suggestions and Translate.
- If you deny Keychain access after an update, OpenArc asks what to do before it signs you out of your sites.

### Fixed

- Closing or selecting a tab works after you close the window where it was first opened. This could show “Object has been destroyed”.
- Closing a window or a Little OpenArc window asks before it discards unsaved changes on a page.
- The sidebar and Space colors move together when you skip Spaces or change direction partway.
- The sidebar does much less work when you have many tabs open.
- Command Bar text and unfinished names stay in place when a link arrives from another app.
- Local addresses such as `nas.lan` and `nas:5000` open the site. Phone numbers, dates and names such as `node.js` are searched.
- Printing a PDF after adding or removing text no longer quits OpenArc. ⌘P keeps working in a tab after a PDF that forbids printing.
- A page that answers with an error and no content shows what went wrong. ⌃Tab keeps every tab in view.
- The compact Google Meet window hides the “Your meeting’s ready” card, which covered the call.
- Picture in Picture controls appear for videos in embedded players, even with many tabs open.
- OpenArc tells you when it blocked a site’s later downloads while you were elsewhere.
- Turning off OpenArc’s notifications in macOS no longer unsubscribes your sites.
- Safari imports no longer stop at saved dates. Chrome imports include bookmarks and passwords saved to a signed-in account.
- Canceling a Save dialog no longer leaves an entry in Downloads.
- The arrow no longer flies to the Library when a download fails as it starts.

### Known limits

- Apple has not notarized this beta and it cannot update itself. Read the [installation guide](BETA.md).
- Some protected video services may not play. See the [known limitations](docs/guide.md#known-limitations).

## 0.1.7

- Swiping from a selected page to a Space with no selected tab now keeps the sidebar sliding when it switches from floating to inset. This also works with the New Tab picker open and respects Reduce Motion.
- The Site Appearance exporter now supports temporary display settings for one tab, known display keys in two common site databases and an optional light, dark or system theme cookie. OpenArc keeps existing settings and accepts exports from 0.1.6.

## 0.1.6

- Choose ArcMod at setup or in Settings. Repeating an import merges matching Spaces, folders, tabs and bookmarks while keeping local changes and separate profiles.
- Move supported site display settings with the included exporter. Review the sites and destination before importing. Existing preferences stay in place.
- Import HTTPS passwords from a CSV you select, manage them by profile and fill an empty password field after macOS authentication.

## 0.1.5

- Authorized builds can receive Google Web Push directly in OpenArc. Closing the last tab still lets a site's worker receive messages while the app runs. Private sessions keep notifications off.
- In builds with Web Push configured, messages for the same subscription now arrive in order. A failed background task no longer causes a missing alert or a second alert while a site is posting its own.
- Browser fallback alerts stay separate from a website's alerts, including after restart. Clicking a fallback opens the site's home page in the original profile.

## 0.1.4

- Opening a second window keeps the first window on its page. Selecting the same ordinary Today page in both windows lets you edit separate drafts. Closing the shared tab archives it once.
- Switching from an empty Space to a page with an unpinned sidebar no longer leaves a blank strip beside the page.
- Save Image As, download folder selection, Export Data and Delete Space stay with the window that opened them. A pending deletion is discarded if another window renames or moves the Space to another profile.
- ⌘W and ⇧⌘W in standalone Settings close Settings and return typing to the previous browser window. Reload and numbered tab shortcuts leave the tabs behind Settings alone.
- Search, Back, Copy Link, Duplicate, Mute, Archive and Undo now follow the page in the window where you used them. Moving a selection to another Space preserves its order.
- Closing a shared tab with edits asks before discarding drafts. Cancel stops queued close shortcuts. A cancelled extension request leaves the window available to the extension.
- Incognito search now keeps its selected result in view when you open the information panel. Entering the current address can open a second tab. In Developer Mode, ⌘L selects the full address, including the final slash.
- Fixed stale choices when moving a call or a shared page between windows. Notification clicks and Picture in Picture return to the original document when available.
- Resizing a window keeps the Copy Link toast, sharing controls, link preview and Settings search aligned. Changing Reduce Motion leaves an open Peek interactive.
- Reduced repeated work for shared previews, media controls and updates to background windows.

## 0.1.3

- Fixed a freeze when saving a file on Macs where looking up the application icon blocked download progress. Short transfers now skip redundant Dock updates.
- Incognito windows now load the small status popup only when needed, saving one idle browser view per window.
- Extensions can send a message to a temporarily authorized script and receive its reply. Changing sites or revoking access ends the connection.
- Release builds can omit Web Push. Local site notifications still work.
- Added [native install checks](.github/workflows/dmg.yml) for both downloads. Read the [first-open instructions](BETA.md) before installing.

## 0.1.2 · Local preview

- Added a [beta for testers](BETA.md) with separate Apple Silicon and Intel downloads, manual updates and a way to verify the files. The app still reports version 0.1.2.

- After an unexpected exit, choosing Restore brings back regular windows and selected panes. GPU restarts request a repaint without reloading the page.
- Sign-in suggestions stay inside their pane. Background pages preserve drafts without interrupting another Space. The command bar drops redundant captures while a page is slow.
- Private media artwork loads only when requested. Connected WebRTC receivers and open devices keep tabs awake. A lost system audio track leaves the monitor video running and shows a notice.
- PDF text stays editable after saving and reopening. Macs with no configured printer can still use the system print panel. Regular tabs can save PDFs with [Google Drive](docs/guide.md#saving-a-pdf-to-google-drive).
- Extension Details supports managed site access and revoking optional grants. On click now keeps matching scripts active across reloads on the same origin in that tab. Temporary isolated scripts can read the published manifest and send one-off messages to their own extension.
- Device pickers reject stale choices. Web Push retries temporary registration failures within the original deadline.
- Switching to a renamed tab inside closed folders reveals its row. Selecting a Favorite in one window leaves a blank second window alone.
- A sign-in widget loading on a page no longer triggers an unnecessary cookie permission prompt. In filtered mode, an eligible request shows both the embedded site and the site you’re visiting.
- Permission cards follow Site Controls when you pin or unpin the sidebar. Allow becomes available after the opening animation.
- Incognito now blocks unpartitioned third-party cookies in embedded pages and popups while preserving partitioned cookies. Removing a temporary exception takes effect on the open page.
- Third-party cookie settings include site exceptions, temporary Incognito exceptions and Do Not Track. On-device site data settings let you choose what to keep on quit, including embedded site storage and caches.
- Camera and microphone decisions from one prompt are saved together. If the save fails, neither permission takes effect.
- Failed permission prompts and failed retries after a macOS denial now release the waiting website. This also covers restricted files, local network requests and opening an external app.
- Revoking notifications while Keychain is locked queues a reset for that site. After unlocking, granting permission again or restarting OpenArc retries the reset. Previously revoked alerts stay removed.
- Retrying the removal of an old push subscription leaves a replacement request in progress. Public Web Push still needs a configured service.

See the [verification report](BROWSER_JOURNEYS.md) for the test scope and remaining release work.

## 0.1.1 · Local preview

OpenArc targets macOS 13 and later on Apple Silicon and Intel. This preview uses [castLabs Electron 45.5.0+wvcus](https://github.com/castlabs/electron-releases/releases/tag/v45.5.0%2Bwvcus) with Chromium 156.0.8078.109. See the [verification report](BROWSER_JOURNEYS.md) for tested configurations and [remaining release work](PRODUCTION_REVIEW.md) before distributing binaries.

### Browsing

- The Command Bar remembers recent tabs per profile. Typing an exact local address keeps that port ahead of similar ones, even with many open tabs.
- Opening a link from Peek now keeps the visible page, selected tab and Reload action together. A delayed download leaves the preview open. A sign-in page that needs its opener can still send a reply.
- Moving a split between Spaces keeps the panes together. A moved folder and selected tabs share a single cross-profile decision.
- Opening an address, reloading and moving through history wait for a network extension to finish registering in the same profile. Stop cancels a pending navigation.
- Recovery controls stay available when a stalled page has a pending sign-in prompt. Closing a picture-in-picture panel or changing displays is less likely to disturb another pane.
- After an interrupted session, OpenArc keeps saved tabs offline until you open or restore them. This includes site icons in hidden Spaces.
- Find keeps the first characters typed while its controls appear. JavaScript prompts work in eligible frames.
- Save As tracks the document that actually loaded. Opening a local download no longer leaves a new empty tab.

### Sites and permissions

- Optional extension site access is limited to granted origins. Extensions relying on unsupported Chrome APIs may still behave differently.
- Screen sharing discards outdated source lists. If system audio stops immediately, a recovery action is available while the screen video continues.
- Notifications preserve profile ownership during startup, activation and revocation. [Web Push](docs/web-push.md#web-push) needs a configured service and a running browser. This preview does not include a public relay.
- Clearing a site removes its saved push subscriptions even after a change of provider. If encrypted data is temporarily inaccessible, you can retry without losing other sites’ alerts.
- Closing the last private window retires pending requests and clears the session. OpenArc warns before abandoning unfinished private downloads. Files already saved remain on disk.
- Downloads get additional macOS quarantine checks and clearer warnings. Optional [local domain warnings](docs/guide.md#local-domain-warnings) use a manually refreshed list.

### For maintainers

- Manual DMGs can opt into an approved operator with `OPENARC_DMG_PUSH=1`. Both Web Push addresses are required for this option. It leaves manual updates in place.
- Added a clean macOS build workflow, version checks, pinned third-party notices and [operator templates](deploy/push/README.md) for an Autopush-compatible relay.
- Added isolated upgrade and rollback checks, a longer stability test, local WebRTC tests and an opt-in Firebase website fixture.
- The signing configuration narrows runtime exceptions. Public downloads still require a separately verified distribution build.
