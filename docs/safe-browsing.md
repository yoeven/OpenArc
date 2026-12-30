# Phishing and malware warnings

Open **Browser Settings → Privacy and security → Security** in a regular window. A warning means a site may be dangerous. It is possible to miss dangerous sites or flag safe ones.

## Local checks

On startup, OpenArc downloads [HaGeZi’s mini threat list](https://github.com/hagezi/dns-blocklists#tifmini) from GitHub if a recent copy is unavailable. Automatic updates run about every eight hours while OpenArc is open. These requests use the Default profile’s proxy settings. GitHub receives a request for the list without your browsing history or cookies.

OpenArc checks top-level HTTP and HTTPS navigations, redirects and the source of a download when you ask OpenArc to open it. All profiles, including Incognito, share the local domain list. This does not scan file contents or the individual resources on a page. The first download happens in the background. Until a list is available, local checks have no data. A failed refresh preserves the previous list and automatically retries after 30 minutes. Old data can miss recent threats.

Turn off **Update the list automatically** to keep the last copy and refresh it manually. **Remove** deletes the local list and stops automatic updates. You can still download a copy manually.

## Optional Google Safe Browsing

Google Safe Browsing can miss harmful sites and incorrectly identify safe sites as dangerous. Google does not guarantee accuracy or completeness. [Advisory provided by Google](https://developers.google.com/safe-browsing/v4/advisory).

This integration requires a separate API key and explicit consent. It is for noncommercial use unless covered by a separate agreement with Google. Review [Google’s terms](https://developers.google.com/safe-browsing/terms) and [appropriate usage](https://developers.google.com/safe-browsing/reference/Appropriate.Usage) before enabling it. No key ships with OpenArc.

1. Enable the Safe Browsing API for an eligible Google Cloud project. Restrict your key to that API.
2. Supply the key through the launch environment variable `OPENARC_SAFE_BROWSING_API_KEY` at runtime. Keep it out of the app bundle, repository, command line arguments and logs.
3. In Security, read the privacy notice and enable **Use Google Safe Browsing**. This applies to all regular profiles on this installation. Turn it off to cancel lookups and discard cached results. Without the key at startup this option is unavailable.

For eligible addresses, OpenArc sends [four-byte SHA-256 prefixes](https://developers.google.com/safe-browsing/reference/rest/v5/hashes/search) to Google and compares full hashes locally. Prefixes can reveal likely sites. Google can also see the connection address. OpenArc omits credentials and referrers, keeps lookup data in memory per profile, and uses a separate network session with the profile’s proxy configuration. It never checks Incognito browsing against Google. It skips addresses containing credentials, IP literals, internal hostnames without a public suffix and unusually long or deeply encoded URLs. A failed lookup allows navigation to continue under the remaining local checks. Opening a flagged download requires separate confirmation.

## Verification

Run `pnpm test threat-policy threat-journey security-policy download-recovery`. The fixtures use generated lists, synthetic hash responses and isolated test profiles. They do not use live credentials or visit reported threats. Automated tests cannot verify a deployment’s quota, API enrollment or actual Google responses.
