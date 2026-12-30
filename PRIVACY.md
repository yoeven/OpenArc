# Privacy

OpenArc has no account, sync, analytics or crash reporting. Your tabs, history, settings and site data stay on your Mac in `~/Library/Application Support/OpenArc`. Cookies, saved passwords, card numbers and passkeys are encrypted with a key in your macOS Keychain. Tabs, history and saved addresses are not encrypted.

Websites and extensions have their own policies. OpenArc itself also contacts these services. Each one can see your IP address.

| Service | When | What it receives | How to stop it |
| --- | --- | --- | --- |
| Google, DuckDuckGo or Bing, whichever is your search engine | While you type in the Command Bar. Google is the default. Other search engines get nothing while you type | The text typed so far. OpenArc leaves out text it recognizes as a web address, file path or email address | Turn off **Browser Settings → Search engine → Show search suggestions** |
| GitHub | At startup and about every eight hours | A request for the [phishing and malware list](docs/safe-browsing.md) | Turn off **Update the list automatically** in **Browser Settings → Privacy and security → Security** |
| GitHub | Once a day and when you choose **Check for Updates…** | A request for the list of OpenArc releases, then the new version’s files. No cookies or account details | Turn off **Settings → General → Automatically update my OpenArc** and don’t use the command |
| Google | At startup and regularly while OpenArc is open | A request for the Widevine component, which plays protected video, with its version and basic system details | There is no setting for this |
| Google | When a profile first opens | A request for the uBlock Origin Lite extension, which every profile starts with | There is no setting for this. You can remove the extension afterwards |
| Google | When you install an extension, then at startup and every few hours | The IDs of your Chrome Web Store extensions, the Chromium version, your Mac’s chip type and a random ID that changes when you restart OpenArc | Remove the extensions |
| Google | When you allow notifications and a site subscribes to push messages, then while OpenArc is open | An ID for the profile, the site’s address and the encrypted messages the site sends | Block notifications for the site |
| Google Translate | When a page is translated, including in Incognito | The text of the page. OpenArc works out the language on your Mac before it offers a translation | Turn off **Browser Settings → Languages → Use Google Translate** |
| Google Lens | When you choose **Search Image with Google** | The address of the image | Don’t use the command |

Requests to GitHub, for search suggestions and for extension downloads carry no cookies.

Site addresses are looked up by your Mac’s DNS provider unless you choose another one in **Browser Settings → Privacy and security → Security**. Google Safe Browsing is off. It works only if you start OpenArc with your own key and turn it on.

## Incognito

Incognito windows don’t request search suggestions, show notifications or run extensions. OpenArc clears their site data when you close the last Incognito window of a profile. Files you download stay on your Mac.

## Delete your data

Quit OpenArc and delete the app, `~/Library/Application Support/OpenArc` and `~/Library/Preferences/com.openarc.browser.plist`. Then delete **OpenArc Safe Storage** in Keychain Access. Files you downloaded stay where you saved them.
