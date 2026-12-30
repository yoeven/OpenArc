// Compare the incremental chrome.tabs event path with a forced full refresh. No browser or user profile.
const assert = require('node:assert/strict')
const { EventEmitter } = require('node:events')
const { readFileSync } = require('node:fs')
const ts = require('typescript')

function load(name, mocks = {}) {
  const { outputText } = ts.transpileModule(readFileSync('src/main/' + name + '.ts', 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 }
  })
  const mod = {}
  Function('exports', 'require', outputText)(mod, id => mocks[id] ?? (id.startsWith('node:') ? require(id) : {}))
  return mod
}

async function replay(full, decision) {
  const ses = {}
  const foreign = {}
  const makeWindow = id => ({
    id, kind: id === 4 ? 'incognito' : 'main',
    win: Object.assign(new EventEmitter(), {
      isDestroyed: () => false, isFocused: () => id === 1, isFullScreen: () => false,
      isMinimized: () => false, isMaximized: () => false, isAlwaysOnTop: () => false,
      getBounds: () => ({ x: 0, y: 0, width: 1200, height: 700 })
    }),
    shown: ['t' + id], attached: ['t' + id],
    pageId: key => key, focusedTabId() { return this.shown[0] ?? null },
    shownTabIds() { return this.shown },
    isShowing(key) { return this.attached.includes(key) }
  })
  const windows = [1, 2, 3, 4].map(makeWindow)
  const spaces = Array.from({ length: 20 }, (_, i) => ({ id: 'space' + i, profileId: 'default' }))
  spaces.push({ id: 'work', profileId: 'work' })
  const state = { tabs: {}, spaces, folders: {}, settings: {}, windows: {}, lastSession: { activeTabBySpace: {} } }
  for (const w of windows) {
    const activeSpaceId = 'space' + w.id
    w.state = state.windows[w.id] = { kind: w.kind, profileId: 'default', activeSpaceId, activeTabBySpace: { [activeSpaceId]: w.focusedTabId() } }
  }
  const views = {}
  const view = (tab, session = ses) => ({
    webContents: { id: tab.webContentsId, session, isDestroyed: () => false, getURL: () => tab.url, getZoomFactor: () => tab.zoom },
    getBounds: () => ({ width: 1200, height: 700 })
  })
  for (let i = 1; i <= (decision ? 3 : 1000); i++) {
    const id = 't' + i
    const space = i === 5 ? spaces[20] : spaces[i % 20]
    const tab = state.tabs[id] = {
      id, location: 'today', spaceId: space.id, folderId: null, splitId: null, profileId: space.profileId, live: i <= 30, asleep: i > 30,
      order: i, windowScope: i === 4 ? 4 : null, url: 'https://example.test/docs/' + i, title: 'Page ' + i,
      loading: false, muted: false, audible: false, zoom: 1, lastActiveAt: i, webContentsId: i <= 30 ? i : null
    }
    if (tab.live) views[id] = view(tab, i === 5 ? foreign : ses)
  }
  const listeners = new Set()
  const disposers = []
  const closed = []
  let lookups = 0
  const tabs = {
    view(id) {
      lookups++
      return views[id]
    },
    onOpenedFrom: new Set(), commits: new Map(), keepAwake: new Set(), recentlyClosed: () => closed
  }
  const selection = load('store', { electron: { app: { getVersion: () => '' } }, './tabHistory': load('tabHistory'), '@shared/sidebar': load('../shared/sidebar') })
  Object.assign(selection.store, {
    state, action: fn => fn(), update: fn => fn(state),
    onChange(fn) {
      listeners.add(fn)
      return () => listeners.delete(fn)
    }
  })
  const recovery = load('startupRecovery', { './store': selection, './windows': { windows: { shownElsewhere: () => new Set() } } })
  const mocks = {
    electron: { ipcMain: new EventEmitter() },
    '../store': selection,
    '../startupRecovery': recovery,
    '../windows': { windows: { all: () => windows, byId: id => windows.find(w => w.id === id), focused: () => windows[0] } },
    '../tabs': { tabs }, '@shared/urls': { chromeUrlFor: load('../shared/urls').chromeUrlFor },
    '../extensionAccess': { declaredPermissions: () => ({}) }, './core': { sawLeaving: () => false }
  }
  const mod = load('extapi/tabs', mocks)
  const allowed = { id: 'allowed', url: 'chrome-extension://allowed/' }
  const restricted = { id: 'restricted', url: 'chrome-extension://restricted/' }
  const events = []
  const handlers = {}
  let listening = true
  const ext = mod.setupTabs({
    profileId: 'default', ses, own() {}, handle(name, fn) { handlers[name] = fn }, mapEvent() {}, track() {},
    onDispose(fn) { disposers.push(fn) },
    send(_, name, ...args) {
      if (name === 'webNavigation.onTabReplaced') delete args[0].timeStamp
      events.push([name, ...args])
    },
    sendEach(name, cb) {
      for (const extension of [allowed, restricted]) {
        const args = cb(extension)
        if (args) events.push([name, extension.id, ...args])
      }
    },
    listened: prefix => listening && prefix === 'tabs.', has: extension => extension === allowed, canAccess: () => false, siteAccess: () => undefined
  })
  const emit = (keys, extra = {}) => {
    const entries = { tabs: Object.fromEntries(keys.map(key => [key, state.tabs[key] ?? null])), ...extra }
    if (full) entries.folders = {}
    lookups = 0
    for (const fn of listeners) fn({ set: {}, entries })
  }
  const patch = (key, props) => {
    Object.assign(state.tabs[key], props)
    emit([key])
  }
  const details = id => ext.detailsById(id, allowed)
  if (decision === 'transfer') {
    const event = { extension: allowed }
    const [first, second] = windows
    const manager = mocks['../windows'].windows
    const owners = new Map([['t1', first], ['t2', second]])
    manager.claimView = (dest, key, existing) => {
      assert.equal(existing, views[key])
      owners.set(key, dest)
      for (const win of windows) if (win !== dest) win.attached = win.attached.filter(id => id !== key)
    }
    const prepare = win => {
      win.beforeTabRemoved = key => { win.shown = win.shown.filter(id => id !== key) }
      win.activateTab = key => {
        assert.equal(owners.get(key), win, 'Ordinary activation while the previous window still owns the page clones it')
        assert.ok(!windows.some(w => w !== win && w.shown.includes(key)))
        win.shown = win.attached = [key]
      }
      return win
    }
    prepare(first)
    prepare(second)
    manager.createMain = () => {
      const next = prepare(makeWindow(5))
      next.shown = next.attached = []
      state.windows[next.id] = next.state = { ...second.state, activeTabBySpace: {} }
      windows.push(next)
      return next
    }
    const move = (id, windowId) => handlers['tabs.move'](event, id, { windowId, index: -1 })
    const moved = move(1, 2)
    assert.deepEqual([moved.id, moved.windowId], [1, 2])
    assert.equal(ext.contents(1), views.t1.webContents)
    const created = handlers['windows.create'](event, { tabId: 1 })
    assert.deepEqual(created.tabs.map(t => t.id), [1])
    assert.equal(details(1).windowId, created.id)
    assert.equal(ext.contents(1), views.t1.webContents)
    assert.deepEqual(events.filter(e => e[1] === allowed.id && e[2] === 1).map(e => e[0]), [
      'tabs.onDetached', 'tabs.onAttached', 'tabs.onDetached', 'tabs.onAttached'
    ])
    // An extension-created window must stay open if one of its own rows vetoes unload.
    const owner = manager.byId(created.id)
    let approved = false
    owner.win.close = () => {
      assert.ok(approved)
      delete state.windows[owner.id]
      owner.win.emit('closed')
    }
    tabs.requestClose = async (key, reason, options) => {
      assert.deepEqual([key, reason, options.owner.id], ['t1', 'closed', created.id])
      if (!approved) return
      options.beforeClose?.()
      delete state.tabs[key]
      delete views[key]
    }
    await handlers['windows.remove'](event, created.id)
    assert.equal(handlers['windows.get'](event, created.id).id, created.id)
    assert.equal(details(1).windowId, created.id)
    approved = true
    await handlers['windows.remove'](event, created.id)
    assert.equal(details(1), undefined)
    assert.throws(() => handlers['windows.get'](event, created.id), /No window/)
    assert.equal(events.filter(e => e[0] === 'windows.onRemoved' && e[1] === created.id).length, 1)
    assert.equal(events.find(e => e[0] === 'tabs.onRemoved' && e[2] === 1)[3].isWindowClosing, true)
    for (const dispose of disposers) dispose()
    return
  }
  if (decision === 'shared') {
    // Both windows selected the same ordinary Today row. Only the second document navigated.
    const event = { extension: allowed }
    const second = windows[1]
    second.state.activeSpaceId = 'space1'
    second.state.activeTabBySpace = { space1: 't1' }
    state.tabs.t2.spaceId = 'space1'
    const page = state.tabs.local = {
      ...state.tabs.t1, id: 'local', webContentsId: 10, sharedTabId: 't1', windowScope: 2,
      spaceId: null, order: 100, url: 'https://example.test/second', title: 'Second document'
    }
    views.local = view(page)
    second.pageId = id => id === 't1' ? 'local' : id
    second.shown = second.attached = ['local']
    emit(['local', 't2'], { windows: state.windows })
    const query = filter => handlers['tabs.query'](event, { windowId: 2, ...filter }).map(row => row.id)
    assert.deepEqual(query({ active: true }), [10])
    assert.equal(details(1).active, true)
    assert.equal(details(1).windowId, 1)
    assert.equal(details(10).url, page.url)
    assert.throws(() => handlers['tabs.move'](event, 1, { windowId: 2, index: -1 }), /already has/)
    assert.equal(details(1).windowId, 1)
    assert.equal(details(10).windowId, 2)
    assert.equal(handlers['tabs.update'](event, 10, { pinned: true }).pinned, true)
    assert.equal(state.tabs.t1.savedUrl, page.url)
    assert.equal(state.tabs.t1.savedTitle, page.title)
    assert.equal(state.tabs.t1.url, 'https://example.test/docs/1')
    assert.equal(page.location, 'today')
    assert.equal(details(1).pinned, true)
    assert.deepEqual(query({ pinned: true }), [10])
    assert.deepEqual(query(), [10, 2])
    assert.deepEqual(events.filter(e => e[0] === 'tabs.onUpdated' && e[1] === allowed.id && e[3].pinned).map(e => e[2]).sort(), [1, 10])
    patch('local', { title: 'Second draft' })
    assert.equal(details(10).pinned, true)
    assert.equal(details(10).title, 'Second draft')
    assert.equal(details(1).title, 'Page 1')
    handlers['tabs.update'](event, 1, { pinned: false })
    assert.equal(details(10).pinned, false)
    assert.equal(handlers['tabs.move'](event, 10, { index: -1 }).index, 1)
    assert.ok(state.tabs.t1.order > state.tabs.t2.order)
    assert.deepEqual(query(), [2, 10])
    handlers['tabs.move'](event, 2, { index: -1 })
    assert.deepEqual(query(), [10, 2])
    // Native cancellation keeps the local window and both documents visible to extensions.
    let attempted = 0
    second.win.close = () => { attempted++ }
    await handlers['windows.remove'](event, 2)
    assert.equal(attempted, 1)
    assert.deepEqual(query(), [10, 2])
    assert.equal(handlers['windows.get'](event, 2).id, 2)
    assert.equal(handlers['tabs.update'](event, 10, {}).windowId, 2)
    assert.ok(!events.some(e => e[0] === 'windows.onRemoved' && e[1] === 2))
    const requests = []
    tabs.requestClose = async (key, reason, { owner }) => { requests.push([key, reason, owner.id]) }
    await handlers['tabs.remove'](event, [10, 1])
    assert.deepEqual(requests, [['local', 'closed', 2]], 'A veto covers both IDs of a shared row')
    assert.deepEqual(query(), [10, 2])
    assert.equal(details(1).active, true)
    for (const win of windows.filter(win => win !== second)) {
      delete state.windows[win.id]
      win.win.emit('closed')
    }
    emit([], { windows: state.windows })
    assert.deepEqual(query(), [10, 2, 3], 'The surviving window must not inherit an inaccessible duplicate of its local page')
    assert.equal(details(1), undefined)
    assert.equal(ext.contents(1), undefined)
    assert.equal(ext.contents(10), views.local.webContents)
    assert.equal(details(10).active, true)
    assert.equal(details(10).url, page.url)
    for (const dispose of disposers) dispose()
    return
  }
  if (decision) {
    const owner = windows[0]
    windows.splice(1)
    owner.shown = owner.attached = []
    owner.state.activeTabBySpace = {}
    owner.activeTabId = () => owner.focusedTabId()
    owner.overlayKind = () => null
    owner.activateTab = id => { owner.shown = owner.attached = [id] }
    const sender = { send() {}, isDestroyed: () => false, session: { isPersistent: () => true } }
    owner.shell = { webContents: sender }
    state.settings = { onboarded: true, restoreSession: true }
    state.lastSession = { activeSpaceId: 'space1', activeTabBySpace: { space1: 't1', space2: 't2' } }
    selection.store.updateWindow = (id, change) => {
      change(state.windows[id])
      emit([], { windows: state.windows })
    }
    selection.store.update = change => {
      change(state)
      for (const notify of listeners) notify({ set: { lastSession: state.lastSession }, entries: {} })
    }
    for (const tab of Object.values(state.tabs)) {
      delete views[tab.id]
      Object.assign(tab, { live: false, webContentsId: null })
    }
    Object.assign(state.tabs.t3, { location: 'pinned', asleep: true })
    const event = { extension: allowed }
    const query = filter => handlers['tabs.query'](event, filter)
    const reloaded = []
    tabs.reload = key => reloaded.push(key)
    const saved = query()
    assert.equal(saved.length, 3)
    recovery.offerStartupRecovery(owner)
    assert.equal(recovery.startupRecovery(sender, 'check'), true)
    assert.deepEqual(query(), [])
    for (const { id } of saved) assert.throws(() => handlers['tabs.reload'](event, id), /No tab with id/)
    assert.deepEqual(reloaded, [])
    state.tabs.fresh = { ...state.tabs.t1, id: 'fresh', title: 'Fresh' }
    emit(['fresh'])
    assert.deepEqual(query({ discarded: false }).map(row => row.title), ['Fresh'])
    const mark = events.length
    recovery.startupRecovery(sender, decision)
    const created = events.slice(mark).filter(([name, id]) => name === 'tabs.onCreated' && id === 'allowed')
    assert.deepEqual(created.map(([, , row]) => row.title).sort(), ['Page 1', 'Page 2', 'Page 3'])
    assert.equal(owner.activeTabId(), decision === 'restore' ? 't1' : null)
    assert.deepEqual(query({ discarded: true }).map(row => row.title), ['Page 3'])
    const today = query({ title: 'Page 1' })
    assert.equal(today.length, 1)
    handlers['tabs.reload'](event, today[0].id)
    assert.deepEqual(reloaded, ['t1'])
    for (const dispose of disposers) dispose()
    return
  }
  assert.equal(details(4), undefined)
  assert.equal(details(5), undefined)
  const start = details(6)
  for (let i = 0; i < 20; i++) {
    const title = 'Changed ' + i
    patch('t6', { title })
    if (!full) assert.equal(lookups, 1, 'A title change inspected unrelated tabs')
    assert.deepEqual(events.at(-1), ['tabs.onUpdated', 'allowed', 6, { title }, { ...start, title }])
    assert.deepEqual(details(6), { ...start, title })
  }
  patch('t5', { title: 'Other profile' })
  if (!full) assert.equal(lookups, 0)
  patch('t4', { title: 'Private' })
  assert.equal(events.length, 20)
  tabs.commits.set('t6', 1)
  patch('t6', { url: 'https://page.test/', loading: true })
  patch('t7', { audible: true, muted: true, zoom: 1.5 })
  patch('t6', { loading: false, favicon: 'https://page.test/icon.png' })
  assert.deepEqual(events.filter(e => e[0] === 'tabs.onUpdated' && e[1] === 'restricted' && e[2] === 6).map(e => e[3]), [{ status: 'loading' }, { status: 'complete' }])
  assert.equal(ext.detailsById(6, restricted).url, undefined)

  patch('t2', { location: 'favorite', spaceId: null })
  const owner = state.windows[2]
  owner.activeTabBySpace.space0 = 't2'
  state.lastSession.activeTabBySpace = { ...owner.activeTabBySpace }
  const unpinned = handlers['tabs.update']({ extension: allowed }, 2, { pinned: false })
  assert.equal(unpinned.active, true)
  assert.equal(unpinned.pinned, false)
  assert.equal(state.tabs.t2.location, 'today')
  assert.equal(state.tabs.t2.spaceId, owner.activeSpaceId)
  assert.deepEqual(owner.activeTabBySpace, { space0: null, space2: 't2' })
  assert.deepEqual(state.lastSession.activeTabBySpace, owner.activeTabBySpace)
  state.splits = { saved: { tabIds: ['t12', 't13'] } }
  patch('t13', { splitId: 'saved' })
  patch('t12', { location: 'favorite', spaceId: null, splitId: 'saved' })
  handlers['tabs.update']({ extension: allowed }, 12, { pinned: false })
  assert.equal(state.tabs.t12.spaceId, state.tabs.t13.spaceId)
  assert.equal(state.tabs.t12.splitId, 'saved')
  assert.throws(() => handlers['tabs.update']({ extension: allowed }, 5, { pinned: false }), /No tab with id/)

  patch('t6', { order: 2000 })
  patch('t6', { location: 'pinned', spaceId: 'space0' })
  assert.equal(details(6).pinned, true)
  state.folders.docs = { id: 'docs', parentId: null, spaceId: 'space0', order: 1 }
  state.tabs.t8.location = 'pinned'
  state.tabs.t8.spaceId = 'space0'
  emit(['t8'], { folders: state.folders })
  patch('t6', { folderId: 'docs' })
  assert.ok(details(6).index < details(8).index)
  state.tabs.t2.splitId = state.tabs.t6.splitId = 'pair'
  windows[1].shown = ['t2', 't6']
  emit(['t2', 't6'], { splits: { pair: { tabIds: ['t2', 't6'] } } })
  windows[1].attached = ['t2', 't6']
  patch('t8', { title: 'After native attachment' })
  assert.equal(details(6).windowId, 2)
  windows[1].shown = ['t6', 't2']
  patch('t7', { title: 'After focus change' })
  assert.equal(details(6).active, true)
  assert.equal(details(2).active, false)
  for (const fn of tabs.onOpenedFrom) fn('t6', 't7')
  patch('t7', { title: 'Child' })
  delete views.t6
  patch('t6', { live: false, asleep: true, webContentsId: null })
  assert.equal(details(6).discarded, true)
  state.tabs.t6.webContentsId = 1001
  views.t6 = view(state.tabs.t6)
  patch('t6', { live: true, asleep: false })
  assert.equal(details(6).id, 1001)
  assert.equal(details(7).openerTabId, 1001)
  assert.equal(events.filter(e => e[0] === 'tabs.onReplaced' && e[1] === 'allowed').length, 1)

  // The opener still owns this document, and the site it asked for never answered.
  const requested = state.tabs.t15.url
  patch('t15', { uncommitted: true, title: '' })
  assert.deepEqual([details(15).url, details(15).title], ['about:blank', 'about:blank'])
  assert.ok(!JSON.stringify(details(15)).includes(requested))
  patch('t15', { uncommitted: false, title: 'Page 15' })
  assert.equal(details(15).url, requested)

  listening = false
  patch('t9', { title: 'While idle' })
  listening = true
  patch('t10', { title: 'Resumed' })
  assert.equal(details(9).title, 'While idle')
  views.t9.webContents.session = foreign
  patch('t9', { title: 'Wrong session' })
  assert.equal(details(9), undefined)
  views.t10.webContents.session = foreign
  patch('t10', { profileId: 'work', spaceId: 'work' })
  assert.equal(details(10), undefined)
  patch('t11', { windowScope: 4 })
  assert.equal(details(11), undefined)
  patch('t11', { windowScope: null })
  assert.equal(details(11).incognito, false)
  delete views.t6
  patch('t6', { live: false, asleep: false, webContentsId: null })
  assert.equal(details(1001), undefined)
  closed.push({ tab: state.tabs.t7 })
  delete state.tabs.t7
  delete views.t7
  emit(['t7'])
  assert.equal(details(7), undefined)
  assert.equal(events.filter(e => e[0] === 'sessions.onChanged').length, 1)
  for (const event of ['onMoved', 'onAttached', 'onDetached', 'onZoomChange', 'onActivated', 'onRemoved']) {
    assert.ok(events.some(e => e[0] === 'tabs.' + event), event)
  }
  const count = events.length
  ext.ids()
  assert.equal(events.length, count, 'A later full query found stale rows')
  for (const dispose of disposers) dispose()
  for (const w of windows) assert.deepEqual(w.win.eventNames(), [])
  return events
}

async function main() {
  await replay(false, 'transfer')
  console.log('Explicit moves retain the active document. Closing an extension window respects unload decisions.')
  await replay(false, 'shared')
  console.log('Shared documents keep separate IDs, URLs and joint placement. Vetoed windows and tabs remain visible.')
  for (const decision of ['dismiss', 'restore']) await replay(false, decision)
  console.log('Extensions cannot reload dormant saved pages while Restore is pending. Both choices restore tab access.')
  const events = await replay(false)
  const expected = await replay(true)
  assert.equal(events.length, expected.length)
  events.forEach((event, index) => assert.deepEqual(event, expected[index], 'Event ' + index))
  console.log('Extension updates match full projection across 1,000 tabs and 20 Spaces, one view lookup per title change')
}
main().catch(error => {
  console.error(error)
  process.exitCode = 1
})
