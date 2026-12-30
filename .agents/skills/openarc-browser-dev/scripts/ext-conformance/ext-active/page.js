const attempt = async (make) => { try { return { ok: await make() } } catch (e) { return { error: e.message } } }
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const SETS = { storage: { permissions: ['storage'] }, host: { origins: ['http://localhost/*'] } }
window.last = null
// What a real options page does: the click is the user gesture chrome.permissions.request needs.
for (const [name, set] of Object.entries(SETS)) {
  document.getElementById(`grant-${name}`).addEventListener('click', async () => (window.last = await attempt(() => chrome.permissions.request(set))))
  document.getElementById(`remove-${name}`).addEventListener('click', async () => (window.last = await attempt(() => chrome.permissions.remove(set))))
}
let clicks = 0
chrome.action.onClicked.addListener(() => clicks++)
let updates = []
chrome.tabs.onUpdated.addListener((id, info, tab) => updates.push({ url: 'url' in info, tabUrl: typeof tab.url === 'string' }))
const ask = async (tabId, cmd) => {
  for (let i = 0; i < 30; i++) {
    try {
      const r = await chrome.tabs.sendMessage(tabId, { cmd })
      if (r) return r
    } catch (e) {}
    await sleep(100)
  }
  return 'the content script did not answer'
}
const href = () => location.href
const run = (injection) => attempt(async () => (await chrome.scripting.executeScript(injection)).map((r) => r.result).sort())
// A tab's status is told to every extension; its address is not.
const loaded = async (tabId) => {
  await sleep(400)
  for (let i = 0; i < 50 && (await chrome.tabs.get(tabId)).status !== 'complete'; i++) await sleep(100)
  await sleep(300)
}
window.oaOpen = async (url, active) => {
  const tab = await chrome.tabs.create({ url, active })
  await loaded(tab.id)
  return tab.id
}
window.oaGo = async (tabId, url) => {
  if (url) await chrome.tabs.update(tabId, { url })
  else await chrome.tabs.reload(tabId)
  await loaded(tabId)
}
/** What the extension may do in the tab right now. */
window.oaState = async (tabId, otherId, capture) => {
  const seen = updates
  updates = []
  return {
    clicks: [clicks, (await chrome.runtime.sendMessage({ to: 'worker', cmd: 'clicks' })).v],
    tab: await attempt(async () => { const t = await chrome.tabs.get(tabId); return { url: t.url ?? null, title: t.title ?? null } }),
    queried: (await chrome.tabs.query({})).map((t) => t.url).filter(Boolean).sort(),
    updates: { withUrl: seen.some((u) => u.url), withTabUrl: seen.some((u) => u.tabUrl) },
    exec: await run({ target: { tabId }, func: href }),
    execAll: await run({ target: { tabId, allFrames: true }, func: href }),
    execFile: await run({ target: { tabId }, files: ['injected.js'] }),
    execMain: await run({ target: { tabId }, func: href, world: 'MAIN' }),
    execWorker: (await chrome.runtime.sendMessage({ to: 'worker', cmd: 'exec', tabId })).v,
    execOther: await run({ target: { tabId: otherId }, func: href }),
    css: await attempt(async () => (await chrome.scripting.insertCSS({ target: { tabId }, css: 'body { outline: 0 }' })) ?? null),
    cssAll: await attempt(async () => (await chrome.scripting.insertCSS({ target: { tabId, allFrames: true }, css: 'body { outline: 0 }' })) ?? null),
    cssOff: await attempt(async () => (await chrome.scripting.removeCSS({ target: { tabId }, css: 'body { outline: 0 }' })) ?? null),
    capture: capture ? await attempt(async () => (await chrome.tabs.captureVisibleTab()).slice(0, 22)) : undefined,
    all: await chrome.permissions.getAll(),
    contains: await chrome.permissions.contains({ origins: ['http://localhost/*'] })
  }
}
/** The content script's own view of chrome.*. */
window.oaContent = async (tabId, use) => ({ sees: await ask(tabId, 'cs'), use: use ? await ask(tabId, 'use') : undefined })
window.oaActivate = (tabId) => chrome.tabs.update(tabId, { active: true }).then(() => sleep(300))
/** A request for access to the tab's site, which Chrome keeps (and lets change once a second) when the user could grant it. */
window.oaRequests = async (tabId) => {
  const P = chrome.permissions
  const out = { add: await attempt(() => P.addHostAccessRequest({ tabId })), again: await attempt(() => P.addHostAccessRequest({ tabId })), early: await attempt(() => P.removeHostAccessRequest({ tabId })) }
  await sleep(1100)
  out.remove = await attempt(() => P.removeHostAccessRequest({ tabId }))
  out.gone = await attempt(() => P.removeHostAccessRequest({ tabId }))
  return out
}
