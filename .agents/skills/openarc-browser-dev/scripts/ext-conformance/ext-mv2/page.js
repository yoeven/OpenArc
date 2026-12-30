// An extension page (tab, popup or options) of the Manifest V2 extension. The background page drives it with { to: 'page', cmd }.
window.__kind = location.search.slice(1)
const commands = {
  ping: () => 'pong',
  background: () => { const bg = chrome.extension.getBackgroundPage(); return { same: !!bg && bg.__isBackground === true, type: typeof bg, callsWork: bg ? bg.oaEcho('x') : null } },
  backgroundAsync: () => new Promise((resolve) => chrome.runtime.getBackgroundPage((bg) => resolve(!!bg && bg.__isBackground === true))),
  views: () => ({ all: chrome.extension.getViews().map((w) => w.__kind ?? 'background').sort(), tabs: chrome.extension.getViews({ type: 'tab' }).map((w) => w.__kind), popups: chrome.extension.getViews({ type: 'popup' }).length }),
  getCurrent: () => new Promise((resolve) => chrome.tabs.getCurrent((tab) => resolve(tab ? { id: tab.id, url: tab.url } : null))),
  evalWorks: () => { try { return eval('6 * 7') } catch (e) { return 'blocked: ' + e.message } }
}
chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (!msg || msg.to !== 'page') return
  const run = commands[msg.cmd]
  if (!run) return void sendResponse({ ok: false, error: 'unknown page command ' + msg.cmd })
  Promise.resolve().then(() => run(msg)).then((v) => sendResponse({ ok: true, v }), (e) => sendResponse({ ok: false, error: String((e && e.message) || e) }))
  return true
})
