importScripts('shape.js')
const atStart = [typeof chrome.alarms, typeof chrome.idle, typeof (chrome.system && chrome.system.cpu), typeof chrome.bookmarks]
const oaAtStart = () => atStart
const oaStarted = Math.random()
const BASE = 'http://127.0.0.1:9479'
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const heard = []
chrome.permissions.onAdded.addListener((p) => heard.push(['worker onAdded', p]))
chrome.permissions.onRemoved.addListener((p) => heard.push(['worker onRemoved', p]))
chrome.runtime.onMessage.addListener((m) => { if (m && m.heard) heard.push(m.heard) })
const ask = async (to, cmd) => {
  for (let i = 0; i < 40; i++) {
    try {
      const r = to === 'page' ? await chrome.runtime.sendMessage({ to, cmd }) : await chrome.tabs.sendMessage(to, { cmd })
      if (r) return r.v
    } catch (e) {}
    await sleep(100)
  }
  throw new Error(`${to} did not answer ${cmd}`)
}
const settled = async (make) => { try { return ['resolved', await make()] } catch (e) { return ['rejected', e.message] } }
/** Every context's view of chrome.*, and what chrome.permissions says. */
async function oaSurfaces(pageTabId) {
  const web = await chrome.tabs.create({ url: BASE + '/plain?min', active: false })
  try {
    return {
      worker: oaShape(),
      page: pageTabId === undefined ? undefined : await ask('page', 'shape'),
      content: await ask(web.id, 'shape'),
      main: await ask(web.id, 'main'),
      all: await chrome.permissions.getAll(),
      contains: await Promise.all(['alarms', 'idle', 'system.cpu', 'bookmarks'].map((p) => chrome.permissions.contains({ permissions: [p] })))
    }
  } finally {
    await chrome.tabs.remove(web.id)
  }
}
const oaOpenPage = async () => (await chrome.tabs.create({ url: chrome.runtime.getURL('page.html'), active: true })).id
const oaNoGesture = () => settled(() => chrome.permissions.request({ permissions: ['alarms'] }))
const oaHeard = () => heard.splice(0)
/** A namespace that arrived with a grant works, here in the worker that was already running. */
const oaUse = async () => ({
  alarms: await settled(async () => { await chrome.alarms.create('min', { delayInMinutes: 5 }); const got = (await chrome.alarms.getAll()).map((a) => a.name); await chrome.alarms.clearAll(); return got }),
  idle: await settled(() => chrome.idle.queryState(60).then((s) => typeof s)),
  cpu: await settled(() => chrome.system.cpu.getInfo().then((i) => typeof i.numOfProcessors))
})
/** What the extension is told about itself: its manifest as it wrote it, its language, and which sites it holds. */
const oaFacts = async () => {
  const manifest = chrome.runtime.getManifest()
  delete manifest.version
  const web = await chrome.tabs.create({ url: BASE + '/plain?facts', active: false })
  try {
    return {
      manifest,
      keys: Object.keys(manifest),
      i18n: { greeting: chrome.i18n.getMessage('greeting'), onlyDefault: chrome.i18n.getMessage('only_default'), ui: chrome.i18n.getMessage('@@ui_locale'), language: chrome.i18n.getUILanguage() },
      content: await ask(web.id, 'facts'),
      origins: Object.fromEntries(await Promise.all(SITES.map(async (site) => [site, await settled(() => chrome.permissions.contains({ origins: [site] }))]))),
      ...(await oaTwoTabs())
    }
  } finally {
    await chrome.tabs.remove(web.id)
  }
}
const SITES = ['http://127.0.0.1/*', 'http://127.0.0.1:9479/x', 'https://pathed.example/*', 'https://pathed.example/other', 'https://pathed.example:8443/*', 'https://scripted.example/app/1', 'https://scripted.example/*', 'https://optional.example/*', 'https://nope.example/*', '<all_urls>', 'https://pathed.example', 'pathed.example', 'foo://pathed.example/*', 'https:/pathed.example/*', 'https:///*', 'https://*pathed.example/*', 'https://pathed.example:port/*', 'HTTPS://pathed.example/*']
/** A tab on a site the extension holds and one on a site it does not: what it is told of each, and what a host access request for each gets. */
const oaTwoTabs = async () => {
  const P = chrome.permissions
  const held = await chrome.tabs.create({ url: BASE + '/plain?held', active: false })
  const other = await chrome.tabs.create({ url: 'http://localhost:9479/plain?other', active: false })
  try {
    for (let i = 0; i < 50 && !((await chrome.tabs.get(held.id)).status === 'complete' && (await chrome.tabs.get(other.id)).status === 'complete'); i++) await sleep(100)
    const seen = async (id) => { const t = await chrome.tabs.get(id); return { url: typeof t.url, title: typeof t.title, favIconUrl: typeof t.favIconUrl, pendingUrl: typeof t.pendingUrl, status: t.status } }
    const queried = await chrome.tabs.query({ url: 'http://localhost/*' }).then((tabs) => tabs.length, (e) => e.message)
    return {
      tabs: { held: await seen(held.id), other: await seen(other.id), queried, message: await settled(() => chrome.tabs.sendMessage(other.id, { cmd: 'shape' })) },
      hostAccess: {
        has: await settled(() => P.addHostAccessRequest({ tabId: held.id })),
        lacks: await settled(() => P.addHostAccessRequest({ tabId: other.id })),
        pattern: await settled(() => P.addHostAccessRequest({ tabId: other.id, pattern: 'http://localhost/*' })),
        patternHeld: await settled(() => P.addHostAccessRequest({ tabId: other.id, pattern: 'https://optional.example/*' })),
        badPattern: await settled(() => P.addHostAccessRequest({ tabId: other.id, pattern: 'nope' })),
        both: await settled(() => P.addHostAccessRequest({ tabId: other.id, documentId: 'abc' })),
        neither: await settled(() => P.addHostAccessRequest({})),
        noTab: await settled(() => P.addHostAccessRequest({ tabId: 999999 })),
        noDocument: await settled(() => P.addHostAccessRequest({ documentId: 'abc' })),
        remove: await settled(() => P.removeHostAccessRequest({ tabId: other.id })),
        removeHeld: await settled(() => P.removeHostAccessRequest({ tabId: held.id })),
        removeNeither: await settled(() => P.removeHostAccessRequest({})),
        removeNoTab: await settled(() => P.removeHostAccessRequest({ tabId: 999999 })),
        removeBadPattern: await settled(() => P.removeHostAccessRequest({ tabId: other.id, pattern: 'nope' }))
      }
    }
  } finally {
    await chrome.tabs.remove([held.id, other.id])
  }
}
