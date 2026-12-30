const oaOpenPage = async () => (await chrome.tabs.create({ url: chrome.runtime.getURL('page.html'), active: true })).id
// For the copy of this extension that is loaded beside it: what a second extension is told when it asks for the WebAuthn proxy.
const oaAttach = () => chrome.webAuthenticationProxy.attach().then((v) => ({ ok: v ?? null }), (e) => ({ error: e.message }))
const oaDetach = () => chrome.webAuthenticationProxy.detach().then((v) => ({ ok: v ?? null }), (e) => ({ error: e.message }))
