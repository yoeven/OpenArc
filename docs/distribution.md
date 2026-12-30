# Distributing OpenArc

Check the [distribution review](../PRODUCTION_REVIEW.md) for the most recent verified build. [Release notes](../CHANGELOG.md) distinguish source changes from available downloads.

## Preparing a source distribution

You can publish the source before enrolling with Apple. With the locked dependencies installed, run `pnpm check:privacy`, then `node build/source.cjs`. The exporter writes the versioned source archive under `release/` and refuses to overwrite a different archive. Move any earlier export aside before rerunning. For a [DMG release](#share-a-dmg), use the archive that comes with those DMGs.

Inspect the archive and unpack it into an empty directory. It excludes Git history, recordings, profiles, release packages and local ownership metadata. Before making an existing repository public, review all branches, tags, earlier file versions and Git author and committer addresses. [GitHub email privacy](https://docs.github.com/en/account-and-profile/how-tos/email-preferences/setting-your-commit-email-address) does not rewrite existing commits. To omit old history entirely, start a separate repository from the inspected source export.

The privacy scan checks sensitive filenames, common secret patterns, local paths and this Mac’s user name, host name and Git identity. To check other names instead, set `OPENARC_PRIVACY_TERMS` to a comma-separated list. Do this when your own name is an ordinary word that the project uses. The scan ignores names shorter than five letters and cannot certify arbitrary content as anonymous. Look for team IDs, document links and phone numbers yourself. Keep signing keys and service credentials outside the checkout. A signed app identifies its distributor.

## License and notices

OpenArc’s own code is [MIT](../LICENSE). It bundles [electron-chrome-extensions](https://github.com/samuelmaddock/electron-browser-shell) under its [GPL-3.0](../build/licenses/GPL-3.0.txt) option, and `patches/electron-chrome-extensions@4.9.0.patch` stays GPL-3.0 too. The built app contains that library, so distribute each app and DMG under GPL-3.0 with its source. An app under MIT alone needs the library’s patron license or a replacement for it.

Keep the matching source, patches and bundled third-party notices with each release. Run `node build/notices.cjs /path/to/OpenArc.app` against the packaged app.

## Signing, notarization and updates

`pnpm dist:dir` and `pnpm dist` create local builds without an update feed. Signing follows electron-builder’s identity selection. For an unsigned local build, unset `CSC_NAME` and `CSC_LINK` and set `CSC_IDENTITY_AUTO_DISCOVERY=false`. Notarized distribution and the iCloud Passwords helper require a **Developer ID Application** certificate.

### Automatic updates

Feed-enabled builds default to automatic updates. OpenArc checks once a day, retries hourly after a failure and checks right away when the user re-enables **Settings → General → Automatically update my OpenArc**. Turning the setting off stops background checks and pending transfers. An update already handed to macOS can still install. **Check for Updates…** remains available for manual checks.

The updater expects a stable GitHub release tagged `vX.Y.Z` with a matching `latest-mac.yml`, both ZIPs and both DMGs. It checks the manifest before downloading, uses electron-updater’s SHA-512 verification and waits for Squirrel to accept the signed update before showing **Restart Now**. **Later** leaves the update staged for the next quit. Installing a first feed-enabled copy over an older manual build still requires a manual replacement.

To verify a real upgrade, use disposable Macs or VMs for both architectures. Install an earlier feed-enabled build from the same signing team. Verify the newer release appears, exercise both restart choices, check the resulting version, signature and profile continuity, then test recovery with a retained previous installer and profile backup. Isolated test profiles deliberately disable the real updater, which shares a cache and can replace the installed app.

### Share a DMG

#### Releases on GitHub

[The release workflow](../.github/workflows/release.yml) publishes a version without an Apple membership. To release:

1. Raise `version` in `package.json` and add a matching `## X.Y.Z` section at the top of `CHANGELOG.md`. The section becomes the release notes unless you write your own.
2. Push to `main`. Pushing never publishes.
3. On GitHub, choose **Releases → Draft a new release**, create the tag `vX.Y.Z` on `main` and click **Publish release**. Leave the description empty to use the `CHANGELOG.md` section. Don’t attach files: the workflow skips a release that already has some.

The workflow turns the release back into a draft within about a minute, so nobody gets a version without its downloads. It then runs [the download workflow](../.github/workflows/dmg.yml), which builds both disk images and tests them on Apple Silicon and Intel. Only if that passes does it sign `SHA256SUMS.txt` with the update key, add the files and publish the release again.

If a run fails, the release stays a draft. Re-run the failed jobs from **Actions** for a temporary problem. To change the code, delete the draft and its tag, push the fix and create the release again. The tag must match `package.json`, and its commit must contain the workflow.

Copies built with `OPENARC_RELEASE_REPOSITORY` update themselves from these releases, through [`selfUpdate.ts`](../src/main/selfUpdate.ts). They skip drafts and pre-releases, check the signature, checksum, version and code signature, and swap the app as it quits. A copy in a folder the account can’t change stays on manual updates.

**The update key** is an Ed25519 key pair. The public half is in [`updateKey.json`](../src/shared/updateKey.json). The private half is the `OPENARC_UPDATE_KEY` repository secret, and its owner needs a backup outside the checkout because GitHub never shows a secret again. Installed copies trust only the key they were built with. If it is lost, they can’t update themselves again. If it leaks, replace it at once and ask people to install the next version by hand.

macOS ties Keychain access to the exact ad-hoc build, so every update asks for **OpenArc Safe Storage** again. Only a Developer ID certificate avoids that.

#### Build the images yourself

Run `OPENARC_RELEASE_REPOSITORY=owner/repo pnpm dmg:beta` on a Mac after the [development setup](development.md#quick-start). Use the public GitHub repository that will hold the downloads. It fills in the help, issue and download links, and **Check for Updates…** compares the app with that repository’s releases. It also turns on [updates from those releases](#releases-on-github). Without the setting, the app has no links and no updates. Keep the setting for later `node build/privacy.cjs` checks of the same app. The [download workflow](../.github/workflows/dmg.yml) uses the repository it runs in.

This command signs locally without a certificate or Apple membership and never publishes. It checks both app bundles, their hardened runtime, security fuses, architectures and the contents of both disk images. The build skips Apple notarization, production VMP and the Squirrel update feed. It includes [Google Web Push](web-push.md#web-push) by default. Keep the normal release checks enabled for trusted distribution.

Use only the files in the printed `release/beta-*/downloads/` directory. Include both DMGs, the corresponding source, `BETA.md` and `SHA256SUMS.txt` together. Run `shasum -a 256 -c SHA256SUMS.txt` in that directory. Verify the uploaded files against the tested set.

The README’s install command runs [`scripts/install.sh`](../scripts/install.sh) from `main`. It needs a public repository and a published release with the DMG for each processor and `SHA256SUMS.txt` under their generated names. It includes pre-releases and picks the highest version. Both files name the repository, and the privacy check allows that address nowhere else. Change it in both if the repository moves.

Raise the patch version for every public upload. Use plain version numbers everywhere: tag `vX.Y.Z` on the commit that was built, title it `OpenArc X.Y.Z` and keep the generated file names. Tags up to 0.1.7 have a `-beta.N` suffix, which the app ignores. A build with a Squirrel feed reads the newest stable release and needs its `latest-mac.yml`. Ad-hoc releases don’t have one, so moving to Developer ID needs a release that carries both. **Check for Updates…** cannot read a private repository or a draft and says that it could not check.

Test the [first-launch instructions](../BETA.md) with a browser download on a clean Mac with Gatekeeper enabled. The DMG and app can each trigger a separate check. Verify a manual update with a disposable profile.

#### Notarized downloads

Anyone can build the [open source project](#preparing-a-source-distribution) without an Apple membership. For direct downloads that pass Gatekeeper, the distributor needs the regular [Apple Developer Program](https://developer.apple.com/programs/whats-included/). App Store submission is unnecessary. Apple’s public signature identifies the signer. Choose the appropriate individual or organization account before issuing a certificate.

#### One-time setup on the release Mac

1. Install Xcode and sign in as the [Account Holder](https://developer.apple.com/help/account/certificates/create-developer-id-certificates/). In Xcode Settings, select your Apple Account and team, open Manage Certificates and add **Developer ID Application**. You can also [create a certificate signing request](https://developer.apple.com/help/account/certificates/create-a-certificate-signing-request), submit it through the Apple Developer website and install the returned certificate on the same Mac. The [Developer ID Installer certificate](https://developer.apple.com/help/glossary/developer-id-certificate/) is for installer packages. Leave the private key in Keychain.
2. With two-factor authentication enabled on your Apple Account, find your [Team ID](https://developer.apple.com/help/glossary/team-id/) and generate an [app-specific password](https://support.apple.com/en-us/102654). Run the command below. Use the Apple Account prompts, leaving the API key path blank if asked. Enter the app-specific password at the secure prompt. [Apple’s notary tool](https://developer.apple.com/documentation/technotes/tn3147-migrating-to-the-latest-notarization-tool) stores the credentials in Keychain.

```sh
xcrun notarytool store-credentials OpenArc
```

The default profile name is `OpenArc`. To use an existing one, set `APPLE_KEYCHAIN_PROFILE`. If multiple teams are available, set `APPLE_TEAM_ID`. Unset unused Apple ID and API key environment variables because they take precedence over a Keychain profile. Never put credentials or Keychain exports in the project.

#### Each release

Update the version in `package.json`, install the locked dependencies and run the browser checks. Choose the update mode before running the commands from a clean checkout on the release Mac.

- **Automatic updates** are the default when `OPENARC_RELEASE_REPOSITORY` is set. Follow the [candidate configuration](#configure-a-release-candidate), including castLabs EVS authorization. Set `OPENARC_DMG_UPDATES=1` to require an update feed and fail if the repository is missing. This mode runs the full candidate checks and contacts Apple and castLabs.
- **Manual updates** apply without a repository or with `OPENARC_DMG_UPDATES=0`. With a repository, the app updates itself from [its releases](#releases-on-github) instead of a feed.

```sh
pnpm install --frozen-lockfile
cat node_modules/electron/dist/version  # must print 45.5.0+wvcus
pnpm dmg
```

`pnpm check:dmg` runs the local preflight separately. Only a real build tests the notarization login. `pnpm dmg` sends the signed apps and disk images to Apple for [notarization](https://developer.apple.com/documentation/security/notarizing-macos-software-before-distribution), staples the tickets and verifies Gatekeeper acceptance, bundle contents, both architectures and Electron security fuses. It never publishes to GitHub.

When the command succeeds, test the downloads on clean Macs. Use only the printed `downloads/` directory. The parent folder contains local build details. Verify the files together with `shasum -a 256 -c SHA256SUMS.txt`. A manual set includes both DMGs, the matching source archive and `SHA256SUMS.txt`. A feed-enabled set also includes two ZIPs, four blockmaps and `latest-mac.yml`. Keep all filenames unchanged. Keep the source available alongside the binaries. For production publishing use the [verified release command](#publish-to-github).

Include the [installation instructions](../README.md#install-on-a-mac) with the release. Keep build logs private because they can contain signing details and local paths.

Local notifications work without hosting. [Google Web Push](web-push.md#web-push) is included by default. By default the runtime can fetch Widevine and the manual build skips production VMP signing. With approved [castLabs access](#streaming-drm), use `VMP_REQUIRED=1 pnpm dmg` to require platform signing and verification independently of Web Push or the updater.

### Configure a release candidate

On a Mac with Xcode’s command line tools, install the locked dependencies with `pnpm install --frozen-lockfile`. Confirm `cat node_modules/electron/dist/version` prints `45.5.0+wvcus`. Keep credentials outside the checkout and supply the following settings through the release environment.

1. Make the distributor’s Developer ID Application identity available in the signing keychain. Set `OPENARC_SIGNING_TEAM_ID` or `APPLE_TEAM_ID` to its 10-character team ID. If both are set they must match. To select a specific certificate, set `CSC_NAME` to its fingerprint or its name without the `Developer ID Application:` prefix. This is required when discovery is disabled, even if `CSC_LINK` supplies a certificate.
2. Choose one notarization method from the table below. The builder tries them in order and stops at an incomplete configuration. Unset unused credentials.
3. Configure [castLabs EVS](#streaming-drm) for the production security fuses. Review the default [Google Web Push](web-push.md#web-push) configuration and distribution access.
4. Set `OPENARC_RELEASE_REPOSITORY` to the active public GitHub `owner/repo` that will host updates. Keep lowercase `arm64` out of the repository path and version. The pinned updater skips ZIPs containing that string anywhere in the asset path on Intel.

| Apple notarization method | Environment variables |
| --- | --- |
| Apple ID | `APPLE_ID`, `APPLE_APP_SPECIFIC_PASSWORD` and `APPLE_TEAM_ID` |
| App Store Connect API key | `APPLE_API_KEY` (key file path), `APPLE_API_KEY_ID` and `APPLE_API_ISSUER` |
| Keychain profile | `APPLE_KEYCHAIN_PROFILE` and optionally `APPLE_KEYCHAIN` |

Run `pnpm check:candidate` for an offline check of source inputs and configuration. It cannot validate credentials, service availability or repository visibility.

**`pnpm release:candidate` contacts Apple and castLabs.** It leaves the signed apps, ZIPs, disk images, blockmaps, combined update manifest and matching source archive in a fresh `release/candidate-*` directory. It needs no GitHub token and creates no draft or uploads on GitHub. The apps contain the configured update feed. Use [isolated profiles](../.agents/skills/openarc-browser-dev/testing.md#production-build) for testing.

The `pnpm release:candidate` and `pnpm release` commands verify each app’s architecture, security fuses, VMP signature and embedded feed. Each app and disk image must pass the configured team’s Developer ID signature check, stapling validation and Gatekeeper assessment. Both `pnpm dist` and the release script set `ZIPOPT=-X` to omit local user and group IDs before the builder computes ZIP blockmaps. Before and after stapling, the release script compares both ZIPs and read-only disk images with the verified apps. It checks file contents, permissions, links, volume artwork, updater metadata, blockmaps and archive hashes. Unexpected ZIP fields or unreviewed icon metadata stop the release.

### Publish to GitHub

Supply `GH_TOKEN` or `GITHUB_TOKEN` with permission to create and publish releases, then run `pnpm check:release` for the offline configuration check. **`pnpm release` publishes publicly.** It builds and verifies a fresh set of packages in `release/publish-*`. It does not reuse the candidate files. The publisher creates a new draft, verifies every uploaded digest and rechecks repository identity and visibility before publication. Review a failed draft manually.

## Streaming DRM

OpenArc uses [castLabs Electron](https://github.com/castlabs/electron-releases) for Widevine. The CDM downloads on first launch. Settings → About shows its version. First launch gives page navigation up to three seconds for the component. If an eligible protected player queries missing capabilities during installation, OpenArc can wait for the component and retry that query once. It leaves the page and license requests alone. A slow install or a player with its own timeout may still require a reload. A public sample can demonstrate decoding without establishing access to commercial services.

Test playback and platform verification separately. The [packaged checks](../.agents/skills/openarc-browser-dev/testing.md#protected-playback-and-release-verification) use the public Shaka sample and the official [castLabs VMP Lab](https://castlabs.github.io/wv-vmp-lab/) UAT service. The development package played the sample but failed platform verification. Commercial playback remains unverified.

Some services also require a production VMP signature. The official EVS tool provides signing and verification. The following commands create a development environment and start interactive account setup.

```sh
python3 -m venv ~/.castlabs-evs && ~/.castlabs-evs/bin/pip install --upgrade castlabs-evs
~/.castlabs-evs/bin/python -m castlabs_evs.account signup
```

[Packaging](../build/vmp-sign.cjs) sets security fuses before VMP signing. The [verification hook](../build/vmp-verify.cjs) checks the final framework and verifies VMP separately after Apple signing. OpenArc keeps extra file URL privileges disabled. The [documented free EVS fuse profile](https://github.com/castlabs/electron-releases/wiki/FAQ#can-i-use-electronfuses-with-the-free-version-of-ecs-and-evs) enables those privileges and differs from OpenArc’s configuration. Keep the file protections enabled. For production DRM use an approved signing profile or [castLabs certification](https://github.com/castlabs/electron-releases/wiki/EVS#3pl). Set `VMP_REQUIRED=1` to require success in a local package. Both `pnpm release:candidate` and `pnpm release` require successful VMP signing and verification. The [standalone DMGs](#share-a-dmg) support the same opt-in. Run `node build/vmp-verify.cjs --check` offline to check the EVS client (1.3.2 or newer). For the actual package, pass the path to OpenArc.app instead. Use `EVS_PYTHON` for a different environment and `EVS_MIN_DAYS` for a minimum validity period in whole days. The offline client check cannot confirm authorization.
