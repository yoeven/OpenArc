# Install the OpenArc beta on macOS

This free, open-source preview is for testers. The app and disk images have **ad-hoc signatures**. Apple has not verified the developer or notarized these downloads, and the bundled Chromium can be several weeks behind Chrome’s security updates. Use a fully patched browser for banking and other sensitive accounts.

## Choose and check your download

1. Go to **Apple menu → About This Mac**. Choose the **Apple-Silicon.dmg** file for an Apple M-series chip or **Intel.dmg** for an Intel processor. OpenArc needs macOS 13 or later and has been tested on macOS 15, 26 and 27. The Intel version has been tested on macOS 15 and 26.
2. Get the image and `SHA256SUMS.txt` from the same trusted OpenArc release. In Terminal, type `shasum -a 256 ` including the space, drag the downloaded DMG into the window and press Return.
3. Compare all 64 characters with the line for that filename. Stop if they differ or if the download source is uncertain. A match checks the file against the release. It cannot establish who published it.

## Install and open

1. If OpenArc is already installed, quit it and copy `~/Library/Application Support/OpenArc` somewhere private. The new version uses the same profiles.
2. Open the verified DMG in Finder. macOS may block the disk image itself. See the steps below if the warning appears before the installer window opens.
3. Drag **OpenArc** into **Applications** and eject the disk image. Choose **Replace** only when you are updating.
4. Open **OpenArc** from Applications. macOS may check the app separately, even if you already approved the DMG.

### Moving from another browser

In a regular window, choose **Settings → General → Import from another browser**. Select **ArcMod** for ArcMod Spaces and tabs. Repeat imports merge matching Spaces within a profile. Review the profile matches and choose whether to copy cookies, saved passwords and website data. Close the source browser first. Retry any skipped sites before restarting OpenArc. Check the destination profile before importing files separately.

For **Site settings…**, get the latest exporter, select display preferences on each site and import the resulting JSON files. Open or reload each site before quitting to apply temporary settings to the first matching tab. The optional theme cookie carries only a light, dark or system choice. You’ll need to sign in again. Keep using your passkey provider or register a new passkey with the site. The [import guide](docs/guide.md#import-from-another-browser) in the source archive has the details.

### If macOS cannot verify the developer

**Stop if macOS reports damage or malware.** Only proceed with a verification warning if you trust the release and have checked the download.

1. Dismiss the warning with **Done**. Open **System Settings → Privacy & Security** and scroll to **Security**.
2. Match the blocked item to the file you just opened. The first warning may name the DMG and the second may name **OpenArc.app**. Choose **Open Anyway** only for that item, confirm its name again and enter your Mac login password. The button is available for about an hour after macOS blocks the file. If it’s missing, open the file again.
3. Continue from the step where macOS stopped you. If the other file gets its own warning, check that item separately. Keep Gatekeeper enabled. If the exception is unavailable, stop and consult [Apple’s first-open instructions](https://support.apple.com/en-us/102445). Managed Macs may restrict these choices.

## Updates and limitations

OpenArc never downloads or installs an update itself. Choose **OpenArc → Check for Updates…** regularly, or look at the releases page you downloaded it from, because new versions include browser security fixes. Verify the download, quit OpenArc and replace only the app in Applications. Removing the app leaves browser data in your macOS account.

macOS treats each version as a different app. After an update you may need to:

- Approve the DMG and the app in **Privacy & Security** again.
- Allow access to **OpenArc Safe Storage** in your Keychain. Enter your Mac login password and choose **Always Allow**. This key protects your saved passwords and the cookies that keep you signed in.
- Allow camera, microphone, screen recording, location or Full Disk Access again. If a switch is on but has no effect, turn it off and on again and reopen OpenArc. The screen recording and Full Disk Access lists also let you remove OpenArc and add it back.

If you deny the Keychain request, OpenArc stops before it loads your profiles. Choose **Quit OpenArc**, open it again and choose **Always Allow**. **Continue and Sign Out** signs you out of every site.

OpenArc receives Google Web Push itself, without a separate browser. Allow notifications for OpenArc in macOS and for the sites you choose. Keep OpenArc running to receive messages after closing a site's last tab. Incognito keeps notifications off.

The beta omits production Widevine signing. Protected playback may vary. The iCloud Passwords helper requires Developer ID signing. [PRIVACY.md](PRIVACY.md) in the source archive lists the services OpenArc contacts. To review or build the code, download the matching source archive and start with its README and license.
