# Web Push

**OpenArc runs standalone.** It can receive Web Push directly from Google's production service under its own application ID. It can also use an Autopush operator. Neither path requires another browser.

In a regular profile, a page or service worker can show a notification with site and macOS permission. This works without a push service. To receive a remote message after the site’s last tab closes, OpenArc must be running and configured with a push service. Private sessions deny notifications. Revoking site access or clearing site data removes local subscriptions, including saved entries from a previous provider. If a site deletion reports a storage error, restore access to the Keychain and retry.

If you revoke notification access while Keychain is locked, OpenArc blocks delivery and records a pending reset in the profile. Unlock Keychain and restart OpenArc, or click Allow again to retry the reset before receiving new alerts. Explicitly granting access also retries an unreadable notification store when there was no pending reset. The marker is an empty file named with a hash of the profile and origin. The name can still be matched against a known site. Both the profile directory and its encrypted stores must be writable for cleanup to persist.

**Google Web Push is built in by default.** Every build (`pnpm dist:dir`, `pnpm dmg:beta`, `pnpm dmg`, `pnpm release`) includes the standalone Google FCM receiver automatically without needing a build flag, browser-wide key, website credentials, companion process or separate server. A runtime environment change cannot switch providers in an installed app.

To omit remote Web Push and ship a local-notifications-only build, set `OPENARC_PUSH_PROVIDER=none` (or `OPENARC_DMG_PUSH=0` for manual DMGs and betas).

For an [Autopush-compatible service](https://mozilla-services.github.io/autopush-rs/running.html), leave `OPENARC_PUSH_PROVIDER` unset and supply **both** public addresses below. An incomplete pair or a mixed configuration fails validation. The signed manual workflow (`pnpm dmg`) also needs `OPENARC_DMG_PUSH=1` to use Autopush instead of the built-in Google receiver. The ad-hoc beta supports Google (default) or `OPENARC_DMG_PUSH=0` / `OPENARC_PUSH_PROVIDER=none`. Anyone with a configured build can see its service addresses.

| Build variable | Expected value |
| --- | --- |
| `OPENARC_PUSH_URL` | A public `wss://` connection endpoint. Use the root path, or `/ws` if the operator routes it to Autoconnect. |
| `OPENARC_PUSH_ORIGIN` | The exact public `https://` origin of the push endpoints issued by the service. Omit paths, credentials and queries. |

Without a configured service, a valid subscription request from a site awaiting permission fails with `NotSupportedError` without prompting. A blocked site gets `NotAllowedError`. Sites can still request permission for local notifications. Never put a website’s VAPID private key or the operator’s signing material in a browser build. Review [delivery and recovery tests](../.agents/skills/openarc-browser-dev/testing.md#web-push-and-notification-recovery) before enabling a service for users.

The [operator kit](../deploy/push/README.md) includes deployment templates, storage requirements and staging checks. It does not provision infrastructure. Autopush handles browser delivery without Google’s FCM receiving transport. The supplied deployment uses Google Cloud Bigtable for storage.

## Firebase and Chromium

Google's [Firebase JavaScript SDK](https://firebase.google.com/docs/cloud-messaging/web/get-started) asks the browser for a Push API subscription. A website's server then sends encrypted messages to the [subscription endpoint](https://developer.chrome.com/blog/web-push-interop-wins). Creating a Firebase project for OpenArc does not supply the browser's receiving connection.

On desktop, Chromium [registers subscriptions](https://github.com/chromium/chromium/blob/156.0.8078.109/chrome/browser/push_messaging/push_messaging_service_impl.cc#L1057-L1066) through a [per-profile messaging driver](https://github.com/chromium/chromium/blob/156.0.8078.109/components/gcm_driver/gcm_profile_service.cc#L42-L76) and maintains a [connection to Google](https://github.com/chromium/chromium/blob/156.0.8078.109/components/gcm_driver/gcm_client_impl.cc#L443-L486). [Electron 45.5.0 returns a null push service](https://github.com/electron/electron/blob/v45.5.0/shell/browser/electron_browser_context.cc#L674-L677). OpenArc implements the site API and both receiver options in the app.

ArcMod's [public engine build](https://github.com/CryogenicPlanet/arc-engine/blob/489024b6af529023d4b4faa4835a79c10e120e97/arc/BUILD.gn#L36-L40) links Chromium's browser and profile services. The [ArcMod comparison](../.agents/skills/openarc-browser-dev/testing.md#arcmod-comparison-results) used Google's staging service. OpenArc's Google option uses the production `/wp/` route. A send URL alone cannot enroll a browser.

OpenArc's [receiver](../src/main/chromiumPushTransport.ts) checks in with Google for a regular profile on first subscription, registers a separate instance for each service worker and receives messages over TLS. It uses the profile's proxy and DNS settings, reconnects after interruptions and records subscriptions in encrypted profile storage. OpenArc identifies itself as `com.openarc.browser`. The [direct delivery tests](../BROWSER_JOURNEYS.md#web-push-on-public-sites) cover a public site's own sender, workers with no tabs open and endpoint retirement.

Google [describes its transport access restrictions](https://firebase.google.com/docs/cloud-messaging/fcm-architecture). Confirm that the [applicable terms](https://developers.google.com/terms) and your access cover your build and distribution. A successful test shows technical interoperability only. This implementation follows Chromium's browser protocol and may need changes when the service changes.
