// Restore only synthetic snapshots. Run from the repository root without launching Electron.
const assert = require('node:assert/strict')
const { EventEmitter } = require('node:events')
const fs = require('node:fs')
const { join } = require('node:path')
const ts = require('typescript')
const dir = fs.mkdtempSync(join(require('node:os').tmpdir(), 'oa-session-'))
const file = join(dir, 'state.json')
const mocks = {
  electron: { app: Object.assign(new EventEmitter(), { getPath: () => dir, getVersion: () => 'test' }) },
  './perf': { timed: (_, run) => run() },
  '@shared/theme': { DEFAULT_THEME: { colors: ['#456789'], mode: 'dark', grain: 0, intensity: 0.6 } }
}
const scripts = {}
function load(name, extra = '') {
  const source = fs.readFileSync('src/main/' + name + '.ts', 'utf8') + '\n' + extra
  const js = scripts[name] ??= ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS } }).outputText
  const exp = {}
  new Function('exports', 'require', 'setTimeout', 'setImmediate', js)(exp, id => id.startsWith('node:') ? require(id) : mocks[id] ?? {}, () => 1, () => {})
  return (mocks['./' + name] = exp)
}
mocks['@shared/urls'] = load('../shared/urls')

const save = (data, suffix = '') => fs.writeFileSync(file + suffix, JSON.stringify(data))

async function checkReset(store) {
  mocks['./profiles'] = { profileSession: () => null }
  mocks['./tabs'] = { tabs: { tabForWebContents: () => null } }
  const { handlers } = load('ipc', 'export { handlers }')
  const settings = store.state.settings
  const markers = { default: ['removed-default'], work: ['removed-work'] }
  settings.defaultExtensionsInstalled = structuredClone(markers)
  settings.onboarded = true
  settings.restoreSession = false
  settings.translateNeverLanguages = ['fr']
  settings.frameGap = 0
  settings.frameRadius = 1
  settings.swipeThreshold = 77
  settings.archiveAfter = 'never'
  settings.archiveLittleArcsAfter = 'never'
  settings.pinnedExtensions = ['sticky-id']
  settings.autofillCardAuth = true
  settings.autofillCards = false
  settings.autofillAddresses = false
  settings.shortcuts = { 'tab.new': 'Ctrl+T' }
  handlers['settings.update'] = patch => Object.assign(settings, patch)
  await handlers['browser.resetSettings'](undefined, { sender: {}, win: null })
  const saved = JSON.parse(store.serialize()).settings
  assert.equal(saved.onboarded, true)
  assert.equal(saved.restoreSession, true)
  assert.equal(saved.archiveAfter, 'never')
  assert.equal(saved.archiveLittleArcsAfter, 'never')
  assert.deepEqual(saved.pinnedExtensions, ['sticky-id'])
  assert.equal(saved.autofillCardAuth, true)
  assert.equal(saved.autofillCards, false)
  assert.equal(saved.autofillAddresses, false)
  assert.deepEqual(saved.shortcuts, { 'tab.new': 'Ctrl+T' })
  for (const key of ['translateNeverLanguages', 'frameGap', 'frameRadius', 'swipeThreshold']) assert.ok(!(key in saved), key)
  assert.deepEqual(saved.defaultExtensionsInstalled, markers)
}

function checkDetachedEvents() {
  const { store, newTab } = load('store')
  const history = []
  mocks['./history'] = { profileHistory: id => ({
    updateVisit: url => history.push([id, 'update', url]),
    recordVisit: url => history.push([id, 'visit', url])
  }) }
  mocks['./shortcuts'] = { watchShortcuts() {} }
  mocks['./webPrompt'] = { setupWebPrompt(wc, owner) { wc.promptOwner = owner } }
  mocks['./devices'] = { cancelDeviceChoosers() {} }
  mocks['./passkeys'] = { cancelPasskeyRequests() {} }
  const releasedPanels = []
  mocks['./pip'] = { pip: { resetTab: (...args) => releasedPanels.push(args) } }
  mocks['./windows'] = { windows: { all: () => [], forTab: () => assert.fail('A detached page reached the current window') } }
  load('pageIpc')
  const { tabs } = load('tabs')
  const page = (id, url) => {
    const wc = Object.assign(new EventEmitter(), {
      id, ipc: new EventEmitter(), session: { isPersistent: () => true }, getURL: () => url, getTitle: () => 'Title', isDestroyed: () => false,
      navigationHistory: { canGoBack: () => false, canGoForward: () => false },
      setWindowOpenHandler(handler) { this.open = handler }
    })
    const view = { webContents: wc }
    tabs.views.set('same', view)
    tabs.wire('same', view)
    return wc
  }
  const tab = store.state.tabs.same = newTab({ id: 'same', profileId: 'default', url: 'https://old.example.test/' })
  const old = page(1, tab.url)
  Object.assign(tab, { profileId: 'work', url: 'https://work.example.test/', title: 'Work', webContentsId: 2 })
  const current = page(2, tab.url)
  const before = structuredClone(tab)
  for (const [event, ...args] of [
    ['page-title-updated', {}, 'Late title'], ['page-favicon-updated', {}, ['late.ico']],
    ['did-navigate-in-page', {}, old.getURL() + '#late', true], ['did-start-loading'],
    ['render-process-gone', {}, { reason: 'crashed' }]
  ]) old.emit(event, ...args)
  assert.deepEqual(tab, before)
  assert.deepEqual(history, [])
  assert.deepEqual(releasedPanels, [])
  old.emit('did-navigate', {}, old.getURL())
  old.emit('did-fail-load', {}, -1, 'failure', old.getURL(), true)
  old.emit('focus')
  assert.equal(old.promptOwner(), undefined)
  assert.equal(old.open({ url: old.getURL() }).action, 'deny')
  const channels = ['openarc-frame-activation', 'openarc-file-drop', 'openarc-local-storage', 'openarc-hidden-scroll']
  for (const channel of channels) assert.equal(old.ipc.listenerCount(channel), 1)
  const unrelated = () => {}
  old.ipc.on(channels[0], unrelated)
  old.emit('destroyed')
  assert.deepEqual(old.ipc.listeners(channels[0]), [unrelated])
  for (const channel of channels.slice(1)) assert.equal(old.ipc.listenerCount(channel), 0)
  for (const channel of channels) assert.equal(current.ipc.listenerCount(channel), 1)
  assert.equal(tabs.view('same').webContents, current)
  current.emit('page-title-updated', {}, 'Current')
  current.emit('did-navigate-in-page', {}, current.getURL() + '#new', true)
  assert.equal(tab.title, 'Current')
  assert.equal(tab.url, current.getURL() + '#new')
  assert.deepEqual(history, [['work', 'update', current.getURL()], ['work', 'visit', tab.url]])
  const fullscreen = []
  mocks['./windows'].windows.forTab = id => {
    assert.equal(id, tab.id)
    return { setHtmlFullscreen: (owner, active) => fullscreen.push([owner, active]) }
  }
  const entries = [current.getURL(), tab.url, current.getURL() + '#next'].map(url => ({ url, title: 'Work' }))
  Object.assign(current.navigationHistory, {
    length: () => entries.length, getActiveIndex: () => 1,
    getEntryAtIndex: index => ({ ...entries[index], pageState: 'unsent form fields' })
  })
  current.emit('render-process-gone', {}, { reason: 'crashed', exitCode: 9 })
  assert.deepEqual(fullscreen, [[tab.id, false]])
  assert.deepEqual(releasedPanels, [[tab.id, true]])
  assert(tab.crashed)
  assert.equal(tab.failure.kind, 'crashed')
  const incident = tab.failure
  current.isCrashed = () => true
  current.emit('did-fail-load', {}, -2, 'ERR_FAILED', tab.url, true)
  mocks['./windows'].windows.detachView = view => assert.equal(view.webContents, current)
  current.emit('destroyed')
  assert.equal(tab.failure, incident)
  assert.equal(tab.webContentsId, null)
  assert.deepEqual(tabs.sleptHistory.get(tab.id), { profileId: 'work', index: 1, entries })
  const saved = JSON.parse(store.serialize()).tabs[tab.id]
  assert.equal(saved.crashed, false)
  assert.ok(!('failure' in saved))
  tab.profileId = 'default'
  tabs.pruneDetachedState()
  assert.equal(tabs.sleptHistory.has(tab.id), false)
  assert.equal(tab.failure, undefined)
}

function checkClosingWindow(baseline) {
  const { store } = load('store')
  store.state = structuredClone(baseline)
  const { windows } = load('windows')
  const { tabs } = store.state
  const closing = { kind: 'main', id: 1, win: { isDestroyed: () => false }, isShowing: () => false }
  const alive = { ...closing, id: 2, state: { activeSpaceId: tabs.tab1.spaceId, profileId: 'work' } }
  // onClose already removed state, but the native closed event hasn't retired the controller.
  windows.all().push(closing, alive)
  windows.setFocused(closing)
  assert.equal(windows.focused(), alive)
  assert.equal(windows.anyMain(), alive)
  assert.equal(windows.forTab('tab1'), alive)
  assert.equal(windows.forTab('tab0'), alive)
  tabs.transient = { ...tabs.tab1, id: 'transient', windowScope: closing.id }
  assert.equal(windows.forTab('transient'), null)
  alive.win = { isDestroyed: () => true }
  assert.equal(windows.focused(), null)
  assert.equal(windows.anyMain(), null)
  assert.equal(windows.forTab('tab0'), null)
}

function checkRecentProfiles(baseline) {
  const { store } = load('store')
  store.state = structuredClone(baseline)
  const { BrowserWindowController } = load('windows')
  const { rememberTab } = BrowserWindowController.prototype
  mocks['./urls'] = mocks['@shared/urls']
  const { recentResults } = load('../shared/recentTabs')
  const { tabs } = store.state
  const win = { ...store.state.lastSession, kind: 'main', profileId: 'work', id: 1 }
  const ids = state => recentResults(state, { ...win, ...state.lastSession }).map(row => row.tabId)
  tabs.tab0.lastActiveAt = 0
  tabs.earlier = { ...tabs.tab1, id: 'earlier', lastActiveAt: 1 }
  tabs.tab1.lastActiveAt = 2
  rememberTab(win, 'earlier')
  rememberTab(win, 'tab1')
  for (let i = 0; i < 33; i++) {
    const id = 'personal-' + i
    tabs[id] = { ...tabs.tab0, id, lastActiveAt: 3 + i }
    rememberTab(win, id)
  }
  rememberTab(win, 'tab1')
  tabs.private = { ...tabs.tab1, id: 'private', windowScope: 2 }
  win.mru.push('private')
  store.rememberWindow(win)
  assert.equal(win.mru.filter(id => tabs[id].profileId === 'default').length, 30)
  assert.deepEqual(ids(store.state), ['earlier'])
  for (const legacy of [false, true]) {
    const data = JSON.parse(store.serialize())
    if (legacy) delete data.lastSession.mru
    save(data)
    const next = load('store').store
    next.load()
    assert.deepEqual(ids(next.state), ['earlier'])
    assert.equal(next.state.lastSession.mru.length, 32)
    assert.equal(next.state.lastSession.mru.includes('private'), false)
    assert.deepEqual(next.state.lastSession.mru.slice(0, 3), ['tab1', 'personal-32', 'personal-31'])
  }
}

async function checkSharedCloseVeto() {
  const { store, newTab } = load('store')
  store.state.settings.onboarded = true
  for (const id of ['first', 'row', 'copy']) store.state.tabs[id] = newTab({ id, profileId: 'default' })
  Object.assign(store.state.tabs.copy, { sharedTabId: 'row', windowScope: 2 })
  let focused = 'first'
  const owner = {
    kind: 'main', win: { isDestroyed: () => false }, state: { profileId: 'default', activeSpaceId: 'home' },
    focusedTabId: () => focused, activeTabId: () => focused === 'copy' ? 'row' : focused,
    pageId: id => id === 'row' ? 'copy' : id, overlayKind: () => null
  }
  const events = []
  let discard = false
  mocks['./windows'] = { windows: { all: () => [owner] } }
  mocks['./webPrompt'] = { confirmDiscardDrafts: () => { events.push('prompt'); return discard } }
  mocks['./translate'] = { undoRevert: () => { events.push('undo'); return true } }
  const { tabs } = load('tabs')
  const { runCommand } = load('commands')
  tabs.views.set('first', { webContents: Object.assign(new EventEmitter(), { isDestroyed: () => false, isCrashed: () => false }) })
  tabs.inspectBeforeUnload = async () => false
  tabs.liveStates.set('copy', { formEdited: true })
  tabs.closeTab = id => { events.push(id); focused = 'copy' }
  // The first close queues the remaining shortcuts. The shared draft veto is synchronous.
  await Promise.all(['tab.close', 'tab.close', 'tab.close', 'tab.undo'].map(id => runCommand(owner, id)))
  assert.deepEqual(events, ['first', 'prompt'], 'Cancel must drop every queued close and undo')
  discard = true
  await runCommand(owner, 'tab.close')
  assert.deepEqual(events, ['first', 'prompt', 'prompt', 'row'], 'A fresh close still works after Cancel')
}

function checkWindowSnapshots(baseline) {
  const data = structuredClone(baseline)
  data.settings.onboarded = true
  save(data)
  const { store, newTab } = load('store')
  store.load()
  const s = store.state
  const home = s.spaces[0].id
  const personal = { id: 5, kind: 'main', profileId: 'default', activeSpaceId: home, activeTabBySpace: { [home]: 'tab0', work: 'tab1' },
    mru: ['tab0', 'transient', 'tab1'], sidebarCollapsed: false, peekTabId: 'transient', focusedTabId: 'tab0' }
  const office = { id: 9, kind: 'main', profileId: 'work', activeSpaceId: 'work', activeTabBySpace: { work: 'tab1', [home]: 'transient' },
    mru: ['tab1', 'transient'], sidebarCollapsed: true, peekTabId: null, focusedTabId: 'tab1' }
  s.tabs.transient = newTab({ id: 'transient', url: 'https://secret.example/', windowScope: 5, profileId: 'default' })
  s.windows = {
    5: personal, 9: office,
    10: { ...personal, id: 10, kind: 'little', activeSpaceId: 'transient-space' },
    11: { ...office, id: 11, kind: 'incognito', activeSpaceId: 'transient-private' }
  }
  const left = { x: -1200, y: 70, width: 1150, height: 650 }
  const right = { x: 100, y: 80, width: 1000, height: 790 }
  store.rememberPlacement(personal, left, true)
  store.rememberPlacement(office, right, true)
  store.rememberPlacement(personal, { ...left, height: 720 })
  store.rememberPlacement(s.windows[11], left, true)
  store.rememberWindow(personal, left)
  store.persistNow(true)
  const read = () => JSON.parse(fs.readFileSync(file, 'utf8'))
  const saved = read()
  assert.equal(saved.lastSession.activeSpaceId, home, 'Clean exit selection stays independent of crash metadata')
  assert.deepEqual(saved.recoveryWindows.map(row => row.activeSpaceId), ['work', home])
  assert.deepEqual(saved.recoveryWindows.map(row => row.bounds), [right, { ...left, height: 720 }])
  assert.deepEqual(saved.recoveryWindows[0].mru, ['tab1'])
  assert.equal(saved.recoveryWindows[0].activeTabBySpace[home], null)
  assert.ok(!JSON.stringify(saved).includes('transient'))
  assert.ok(!JSON.stringify(saved).includes('secret.example'))
  assert.ok(!saved.recoveryWindows.some(row => 'id' in row || 'peekTabId' in row))
  assert.ok(!('recoveryWindows' in JSON.parse(store.serialize())), 'Recovery metadata is local to the app')
  const forged = { ...saved.recoveryWindows[0], activeTabBySpace: { work: 'tab0' }, bounds: { ...right, x: null }, mru: ['missing', 'tab1', 'tab1'] }
  save({ ...saved, recoveryWindows: [null, {}, { ...forged, kind: 'incognito' }, { ...forged, profileId: 'default' },
    { ...forged, activeSpaceId: 'removed' }, { ...forged, activeTabBySpace: [] }, forged] })
  const damaged = load('store').store
  damaged.load()
  assert.equal(damaged.recoveryWindows.length, 1)
  assert.equal(damaged.recoveryWindows[0].activeTabBySpace.work, null)
  assert.equal(damaged.recoveryWindows[0].bounds, null)
  assert.deepEqual(damaged.recoveryWindows[0].mru, ['tab1'])
  assert.ok(!('recoveryWindows' in damaged.stateFor({})), 'No recovery metadata on an IPC snapshot')

  // Simulate interruption between startup and a decision, including another state write while the pane is blank.
  save(saved)
  const marker = join(dir, 'SessionRunning')
  fs.writeFileSync(marker, '', { mode: 0o600, flag: 'wx' })
  const start = () => {
    const next = load('store').store
    next.load()
    const s = next.state
    const shell = { session: { isPersistent: () => true }, isDestroyed: () => false, send() {} }
    const windows = { shownElsewhere: () => new Set(), createMain: () => assert.fail('Window opened before Restore') }
    mocks['./windows'] = { windows }
    const recovery = load('startupRecovery')
    assert.ok(recovery.beginSession())
    const owner = {
      id: 1, kind: 'main', win: Object.assign(new EventEmitter(), { isDestroyed: () => false }), shell: { webContents: shell },
      state: s.windows[1] = { ...office, id: 1, activeTabBySpace: {}, focusedTabId: null },
      activeTabId: () => null, overlayKind: () => null
    }
    assert.equal(s.lastSession.activeSpaceId, 'work')
    next.rememberPlacement(owner.state, right, true)
    recovery.offerStartupRecovery(owner)
    return { next, request: action => recovery.startupRecovery(shell, action) }
  }
  const undecided = start()
  assert.equal(undecided.request('check'), true)
  undecided.next.persistNow(true)
  assert.deepEqual(read().recoveryWindows, saved.recoveryWindows)
  const repeated = start()
  assert.equal(repeated.request('check'), true)
  repeated.request('dismiss')
  assert.deepEqual(read().lastSession.activeTabBySpace, {})
  assert.deepEqual(JSON.parse(fs.readFileSync(file + '.bak', 'utf8')), read(), 'The backup must respect Keep Blank')
  const declined = start()
  assert.equal(declined.request('check'), false, 'Keep Blank survives another interruption')
  assert.deepEqual(Object.keys(declined.next.state.tabs), ['tab0', 'tab1'])
  mocks.electron.app.emit('quit', {}, 0)
  assert.ok(!fs.existsSync(marker))

  store.update(s => { delete s.windows[9] })
  store.persistNow(true)
  assert.deepEqual(read().recoveryWindows.map(row => row.activeSpaceId), [home])
  store.update(s => { s.settings.restoreSession = false })
  store.persistNow(true)
  assert.deepEqual(read().recoveryWindows, [])
}

function checkDisplays() {
  const primary = { x: 0, y: 25, width: 1440, height: 900 }
  const displays = [
    { workArea: primary, scaleFactor: 2 },
    { workArea: { x: -1600, y: -300, width: 1600, height: 1000 }, scaleFactor: 1 },
    { workArea: { x: 100, y: 1000, width: 1300, height: 800 }, scaleFactor: 1.5 }
  ]
  mocks.electron.screen = { getPrimaryDisplay: () => displays[0], getAllDisplays: () => displays }
  const stop = new Error('Window options captured')
  let captured
  mocks.electron.BaseWindow = class {
    constructor({ x, y, width, height }) {
      captured = { x, y, width, height }
      throw stop
    }
  }
  const { BrowserWindowController } = load('windows')
  function place(bounds, expected) {
    assert.throws(() => new BrowserWindowController('main', { bounds }), error => error === stop)
    assert.deepEqual(captured, expected)
  }
  const left = { x: -1350, y: -100, width: 1000, height: 700 }
  const below = { x: 150, y: 1010, width: 1000, height: 700 }
  const partial = { x: -500, y: 120, width: 1000, height: 700 }
  place(left, left)
  place(below, below)
  place(partial, partial)
  displays.splice(1)
  place(left, { x: 220, y: 125, width: 1000, height: 700 })
  place(below, { x: 220, y: 125, width: 1000, height: 700 })
  place(partial, partial)
  place({ x: 1440, y: 125, width: 1800, height: 1024 }, primary)
}

function checkSidebarRecovery() {
  const { store, newTab } = load('store')
  store.load()
  const s = store.state
  const home = s.spaces[0]
  s.profiles.push({ id: 'work', name: 'Work', partition: 'persist:profile-work' })
  const space = { ...home, id: 'desk', profileId: 'work', name: 'Studio', arcSpaceId: 'source-space', pinnedOpen: false }
  s.spaces.push(space)
  const row = { spaceId: space.id, profileId: space.profileId }
  const folder = { id: 'root', name: 'Project', parentId: null, open: true, spaceId: space.id, order: 2 }
  s.folders.root = folder
  s.folders.child = { ...folder, parentId: 'root', id: 'child', name: 'Docs' }
  s.tabs.one = newTab({ ...row, id: 'one', url: 'https://current.test/', savedUrl: 'https://saved.test/', location: 'pinned', folderId: 'child', live: true, webContentsId: 200 })
  s.tabs.two = newTab({ ...row, id: 'two', url: 'https://two.test/', customTitle: 'Notes' })
  s.tabs.one.arcItemId = 'source-tab'
  s.folders.root.arcItemAliases = ['source-folder']
  for (const id of ['one', 'two']) s.tabs[id].splitId = 'pair'
  s.splits.pair = { id: 'pair', tabIds: ['one', 'two'], direction: 'row', sizes: [.4, .6] }
  s.tabs.transient = newTab({ ...row, id: 'transient', windowScope: 8, url: 'https://transient.test/' })
  s.tabs.unsafe = newTab({ ...row, id: 'unsafe', url: 'https://u:p@secret.test/' })
  s.tabs.internal = newTab({ ...row, id: 'internal', url: 'openarc://settings' })
  store.captureSpace(space.id)
  store.update(state => {
    state.spaces.pop()
    state.tabs = {}
    state.folders = {}
    state.splits = {}
  })
  assert(!store.serialize().includes('sidebarRecovery'))
  const copy = JSON.parse(store.serialize(true))
  const local = JSON.stringify(copy.sidebarRecovery)
  assert(local && !/transient|secret.test|openarc:|webContentsId|current.test/.test(local))
  assert(!JSON.stringify(store.state).includes('saved.test'))
  const original = copy.sidebarRecovery[0]
  copy.sidebarRecovery.unshift(null, {}, { ...original, time: Date.now() - 31 * 86400000 }, { ...original, tabs: [null] })
  save(copy)
  const restored = load('store').store
  restored.load()
  assert.equal(restored.sidebarPoints().length, 1)
  const [point] = restored.sidebarPoints()
  assert.deepEqual([point.profileId, point.spaces, point.folders, point.tabs], ['work', 1, 2, 2])
  const next = restored.state
  next.tabs.two = newTab({ ...row, id: 'two', profileId: home.profileId, spaceId: home.id, url: 'https://new.test/' })
  assert(!restored.restoreSidebar(point), 'Stale confirmation')
  delete next.tabs.two
  assert(restored.restoreSidebar(point))
  assert.equal(next.tabs.one.url, 'https://saved.test/')
  assert.equal(next.tabs.one.live, false)
  assert.equal(next.tabs.one.webContentsId, null)
  assert.equal(next.tabs.one.folderId, 'child')
  assert.equal(next.tabs.one.arcItemId, 'source-tab')
  assert.deepEqual(next.folders.root.arcItemAliases, ['source-folder'])
  assert.equal(next.spaces.at(-1).arcSpaceId, 'source-space')
  assert.equal(next.spaces.at(-1).pinnedOpen, false)
  assert.equal(next.folders.child.parentId, 'root')
  assert.equal(next.tabs.two.customTitle, 'Notes')
  assert.deepEqual(next.splits.pair.sizes, [.4, .6])
  assert.equal(next.spaces.at(-1).name, 'Studio')
  assert.equal(next.spaces.at(-1).profileId, 'work')
  assert(!restored.restoreSidebar(point))
  restored.action(() => { delete next.tabs.one })
  const [pin] = restored.sidebarPoints()
  assert.equal(pin.tabs, 1)
  next.spaces.at(-1).profileId = home.profileId
  assert(!restored.restoreSidebar(pin))
  next.spaces.at(-1).profileId = 'work'
  restored.forgetSidebar('default')
  restored.forgetSidebar('work', undefined, pin.time + 1)
  restored.forgetSidebar('work', new Set(['https://unrelated.test/']))
  assert.equal(restored.sidebarPoints()[0].id, pin.id)
  restored.forgetSidebar('work', new Set(['https://saved.test']))
  assert(!restored.restoreSidebar(pin))
  assert(!restored.serialize(true).includes('saved.test'))
  for (let i = 0; i < 12; i++) {
    const id = 'pin' + i
    next.tabs[id] = newTab({ ...row, id, location: 'pinned', url: 'https://pin.test/' + i })
    restored.action(() => { delete next.tabs[id] })
  }
  assert.equal(restored.sidebarPoints().length, 10)
  assert(!restored.serialize(true).includes('https://pin.test/0"'))
  restored.captureSpace(space.id)
  next.profiles.pop()
  restored.commitProfileDeletion('work')
  for (const path of [file, file + '.bak']) assert(!fs.readFileSync(path, 'utf8').includes('sidebarRecovery'))
  fs.rmSync(file)
  fs.rmSync(file + '.bak')
}

async function run() {
  mocks['@shared/sidebar'] = load('../shared/sidebar')
  mocks['@shared/linkRouting'] = load('../shared/linkRouting')
  load('tabHistory')
  checkSidebarRecovery()
  const { store, newTab, DEFAULT_SETTINGS } = load('store')
  store.load()
  const s = store.state
  s.settings.siteZoom['fresh.example.test'] = 2
  assert.deepEqual(DEFAULT_SETTINGS.siteZoom, {})
  const home = s.spaces[0]
  s.profiles.push({ id: 'work', name: 'Work', partition: 'persist:profile-work', blockedPermissions: [], allowPopups: false })
  s.spaces.push({ ...home, id: 'work', name: 'Work', profileId: 'work' })
  for (const [i, space] of s.spaces.entries()) {
    const tab = newTab({ url: 'https://' + i + '.example.test', spaceId: space.id, profileId: space.profileId, id: 'tab' + i })
    s.tabs[tab.id] = tab
  }
  const bounds = { x: -1210, y: 50, width: 1050, height: 770 }
  store.rememberWindow({ kind: 'main', activeSpaceId: 'work', activeTabBySpace: { work: 'tab1' }, mru: ['tab1'], sidebarCollapsed: true }, bounds)
  const baseline = JSON.parse(store.serialize())
  s.tabs.private = newTab({ id: 'private', profileId: 'work', url: 'https://private.example.test', windowScope: 7 })
  s.lastSession.mru.push('private')
  s.lastSession.activeTabBySpace[home.id] = 'private'
  assert(!store.serialize().includes('private'))
  checkDisplays()
  checkClosingWindow(baseline)
  checkRecentProfiles(baseline)

  function restore(change) {
    const data = structuredClone(baseline)
    change(data)
    save(data)
    const next = load('store').store
    next.load()
    return next.state
  }

  const mixed = { mode: 'any', conditions: [{ match: 'domain', value: '*.example.test' }, { match: 'domain', value: 'team.test' }], destination: 'space:work' }
  const legacyRoutes = restore(data => {
    data.settings.linkRouting = { routes: [mixed, { ...mixed, destination: 'space:deleted' }] }
  })
  assert.deepEqual(legacyRoutes.settings.linkRouting.routes, [mixed])
  assert.equal(mocks['@shared/linkRouting'].linkDestination('https://team.test/', legacyRoutes.settings, legacyRoutes.spaces), 'space:work')
  const oldDefaults = restore(data => {
    delete data.profiles[1].allowPopups
    delete data.profiles[1].blockedPermissions
    data.settings.blockedPermissions = ['camera']
    data.settings.allowPopups = true
  })
  assert.deepEqual(oldDefaults.profiles[1].blockedPermissions, ['camera'])
  assert.notEqual(oldDefaults.profiles[1].blockedPermissions, oldDefaults.settings.blockedPermissions)
  assert.equal(oldDefaults.profiles[1].allowPopups, true)
  const draft = restore(data => {
    data.spaces.push({ ...data.spaces[1], id: 'draft', draft: true, returnTo: 'work' })
    data.lastSession.activeSpaceId = 'draft'
  })
  assert.deepEqual(draft.lastSession, baseline.lastSession)
  assert.deepEqual(draft.lastSession.bounds, bounds)
  assert.deepEqual(draft.spaces, baseline.spaces)
  const repaired = restore(data => {
    data.tabs.private = { ...data.tabs.tab1, url: 'https://private.example.test', windowScope: 10 }
    data.tabs.tab1.savedUrl = 'https://saved.example.test'
    delete data.tabs.tab1.url
    data.tabs.tab1.spaceId = home.id
    data.lastSession.bounds = { x: null, y: 'bad', width: -1, height: 0 }
    data.lastSession.mru = ['missing', 'private', 'tab0', 'tab0']
    data.lastSession.activeTabBySpace[home.id] = 'private'
    data.settings.proxy = null
    data.settings.spellcheckLanguages = null
    delete data.spaces[0].theme
  })
  assert.deepEqual(Object.keys(repaired.tabs), ['tab0', 'tab1'])
  assert.equal(repaired.tabs.tab1.url, 'https://saved.example.test')
  assert.equal(repaired.tabs.tab1.spaceId, 'work')
  assert.equal(repaired.tabs.tab1.profileId, 'work')
  assert.equal(repaired.lastSession.bounds, null)
  assert.equal(repaired.lastSession.activeTabBySpace[home.id], null)
  assert.deepEqual(repaired.lastSession.mru, ['tab1', 'tab0'])
  assert.deepEqual(repaired.settings.proxy, baseline.settings.proxy)
  assert.deepEqual(repaired.settings.spellcheckLanguages, [])
  assert.deepEqual(repaired.spaces[0].theme, home.theme)

  const labels = restore(data => {
    data.profiles[0].name = []
    data.profiles[1].name = '  Design & QA  '
    delete data.spaces[0].name
    data.spaces[0].icon = { type: 'missing' }
    Object.assign(data.spaces[1], { name: '  R&D  ', icon: 'icon:Rocket' })
    data.folders.bad = { name: {}, customIcon: [], spaceId: 'work' }
    data.folders.good = { name: '资料', customIcon: '📁', spaceId: 'work' }
    Object.assign(data.tabs.tab1, { splitId: 'pair', title: {}, customTitle: [], favicon: 42, customIcon: true, savedTitle: {}, savedUrl: {} })
    data.tabs.sibling = { ...data.tabs.tab1, title: 'Page', customTitle: '  My tab  ', customIcon: 'icon:Star', savedTitle: 'Original' }
    Object.assign(data.tabs.tab1, { crashed: true, failure: { id: 4, kind: 'crashed' } })
    data.tabs.sibling.failure = { id: 5, kind: 'unresponsive' }
    data.splits.pair = { tabIds: ['tab1', 'sibling'], title: {} }
    data.archive.push({ id: 'a', url: data.tabs.tab1.url, profileId: 'work', title: {}, favicon: [], reopen: { id: 'closed', customTitle: {}, customIcon: 12 } })
  })
  const { spaceLabel } = load('../shared/spaceIcons')
  assert.deepEqual(labels.profiles.map(p => p.name), ['Default', '  Design & QA  '])
  assert.deepEqual(labels.spaces.map(sp => spaceLabel(sp, '  ').replaceAll('&', '&&')), ['New Space', '  R&&D  '])
  assert.equal(labels.spaces[1].icon, 'icon:Rocket')
  assert.equal(labels.folders.bad.name, 'New Folder')
  assert.equal(labels.folders.bad.customIcon, undefined)
  assert.equal(labels.folders.good.name, '资料')
  assert.equal(labels.folders.good.customIcon, '📁')
  assert.equal(labels.splits.pair.title, undefined)
  assert.deepEqual(labels.splits.pair.tabIds, ['tab1', 'sibling'])
  const bad = labels.tabs.tab1
  assert.equal(bad.url, baseline.tabs.tab1.url)
  assert.deepEqual([bad.title, bad.favicon, bad.customTitle, bad.customIcon, bad.savedTitle, bad.savedUrl], ['', null, null, undefined, null, null])
  const good = labels.tabs.sibling
  assert.deepEqual([bad.crashed, bad.failure, good.failure], [false, undefined, undefined])
  assert.deepEqual([good.title, good.customTitle, good.customIcon, good.savedTitle], ['Page', '  My tab  ', 'icon:Star', 'Original'])
  const archived = labels.archive[0]
  assert.deepEqual([archived.title, archived.favicon, archived.reopen.customTitle, archived.reopen.customIcon], ['', null, null, undefined])
  assert.equal(labels.lastSession.activeTabBySpace.work, 'tab1')
  const emptyNames = restore(data => {
    data.profiles[1].name = '  '
    data.spaces[1].name = '  '
    data.archive.push({ id: 'broken', profileId: 'work', url: {}, reopen: 'unknown' })
  })
  assert.equal(emptyNames.profiles[1].name, 'Recovered Profile')
  assert.equal(emptyNames.spaces[1].name, 'New Space')
  assert.equal(emptyNames.archive[0].url, 'about:blank')
  assert.equal(emptyNames.archive[0].reopen, undefined)

  const invalid = restore(data => Object.assign(data.settings, {
    searchEngine: 'constructor', sidebarPosition: 'center', sidebarWidth: -1, frameGap: -2, swipeThreshold: '50', frameRadius: null,
    archiveAfter: 'unknown', archiveLittleArcsAfter: 'soon', thirdPartyCookies: 'removed', hibernateAfterMinutes: -1,
    defaultZoom: -1, fontSize: -1, siteZoom: { 'legit.test': 3, 'broken.test': '1' }, translateNeverLanguages: 4,
    pipPlacement: { x: 'missing', width: -1, height: 0 }, callPipPlacement: { width: 333, height: 260, x: -80, y: 45 }
  })).settings
  for (const key of ['searchEngine', 'sidebarPosition', 'sidebarWidth', 'frameGap', 'frameRadius', 'swipeThreshold', 'thirdPartyCookies', 'hibernateAfterMinutes', 'defaultZoom', 'fontSize', 'translateNeverLanguages', 'pipPlacement']) assert.equal(invalid[key], DEFAULT_SETTINGS[key], key)
  assert.equal(invalid.archiveAfter, 'never')
  assert.equal(invalid.archiveLittleArcsAfter, 'never')
  assert.deepEqual(invalid.siteZoom, { 'legit.test': 3 })
  assert.equal(invalid.callPipPlacement.x, -80)
  assert.ok(mocks['@shared/urls'].normalizeInput('a quick search', invalid.searchEngine).includes('google.com'))
  const customized = restore(data => Object.assign(data.settings, { searchEngine: 'kagi', translateNeverLanguages: ['en', null], frameGap: 0, frameRadius: 0, swipeThreshold: 80 })).settings
  assert.equal(customized.searchEngine, 'kagi')
  assert.deepEqual(customized.translateNeverLanguages, ['en'])
  assert.deepEqual([customized.frameGap, customized.frameRadius, customized.swipeThreshold], [0, 0, 80])

  const orphaned = restore(data => { data.spaces.pop() })
  assert.equal(orphaned.tabs.tab1.profileId, 'work')
  assert.equal(orphaned.spaces.find(sp => sp.id === orphaned.tabs.tab1.spaceId)?.profileId, 'work')

  for (const sizes of [undefined, [-1, 2], [0, 0], [null, 4], [30, 70], [0.25, 0.75]]) {
    const split = restore(data => {
      data.tabs.tab1.splitId = 'sp'
      data.tabs.tab2 = { ...data.tabs.tab1, id: 'tab2' }
      data.splits.sp = { id: 'sp', direction: 'row', sizes, tabIds: ['tab1', 'tab2'] }
    }).splits.sp
    assert.deepEqual(split.tabIds, ['tab1', 'tab2'])
    assert.deepEqual(split.sizes, sizes?.[0] === 30 ? [0.3, 0.7] : sizes?.[0] === 0.25 ? sizes : [0.5, 0.5])
  }

  const scattered = restore(data => {
    data.spaces.push({ ...data.spaces[1], id: 'other' })
    data.tabs.tab1.splitId = 'pair'
    data.tabs.star = { ...data.tabs.tab1, id: 'star', location: 'favorite', spaceId: null }
    data.tabs.stray = { ...data.tabs.tab1, id: 'stray', spaceId: 'other' }
    data.splits.pair = { id: 'pair', direction: 'row', tabIds: ['star', 'tab1', 'stray'], sizes: [0.25, 0.5, 0.25] }
    data.lastSession.activeTabBySpace = { work: 'star', other: 'star' }
  })
  assert.deepEqual(scattered.splits.pair.tabIds, ['star', 'tab1'])
  assert.equal(scattered.tabs.stray.splitId, null)
  assert.equal(scattered.tabs.stray.spaceId, 'other')
  assert.deepEqual(scattered.lastSession.activeTabBySpace, { work: 'star', other: null })

  const legacy = restore(data => {
    delete data.lastSession.mru
    delete data.tabs.tab1.id
    delete data.tabs.tab1.windowScope
    delete data.settings.secureDns
    delete data.profiles[0].partition
    delete data.tabs.tab0.profileId
    delete data.tabs.tab0.spaceId
    delete data.tabs.tab0.location
    data.lastSession.activeTabBySpace[home.id] = ['tab0']
    data.settings.preferredLanguages = ['fr', null, 3]
    delete data.downloads
  })
  assert.equal(legacy.tabs.tab1.windowScope, null)
  assert.equal(legacy.tabs.tab1.id, 'tab1')
  assert.equal(legacy.tabs.tab0.location, 'today')
  assert.equal(legacy.tabs.tab0.spaceId, home.id)
  assert.equal(legacy.lastSession.activeTabBySpace[home.id], null)
  assert.equal(legacy.profiles[0].partition, 'persist:profile-default')
  assert.deepEqual(legacy.settings.preferredLanguages, ['fr'])
  assert.deepEqual(legacy.lastSession.mru, ['tab1', 'tab0'])
  assert.deepEqual(legacy.settings.secureDns, baseline.settings.secureDns)
  for (const value of [null, false, 12, {}, []]) {
    const settings = restore(data => Object.assign(data.settings, { archiveAfter: value, archiveLittleArcsAfter: value })).settings
    assert.equal(settings.archiveAfter, 'never')
    assert.equal(settings.archiveLittleArcsAfter, 'never')
  }
  const preTimers = restore(data => {
    delete data.settings.archiveAfter
    delete data.settings.archiveLittleArcsAfter
  })
  assert.equal(preTimers.settings.archiveAfter, DEFAULT_SETTINGS.archiveAfter)
  assert.equal(preTimers.settings.archiveLittleArcsAfter, DEFAULT_SETTINGS.archiveLittleArcsAfter)
  const shared = restore(data => {
    data.profiles[1].partition = data.profiles[0].partition
    data.profiles.reverse()
    delete data.tabs.tab1.profileId
  })
  assert.deepEqual(shared.profiles.map(p => p.partition), ['persist:profile-default', 'persist:profile-work'])
  assert.equal(shared.tabs.tab1.profileId, 'work')
  const missingDefault = restore(data => data.profiles.shift())
  assert.deepEqual(missingDefault.profiles.map(p => p.id), ['default', 'work'])
  assert.equal(missingDefault.tabs.tab0.profileId, 'default')
  assert.equal(missingDefault.tabs.tab1.profileId, 'work')
  const missingOwner = restore(data => {
    data.profiles.pop()
    data.tabs.star = { ...data.tabs.tab1, id: 'star', location: 'favorite', spaceId: null }
    data.tabs.private = { ...data.tabs.tab1, id: 'private', profileId: 'private', windowScope: 10 }
    data.archive.push({ id: 'closed', profileId: 'work' })
    data.downloads.push({ id: 'transfer', profileId: 'work' })
  })
  assert.equal(missingOwner.profiles.length, 2)
  const recovered = missingOwner.profiles[1]
  assert.match(recovered.id, /^[a-f0-9]{12}$/)
  assert.equal(recovered.partition, 'persist:profile-' + recovered.id)
  for (const item of [missingOwner.spaces[1], missingOwner.tabs.tab1, missingOwner.tabs.star, missingOwner.archive[0], missingOwner.downloads[0]]) assert.equal(item.profileId, recovered.id)
  assert.equal(recovered.archiveAfter, 'never')
  assert.equal(missingOwner.lastSession.activeTabBySpace.work, 'tab1')
  const loneFavorite = restore(data => {
    data.tabs.star = { ...data.tabs.tab1, id: 'star', profileId: 'abbaccddeeff', location: 'favorite', spaceId: null }
    data.pendingProfileDeletions = ['abbaccddeeff']
  })
  assert.notEqual(loneFavorite.tabs.star.profileId, 'default')
  assert.notEqual(loneFavorite.tabs.star.profileId, 'abbaccddeeff')
  assert.ok(loneFavorite.spaces.some(sp => sp.profileId === loneFavorite.tabs.star.profileId))
  const malformed = restore(data => {
    data.profiles.push({ id: 'WORK', name: 'Other' }, { id: '../bad', name: 'Old' })
    data.tabs.other = { ...data.tabs.tab1, id: 'other', profileId: 'WORK' }
    data.tabs.old = { ...data.tabs.tab1, id: 'old', profileId: '../bad' }
  })
  assert.equal(new Set(malformed.profiles.map(p => p.partition.toLowerCase())).size, 4)
  assert.equal(malformed.tabs.tab1.profileId, 'work')
  for (const id of ['other', 'old']) assert.match(malformed.tabs[id].profileId, /^[a-f0-9]{12}$/)
  save({ settings: { onboarded: true } })
  const { store: seed, DEFAULT_SETTINGS: settings } = load('store')
  seed.load()
  assert.equal(seed.state.settings.onboarded, true)
  seed.state.settings.siteZoom['seed.example.test'] = 2
  assert.deepEqual(settings.siteZoom, {})
  await checkReset(seed)

  save(baseline, '.bak')
  const log = console.error
  const errors = []
  try {
    console.error = msg => errors.push(msg)
    for (const field of ['profiles', 'spaces']) {
      const recovered = restore(data => data[field].push({ ...data[field][0] }))
      assert.deepEqual(recovered[field], baseline[field])
      assert.deepEqual(JSON.parse(JSON.stringify(recovered.tabs)), baseline.tabs)
      assert.equal(fs.existsSync(file), false)
    }
  } finally {
    console.error = log
  }
  assert.deepEqual(errors, ['Failed to load session', 'Failed to load session'])
  checkDetachedEvents()
  checkWindowSnapshots(baseline)
  await checkSharedCloseVeto()
  console.log('Recovery of interrupted windows, draft Spaces, labels and icons, tab ownership, stale page events, window bounds, split sizes, settings and backup passed')
}
run().finally(() => fs.rmSync(dir, { recursive: true, force: true }))
