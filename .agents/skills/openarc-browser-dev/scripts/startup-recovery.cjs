// Exercise the real startup, recovery and auto-archive paths with a temporary profile and no app or page launches.
const assert = require('node:assert/strict')
const { EventEmitter } = require('node:events')
const fs = require('node:fs')
const { tmpdir } = require('node:os')
const { join } = require('node:path')
const ts = require('typescript')

const root = fs.mkdtempSync(join(tmpdir(), 'oa-startup-recovery-'))
const marker = join(root, 'SessionRunning')
const noop = () => {}
const noEffects = new Proxy({}, { get: () => noop })
const compile = (name, extra = '') => {
  const source = fs.readFileSync('src/main/' + name + '.ts', 'utf8') + '\n' + extra
  const js = ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS } }).outputText
  return Function('exports', 'require', 'process', js)
}
const start = compile('index')
const loadRecovery = compile('startupRecovery')
const loadArchive = compile('archive', 'export {autoArchive}')

function launch({ primary = true, settings = {}, selected = 'page', scope = null, kind = 'main', recoveryWindows, storageResult } = {}) {
  const app = Object.assign(new EventEmitter(), {
    commandLine: { hasSwitch: key => key === 'user-data-dir', getSwitchValue: () => '', appendSwitch: noop },
    enableSandbox: noop, setName: noop, quit: noop, exit: code => events.push(['exit', code]),
    getPath(key) {
      assert.equal(key, 'userData')
      return root
    },
    requestSingleInstanceLock: () => primary,
    whenReady: () => ({ then: run => run() })
  })
  const makeTab = id => ({ id, profileId: 'regular', windowScope: scope, location: 'today', spaceId: 'home', splitId: 'pair', lastActiveAt: 0 })
  const state = {
    settings: { onboarded: true, restoreSession: true, archiveAfter: '12h', ...settings },
    profiles: [{ id: 'regular' }], archive: [],
    spaces: ['home', 'work'].map(id => ({ id, profileId: 'regular' })),
    lastSession: { activeSpaceId: 'home', activeTabBySpace: { home: selected, work: 'other' }, mru: ['page', 'pane', 'other'] },
    tabs: { page: makeTab('page'), pane: makeTab('pane'), other: { ...makeTab('other'), spaceId: 'work', splitId: null } },
    splits: { pair: { tabIds: ['page', 'pane'] } }
  }
  const changes = new EventEmitter()
  const events = []
  const activated = []
  const siblings = []
  const elsewhere = new Set()
  const shell = { send: name => events.push(name), isDestroyed: () => false, session: { isPersistent: () => true } }
  const owner = {
    kind, id: 1, shell: { webContents: shell },
    win: Object.assign(new EventEmitter(), { isDestroyed: () => false, getNormalBounds: noop }),
    state: { kind, activeSpaceId: 'home', profileId: 'regular' },
    overlayKind: () => null,
    activeTabId() { return this.state.activeTabBySpace[this.state.activeSpaceId] ?? null },
    shownTabIds() { return this.activeTabId() ? ['page', 'pane'] : [] },
    focusedTabId() { return this.activeTabId() },
    activateTab(id) {
      activated.push(id)
      this.state.activeTabBySpace[this.state.activeSpaceId] = id
      state.lastSession.activeTabBySpace = { ...this.state.activeTabBySpace }
    }
  }
  const store = {
    state, load: noop, persistNow: noop, recoveryWindows: structuredClone(recoveryWindows),
    update: change => change(state),
    dismissRecovery(selection) {
      if (state.lastSession.activeTabBySpace === selection) state.lastSession.activeTabBySpace = {}
    },
    updateWindow(id, change) {
      change(id === owner.id ? owner.state : siblings.find(s => s.id === id).state)
    },
    onChange(fn) {
      changes.on('state', fn)
      return () => changes.off('state', fn)
    }
  }
  const windows = {
    all: () => [owner], anyMain: () => owner, shownElsewhere: () => elsewhere,
    createMain({ blank, inactive, spaceId, sidebarCollapsed, bounds }) {
      if (inactive) {
        assert.ok(blank)
        const sibling = { id: siblings.length + 2, state: { activeSpaceId: spaceId, sidebarCollapsed }, bounds }
        siblings.push(sibling)
        return sibling
      }
      assert.equal(store.deferDormantIcons, blank, 'The first sidebar snapshot must respect the restore decision')
      events.push(blank ? 'blank' : 'normal')
      owner.state.activeSpaceId = state.lastSession.activeSpaceId
      owner.state.activeTabBySpace = blank ? {} : { ...state.lastSession.activeTabBySpace }
      return owner
    }
  }
  const archived = []
  const recovery = {}
  const archive = {}
  const mocks = {
    electron: {
      dialog: { showMessageBoxSync: options => events.push([options.detail, ...options.buttons]) },
      app, nativeTheme: new EventEmitter(), protocol: { registerSchemesAsPrivileged: noop },
      components: { whenReady: async () => {} },
      session: { defaultSession: { getUserAgent: () => '', setUserAgent: noop } }
    },
    './startupRecovery': recovery, './store': { store }, './windows': { windows },
    './storageImport': {
      applyPendingStorageImports(ids) {
        assert.deepEqual([...ids], ['regular'])
        return storageResult ?? { applied: 0 }
      },
      hasPendingSessionCookies: () => false
    },
    './profiles': { initProfiles: () => { if (storageResult) events.push('profiles') }, cleanUserAgent: () => '', preconnectRestoredTabs: () => events.push('preconnect') },
    './browserSettings': { hardwareAccelerationAtLaunch: () => true, cookieBlockingAtLaunch: () => false, relaunchRequested: () => false },
    './tabs': { tabs: {
      waitForWidevine: noop,
      rowId: id => state.tabs[id]?.sharedTabId ?? id,
      documentIds: id => [id, ...Object.values(state.tabs).filter(t => t.sharedTabId === id).map(t => t.id)],
      activityBlocker: id => state.tabs[id]?.blocker ?? null,
      closeMany: ids => archived.push(...ids)
    } },
    './pip': { pip: { init: noop } }
  }
  const requireFixture = key => mocks[key] ?? (key.startsWith('node:') ? require(key) : noEffects)
  loadRecovery(recovery, requireFixture, process)
  loadArchive(archive, requireFixture, process)
  start({}, requireFixture, { argv: ['OpenArc'], cwd: () => root })
  const request = (action = 'check', sender = shell) => recovery.startupRecovery(sender, action)
  return { app, events, changes, activated, owner, state, request, shell, elsewhere, archive, archived, siblings, store }
}

try {
  const restored = launch({ storageResult: { applied: 0, error: 'Rolled back' } })
  assert.deepEqual(restored.events, [['Rolled back', 'Continue'], 'profiles', 'preconnect', 'normal'])
  restored.app.emit('quit', {}, 0)
  const blocked = launch({ storageResult: { applied: 0, error: 'Recovery pending', recoveryRequired: true } })
  assert.deepEqual(blocked.events, [['Recovery pending', 'Quit OpenArc'], ['exit', 1]])
  blocked.app.emit('quit', {}, 0)
  const first = launch()
  assert.deepEqual(first.events, ['preconnect', 'normal'])
  assert.equal(first.request(), false)
  assert.equal(fs.statSync(marker).mode & 0o777, 0o600)
  assert.equal(fs.statSync(marker).size, 0)
  first.app.emit('before-quit', { defaultPrevented: true })
  const secondary = launch({ primary: false })
  secondary.app.emit('quit', {}, 0)
  assert.deepEqual(secondary.events, [])
  assert.ok(fs.existsSync(marker))
  first.app.emit('quit', {}, 0)
  assert.ok(!fs.existsSync(marker))
  const clean = launch()
  assert.deepEqual(clean.events, ['preconnect', 'normal'])
  clean.app.emit('quit', {}, 1)
  assert.ok(fs.existsSync(marker))

  const resumed = launch()
  assert.deepEqual(resumed.events, ['blank'])
  assert.equal(resumed.owner.activeTabId(), null)
  assert.equal(resumed.request(), true)
  assert.equal(resumed.request('restore', { ...resumed.shell }), false)
  resumed.shell.session.isPersistent = () => false
  assert.equal(resumed.request('restore'), false)
  resumed.shell.session.isPersistent = () => true
  assert.equal(resumed.request('unexpected'), false)
  assert.equal(resumed.request(), true)
  assert.deepEqual(resumed.activated, [])
  resumed.archive.autoArchive()
  assert.deepEqual(resumed.archived, ['other'])
  resumed.request('restore')
  resumed.request('restore')
  assert.deepEqual(resumed.activated, ['page'])
  assert.deepEqual(resumed.owner.state.activeTabBySpace, { home: 'page', work: 'other' })
  assert.deepEqual(resumed.events, ['blank', 'startupRecoveryEnded'])
  assert.equal(resumed.changes.listenerCount('state'), 0)
  assert.equal(resumed.owner.win.listenerCount('closed'), 0)
  // Either window's visible document or background draft keeps the single Today row alive.
  resumed.state.tabs.copy = { ...resumed.state.tabs.other, id: 'copy', windowScope: 2, sharedTabId: 'other' }
  const shown = resumed.owner.shownTabIds
  resumed.owner.shownTabIds = () => [...shown.call(resumed.owner), 'copy']
  resumed.archived.length = 0
  resumed.archive.autoArchive()
  assert.deepEqual(resumed.archived, [])
  resumed.owner.shownTabIds = shown
  resumed.state.tabs.copy.blocker = 'unsaved form'
  resumed.archive.autoArchive()
  assert.deepEqual(resumed.archived, [])
  resumed.state.tabs.copy.blocker = null
  resumed.archive.autoArchive()
  assert.deepEqual(resumed.archived, ['other'])

  const work = { kind: 'main', activeSpaceId: 'work', profileId: 'regular', activeTabBySpace: { work: 'other' }, mru: ['other'], sidebarCollapsed: false, bounds: null }
  const home = { ...work, activeSpaceId: 'home', activeTabBySpace: { home: 'pane', work: 'other' }, mru: ['pane', 'page'], sidebarCollapsed: true, bounds: { x: -800, y: 50, width: 790, height: 610 } }
  const duplicate = { ...home, activeTabBySpace: { home: 'page' } }
  const recoveryWindows = [work, home, duplicate]
  const interrupted = launch({ recoveryWindows })
  assert.deepEqual(interrupted.events, ['blank'])
  assert.equal(interrupted.owner.state.activeSpaceId, 'work')
  assert.equal(interrupted.request(), true)
  interrupted.archive.autoArchive()
  assert.deepEqual(interrupted.archived, [], 'The selected panes of every pending window need archive protection')
  interrupted.request('restore', { ...interrupted.shell })
  assert.equal(interrupted.siblings.length, 0)
  assert.equal(interrupted.store.recoveryWindows.length, 3)
  interrupted.request('restore')
  interrupted.request('restore')
  assert.deepEqual(interrupted.activated, ['other'])
  assert.equal(interrupted.siblings.length, 2)
  assert.equal(interrupted.siblings[0].state.activeSpaceId, 'home')
  assert.equal(interrupted.siblings[0].state.sidebarCollapsed, true)
  assert.equal(interrupted.siblings[0].state.focusedTabId, 'pane')
  assert.deepEqual(interrupted.siblings[0].state.activeTabBySpace, home.activeTabBySpace)
  assert.deepEqual(interrupted.siblings[0].state.mru, home.mru)
  assert.deepEqual(interrupted.siblings[0].bounds, home.bounds)
  assert.equal(interrupted.siblings[1].state.activeTabBySpace.home, null, 'A shared split cannot take the first window’s page')
  assert.equal(interrupted.store.recoveryWindows, undefined)

  const blankFirst = launch({ recoveryWindows: [{ ...work, activeTabBySpace: {} }, home] })
  assert.equal(blankFirst.request(), true)
  blankFirst.request('restore')
  assert.deepEqual(blankFirst.activated, [])
  assert.equal(blankFirst.siblings[0].state.focusedTabId, 'pane')
  for (const change of ['dismiss', 'close', 'other split', 'other window', 'other URL', 'other profile', 'other Space', 'other tab']) {
    const current = launch({ recoveryWindows })
    assert.equal(current.request(), true)
    if (change === 'dismiss') current.request('dismiss')
    if (change === 'close') current.owner.win.emit('closed')
    if (change === 'other split') current.state.splits.pair.tabIds.reverse()
    if (change === 'other window') current.elsewhere.add('page')
    if (change === 'other URL') current.state.tabs.page.url = 'https://changed.example/'
    if (change === 'other profile') current.state.tabs.pane.profileId = 'another'
    if (change === 'other Space') current.state.spaces.shift()
    if (change === 'other tab') current.state.tabs.page = { ...current.state.tabs.page }
    current.request('restore')
    assert.deepEqual(current.activated, [], change)
    assert.deepEqual(current.siblings, [], change)
    assert.equal(current.store.recoveryWindows, undefined, change)
    assert.equal(current.request(), false)
  }
  for (const settings of [{ restoreSession: false }, { onboarded: false }]) {
    const disabled = launch({ settings, recoveryWindows })
    disabled.request('restore')
    assert.deepEqual(disabled.siblings, [])
    assert.equal(disabled.store.recoveryWindows, undefined)
  }
  const noWindows = launch({ recoveryWindows: [] })
  assert.equal(noWindows.request(), false, 'Do not offer a closed window based on a stale selection')
  noWindows.app.emit('quit', {}, 0)
  const cleanWithWindows = launch({ recoveryWindows })
  assert.deepEqual(cleanWithWindows.events, ['preconnect', 'normal'])
  assert.equal(cleanWithWindows.owner.state.activeSpaceId, 'home')
  assert.deepEqual(cleanWithWindows.siblings, [])
  assert.equal(cleanWithWindows.store.recoveryWindows, undefined)

  // Repeated interruptions still require consent. Dismissal releases the archive hold and retains the sidebar.
  for (const end of ['dismiss', 'close', 'navigate', 'remove', 'changed split', 'other window', 'command bar']) {
    const current = launch()
    assert.equal(current.request(), true)
    if (end === 'dismiss') current.request('dismiss')
    if (end === 'close') current.owner.win.emit('closed')
    if (end === 'navigate') {
      current.state.lastSession.activeTabBySpace = { work: 'other' }
      current.changes.emit('state')
    }
    if (end === 'remove') delete current.state.tabs.page
    if (end === 'changed split') current.state.splits.pair.tabIds.push('other')
    if (end === 'other window') current.elsewhere.add('pane')
    if (end === 'command bar') current.owner.overlayKind = () => 'commandBar'
    current.request('restore')
    assert.deepEqual(current.activated, [], end)
    assert.deepEqual(current.state.lastSession.activeTabBySpace, end === 'navigate' ? { work: 'other' } : {}, end)
    assert.deepEqual(current.state.lastSession.mru, ['page', 'pane', 'other'])
    assert.ok(current.state.tabs.pane)
    assert.equal(current.request(), false)
    assert.equal(current.changes.listenerCount('state'), 0)
    assert.equal(current.owner.win.listenerCount('closed'), 0)
    current.archive.autoArchive()
    assert.ok(current.archived.includes('pane'))
  }
  for (const options of [{ selected: null }, { scope: 2 }, { kind: 'incognito' }, { kind: 'little' },
    { settings: { restoreSession: false } }, { settings: { onboarded: false } }]) {
    const skip = launch(options)
    assert.deepEqual(skip.events, ['blank'])
    assert.equal(skip.request(), false)
    assert.equal(skip.changes.listenerCount('state'), 0)
  }

  const final = launch()
  const replacement = join(root, 'replacement')
  fs.writeFileSync(replacement, '')
  fs.renameSync(replacement, marker)
  final.app.emit('quit', {}, 0)
  assert.ok(fs.existsSync(marker), 'Never remove a replaced marker')
  fs.renameSync(marker, replacement)
  fs.symlinkSync(replacement, marker)
  const linked = launch()
  assert.equal(linked.request(), false)
  linked.app.emit('quit', {}, 0)
  assert.ok(fs.lstatSync(marker).isSymbolicLink())
  console.log('Startup recovery, marker ownership, regular windows, split archive protection and stale or private response checks passed')
} finally {
  fs.rmSync(root, { recursive: true, force: true })
}
