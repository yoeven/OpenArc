# OpenArc

OpenArc is a macOS browser with a sidebar for your tabs, Spaces for different projects, and separate profiles for work and personal browsing. It runs on Chromium through castLabs Electron. You can use it without an account or an existing Arc installation.

> **Public beta** · macOS 13 or later, tested on macOS 15, 26 and 27 · Apple Silicon and Intel

## Install on a Mac

Get the DMG for your Mac’s chip from the newest entry on the [releases page](../../releases). Verify its checksum, then drag OpenArc into Applications. To update, quit OpenArc and replace the app. Your profiles stay in `~/Library/Application Support/OpenArc`.

Apple has not notarized these downloads, so macOS blocks the first open. The [installation guide](BETA.md) explains what to do. OpenArc can’t update itself. Choose **OpenArc → Check for Updates…** to look for a new version. Its Chromium version can trail Chrome’s security updates by several weeks.

After each update, macOS asks for “OpenArc Safe Storage” in Keychain. Choose **Always Allow** to keep your sign-ins.

## Get started

- Press **⌘T** to search tabs, history and commands. Press **⌘S** to hide or show the sidebar.
- Pin tabs you want to keep. Organize them in folders and switch Spaces with **Control + 1–9**.
- Drag a tab to the edge of a page to open Split View. Use Peek to preview a link or Little OpenArc for links from other apps.
- Use **Settings → Links → Air Traffic Control** to route links to a Space and profile.
- Install extensions from the Chrome Web Store and choose which sites each extension can access.

## Import from another browser

Open **Settings → General → Import from another browser**. Choose Arc or ArcMod to bring over Spaces, folders and tabs. You can also bring in bookmarks and history from Chrome, Brave, Edge and Safari. Firefox is not supported.

You can also select logins, saved HTTPS passwords and website data from Arc, ArcMod, Chrome, Brave and Edge. Arc and ArcMod imports also offer archived tabs and Chrome Web Store extensions. Review the profile matches, close the source browser and approve Keychain access if prompted. Retry skipped sites before restarting OpenArc. [Import guide](docs/guide.md#import-from-another-browser) · [Manage passwords](docs/guide.md#manage-passwords)

## Build from source

Use Node.js 22.21 or later in the 22.x series and pnpm 12.15.0. Run these commands in the project directory.

```sh
pnpm install --frozen-lockfile
node build/check-engine.cjs
pnpm typecheck
pnpm build
pnpm test
```

Use `pnpm dev` for interactive development. It can open your normal profile. The [development guide](docs/development.md) covers isolated testing and packaging.

## What to know

- Profiles keep history, cookies and extensions separate. There’s no cloud sync.
- [Web Push](docs/web-push.md) uses Google FCM by default. Keep OpenArc running to receive notifications.
- Some extensions and protected video services may behave differently from Chrome. [Phishing and malware warnings](docs/safe-browsing.md) come from a list on your Mac that updates automatically.

[Report a problem](../../issues) · [Security](SECURITY.md) · [Privacy](PRIVACY.md)

[User guide](docs/guide.md) · [Known limitations](docs/guide.md#known-limitations) · [Release notes](CHANGELOG.md) · [Distribution guide](docs/distribution.md)

OpenArc is an independent project unaffiliated with The Browser Company. Arc is a trademark of its owner. OpenArc is licensed under [GPL-3.0-only](LICENSE).
