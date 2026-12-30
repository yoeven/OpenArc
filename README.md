<h1 align="center"><img src="docs/banner.png" alt="OpenArc. The Open Arc browser." width="1024"></h1>

OpenArc is a browser for macOS that works the way [Arc](https://arc.net) did: tabs in a sidebar, a Space for each part
of your life, and a Command Bar for everything else. It's written from scratch on Chromium with Electron, so it doesn't contain or need
Arc's app. All of the source is here.

- **Bring your browser with you.** Import Spaces, tabs, themes, logins and saved passwords from Arc or ArcMod, or your
  bookmarks, open tabs, history and logins from Chrome, Brave and Edge.
- **The latest Chromium from castLabs.** OpenArc follows the newest stable
  [castLabs Electron](https://github.com/castlabs/electron-releases), the build of Electron that supports protected video
  such as Netflix. Arc shut down in December 2026, so its own engine no longer gets fixes.
- **No account.** Nothing asks you to sign in. Your tabs, history and settings stay on your Mac.
- **Apple Silicon and Intel.** It needs macOS 13 or later and has been tested on macOS 15, 26 and 27.
- **Open source.** Read it, change it and [build it yourself](#build-from-source).

OpenArc installs *next to* your other browsers and never changes their data. It's an independent project, not affiliated
with The Browser Company.

## Install

Paste this in Terminal:

```sh
curl -fsSL https://raw.githubusercontent.com/yoeven/OpenArc/main/scripts/install.sh | bash
```

It downloads the newest release for your Mac, checks its SHA-256, puts OpenArc in **Applications** and opens it. Apple
hasn't notarized OpenArc, but files that Terminal downloads don't get the macOS warnings. You can
[read the script](scripts/install.sh) first.

When macOS asks to let OpenArc use **"OpenArc Safe Storage"**, choose **Always Allow**. That's the Keychain item that
encrypts your cookies and passwords.

<details>
<summary>Prefer to download the DMG?</summary>

1. Get the DMG for your Mac from the newest entry on the [releases page](../../releases): **Apple-Silicon** for an M-series
   chip, **Intel** for an Intel processor. [Check its SHA-256](BETA.md#choose-and-check-your-download), then open it.
   If macOS blocks it, dismiss the warning with **Done**, go to **System Settings → Privacy & Security**,
   scroll to **Security** and choose **Open Anyway**. Confirm, and enter your Mac password.
2. Drag **OpenArc** into **Applications** and open it. If macOS blocks the app too, repeat the same steps for it.

The [installation guide](BETA.md) has more detail.

</details>

## Move over from another browser

Choose a browser during setup, or later in **Settings → General → Import from another browser**. OpenArc shows what it
found and lets you pick before it copies logins, website data or passwords.

| From | Comes over |
| --- | --- |
| Arc, ArcMod | Spaces with their themes, favorites, folders, pinned and Today tabs, archived tabs, history, settings, changed shortcuts, logins, website data, saved passwords, and extensions from the Chrome Web Store |
| Chrome, Brave, Edge | Bookmarks as pinned tabs, open tabs, history, logins, website data and saved passwords |
| Safari | Bookmarks as pinned tabs, and history |

A few things to know:

- **Some things stay behind:** passkeys, payment cards, extension settings and anything in a private window. Firefox isn't
  supported.
- **The other browser isn't changed.** Its files are only copied. Close it first if you're bringing logins or website data.
- **macOS asks for permission.** You approve access to the other browser's Keychain item once. On macOS 27, Chrome, Brave
  and Edge also need you to click **Allow Access** on their data folder.
- **You can import again.** Spaces and tabs only gain what's missing. Logins and website data are off by default the second
  time, because they would replace newer ones.

The [import guide](docs/guide.md#import-from-another-browser) has the details, including how to retry a site that was skipped.

## Find your way around

| To do this | Use |
| --- | --- |
| Search tabs, history and the web | **⌘T** |
| Run a command | **⌘T**, then **Tab** |
| Edit the current address | **⌘L** |
| Hide or show the sidebar | **⌘S**. Point at the window's edge to peek at it. |
| Switch Spaces | **Control + 1–9**, or swipe with two fingers on the sidebar |
| See pages side by side | Drag a tab to the edge of a page. Split View holds up to four. |
| Look at a link without leaving | **Shift-click** it to open Peek |

- **Spaces and profiles.** Each Space has its own theme and tabs. Give it a profile to keep its logins, history and
  extensions separate, for example for work.
- **Little OpenArc.** Links from other apps can open in a small window of their own.
- **Air Traffic Control.** Send links to the right Space by address, or by the app they came from.
- **Extensions.** Install them from the Chrome Web Store and choose which sites each one can use. Every profile starts with
  uBlock Origin Lite.
- **The rest.** Passwords and passkeys behind Touch ID, Picture in Picture, a PDF editor, and automatic archiving of
  tabs you've stopped using.

The [user guide](docs/guide.md) covers all of it.

## Stay up to date

OpenArc looks for a new version once a day, downloads it and checks that it's really from this project. When it's
ready, **New OpenArc Version Available** appears at the bottom of the sidebar. Click it to restart, or it installs the next
time you quit. To look right away, choose **OpenArc → Check for
Updates…**. You can turn automatic updates off in **Settings → General**.

Enter your Mac password and choose **Always Allow** when macOS asks about "OpenArc Safe Storage" after an update, or you'll
be signed out of your sites. Your data stays in `~/Library/Application Support/OpenArc`.

Versions before 1.0.0 can't update themselves. Quit OpenArc and run the Terminal command from [Install](#install) once.

> **Why updates matter.** Every Chromium release fixes security problems. You only get those fixes when you install a new
> version of OpenArc.

What changed in each version is in the [release notes](CHANGELOG.md).

## What's different from Arc

- **Its own app.** OpenArc isn't a modified copy of Arc. It's a new app that aims to look and behave the same, built with
  [Electron](https://www.electronjs.org).
- **It runs on Intel Macs too.**
- **Separate data.** Everything is in `~/Library/Application Support/OpenArc`.

### What you give up

- **Arc features that aren't here:** sync, Arc Max and other AI features, Boosts, Easels, Notes, Capture and Live Folders.
- **Passkeys in iCloud Keychain or on your phone.** OpenArc has its own Touch ID passkeys, so register a new one with the
  site.
- **Some protected video.** Netflix and Prime Video have been tested and work. This build isn't signed for Widevine in
  production, so other streaming services may not play.
- **A few extension features** that only Chrome has.

See the [known limitations](docs/guide.md#known-limitations) for the full list.

## Settings

| Pane | What's in it |
| --- | --- |
| **General** | The default browser, tab previews, the quit warning, and importing |
| **Profiles** | Each profile's search engine, passwords, notifications, downloads and how soon its tabs are archived |
| **Links** | Peek, Little OpenArc and Air Traffic Control |
| **Shortcuts** | Keyboard shortcuts, and changing them |
| **Advanced** | Restoring windows, Picture in Picture, the full address in the toolbar, and other finer controls |

Privacy, site permissions, languages and the rest are in **Browser Settings**.

## Privacy

OpenArc has no analytics, crash reporting or sync. It does contact a few services, such as your search engine for
suggestions, GitHub for its list of dangerous sites, and Google for extensions and web push. [PRIVACY.md](PRIVACY.md) lists
each one, what it receives and how to stop it.

## Automation

OpenArc works with AppleScript: it can open, move and arrange tabs, windows and Split Views. This prints the page you're on:

```sh
osascript -e 'tell application id "com.openarc.browser" to get URL of active tab of window 1'
```

The source also has a command line tool, which doubles as an MCP server for coding agents. It isn't in the download, and
it needs [Node.js](https://nodejs.org).

```sh
node scripts/openarc.mjs list                       # windows, Spaces and tabs, with their IDs
node scripts/openarc.mjs open https://example.com
node scripts/openarc.mjs mcp                        # for a coding agent
```

> [!WARNING]
> Whatever you allow to control OpenArc can see the titles and addresses of your tabs, and open pages with your logins. It
> can't read passwords, cookies or Incognito windows.

[More about automation](docs/development.md#applescript-and-browser-automation)

## Build from source

You need a Mac, Node.js 22.21 or later in the 22.x series, and pnpm 12.15.0. In the project folder:

```sh
pnpm install --frozen-lockfile
node build/check-engine.cjs   # expect 45.5.0+wvcus
pnpm typecheck
pnpm dist:dir
```

The app is in `release/mac-arm64/OpenArc.app`, or `release/mac/OpenArc.app` on an Intel Mac. It uses the same data folder
as an installed OpenArc, so quit that one first. To make DMGs, see the [distribution guide](docs/distribution.md).

## How it works

OpenArc runs on [castLabs' build of Electron](https://github.com/castlabs/electron-releases), which adds Widevine for
protected video. Each window stacks a few layers:

1. **The shell** draws the sidebar and the frame around the page, on macOS's own window glass.
2. **Your pages** sit on top, one Chromium view for each open tab.
3. **An overlay** appears only for the Command Bar, Peek, menus and the hidden sidebar.

Electron doesn't include Chrome's settings, password manager, permission prompts or extension store, so OpenArc has its
own. The [development guide](docs/development.md#architecture) goes further.

## Development

```sh
pnpm dev         # reloads the interface as you edit
pnpm typecheck
pnpm build
pnpm test        # quick checks. Add fixture names to run more.
```

`pnpm dev` can open your normal profile. The tests use temporary ones. The [development guide](docs/development.md) explains
how to work without touching your own data.

| Folder | What's in it |
| --- | --- |
| `src/main/` | Windows, tabs, profiles, extensions, imports and everything else outside the page |
| `src/renderer/` | The sidebar, Command Bar, Settings and other interface |
| `src/preload/`, `src/shared/` | The bridge between the two, and the types they share |
| `native/` | A small helper for macOS window behavior |
| `patches/` | Changes to the libraries OpenArc uses |
| `build/`, `scripts/` | Packaging, signing, icons and the command line tool |
| `docs/` | Guides |

Coding agents working on this repo should read [AGENTS.md](AGENTS.md) first.

Found a problem? [Open an issue](../../issues). For a security problem, read [SECURITY.md](SECURITY.md) first.

## License

OpenArc is open source under the [MIT License](LICENSE).

One bundled library, [electron-chrome-extensions](https://github.com/samuelmaddock/electron-browser-shell), and our patch to it are [GPL-3.0](build/licenses/GPL-3.0.txt). If you share a built app that includes it, follow the GPL for that app and offer its source.

Arc is a trademark of its owner.
