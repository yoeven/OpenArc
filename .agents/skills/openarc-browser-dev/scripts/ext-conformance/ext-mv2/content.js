// The content script of the Manifest V2 extension: it uses chrome.extension the way scripts written before 2015 do.
var oaFirstLine = { extension: typeof chrome.extension, getURL: typeof (chrome.extension && chrome.extension.getURL) }
chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg || msg.to !== 'content') return
  const reply = (p) => { Promise.resolve(p).then((v) => sendResponse({ ok: true, v }), (e) => sendResponse({ ok: false, error: String((e && e.message) || e) })); return true }
  switch (msg.cmd) {
    case 'api': return reply({ first: oaFirstLine, keys: Object.keys(chrome.extension).sort(), namespaces: Object.keys(chrome).sort(), getURL: chrome.extension.getURL('war.txt'), incognito: chrome.extension.inIncognitoContext, tabs: typeof chrome.tabs, top: window === top })
    case 'extensionSendMessage': return reply(new Promise((resolve) => chrome.extension.sendMessage({ echo: msg.value }, resolve)))
    case 'extensionSendRequest': return reply(new Promise((resolve) => chrome.extension.sendRequest({ viaRequest: msg.value }, resolve)))
    case 'extensionConnect': return reply(new Promise((resolve) => { const port = chrome.extension.connect({ name: 'echo-port' }); port.onMessage.addListener((m) => { port.disconnect(); resolve(m) }); port.postMessage(msg.value) }))
    case 'runtimeSendMessage': return reply(new Promise((resolve) => chrome.runtime.sendMessage({ echo: msg.value }, resolve)))
    case 'war': return reply(fetch(chrome.extension.getURL(msg.path)).then((r) => r.text().then((t) => t.trim()), () => 'blocked'))
    case 'css': return reply([getComputedStyle(document.documentElement).getPropertyValue('--oa-mv2-css').trim(), getComputedStyle(document.documentElement).backgroundImage])
    case 'storage': return reply(new Promise((resolve) => chrome.storage.local.set({ fromContent: msg.value }, () => chrome.storage.local.get('fromContent', resolve))))
  }
})
// Heard through the old name too.
chrome.extension.onMessage.addListener((msg, _sender, sendResponse) => { if (msg && msg.to === 'content-old') sendResponse({ heard: msg.value }) })
if (chrome.extension.onRequest) chrome.extension.onRequest.addListener((msg, _sender, sendResponse) => { if (msg && msg.to === 'content-request') sendResponse({ requestHeard: msg.value }) })
chrome.runtime.onConnect.addListener((port) => port.onMessage.addListener((m) => port.postMessage({ fromContent: m, name: port.name })))
