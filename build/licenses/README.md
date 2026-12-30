# OpenArc distribution notices

[LICENSE](../../LICENSE) is the MIT License and covers OpenArc’s own code. [GPL-3.0.txt](GPL-3.0.txt) is the [GNU GPL version 3 text](https://www.gnu.org/licenses/gpl-3.0.txt). It covers electron-chrome-extensions, OpenArc’s patch to it and every built app that contains them. Keep the corresponding source, patches and build instructions with each distributed version.

[The packaging hook](../notices.cjs) collects the packages in Vite’s output chunks, the copied extension preloads, Tailwind CSS and dependencies in the packaged app archive. It copies the Electron license and Chromium credits from the pinned runtime and includes the castLabs package license. The macOS helper is built from [project source](../../native/windows.m). The Widevine CDM is downloaded separately.

Some upstream data and npm archives need additional material.

| File | Origin |
| --- | --- |
| [Chromium.txt](Chromium.txt) | [Chromium’s license](https://github.com/chromium/chromium/blob/541081312b25610e1d164d86903233b3b4d15dc7/LICENSE) covers the [translation driver](../../src/main/vendor/chromium-translate.js) (Copyright 2014 The Chromium Authors) and the [autofill patterns](https://raw.githubusercontent.com/chromium/chromium/541081312b25610e1d164d86903233b3b4d15dc7/components/autofill/core/browser/form_parsing/resources/legacy_regex_patterns.json) (Copyright 2025 The Chromium Authors). |
| [chrome-types.txt](chrome-types.txt) | [chrome-types 0.1.468](https://registry.npmjs.org/chrome-types/-/chrome-types-0.1.468.tgz) supplies the extension permission and signature metadata. The notice preserves the copyright from `package/index.d.ts`, identifies OpenArc’s conversion and includes the archive’s Apache 2.0 license. |
| PublicSuffix.txt | [Public Suffix List license](https://github.com/publicsuffix/list/blob/master/LICENSE) for the [source list](https://publicsuffix.org/list/) used by tldts. |
| Unicode.txt | [Unicode data license](https://www.unicode.org/license.txt) for the emoji data. |
| electron-chrome-web-store.txt | The [upstream project license](https://github.com/samuelmaddock/electron-browser-shell/blob/master/LICENSE) supplies the MIT text missing from the 0.13.0 archive. OpenArc uses the separate GPL option for electron-chrome-extensions. |
| http_ece.txt | The [upstream license](https://github.com/martinthomson/encrypted-content-encoding/blob/main/LICENSE) supplies the MIT notice missing from the 1.2.3 archive. |
| lazy-val.txt | Version 1.0.5 publishes [an author and MIT identifier](https://github.com/develar/lazy-val/blob/master/package.json) without a license file. This notice uses the [standard MIT terms](https://opensource.org/license/mit) with that author and no inferred year. |

When updating a dependency, review the new package before extending a version-specific fallback. Run `node .agents/skills/openarc-browser-dev/scripts/release-notices.cjs` for an offline check and `node build/notices.cjs path/to/OpenArc.app` for each staged app. The latter compares the five files under `Contents/Resources/licenses` with the bundled manifests, installed runtime and checked-in texts. It never modifies the signed app.

## Regenerating browser data

Normal builds use checked-in data. The pins below reproduce it byte for byte. The original generators did not record which revisions they downloaded.

From a clean checkout with the locked dependencies installed, run the following commands at the repository root.

```sh
fixtures=.agents/skills/openarc-browser-dev/scripts/ext-conformance
node "$fixtures/gen.mjs"
node "$fixtures/gen-api.mjs"
node scripts/gen-autofill-patterns.mjs
git diff --exit-code -- "$fixtures/ext/ref.json" "$fixtures/ext/manifest.json" src/shared/chromeApi.json src/preload/autofillPatterns.ts
```

- [gen.mjs](../../.agents/skills/openarc-browser-dev/scripts/ext-conformance/gen.mjs) builds the reference and manifest for the extension fixture. [gen-api.mjs](../../.agents/skills/openarc-browser-dev/scripts/ext-conformance/gen-api.mjs) independently combines the same declarations with the [recorded Chrome 152 surface](../../.agents/skills/openarc-browser-dev/scripts/ext-conformance/chrome-152-surface.json). Both verify the [npm archive’s SHA-512 integrity](https://registry.npmjs.org/chrome-types/0.1.468) before reading it with `tar`. For offline use, pass the same downloaded `.tgz` path to each script.
- [gen-autofill-patterns.mjs](../../scripts/gen-autofill-patterns.mjs) checks the SHA-256 of Chromium’s `legacy_regex_patterns.json` at revision `541081312b25610e1d164d86903233b3b4d15dc7` before selecting and merging rules. A local copy of that file also works as its first argument.

When changing a pin, review the upstream license and file headers, update the digest and notice, then inspect the regenerated diff. Preserve the measured Chrome 152 surface unless you deliberately repeat the [extension conformance measurements](../../.agents/skills/openarc-browser-dev/testing.md#targets-and-tricks).
