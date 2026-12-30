# Using OpenArc

## Features

- **Sidebar**: URL pill with Developer Mode on localhost, Favorites grid, pinned tabs with nested folders, Today tabs, drag and drop between every section, resizable width, left or right placement, hide with ⌘S and reveal by hovering the window edge.
- **Spaces and Profiles**: per-Space themes (color wheel with up to three colors, intensity, grain, light/dark/system) on a translucent window that blurs the desktop like Arc's, two-finger swipe between Spaces, Ctrl+1–9, and separate cookies, storage, browsing history and extensions for each profile.
- **Command Bar** (⌘T / ⌘L): open tabs, history, archive, search suggestions, inline URL autocomplete, Tab-to-search for sites and browser actions. Press Tab immediately after ⌘T to search actions, or type a slash followed by a space. Try `/ collapse all folders` or `/ clean up folders`. Press ⌘L and then Return without editing to refresh the current page, including a page in Peek. Press Return on a calculation to copy its result. Press ⇧⌦ to remove a selected history suggestion. When a chosen result disappears, use the arrows to select another one before pressing Return. ⌘↩ opens a new tab, ⇧↩ Split View, ⌥↩ Peek and ⌥⌘↩ Little OpenArc.
- **Tabs** support rename, duplicate, move between Spaces, undo/redo, reopen, Ctrl+Tab switching and hibernation. Select several rows with ⌘-click or ⇧-click and drag them together. Click the Space name to collapse pinned tabs while keeping the active pin visible. Double-click to rename the Space.
- **Today tabs** can auto-archive after 12 hours, 24 hours, 7 days or 30 days. Choose Never to disable automatic archiving. The archive still expires entries after 90 days. Clearing Today can be undone in one step.
- **Multitasking**: Split View with up to four panes (drag a tab onto the page edge), Peek previews for links from pinned tabs, Little OpenArc windows for links opened from other apps, Mini Player and automatic Picture-in-Picture.
- **Extensions** support installation from the Chrome Web Store, action buttons, popups, context menus and unpacked development folders. In Details, set managed extensions to run on click, on specific sites or on all requested sites. Revoke optional approvals independently. Reload existing pages after changing access.
- **PDFs** support page navigation, search, zoom, ink, editable text, original and edited copies, printing and [optional Drive saving](#saving-a-pdf-to-google-drive).
- **Site controls** cover camera, microphone, location, notification, network, clipboard and device access. Manage JavaScript, images, sound, pop-ups, automatic downloads, web protocol handlers, automatic picture-in-picture and zoom exceptions. Share an eligible tab, window or display.
- **Library**: Downloads, Media, Archived Tabs and Spaces (every Space as a column, with drag and drop between them). Also History, Settings (General, Profiles, Links, Shortcuts, Advanced) and custom keyboard shortcuts.
- **[Import from another browser](#import-from-another-browser)** brings over Spaces, tabs, favorites, themes, settings, changed shortcuts, history, active logins and cookies, website data and saved passwords from ArcMod or Arc, and bookmarks, open tabs, history, cookies, website data and saved passwords from Chrome, Brave or Edge. Safari supplies bookmarks and history (and may need Full Disk Access).
- **Passkeys**: a built-in Touch ID authenticator, since Electron has no passkey prompt. Passkeys stored in iCloud Keychain or on a phone can't be used.

### Accept an address suggestion

If the Command Bar completes a site name and highlights **Switch to Tab**, press Return to switch to that tab. To open the displayed address from the top of the site, press Right Arrow first, then Return. You can also click inside the suggested address and edit it there.

### Find a command

Press ⌘T and then Tab to search just the available actions. Type **Reopen Last Closed Tab** to find **Restore Last Closed Tab**. Press Escape or click **Actions** to leave the filter. Backspace also works when the field is empty.

To distinguish folders with the same name, include the parent folder or the full path from the Space. Try `Open Reviews/Café` or `Pin to Work / Reviews / Café`. Check the path in the result before pressing Return.

In the ordinary Command Bar, a leading action or a matching folder path keeps that edit out of remote search suggestions. Earlier text can still request suggestions before the command matches. Start in the Actions filter to keep the whole query local.

### Move a Split View

When a Favorite shares a split with a tab in another Space, the Command Bar shows the Space you'll switch to. If all four panes are in use, ⇧↩ keeps your address in the field. Press ⌘↩ to open it in a new tab.

Press ⌘T and type **Pin to** followed by a folder or Space name, or **Move to Today in** followed by a Space name. These commands move all panes together. If the destination uses another profile, the pages reopen with that profile’s accounts.

In **Manage Spaces**, drag one or more tabs to the middle of a tab in another column. Drop on the left or right half to choose where the new panes go. You stay in your current Space. A Split View can hold up to four panes.

With panes side by side, type **Add Left Split** or **Add Right Split** in the Command Bar. With stacked panes, use **Add Top Split** or **Add Bottom Split**. To switch layouts first, type **Convert to Vertical Split View** or **Convert to Horizontal Split View**.

Save edits before moving tabs across profiles. Undo restores the layout, but unsaved page changes may be lost. If a page navigates or the destination changes while the confirmation is open, repeat the move to confirm the new details.

### Search a site from the Command Bar

In either the sidebar address field or the centered Command Bar, type `github` and press Tab or click **Search GitHub**. You can also type **Search GitHub** and press Return.

Type a query or use the arrow keys to select a previous search. Click the site name to switch sites while keeping the text in the field. Press Return to search or Escape to leave site search.

To add, edit or remove shortcuts, type **Manage search engines and site search** in the Command Bar. Under **Site search**, choose **Add** and enter a name, a unique shortcut such as `@docs`, and the site’s HTTPS search address. Replace the search term with `%s`, as in `https://example.com/search?q=%s` or `https://example.com/find/%s`. Shortcuts are shared across Spaces. Suggestions from past searches stay in the current profile. If a shortcut or the default engine changes while you’re typing, the Command Bar keeps your draft. Check the search label before pressing Return again.

### Links and Peek

In **Settings → Links**, choose whether links to other sites from Favorites and pinned tabs open in Peek. The same new-tab link opens in a regular tab from Today. Use Shift-click to preview it instead when that shortcut is enabled.

### Air Traffic Control

Choose **Settings → Links → Air Traffic Control** or type **Air Traffic Control** in the Command Bar. Choose where links from other apps open by default. **Most Recent Space** reopens the last regular Space even after you close its window. **Little OpenArc** keeps incoming links in separate small windows and uses the last regular profile when no browser windows are open.

Choose **New Route**, choose a condition and select a destination. **Domain is** matches the domain and its subdomains. Enter `example.com` without a wildcard, path or port. For IPv6, keep the brackets, as in `[2001:db8::1]`.

**URL contains** checks the whole address, including query text. You can enter an international domain and path such as `bücher.test/team/` without the scheme. Use **Domain is** to match only the host. **URL starts with** matches from the beginning of the address, including `https://` or `http://`. Both rules accept spaces, Unicode and quoted query text, even when a link arrives percent-encoded. For example, `https://docs.test:443?q="team"` matches `https://docs.test/?q=%22team%22`. In query text, `q=team report` matches both `q=team%20report` and `q=team+report`. Use `q=team%2Breport` for a plus sign encoded by a form.

In `q=team report&sort=a+b`, the space after `team` accepts either spelling. The `+` in `a+b` must appear as typed. Use `a%20b` to require that exact encoding.

OpenArc resolves complete path segments in pasted addresses. For example, `https://docs.test/team/../reports/` matches `https://docs.test/reports/weekly`. A prefix ending in `/.` still matches hidden files. The default port is optional. An explicit port matches the whole port number, so a rule for `https://docs.test:808` leaves `https://docs.test:8080` alone.

**URL is equal to** compares the complete web address, including the path and query. It distinguishes `+` from `%20`. Use **Add Condition** to combine conditions. Choose **all** to narrow a route or **any** to send several sites to one Space. Reorder with the arrows. The first match wins. In **Test an incoming link**, enter a URL to see which rule wins without opening the page. Click the rule number to jump to it. **Default** means no rule matched. Choose **Done** to save.

If a destination Space changes profiles while you edit, check the new profile before choosing **Use these profiles**. If another window changes routing, **Reload routes** replaces your unsaved edits with the latest settings.

Reset Settings keeps your routes and default destination. Turning on **Links from other apps open in Little OpenArc** replaces a specific default Space. Matching rules still take priority. Change the default from a regular window.

For **Source app is**, choose an application or enter its bundle ID. Combine it with a domain using **all** to open links from one app in a specific Space. In **Test an incoming link**, select a source from the **From** menu to preview the result. If macOS can’t identify the sender, the app condition won’t match. Other conditions and the default destination still apply.

The Command Bar can find an international domain by its Unicode name or its encoded hostname. Press Return on the new address to apply a matching route. Selecting a previous visit keeps you in the current profile.

URL rules apply to incoming web links, direct new addresses in the Command Bar, eligible links opened in new tabs, expanding a Peek and restoring from the archive. This includes links inside SVG graphics. If a site cancels a click and opens its own popup, the popup stays in the original profile.

The page menu also checks rules when you choose **Go to** on a selected web address or open an image, video or audio file in a new tab. Search commands stay in the current profile. A route to a different Space opens the URL with the destination profile’s cookies. Existing tabs, explicit split destinations and Incognito keep their own context. Deleting a Space removes routes to it.

For incoming links, OpenArc prefers the most recently used regular window already showing the destination Space. Otherwise it uses the last regular window. If the link would interrupt a Command Bar draft, Peek, Space creation, a rename dialog or a pending permission prompt, OpenArc opens a separate window. Clearing the Command Bar lets incoming links reuse that window. Most Recent Space uses the previous saved Space while you’re creating one.

Opening the same link again in Little OpenArc reuses an available window in the same profile and dismisses an empty Command Bar. If the window has an unfinished edit, a Space chooser, a prompt or Peek open, the link opens separately. A page loading a different address or showing a load error also stays separate.

When a link from Little OpenArc opens in a regular window without a matching rule, it stays in the same profile. If you’re editing in the destination window, OpenArc uses another window in that Space. Background Little OpenArc windows follow your archive delay. An unfinished Command Bar draft keeps the window open.

**Open as Tab** in Peek follows your rules. When a link from Little OpenArc’s Peek opens in an existing window, switching Spaces there while it loads keeps the new tab in the background. Splitting the preview or returning to its page from a notification keeps the live page in its original profile.

### Import from another browser

Open **Settings → General → Import from another browser** in a regular window. You can also import during setup or in Browser Settings. Choose **ArcMod** for data from ArcMod, even if you previously imported from Arc. Select **Spaces, folders and tabs** to include the sidebar. History, browser settings, **Active logins & cookies**, **Website data** and **Saved passwords** are separate choices.

Before copying logins, website data or saved passwords from Arc, ArcMod, Chrome, Brave or Edge, OpenArc previews what was found and asks you to confirm. Nothing in the source browser is modified — data is only copied.

macOS 27 protects the Chrome, Brave and Edge data folders. OpenArc opens a folder window at the right place. Keep that folder open and click **Allow Access**. If macOS still refuses, open **System Settings → Privacy & Security → Files & Folders** and allow OpenArc. If it isn’t listed, turn on OpenArc under **Full Disk Access**. Then reopen OpenArc and import again.

- **Bookmarks** from Chrome, Brave, Edge and Safari become pinned tabs in your current Space, and their folders become pinned folders. The bookmarks bar goes straight into the pinned section. **Other bookmarks** gets its own folder, unless it’s all you have. If an earlier version put everything in an “Imported from” folder, the next import opens that folder out where it is. A folder you renamed stays as it is.
- **Open tabs** adds the tabs open in Chrome, Brave or Edge to Today, or the ones that were open when you last quit it. Tabs pinned there are pinned here. They load when you click them. Tab groups, pop-ups, web app windows and private windows stay behind.
- **Archived tabs** brings over eligible Arc and ArcMod archive entries from the past 90 days. OpenArc keeps up to 2,000 entries, preserves existing items and skips entries whose profile cannot be identified. If you import your Spaces later, archived tabs reconnect to their original Space within the same profile.
- **Extensions** offers to reinstall supported Chrome Web Store extensions in matching profiles. Review each package and its permissions. Disabled extensions stay disabled. OpenArc preserves existing installations and leaves unpacked extensions, extension settings and saved grants behind.
- **Active logins & cookies** and **Saved passwords**: macOS prompts once to allow OpenArc to read `"<Browser> Safe Storage"` from Keychain (for ArcMod, `"Arc Safe Storage"`). OpenArc decrypts cookies (including Chromium 130+ host-bound cookies) and HTTPS logins locally, then re-encrypts them into OpenArc’s own profile session and password vault.
- **Website data** (`Local Storage`, `IndexedDB` including external blobs, `WebStorage` / Storage Buckets, `File System` / OPFS, `Service Worker` / `CacheStorage`, `Session Storage` and `SharedStorage`): if the source browser is open, OpenArc offers to quit it cleanly before copying. Site storage is staged and applied on restart before Chromium opens profile partitions. OpenArc backs up replaced stores in a unique `pre-import-*` folder inside `~/Library/Application Support/OpenArc` (see **Show previous backup…**). The next import removes older copies of the same data. Clearing all site data, clearing it on quit or deleting the profile removes its copies too. Clearing it by hand also cancels an import that waits for a restart. OpenArc copies each IndexedDB origin together with its blobs and database companions. A failed site keeps its existing IndexedDB data while other sites continue. Shared stores such as Local Storage and Session Storage each transfer as one unit per profile. Entries that exceed the remaining 8 GB profile budget are skipped. Before restarting, use **Retry** next to a skipped site or shared store to copy only that entry. Close the source browser and check disk space first. If a replacement fails during restart, OpenArc restores that entry and reports the failure. Start a new import in Settings for failures reported after restart. Other selections such as bookmarks and cookies are imported separately. OpenArc uses `safeStorage` to preserve temporary login cookies across the restart.

For Arc and ArcMod, the preview lists each source profile and its destination. OpenArc reserves existing profile links and matches shared Spaces in corresponding profile directories before using unique profile names. This also applies when you leave the sidebar unchecked.

OpenArc matches imported Spaces by their saved identity first. Within the same profile, it can also merge an unambiguous name match. A repeat import adds missing items and keeps moved pins where you put them. Sign-ins and website data start unselected, because importing them again replaces newer ones. Two different profiles can still have a Space with the same name. Intentional copies of a page in different folders can coexist.

Check the destination profile before importing site settings. General lets you choose the profile directly.

- **Site settings…** imports supported display preferences such as theme, language and layout. Use **Get Exporter…** to save the latest OpenArc Site Appearance folder. In ArcMod or Chrome, open Extensions, enable Developer mode and choose **Load unpacked**. Select that folder. On each HTTPS site, click the extension, review the choices and choose **Download JSON**. Remove the extension when finished and restore your previous Developer mode setting. In OpenArc choose **Site settings… → Choose Files…**, review the sites and import. Open or reload each site to add missing preferences. Existing values win. Older Site Appearance files still work.
  - Saved settings come from local storage. **This tab only** includes selected display keys from session storage. OpenArc keeps those pending settings in memory for the first matching tab you open or reload before quitting.
  - **Supported site databases** checks the default IndexedDB stores for idb-keyval and localForage. Only supported keys can transfer. OpenArc waits for the site to create the corresponding store. Reload again if the page has already read its settings.
  - **Site theme cookie** is off by default. On standard HTTPS sites it can bring over a host-only light, dark or system preference. OpenArc sets a new secure theme cookie for the browser session if one is missing.

Passkeys, payment details and private windows remain behind. Register a new passkey or use your password manager extension where needed. Safari imports cover bookmarks and history only. Firefox is not supported. Keep site files out of the project.

### Manage passwords

In a regular window, open **Browser Settings → Autofill and passwords → Manage saved passwords**. Authenticate with Touch ID or your Mac password to search by site or username. Choose **Add** to enter an HTTPS site, then enter the login in the Mac sheet. The pencil edits an entry and the trash removes it from this profile.

OpenArc offers to save new logins and update changed ones when you submit a supported HTTPS form using Enter or a submit button. Check the site and account before accepting. A visible read-only username must match the selected login. OpenArc skips automatic offers and suggestions when it finds multiple possible username fields. On a return visit, click the username or empty password field or press ↓, choose **Unlock saved passwords**, authenticate and pick an account. You can disable offers and suggestions independently in **Autofill and passwords**.

Automatic prompts cover top-level forms that submit to the same origin in regular windows. Some scripted sign-ins and embedded forms need manual handling.

- To save a login from a page, right-click the password field before submitting and choose **Save Password…**. Check the site, profile and username. OpenArc asks before replacing an existing password.
- To fill a login, right-click an empty password field on the same HTTPS site and choose **Fill Saved Password…**. Authenticate and select your account. OpenArc fills an unambiguous empty username field when available. You submit the form.

OpenArc encrypts each profile’s vault locally with a key protected by macOS Keychain. If macOS asks for “OpenArc Safe Storage”, choose **Always Allow**. If you denied it, quit and reopen OpenArc to be asked again. Password CSV import and export are disabled.

**Arc and ArcMod.** Choose **Saved passwords** during [direct browser import](#import-from-another-browser). You can deselect everything else. Review the profile matches and approve access to the source browser’s Safe Storage key if prompted. Each eligible HTTPS login goes to the matching OpenArc profile. An existing login for the same site and username stays unchanged. The summary shows how many logins were imported or skipped.

**Apple Passwords.** On macOS 15 or later, choose **Add**, enter the HTTPS site and click **Continue**. Authenticate and choose **Open Apple Passwords** in the secure sheet. Find the account, return to OpenArc, enter the username and password and click **Save**. This creates a separate login in the current profile. Changes in Apple Passwords do not sync to OpenArc. Bulk transfer and passkey migration are unavailable.

### Saving a PDF to Google Drive

In a regular tab, open a PDF directly. When Google Drive for desktop is installed on macOS, the Drive button opens a Save dialog for a connected Drive folder. The desktop app handles synchronization. The viewer keeps the original download available and includes current edits in the Drive copy. Incognito and embedded viewers omit this control.

For a build with direct uploads, enable the Drive API for your own project and set `OPENARC_DRIVE_CLIENT_ID` to its public [Desktop OAuth client ID](https://developers.google.com/identity/protocols/oauth2/native-app) before building. This replaces the local Drive folder route. Each upload needs confirmation and a Google account choice in the default browser. OpenArc requests only `drive.file`, receives the response on a temporary loopback port and keeps no account token between saves. Keep credentials out of the repository. Verify the chosen client and consent screen on a dedicated account before distribution.

### Browsing history and downloads

Spaces assigned to the same profile share browsing history. The Command Bar and History page search the current profile, including pages you opened in Little OpenArc and Peek. **When upgrading, older visits remain searchable in Default only.** Earlier versions recorded no profile for those visits. Other profiles start with empty history.

Incognito windows opened from the same profile share website cookies, site storage and permission choices. Closing the last one ends the private session, even if the last window is blank. A different profile starts a separate private session.

OpenArc allows third-party cookies in regular windows by default. Embedded services such as sign-in widgets can use that existing access silently. To review cookie settings, open **Privacy and security → Third-party cookies**. To review a specific embedded service and the site where you allowed it, open **Site settings → Embedded content**. A browser permission is separate from a website’s own cookie notice.

By default, Incognito blocks unpartitioned third-party cookies in requests, embedded scripts and the Cookie Store API. Sites can still use their own cookies and [partitioned cookies](https://developer.mozilla.org/en-US/docs/Web/Privacy/Guides/Privacy_sandbox/Partitioned_cookies) kept separate for each site you visit. A new permission request needs a previous interaction with the embedded site as a top-level page and a click or keypress inside the embed. Allowing a request gives that document access to its own cookies on this site. A temporary site exception expires when you close the profile’s last Incognito window.

For browser-wide blocking, choose **Block third-party cookies** in Settings and relaunch. The separate network filtering option in regular windows strips third-party cookie headers, including partitioned cookies. It leaves script access unchanged. See [cookie controls and limits](../PERMISSION_COVERAGE.md#embedded-sign-in-and-storage).

Use **Site settings → On-device site data** to manage what a profile keeps when you quit. The default keeps site data. Exceptions apply to the listed domain and its subdomains. Cleanup runs on a normal quit and cannot be guaranteed after a crash.

Watch a download at the bottom of the sidebar. Click the transfer for controls, hover over Library for recent downloads or press ⇧⌘J to open Downloads. Concurrent downloads with the same name get separate filenames. If OpenArc blocks a site’s later downloads while you’re elsewhere, it tells you when you return. Allow them in Site Controls. Incognito download records disappear when their window closes. Files saved to disk remain there.

### Picture in picture

Turn on **Enable Picture in Picture when you leave a video tab** in Settings → Advanced to pop out a playing, audible video or an eligible call when switching tabs, losing window focus or changing macOS desktops. A muted video can still be opened manually. In a video popup, Minimize keeps playback going and Close pauses it. In a call popup, Close dismisses the panel and leaves the call running.

Sites can provide their own compact controls through Document Picture-in-Picture. If a joined Google Meet call provides no usable window, OpenArc temporarily displays the live meeting tab in the panel. Returning to that tab restores the full layout. See the [compatibility notes](../.agents/skills/openarc-browser-dev/arc-parity.md#picture-in-picture).

## Local domain warnings

Open **Browser Settings → Privacy and security → Security** to manage [phishing and malware warnings](safe-browsing.md). OpenArc downloads a local domain list and checks for updates every eight hours by default. Turning off automatic updates keeps your local copy. Removing the list also stops updates. Optional Google Safe Browsing requires a configured provider key and your permission.

## Known limitations

- OpenArc uses Electron with its own browser features. Some site checks, extension APIs and media layouts can behave differently from Chrome. Browser sync is unavailable. [Local warnings](#local-domain-warnings) check domains and cannot scan downloaded file contents. [Web Push](web-push.md#web-push) works with every window closed, as long as OpenArc hasn’t been quit. Trusted native PushEvent semantics are unavailable.
- Federated Credential Management (FedCM) and the browser Payment Request dialog are unavailable. Sites that check for these interfaces can offer an alternative sign-in or checkout. See [browser compatibility](../BROWSER_JOURNEYS.md#compatibility-sample).
- External HTTP(S) links and commands from other apps follow separate paths. An app that checks a list of supported browsers may reject OpenArc before it sends a link.
- OpenArc delivers supported `chrome.webRequest` events to Manifest V3 workers. Ordinary MV3 extensions cannot use blanket blocking listeners. Content blockers such as uBlock Origin Lite use `declarativeNetRequest`.
- `chrome.storage.sync` is local-only, because there is no cloud sync.
- USB security keys can’t be used while **OpenArc Touch ID Passkeys** is on.
- On click starts a managed extension on the current page. Matching scripts run again on reload and navigation within the same origin in that tab. Leaving the origin ends access. Temporary isolated scripts on HTTP(S) pages can read the published manifest and send one-off messages to their own extension with `runtime.sendMessage`. They can receive `tabs.sendMessage` through `runtime.onMessage` and reply by callback or promise. Long-lived ports, document ID targeting and native extension storage in that temporary world remain unsupported. Specific HTTP(S) entries match scheme and host across ports within the requested hosts. Changes to script access do not revoke unrelated permissions or block public resources available via CORS. For unpacked extensions, OpenArc leaves the original manifest intact and supports revoking optional grants.
- Electron retains a native browser context for each fresh Incognito website session until app exit. Closing the last private window releases OpenArc’s page references and clears the session. OpenArc never reuses a website partition for a later session.
- Extensions are not available in incognito windows, which Electron doesn't support for in-memory sessions.
