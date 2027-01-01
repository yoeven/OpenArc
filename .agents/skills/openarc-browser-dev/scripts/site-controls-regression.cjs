// Run from the repository root. Exercise the actual site controls with a disposable session double.
const assert = require('node:assert/strict')
const fs = require('node:fs')
const ts = require('typescript')
const modules = {}
function load(path) {
  const source = fs.readFileSync(path, 'utf8')
  const js = ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS } }).outputText
  const exports = {}
  new Function('exports', 'require', js)(exports, id => modules[id] ?? (id === 'tldts' ? require(id) : {}))
  return exports
}

async function run() {
  const url = 'https://www.site.example.test:3000/page'
  const origin = new URL(url).origin
  const tab = { url }
  const events = []
  const session = {
    clearData: async opts => { events.push(opts) },
    clearStorageData: async opts => { events.push(opts) },
    clearCache: async () => { events.push('ALL CACHES') }
  }
  const wc = Object.assign(new (require('node:events').EventEmitter)(), { session, isDestroyed: () => false, getURL: () => tab.url })
  const win = {
    win: { isDestroyed: () => false }, focusedTabId: () => 't', isShowing: () => true, toast: text => events.push(text),
    closeOverlay: () => events.push('closed')
  }
  modules.electron = { Menu: { buildFromTemplate: items => Object.assign(new (require('node:events').EventEmitter)(), { items }) } }
  win.popupMenu = menu => { win.menu = menu; win.items = menu.items }
  modules['./tabs'] = { tabs: { get: () => tab, view: () => ({ webContents: wc }), reload: (id, hard) => events.push({ id, hard }) } }
  modules['./windows'] = { windows: { forTab: () => win } }
  modules['@shared/domains'] = load('src/shared/domains.ts')
  modules['./certificateExceptions'] = { hasCertificateException: () => false }
  modules['@shared/urls'] = { shownUrl: page => page.uncommitted ? 'about:blank' : page.url }
  modules['./browserSettings'] = { deleteSiteCookies: async (_ses, domain) => { events.push(domain) } }
  const { clearSite, siteMenu, captureTab, reloadMenu } = load('src/main/siteControls.ts')
  const storage = { origin, storages: ['cachestorage', 'shadercache'] }
  await clearSite('t', 'cache')
  assert.deepEqual(events.splice(0), [
    { dataTypes: ['cache'], origins: [origin], originMatchingMode: 'origin-in-all-contexts' },
    storage, { id: 't', hard: true }, 'Cleared cache'
  ])
  await clearSite('t', 'cookies')
  assert.deepEqual(events.splice(0), ['example.test', { id: 't', hard: false }, 'Cleared cookies'])
  const anchor = { x: 10, y: 10, width: 30, height: 24 }
  let active = true
  siteMenu(win, 't', anchor, () => active)
  const clear = win.items.find(item => item.label === 'Clear Cookies')
  tab.url = 'https://other.test/'
  clear.click()
  tab.url = url
  active = false
  clear.click()
  await Promise.resolve()
  assert.deepEqual(events, [], 'Stale native controls must leave the current page and overlay untouched')
  active = true
  win.kind = 'incognito'
  siteMenu(win, 't', anchor, () => active)
  assert.equal(win.items.some(item => item.label?.includes('Extension')), false)
  win.items.find(item => item.label === 'Clear Cookies').click()
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(events.splice(0), ['closed', 'example.test', { id: 't', hard: false }, 'Cleared cookies'])
  wc.capturePage = async () => {
    wc.emit('did-navigate')
    return { isEmpty: () => false, toPNG: () => events.push('captured') }
  }
  await captureTab('t')
  assert.deepEqual(events, [], 'A screenshot finishing after navigation must be discarded')
  wc.capturePage = async () => { throw Error('Failed to capture') }
  await captureTab('t')
  assert.deepEqual(events.splice(0), ['Couldn’t capture this page'])
  assert.equal(wc.listenerCount('did-navigate'), 0)
  const openReload = () => {
    reloadMenu(win, 't', anchor)
    win.menu.emit('menu-will-show')
    return win.menu
  }
  for (const action of [0, 1, 2]) {
    const menu = openReload()
    wc.emit('did-navigate')
    await menu.items[action].click()
    menu.emit('menu-will-close')
  }
  assert.deepEqual(events, [], 'A menu opened on an earlier document cannot clear the cache or reload')
  let finish
  session.clearCache = () => new Promise(resolve => { finish = resolve })
  const oldMenu = openReload()
  const pending = oldMenu.items[2].click()
  oldMenu.emit('menu-will-close')
  wc.emit('did-navigate')
  finish()
  await pending
  assert.deepEqual(events, [], 'Late cache completion cannot reload a different document')
  session.clearCache = async () => { throw Error('Unavailable') }
  const liveMenu = openReload()
  await liveMenu.items[2].click()
  liveMenu.emit('menu-will-close')
  assert.deepEqual(events.splice(0), ['Couldn’t clear cache'])
  assert.equal(wc.listenerCount('did-navigate'), 0)

  session.clearData = async () => { throw Error('scoped clear failed') }
  await clearSite('t', 'cache')
  assert.deepEqual(events.splice(0), [storage, 'Couldn’t clear cache'])
  modules['./browserSettings'].deleteSiteCookies = async () => { throw Error('cookie store unavailable') }
  await clearSite('t', 'cookies')
  assert.deepEqual(events.splice(0), ['Couldn’t clear cookies'])

  session.clearData = async () => { tab.url = 'https://other.test/' }
  await clearSite('t', 'cache')
  assert.deepEqual(events.splice(0), [storage], 'A different page must not reload or receive a stale toast')
  for (tab.url of ['openarc://settings', 'https://', 'about:blank']) await clearSite('t', 'cache')
  assert.deepEqual(events, [])
  console.log('Scoped cache and cookie deletion, failure and navigation checks passed')
}

run().catch(err => { console.error(err); process.exitCode = 1 })
