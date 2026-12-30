// Exercise the real will-download handler without native dialogs, a browser, or filesystem writes.
const assert = require('node:assert/strict')
const { EventEmitter } = require('node:events')
const { readFileSync } = require('node:fs')
const ts = require('typescript')
const compile = (file, extra = '') => {
  const src = readFileSync('src/main/' + file + '.ts', 'utf8') + extra
  const code = ts.transpileModule(src, { compilerOptions: { target: ts.ScriptTarget.ES2023, module: ts.ModuleKind.CommonJS } })
  const api = {}
  Function('exports', 'require', code.outputText)(api, key => mocks[key] ?? {})
  return api
}
const origin = 'https://app.example'
const target = 'https://cdn.example/download'
let next = 0, prompts = 0, writes = 0, transfer = 0, extension
let answer = () => 1
const dialog = { showMessageBoxSync: () => { prompts++; return answer() } }
const win = {
  id: 1,
  win: Object.assign(new EventEmitter(), { isVisible: () => true, isFocused: () => true, isMinimized: () => false, isDestroyed: () => false }),
  state: {}, isShowing: () => true, focusedTabId: () => 'tab', toastIfSidebarHidden() {}
}
const other = { id: 2, win: Object.assign(new EventEmitter(), { isDestroyed: () => false }) }
const mocks = {
  electron: { app: {}, dialog, webContents: { getAllWebContents: () => [] } },
  'node:path': require('node:path'),
  'node:fs': { writeFileSync: () => writes++, mkdirSync() {}, existsSync: () => false },
  './browserSettings': { permissionBlockedByDefault: () => false },
  './tabs': { tabs: { finishDownloadTab() {}, downloadOpener: page => page.opener, tabForWebContents: page => ({ id: page.tabId ?? 'tab' }) } },
  './windows': { windows: { forContents: () => win, pageOwner: id => id === 'detached' ? other : undefined, forTab: () => win, byId: id => [win, other].find(w => w.id === id), all: () => [] } },
  './store': { uid: () => String(++next), store: { state: { settings: { askWhereToSave: true, downloadPath: '/fixture' } }, setDownload() {} } }
}
mocks['./systemAccess'] = compile('systemAccess')
mocks['@shared/storageAccess'] = compile('../shared/storageAccess')
const gate = mocks['./automaticDownloads'] = compile('automaticDownloads')
const api = compile('profiles', '\nexport { setupDownloads, scopedPermissions }')
api.contentSettingResolvers.add((_ses, key) => key === 'automaticDownloads' ? extension : undefined)
const session = new EventEmitter()
api.setupDownloads(session)
const page = () => Object.assign(new EventEmitter(), {
  session, isDestroyed: () => false,
  mainFrame: { origin, isDestroyed: () => false, framesInSubtree: [] }
})
const attempt = (wc, from = origin, inspect, gesture = !!from) => {
  const item = Object.assign(new EventEmitter(), {
    getInitiatorOrigin: () => from, hasUserGesture: () => gesture, getURLChain: () => [target], getURL: () => target, getFilename: () => 'test.txt',
    getReceivedBytes: () => 0, getTotalBytes: () => 10, getSavePath: () => '', getState: () => 'progressing',
    isPaused: () => false, canResume: () => false, getMimeType: () => 'text/plain', getStartTime: () => 1,
    setSavePath(path) { this.path = path },
    setSaveDialogOptions(options) {
      transfer++
      this.options = options
    }
  })
  let blocked = false
  session.emit('will-download', { preventDefault: () => { blocked = true } }, item, wc)
  assert.equal(item.listenerCount('done'), blocked ? 0 : 1)
  inspect?.(item)
  item.emit('done', {}, 'cancelled')
  return !blocked
}
const fresh = () => {
  const wc = page()
  assert.ok(attempt(wc))
  return wc
}
// A site's first download uses its page's window even when another is focused.
assert.ok(attempt(page(), origin, item => assert.equal(item.options.window, win.win)))
assert.equal(win.win.listenerCount('closed'), 0)
const detached = Object.assign(page(), { tabId: 'detached' })
assert.ok(attempt(detached, origin, item => {
  assert.equal(item.options.window, other.win)
  let cancelled = false
  item.cancel = () => { cancelled = true }
  other.win.emit('closed')
  assert.ok(cancelled)
  assert.equal(item.options.window, undefined)
}))
assert.equal(other.win.listenerCount('closed'), 0)
const child = Object.assign(page(), { opener: Object.assign(page(), { tabId: 'detached' }) })
assert.ok(attempt(child, origin, item => assert.equal(item.options.window, other.win)))
assert.equal(other.win.listenerCount('closed'), 0)
mocks['./store'].store.state.settings.askWhereToSave = false
assert.ok(attempt(page(), origin, item => {
  assert.equal(item.path, '/fixture/test.txt')
  assert.equal(item.options, undefined)
  assert.equal(win.win.listenerCount('closed'), 0)
}))
mocks['./store'].store.state.settings.askWhereToSave = true
const wc = fresh()
assert.equal(attempt(wc, 'null'), false)
assert.equal(attempt(wc, 'https://missing.example'), false)
assert.equal(prompts, 0)
const popup = Object.assign(page(), { opener: wc })
assert.equal(attempt(popup), false)
assert.equal(attempt(wc), false)
assert.equal(prompts, 1)
// Site clicks and downloads from other frames must not take an outstanding Save As.
api.askWhereToSaveOnce(wc, target, 2)
assert.equal(attempt(wc), false)
assert.equal(attempt(wc, 'https://other.example', undefined, false), false)
assert.ok(attempt(wc, origin, item => assert.equal(item.options.window, other.win), false))
assert.equal(other.win.listenerCount('closed'), 0)
// The first request never reached will-download. A retry belongs to its current window.
wc.downloadURL = () => {}
api.saveDownloadAs(wc, target + '#original', 3)
api.saveDownloadAs(wc, target + '#retry', 2)
assert.ok(attempt(wc, '', item => assert.equal(item.options.window, other.win)))
assert.ok(attempt(wc, '', item => assert.equal(item.options.window, win.win)))
wc.downloadURL = () => { throw Error('Cannot start download') }
assert.throws(() => api.saveDownloadAs(wc, target, 2), /Cannot start download/)
assert.ok(attempt(wc, '', item => assert.equal(item.options.window, win.win)))
api.askWhereToSaveOnce(wc, target, 2)
assert.ok(attempt(wc, '', item => {
  let cancelled = false
  item.cancel = () => { cancelled = true }
  other.win.emit('closed')
  assert.ok(cancelled)
  assert.equal(item.options.window, undefined)
}))
api.askWhereToSaveOnce(wc, target, 2)
assert.ok(attempt(wc, '', item => {
  item.cancel = () => assert.fail('A confirmed transfer should survive closing the window')
  item.getSavePath = () => '/fixture/test.txt'
  item.emit('updated', {}, 'progressing')
  assert.equal(other.win.listenerCount('closed'), 0)
  assert.equal(item.options.window, undefined)
  other.win.emit('closed')
}))
api.askWhereToSaveOnce(wc, target, 3)
assert.equal(attempt(wc, ''), false)
assert.equal(attempt(wc), false)
assert.ok(attempt(wc, ''))
api.downloadClaims.add(() => ({ ask: true }))
assert.ok(attempt(wc, origin, item => assert.equal(item.options.window, undefined)))
api.downloadClaims.clear()
assert.equal(prompts, 1)

for (const invalidate of [
  p => p.emit('did-start-navigation', { isMainFrame: true, isSameDocument: false }),
  p => p.emit('render-process-gone'),
  p => { p.mainFrame.detached = true },
  p => { p.isDestroyed = () => true },
  () => api.scopedPermissions.set(session, { entries: {} })
]) {
  const p = fresh()
  const count = prompts
  let reentrant
  answer = () => {
    gate.resetDownloadBatch(p)
    reentrant = attempt(p)
    invalidate(p)
    return 0
  }
  assert.equal(attempt(p), false)
  assert.equal(reentrant, false)
  assert.equal(prompts, count + 1)
  assert.equal(p.listenerCount('did-start-navigation') + p.listenerCount('render-process-gone'), 0)
  assert.equal(api.getSitePermissions(origin, session).automaticDownloads, undefined)
}
assert.equal(writes, 0)
const managed = fresh()
extension = 'ask'
answer = () => 0
const before = prompts
assert.ok(attempt(managed) && attempt(managed))
assert.equal(prompts, before + 1)
assert.equal(api.getSitePermissions(origin, session).automaticDownloads, undefined)
extension = 'block'
assert.equal(attempt(managed), false)
extension = 'allow'
assert.ok(attempt(managed))
extension = undefined
const isolated = fresh()
assert.ok(attempt(isolated))
assert.equal(api.getSitePermissions(origin, session).automaticDownloads, 'allow')
assert.equal(api.getSitePermissions(origin).automaticDownloads, undefined)
assert.equal(writes, 0)
assert.ok(transfer > 0)
// A file dropped out of sight is announced once, when its page is back in a focused window.
function checkMissed() {
  const { state } = mocks['./store'].store
  const watchers = new Set()
  const toasts = []
  const { windows } = mocks['./windows']
  const { tabs } = mocks['./tabs']
  const original = { forTab: windows.forTab, tabForWebContents: tabs.tabForWebContents, isFocused: win.win.isFocused, focusedTabId: win.focusedTabId }
  const change = () => { for (const fn of [...watchers]) fn() }
  let focused = true, showing = 'away'
  mocks['./store'].store.onChange = fn => {
    watchers.add(fn)
    return () => watchers.delete(fn)
  }
  windows.forTab = () => win
  tabs.tabForWebContents = page => state.tabs[page.tabId]
  Object.assign(win, { toast: message => toasts.push(message), focusedTabId: () => showing })
  win.win.isFocused = () => focused
  const idle = () => watchers.size === 0 && win.win.listenerCount('focus') === 0
  const visit = (id, url = 'https://site.example/') => {
    state.tabs = { ...state.tabs, [id]: { id, url } }
    const wc = Object.assign(page(), { tabId: id })
    wc.mainFrame.origin = 'https://site.example'
    wc.mainFrame.framesInSubtree = [{ origin: 'https://files.example', isDestroyed: () => false }]
    assert.ok(attempt(wc, 'https://site.example'))
    return wc
  }
  const count = prompts
  const background = visit('later')
  assert.equal(attempt(background, 'https://site.example'), false)
  assert.equal(attempt(background, 'https://site.example'), false)
  change()
  win.win.emit('focus')
  assert.deepEqual(toasts, [])
  focused = false
  showing = 'later'
  change()
  assert.deepEqual(toasts, [])
  focused = true
  win.win.emit('focus')
  assert.deepEqual(toasts.splice(0), ['Blocked downloads from site.example. Allow them in Site Controls.'])
  assert(api.downloadMissed(state.tabs.later, 'https://site.example') && idle())
  // Told once for the batch, even if they leave again.
  focused = false
  assert.equal(attempt(background, 'https://site.example'), false)
  assert(idle())
  gate.resetDownloadBatch(background)
  assert.ok(attempt(background, 'https://site.example'))
  // An embedded requester has no row in the page's Site Controls.
  assert.equal(attempt(background, 'https://files.example'), false)
  assert(!api.downloadMissed(state.tabs.later, 'https://site.example'))
  focused = true
  change()
  assert.deepEqual(toasts.splice(0), ['Blocked downloads from files.example. Allow them in Site settings.'])
  // A closed tab, or a choice made meanwhile, ends the wait.
  showing = 'away'
  assert.equal(attempt(visit('closed'), 'https://site.example'), false)
  delete state.tabs.closed
  change()
  assert(idle())
  assert.equal(attempt(visit('decided'), 'https://site.example'), false)
  api.setSitePermission('https://site.example', 'automaticDownloads', 'block', session)
  showing = 'decided'
  change()
  assert.deepEqual(toasts, [])
  assert(idle())
  assert.equal(prompts, count)
  api.setSitePermission('https://site.example', 'automaticDownloads', 'ask', session)
  Object.assign(windows, { forTab: original.forTab })
  Object.assign(tabs, { tabForWebContents: original.tabForWebContents })
  Object.assign(win, { focusedTabId: original.focusedTabId })
  win.win.isFocused = original.isFocused
}
checkMissed()
// The number of a second copy goes before the whole extension, as in Chromium.
function checkCopies() {
  const fs = mocks['node:fs']
  const existsSync = fs.existsSync
  const taken = new Set()
  fs.existsSync = path => taken.has(path)
  for (const [name, copy] of Object.entries({
    'photo.jpg': 'photo (1).jpg', 'archive.tar.gz': 'archive (1).tar.gz', 'Data.CSV.GZ': 'Data (1).CSV.GZ', 'backup.tar.zst': 'backup (1).tar.zst',
    'v1.2.tar.xz': 'v1.2 (1).tar.xz', 'log.gz': 'log (1).gz', 'notes.backup.gz': 'notes.backup (1).gz', 'script.user.js': 'script (1).user.js',
    'site.min.js': 'site.min (1).js', 'report 2.0.pdf': 'report 2.0 (1).pdf', README: 'README (1)', '.bashrc': '.bashrc (1)', 'name.': 'name (1).'
  })) {
    taken.add('/fixture/' + name)
    assert.equal(api.uniquePath('/fixture', name), '/fixture/' + copy)
  }
  taken.add('/fixture/archive (1).tar.gz')
  assert.equal(api.uniquePath('/fixture', 'archive.tar.gz'), '/fixture/archive (2).tar.gz')
  fs.existsSync = existsSync
}
checkCopies()
// Deterministic Dock assertions use the real scheduler with a fake clock and two windows.
function checkDock() {
  const callbacks = []
  const badges = []
  const progress = []
  const dockApi = {}
  const source = readFileSync('src/main/profiles.ts', 'utf8') + '\nexport { updateDockDownloads, downloadItems }'
  const code = ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2023, module: ts.ModuleKind.CommonJS } }).outputText
  const window = { win: { isDestroyed: () => false, setProgressBar: value => progress.push(value) } }
  const overrides = {
    ...mocks,
    './dock': { prepareDockProgress: () => true },
    electron: { ...mocks.electron, app: { dock: { setBadge: label => badges.push(label) } } },
    './windows': { windows: { all: () => [window, window] } }
  }
  Function('exports', 'require', 'process', 'setTimeout', code)(dockApi, key => overrides[key] ?? {}, { platform: 'darwin' }, fn => {
    callbacks.push(fn)
    return { unref() {} }
  })
  const item = { getState: () => 'progressing', getSavePath: () => '/fixture/saved.txt', getReceivedBytes: () => 2, getTotalBytes: () => 8 }
  const flush = () => {
    assert.equal(callbacks.length, 1)
    callbacks.shift()()
  }
  const { downloadItems, updateDockDownloads } = dockApi
  downloadItems.set('pending', { ...item, getSavePath: () => '' })
  updateDockDownloads()
  flush()
  assert.deepEqual(progress, [])
  assert.deepEqual(badges, [])
  downloadItems.set('csv', item)
  updateDockDownloads()
  downloadItems.clear()
  updateDockDownloads()
  flush()
  assert.deepEqual(progress, [])
  assert.deepEqual(badges, [])
  downloadItems.set('large', item)
  downloadItems.set('choosing', { ...item, getSavePath: () => '', getTotalBytes: () => 0 })
  for (let i = 0; i < 50; i++) updateDockDownloads()
  flush()
  updateDockDownloads()
  flush()
  downloadItems.set('unknown', { ...item, getTotalBytes: () => 0 })
  updateDockDownloads()
  flush()
  downloadItems.clear()
  updateDockDownloads()
  flush()
  assert.deepEqual(progress, [0.25, 2, -1])
  assert.deepEqual(badges, ['1', '2', ''])
}
checkDock()
console.log('Automatic downloads passed with mocked lifecycle changes, reentry, opener, explicit saves, extension policy and isolated permission storage')
