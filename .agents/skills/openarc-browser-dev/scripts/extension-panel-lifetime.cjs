// Use the real extension tab aliases and side panel handlers without opening a window.
const assert = require('node:assert/strict')
const { EventEmitter } = require('node:events')
const { readFileSync } = require('node:fs')
const ts = require('typescript')

const listeners = new Set()
const win = {
  id: 1, kind: 'main', isShowing: () => false, focusedTabId: () => null, pageId: key => key,
  win: Object.assign(new EventEmitter(), {
    isDestroyed: () => false, isFocused: () => true, isFullScreen: () => false, isMinimized: () => false,
    isMaximized: () => false, isAlwaysOnTop: () => false, getBounds: () => ({ x: 0, y: 0, width: 900, height: 700 })
  })
}
const spaces = ['default', 'work'].map(id => ({ id, profileId: id }))
const state = { windows: { 1: win }, tabs: {}, folders: {}, spaces }
const store = {
  state,
  onChange(fn) {
    listeners.add(fn)
    return () => listeners.delete(fn)
  }
}
const tabs = { onOpenedFrom: new Set(), commits: new Map(), keepAwake: new Set(), recentlyClosed: () => [], allWebContents: () => [], view: () => undefined }
const mocks = {
  electron: { ipcMain: new EventEmitter(), MenuItem: class { constructor(options) { Object.assign(this, options) } } },
  '../startupRecovery': { isDeferredRecoveryTab: () => false },
  '../tabs': { tabs }, '../store': { store }, '../windows': { windows: { all: () => [win] } },
  './core': { matchesAny: (patterns, url) => patterns.includes(url), noteInvoked() {}, noteUserGesture() {} },
  '@shared/urls': { chromeUrlFor: url => url, shownUrl: tab => tab.url },
  'node:path': require('node:path'), 'node:fs': { existsSync: path => path.startsWith('/fixture/') }
}
function load(name) {
  const mod = {}
  const { outputText } = ts.transpileModule(readFileSync('src/main/extapi/' + name + '.ts', 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2023 }
  })
  Function('exports', 'require', outputText)(mod, name => mocks[name] ?? {})
  return mod
}
const { setupTabs } = load('tabs')
const { setupUi } = load('ui')
const extension = { id: 'a', name: 'Fixture', url: 'chrome-extension://a/', path: '/fixture', manifest: { manifest_version: 3, side_panel: { default_path: 'manifest.html' } } }
const second = { ...extension, id: 'b', url: 'chrome-extension://b/' }
function profile(profileId) {
  const handlers = {}
  const cleanup = []
  const sent = []
  const ses = {
    extensions: Object.assign(new EventEmitter(), { getAllExtensions: () => [extension, second] }),
    serviceWorkers: new EventEmitter()
  }
  const api = {
    profileId, ses, library: {}, send: (_id, name, info) => sent.push([name, info]), internals: { ctx: { store: new EventEmitter() }, api: { browserAction: { activateClick() {} } } },
    file: (_name, data) => ({ data, save() {} }), listened: () => false,
    handle: (name, fn) => { handlers[name] = fn }, extension: id => [extension, second].find(ext => ext.id === id),
    onDispose: fn => cleanup.push(fn), onAccessChanged() {}, onForget() {}, own() {}, mapEvent() {}, track() {}
  }
  const tabApi = setupTabs(api)
  setupUi(api, tabApi)
  return {
    get: (tabId, owner = extension) => handlers['sidePanel.getOptions']({ extension: owner }, { tabId }),
    set: (options, owner = extension) => handlers['sidePanel.setOptions']({ extension: owner }, options),
    ids: tabApi.ids, sent, ses,
    menu: (item, owner = extension) => handlers['contextMenus.create']({ extension: owner }, item),
    clearMenus: () => handlers['contextMenus.removeAll']({ extension }),
    items: (wc, params) => api.library.getContextMenuItems(wc, params),
    unload: owner => ses.extensions.emit('extension-unloaded', {}, owner),
    dispose: () => cleanup.forEach(fn => fn())
  }
}
function publish(key) {
  for (const notify of listeners) notify({ set: {}, entries: { tabs: { [key]: state.tabs[key] ?? null } } })
}
function open(id, webContentsId, location = 'today', profileId = 'default') {
  state.tabs[id] = { id, webContentsId, profileId, spaceId: profileId, location, windowScope: null, live: !!webContentsId, url: 'https://fixture.invalid/' }
  publish(id)
}
function change(key, patch) {
  Object.assign(state.tabs[key], patch)
  publish(key)
}
open('page', 11)
open('pin', 12, 'pinned')
open('other', 13, 'today', 'work')
open('unloaded', null)
const first = profile('default')
const work = profile('work')
const manifest = { enabled: true, path: 'manifest.html' }
const defaults = { enabled: true, path: 'global.html' }
assert.deepEqual(first.get(), manifest)
first.set(defaults)
first.set({ tabId: 11, path: 'page.html' })
first.set({ tabId: 11, enabled: false })
work.set({ tabId: 13, path: 'work.html' })
assert.deepEqual(first.get(11), { tabId: 11, path: 'page.html', enabled: false })
assert.deepEqual(first.get(11, second), manifest)
assert.deepEqual(first.get(12), defaults)
delete state.tabs.page
publish('page')
assert.deepEqual(first.get(11), defaults, 'Closed tab still has a panel override')
assert.throws(() => first.set({ tabId: 11, enabled: false }), /No tab with id/)
assert.throws(() => first.set({ tabId: 13, enabled: false }), /No tab with id/)
open('page', 14)
assert.deepEqual(first.get(14), defaults)

// A sleeping tab has no WebContents. On wake both numeric aliases still identify the same tab.
first.set({ tabId: 12, path: 'pin.html' })
first.set({ tabId: 12, enabled: false }, second)
change('pin', { live: false, asleep: true, webContentsId: null })
assert.equal(first.get(12).path, 'pin.html')
change('pin', { live: true, asleep: false, webContentsId: 15 })
first.set({ tabId: 15, enabled: false })
assert.deepEqual(first.get(15), { tabId: 15, path: 'pin.html', enabled: false })
assert.equal(first.get(12).enabled, false)
assert.equal(first.get(15, second).enabled, false)
change('pin', { live: false, asleep: false, webContentsId: null })
change('pin', { live: true, webContentsId: 16 })
assert.deepEqual(first.get(16), defaults)
assert.deepEqual(first.get(16, second), manifest)
open('favorite', 21, 'favorite')
assert(first.ids().includes(21))
change('favorite', { live: false, asleep: true, webContentsId: null })
first.set({ tabId: 21, enabled: false })
change('favorite', { asleep: false })
change('favorite', { live: true, webContentsId: 22 })
assert.deepEqual(first.get(22), defaults)

const unloaded = first.ids().find(id => id >= 1_000_000_000)
assert.ok(unloaded)
first.set({ tabId: unloaded, path: 'lazy.html' })
change('unloaded', { live: true, webContentsId: 17 })
assert.equal(first.get(17).path, 'lazy.html')
change('unloaded', { profileId: 'work', spaceId: 'work', webContentsId: 18 })
assert.deepEqual(work.get(18), manifest)
change('unloaded', { profileId: 'default', spaceId: 'default', webContentsId: 19 })
assert.deepEqual(first.get(19), defaults)
assert.equal(work.get(13).path, 'work.html')
state.windows[7] = { kind: 'incognito' }
first.set({ tabId: 19, enabled: false })
change('unloaded', { windowScope: 7 })
assert.throws(() => first.set({ tabId: 19, enabled: true }), /No tab with id/)
change('unloaded', { windowScope: null, webContentsId: 23 })
assert.deepEqual(first.get(23), defaults)

// Reopening from the Archive can reuse a sidebar key before the next store broadcast.
first.set({ tabId: 14, enabled: false })
open('page', 20)
assert.deepEqual(first.get(20), defaults)
first.set({ tabId: 20, enabled: false })
first.unload(extension)
assert.deepEqual(first.get(20), manifest)
assert.equal(work.get(13).path, 'work.html')
first.dispose()
work.dispose()

// Menu contexts as Chrome's menu_manager.cc matches them, in the page and in a frame.
const menus = profile('default')
const target = { session: menus.ses, isDestroyed: () => true }
const click = params => ({ selectionText: '', linkURL: '', srcURL: '', frameURL: '', pageURL: 'https://page.invalid/', mediaType: 'none', isEditable: false, ...params })
const shown = params => {
  const found = menus.items(target, click(params))
  return (found[0]?.submenu ?? found).map(item => item.label)
}
for (const context of ['page', 'frame', 'selection', 'link', 'image', 'all']) menus.menu({ id: context, title: context, contexts: [context] })
const frameURL = 'https://frame.invalid/'
assert.deepEqual(shown({}), ['page', 'all'])
assert.deepEqual(shown({ frameURL }), ['page', 'frame', 'all'])
assert.deepEqual(shown({ frameURL, selectionText: 'words' }), ['frame', 'selection', 'all'])
assert.deepEqual(shown({ selectionText: 'words' }), ['selection', 'all'])
menus.clearMenus()
const linked = { linkURL: 'https://link.invalid/', srcURL: 'https://image.invalid/', mediaType: 'image' }
const pattern = (id, contexts, site) => menus.menu({ id, title: id, contexts, targetUrlPatterns: [site] })
pattern('link', ['link'], 'https://link.invalid/')
pattern('link elsewhere', ['link'], 'https://image.invalid/')
pattern('image', ['image'], 'https://image.invalid/')
pattern('image elsewhere', ['image'], 'https://link.invalid/')
pattern('both', ['link', 'image'], 'https://image.invalid/')
pattern('selection', ['selection'], 'https://other.invalid/')
assert.deepEqual(shown(linked), ['link', 'image', 'both'])
assert.deepEqual(shown({ ...linked, selectionText: 'words' }), ['link', 'image', 'both', 'selection'])
menus.clearMenus()
menus.menu({ id: 'framed', title: 'framed', contexts: ['frame'] })
menus.items(target, click({ frameURL }))[0].click()
const [name, info] = menus.sent.at(-1)
assert.equal(name, 'contextMenus.onClicked')
assert.deepEqual([info.pageUrl, info.frameUrl], ['https://page.invalid/', frameURL])
menus.dispose()
assert.equal(listeners.size, 1, 'Only the shared tab id tracker should remain')
console.log('Side panel options follow sleeping tabs and release on close, profile changes, reopen and unload. Menus match page, frame, link and image clicks')
