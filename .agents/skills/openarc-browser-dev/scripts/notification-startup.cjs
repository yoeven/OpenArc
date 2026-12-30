// Run startup and activation with deferred macOS replies and no native authorization or profile files.
const assert = require('node:assert/strict')
const { EventEmitter } = require('node:events')
const { readFileSync } = require('node:fs')
const { test } = require('node:test')
const secretsOver = require('./secrets-fixture.cjs')
const tick = secretsOver.settle
const ts = require('typescript')

function compile(name, expose = '') {
  const source = readFileSync('src/main/' + name + '.ts', 'utf8') + '\n' + expose
  const code = ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS } }).outputText
  const run = new Function('exports', 'require', 'process', 'setTimeout', 'clearTimeout', code)
  return (mocks, timers = new Set()) => {
    const api = {}
    const schedule = fn => {
      timers.add(fn)
      return fn
    }
    run(api, id => mocks[id] ?? {}, { platform: 'darwin', env: {} }, schedule, fn => timers.delete(fn))
    return api
  }
}

const systemAccess = compile('systemAccess')
const profiles = compile('profiles', 'export { notificationHooks, sessions }')
const notifications = compile('webNotifications', 'export { sessions }')
const pushSubscriptions = compile('webPushSubscriptions', 'var __OPENARC_PUSH__ = { relay: "google", origin: "https://fcm.googleapis.com", google: true }')
const controller = compile('windows')

function boot(web) {
  const calls = []
  const updates = []
  const app = Object.assign(new EventEmitter(), { getPath: () => '/fixture' })
  const native = {
    locationAccess: () => 'granted',
    notificationAccess(request, done) {
      calls.push({ request, done })
      return true
    }
  }
  const ui = { protocol: { isProtocolHandled: () => true }, setPermissionCheckHandler() {}, setPermissionRequestHandler() {} }
  const mocks = {
    electron: { app, systemPreferences: { getMediaAccessStatus: () => 'granted' }, session: { defaultSession: ui } },
    'node:path': require('node:path'),
    'node:fs': { existsSync: () => false },
    'electron-chrome-extensions': { ElectronChromeExtensions: { handleCRXProtocol() {} }, setSessionPartitionResolver() {} },
    './nativeWindows': { nativeWindows: () => native },
    './store': { store: { finishProfileDeletions() {}, state: { lastSession: {}, profiles: [], spaces: [] } } },
    './windows': { windows: { all: () => [] } },
    './tabs': { tabs: { allWebContents: () => [] } },
    './webNotifications': {
      registerWebNotifications() {},
      retryWebNotificationHistory() { web?.retryWebNotificationHistory() },
      refreshWebNotifications(session, mode) {
        assert.equal(session, undefined)
        updates.push([mode, access.systemPermissionState('notifications')])
        web?.refreshWebNotifications(session, mode)
      }
    }
  }
  const access = mocks['./systemAccess'] = systemAccess(mocks)
  profiles(mocks).initProfiles()
  return { calls, updates, access, activate: () => app.emit('did-become-active'), request: () => access.checkSystemAccess(['notifications'], () => true) }
}

test('an overlapping startup read never clears history under a provisional prompt state', async () => {
  const { calls, updates, activate } = boot()
  activate()
  assert.deepEqual(calls.map(c => c.request), [false, false])
  calls[0].done('granted')
  await tick()
  assert.deepEqual(updates, [])
  calls[1].done('granted')
  await tick()
  assert.deepEqual(updates, [['ready', 'granted']])
})

test('the newest OS decision wins even if older callbacks arrive later', async () => {
  const { calls, updates, activate } = boot()
  activate()
  activate()
  calls[1].done('granted')
  await tick()
  assert.deepEqual(updates, [])
  calls[2].done('denied')
  await tick()
  assert.deepEqual(updates, [['system-off', 'denied']])
  calls[0].done('granted')
  await tick()
  assert.deepEqual(updates, [['system-off', 'denied']])
  activate()
  calls[3].done('unavailable')
  await tick()
  assert.deepEqual(updates.at(-1), ['pending', 'denied'])
  activate()
  calls[4].done('granted')
  await tick()
  assert.deepEqual(updates.at(-1), ['ready', 'granted'])
  assert(calls.every(c => !c.request))
})

test('macOS access pauses push delivery without unregistering sites', async () => {
  const instances = []
  class ChromiumPushTransport {
    removed = []
    starts = 0
    constructor(_identity, onIdentity, deliver, _session, saved) {
      Object.assign(this, { onIdentity, deliver, saved })
      instances.push(this)
    }
    start() { this.starts++ }
    async register(channel) {
      this.onIdentity('browser', false)
      return 'https://fcm.googleapis.com/wp/' + channel
    }
    unregister(channel) { this.removed.push(channel) }
    drain(done) { done() }
    close() {}
  }
  const removed = []
  class Notification extends EventEmitter {
    static isSupported() { return true }
    static remove(id) { removed.push(id) }
    static getHistory() { return Promise.resolve([]) }
    constructor({ id }) {
      super()
      this.id = id
    }
    show() {}
    close() { removed.push(this.id) }
  }
  const electron = { app: { getPath: () => '/fixture', isPackaged: false }, Notification }
  const secrets = secretsOver({ isEncryptionAvailable: () => true, encryptString: Buffer.from, decryptString: String })
  const disk = new Map()
  const files = {
    mkdirSync() {}, rmSync: path => disk.delete(path), readFileSync: path => disk.get(path), writeFileSync: (path, data) => disk.set(path, data),
    lstatSync: path => disk.has(path) || path.endsWith('/work') ? { isDirectory: () => !disk.has(path), isFile: () => disk.has(path), size: 1 } : undefined,
    renameSync(from, to) {
      disk.set(to, disk.get(from))
      disk.delete(from)
    }
  }
  const subscriptions = pushSubscriptions({
    electron, 'node:crypto': require('node:crypto'), 'node:fs': files, 'node:path': require('node:path'), './secrets': secrets, './vaultIsolation': { isolatedTestVault: false },
    './chromiumPushTransport': { ChromiumPushTransport },
    './chromiumPushProtocol': { instanceID: () => 'instance', validEndpoint: () => true, validIdentity: () => true, validInstance: () => true, subtype: (...parts) => parts.join() }
  })
  const mocks = {
    electron, 'node:path': require('node:path'), 'node:fs': files, 'node:crypto': require('node:crypto'), 'node:v8': require('node:v8'),
    './secrets': secrets, './vaultIsolation': { isolatedTestVault: false }, './webPushSubscriptions': subscriptions
  }
  const web = notifications(mocks)
  const { calls, activate, access } = boot(web)
  const scopes = ['https://first.example.test/', 'https://second.example.test/']
  const blocked = new Set()
  const permission = access => (origin, siteOnly) => blocked.has(origin) ? 'denied' : siteOnly ? 'granted' : access.systemPermissionState('notifications')
  const session = { isPersistent: () => true, serviceWorkers: Object.assign(new EventEmitter(), { getAllRunning: () => ({}), startWorkerForScope: async scope => ({ scope, isDestroyed: () => false }) }) }
  web.setupWebNotifications(session, 'work', { permission: permission(access) })
  const profile = web.sessions.get(session)
  const system = async status => {
    activate()
    calls.at(-1).done(status)
    await tick()
  }
  const ask = (scope, op, extra) => profile.request({ scope, op, ...extra })
  const key = require('node:crypto').createECDH('prime256v1').generateKeys('base64url')
  await system('granted')
  const saved = []
  for (const scope of scopes) saved.push((await ask(scope, 'subscribe', { key })).subscription)
  assert(saved.every(subscription => subscription.endpoint))
  const [client] = instances
  const channel = saved[0].endpoint.split('/').at(-1)
  const notification = { title: 'Alert', body: '', tag: '', dir: 'auto', lang: '', icon: '', badge: '', image: '', timestamp: 1, silent: false, renotify: false, requireInteraction: false, actions: [], vibrate: [], data: null }
  assert.deepEqual(await ask(scopes[0], 'show', { notification }), {})
  assert.equal(profile.displayed.size, 1)
  for (const off of ['denied', 'not-determined']) {
    await system(off)
    // Old alerts would block their tag and the site's quota after macOS drops them.
    assert.equal(profile.displayed.size, 0)
    assert.equal(removed.length, 1)
    assert.deepEqual(await ask(scopes[0], 'get'), {})
    assert.equal(await client.deliver(channel, undefined, {}), 102)
    assert.deepEqual(client.removed, [])
  }
  // A site decision while access is off still removes that site only.
  blocked.add('https://second.example.test')
  await web.refreshWebNotifications(session, 'system-off', ['https://second.example.test'])
  assert.deepEqual(client.removed, [saved[1].endpoint.split('/').at(-1)])
  blocked.clear()
  await system('granted')
  assert.deepEqual(await ask(scopes[0], 'get'), { subscription: saved[0] })
  assert.deepEqual(await ask(scopes[1], 'get'), {})
  assert.equal(instances.length, 1)
  assert.equal(client.removed.length, 1)
  // An update can leave macOS undecided at the next launch. Nothing connects until access returns.
  const next = notifications(mocks)
  const restarted = boot(next)
  next.setupWebNotifications(session, 'work', { permission: permission(restarted.access) })
  restarted.calls[0].done('not-determined')
  await tick()
  assert.equal(instances.length, 1)
  restarted.activate()
  restarted.calls[1].done('granted')
  await tick()
  assert.equal(instances.length, 2)
  assert.deepEqual(instances[1].saved.map(entry => entry.channel), [channel])
  assert.deepEqual(await next.sessions.get(session).request({ scope: scopes[0], op: 'get' }), { subscription: saved[0] })
})

test('an explicit request supersedes startup while concurrent requesters and activation share one prompt', async () => {
  const { calls, updates, activate, request } = boot()
  const pending = [request(), request()]
  activate()
  assert.deepEqual(calls.map(c => c.request), [false, true])
  calls[0].done('not-determined')
  await tick()
  assert.deepEqual(updates, [])
  calls[1].done('granted')
  assert.deepEqual(await Promise.all(pending), [undefined, undefined])
  await tick()
  assert.deepEqual(updates, [['ready', 'granted']])
  const later = request()
  assert.deepEqual(calls.map(c => c.request), [false, true, true])
  calls[2].done('denied')
  assert.deepEqual(await later, { target: 'notifications', status: 'denied' })
})

test('throwing macOS status checks report unavailable and never request access', async () => {
  const calls = []
  const fail = value => {
    calls.push(value)
    throw Error('Simulated macOS failure')
  }
  const access = systemAccess({
    electron: { systemPreferences: { getMediaAccessStatus: fail } },
    './nativeWindows': { nativeWindows: () => ({ locationAccess: fail, notificationAccess: fail }) }
  })
  assert.equal(await access.checkNotifications(false), 'unavailable')
  for (const target of ['camera', 'microphone', 'location', 'notifications']) {
    assert.equal(access.systemAccessStatus(target), 'unavailable')
    assert.equal(access.systemPermissionState(target), 'denied')
  }
  assert.deepEqual(calls, [false, 'camera', 'camera', 'microphone', 'microphone', false, false])
})

test('activation retries only unfinished history without rebroadcasting permissions or retaining timers', async () => {
  const timers = new Set()
  const reads = []
  const web = notifications({
    electron: {
      app: { getPath: () => '/fixture' },
      Notification: {
        remove() {},
        getHistory() {
          const read = Promise.withResolvers()
          reads.push(read)
          return read.promise
        }
      }
    },
    'node:path': require('node:path'), './secrets': secretsOver({}),
    './webPushSubscriptions': { PushSubscriptions: class { start() {} clear() {} dispose() {} } }
  }, timers)
  const { calls, updates, activate } = boot(web)
  const session = { isPersistent: () => true, serviceWorkers: Object.assign(new EventEmitter(), { getAllRunning: () => ({}) }) }
  const drop = web.setupWebNotifications(session, 'work', { permission: () => 'granted' })
  web.setupWebNotifications({ isPersistent: () => false }, 'private', {})
  assert.equal(web.sessions.size, 1)
  const pending = web.sessions.get(session).recovering
  const seed = id => pending.set(id, { scope: 'https://work.example.test/', notification: { id } })
  const resume = async () => {
    activate()
    calls.at(-1).done('granted')
    await tick()
  }
  seed('saved')
  calls[0].done('granted')
  await tick()
  reads[0].reject(Error('Simulated lookup failure'))
  await tick()
  await resume()
  await resume()
  assert.equal(reads.length, 2)
  assert.equal(timers.size, 1)
  for (const timeout of timers) timeout()
  await tick()
  await resume()
  const restored = Object.assign(new EventEmitter(), { id: 'saved' })
  reads[2].resolve([restored])
  await tick()
  assert.equal(restored.listenerCount('click'), 1)
  await resume()
  assert.equal(reads.length, 3)
  assert.equal(timers.size, 0)
  seed('late')
  await resume()
  assert.equal(reads.length, 4)
  drop()
  await tick()
  assert.equal(timers.size, 0)
  const late = Object.assign(new EventEmitter(), { id: 'late' })
  reads[3].resolve([late])
  await resume()
  assert.equal(late.listenerCount('click'), 0)
  assert.equal(reads.length, 4)
  assert.deepEqual(updates, [['ready', 'granted']])
})

test('a background client focuses its own profile without moving the unrelated front window', () => {
  const activated = []
  const window = (id, profileId, kind = 'main') => ({
    id, kind, state: { profileId }, win: { isDestroyed: () => false },
    overlayKind: () => null,
    pageId(row) { return row },
    activateTab(tabId) { activated.push([id, tabId]) },
    focusedTabId() { return activated.at(-1)?.[1] },
    reveal(reason) { assert.equal(reason, 'tab') }
  })
  const personal = window(1, 'personal')
  const work = window(2, 'work')
  const little = window(3, 'work', 'little')
  const session = {}
  const url = 'https://work.example.test/'
  const target = { session, getURL: () => url, isDestroyed: () => false }
  let tab = { id: 'favorite', profileId: 'work', location: 'favorite', spaceId: null, windowScope: null }
  let candidate = personal
  let main = work
  const windows = {
    pageOwner: () => null,
    forTab: () => candidate,
    anyMain: id => id === 'work' ? main : personal,
    createMain(options) {
      assert.deepEqual(options, { blank: true, spaceId: 'second' })
      return window(4, 'work')
    }
  }
  const api = profiles({
    './windows': { windows },
    './tabs': { tabs: { tabForWebContents: () => tab, view: () => ({ webContents: target }) } },
    './store': { store: { state: { spaces: ['first', 'second'].map(id => ({ id, profileId: 'work' })) } } }
  })
  api.sessions.set('work', session)
  const { open } = api.notificationHooks(session, 'work')
  assert.equal(open(url, target), target)
  tab = { ...tab, id: 'hidden', location: 'today', spaceId: 'second' }
  assert.equal(open(url, target), target)
  main = null
  assert.equal(open(url, target), target)
  tab = { ...tab, id: 'little', windowScope: little.id, spaceId: null }
  assert.equal(open(url, target), undefined)
  candidate = little
  assert.equal(open(url, target), target)
  assert.equal(open(url, { ...target, session: {} }), undefined)
  assert.deepEqual(activated, [[2, 'favorite'], [2, 'hidden'], [4, 'hidden'], [3, 'little']])
})

test('a worker focuses the exact Today document even when another window owns a copy of its row', () => {
  const session = {}
  const url = 'https://work.example.test/'
  const original = { id: 'today', profileId: 'work', spaceId: 'second', windowScope: null }
  const copy = { ...original, id: 'local', sharedTabId: original.id, windowScope: 2 }
  const client = tab => ({ session, tab, getURL: () => url, isDestroyed: () => false })
  const first = client(original)
  const second = client(copy)
  const revealed = []
  const window = id => ({
    id, kind: 'main', state: { profileId: 'work' }, win: { isDestroyed: () => false },
    overlayKind: () => null,
    pageId(row) { return id === 2 && row === original.id ? copy.id : row },
    activateTab(tabId) { this.focused = this.pageId(tabId === copy.id ? original.id : tabId) },
    focusedTabId() { return this.focused },
    reveal() { revealed.push([id, this.focused]) }
  })
  const w1 = window(1)
  const w2 = window(2)
  const windows = {
    pageOwner: id => id === copy.id ? w2 : w1,
    forTab: () => w2,
    anyMain: () => w2,
    createMain: () => window(3)
  }
  const api = profiles({
    './windows': { windows },
    './tabs': { tabs: { tabForWebContents: target => target.tab, view: id => ({ webContents: id === copy.id ? second : first }) } },
    './store': { store: { state: { spaces: [{ id: 'second', profileId: 'work' }] } } }
  })
  api.sessions.set('work', session)
  const { open } = api.notificationHooks(session, 'work')
  assert.equal(open(url, { ...first }), undefined)
  assert.equal(open(url, first), first)
  assert.deepEqual(revealed, [[1, 'today']])
  assert.equal(open(url, second), second)
  // The original can outlive its window. Never use a sibling's copy as a fallback.
  windows.pageOwner = () => null
  assert.equal(open(url, first), first)
  // A stale scoped page must not report success or reveal another selection.
  w2.activateTab = () => { w2.focused = 'elsewhere' }
  assert.equal(open(url, second), undefined)
  assert.deepEqual(revealed, [[1, 'today'], [2, 'local'], [3, 'today']])
})

test('notification focus preserves the Peek client, its parent, live drafts and consent surfaces', () => {
  const session = {}
  const url = 'https://work.example.test/'
  const actions = []
  const tab = id => ({ id, profileId: 'work', windowScope: id === 'peek' ? 1 : null })
  const tabs = { peek: tab('peek'), parent: tab('parent'), other: tab('other'), fresh: tab('fresh') }
  const state = {
    tabs, spaces: [{ id: 'work', profileId: 'work' }],
    windows: { 1: { profileId: 'work', activeSpaceId: 'work', activeTabBySpace: { work: 'parent' }, peekTabId: 'peek' } }
  }
  const views = Object.fromEntries(Object.values(tabs).map(t => [t.id, {
    webContents: { session, tab: t, getURL: () => url, isDestroyed: () => false, focus() { actions.push(['focus', t.id]) } },
    getVisible: () => true
  }]))
  const mocks = {
    './store': { store: { state, onChange() {}, update(fn) { fn(state) } } },
    './tabs': { tabs: { get: id => tabs[id], view: id => views[id], tabForWebContents: target => target.tab } }
  }
  const { BrowserWindowController } = controller(mocks)
  const win = Object.assign(Object.create(BrowserWindowController.prototype), {
    id: 1, kind: 'main', win: { isDestroyed: () => false, contentView: { removeChildView() {} } },
    localPages: new Map(), attached: new Map([['peek', views.peek]]), requests: [],
    overlay: { webContents: {} }, sidebarEdits: new Map(),
    setState(fn) { fn(this.state) }, stopHoverWatch() {}, openOverlay(next) { this.overlayState = next },
    minTodayOrder: () => 0, removePage() {}, sendOverlayState() {},
    activateTab(id) { this.state.activeTabBySpace.work = id },
    reveal(reason) { actions.push(['reveal', reason, this.focusedTabId()]) }
  })
  mocks['./windows'] = { windows: {
    pageOwner: () => win, anyMain: () => win,
    createMain(options) {
      assert.deepEqual(options, { blank: true, spaceId: 'work' })
      return {
        newTab(opts) {
          assert.equal(opts.url, url)
          return 'fresh'
        },
        reveal: () => actions.push(['new'])
      }
    }
  } }
  const api = profiles(mocks)
  api.sessions.set('work', session)
  const { open } = api.notificationHooks(session, 'work')
  const preview = views.peek.webContents
  const other = views.other.webContents
  for (const overlay of [{ kind: 'peek' }, { kind: 'commandBar', peekBehind: 'peek' }]) {
    win.overlayState = overlay
    assert.equal(open(url, preview), preview)
    assert.equal(win.activeTabId(), 'parent')
    assert.equal(win.overlayKind(), 'peek')
    assert.deepEqual(actions.splice(0), [['reveal', 'window', 'peek'], ['focus', 'peek']])
  }
  for (const overlay of [{ kind: 'peek', peekClosing: true }, { kind: 'permission' }, { kind: 'passkey' }, { kind: 'screenShare' }]) {
    win.overlayState = overlay
    assert.equal(open(url, preview), undefined)
    assert.equal(open(url, other), undefined)
    assert.equal(open(url), views.fresh.webContents)
    assert.deepEqual(actions.splice(0), [['new']])
    assert.equal(win.activeTabId(), 'parent')
    assert.equal(win.overlayState, overlay)
  }
  win.overlayState = { kind: 'peek' }
  assert.equal(open(url), views.fresh.webContents)
  assert.equal(win.state.peekTabId, 'peek')
  assert.equal(open(url, other), other)
  assert.equal(win.state.peekTabId, null)
  assert.equal(tabs.peek.windowScope, null)
  assert.equal(tabs.peek.spaceId, 'work')
  assert.deepEqual(actions.splice(0), [['new'], ['reveal', 'tab', 'other']])
  win.overlayState = { kind: 'deviceChooser' }
  assert.equal(open(url, views.parent.webContents), undefined)
  assert.equal(win.activeTabId(), 'other')
  assert.equal(open(url), views.fresh.webContents)
  assert.equal(win.overlayKind(), 'deviceChooser')
  assert.deepEqual(actions, [['new']])
})

test('after switching profiles notification focus moves the original document without replaying its URL', () => {
  for (const peer of ['none', 'blank', 'incognito', 'copy']) {
    const session = {}
    const url = 'https://work.example.test/'
    const target = { session, getURL: () => url, isDestroyed: () => false, isLoadingMainFrame: () => false }
    const view = { webContents: target }
    const today = { id: 'today', profileId: 'work', spaceId: 'work', location: 'today', windowScope: null, url }
    const state = { tabs: { today }, windows: {}, spaces: ['work', 'personal'].map(id => ({ id, profileId: id })) }
    const revealed = []
    const mocks = {
      './store': { store: { state, onChange() {} }, newTab: () => assert.fail('Unexpected GET replay for ' + peer) },
      './tabs': { tabs: {
        get: id => state.tabs[id], rowId: id => state.tabs[id]?.sharedTabId ?? id,
        view: id => id === today.id ? view : undefined, tabForWebContents: wc => wc === target ? today : undefined,
        activityBlocker: () => null, ensureView: () => view
      } },
      './profiles': { canSaveDocument: () => true, syncExtensionTab() {} },
      './pip': { pip: { returned() {} } },
      './tabHistory': { regularRecentIds: (_tabs, ids) => ids }
    }
    const { windows, BrowserWindowController } = mocks['./windows'] = controller(mocks)
    const create = (id, profileId, kind = 'main') => {
      state.windows[id] = { profileId, kind, activeSpaceId: profileId, activeTabBySpace: {}, mru: [] }
      const win = Object.assign(Object.create(BrowserWindowController.prototype), {
        id, kind, win: { isDestroyed: () => false }, localPages: new Map(), attached: new Map(),
        setState(update) { update(this.state) }, markShownActive() {}, showSelection() {},
        reveal() { revealed.push([id, this.focusedTabId()]) }
      })
      windows.list.push(win)
      windows.recent.unshift(win)
      return win
    }
    const source = create(1, 'personal')
    windows.claimView(source, today.id, view)
    if (peer !== 'none') {
      const second = create(2, 'work', peer === 'incognito' ? 'incognito' : 'main')
      if (peer === 'copy') {
        state.tabs.local = { ...today, id: 'local', sharedTabId: today.id, windowScope: 2 }
        second.localPages.set(today.id, 'local')
        second.state.activeTabBySpace.work = today.id
      }
    }
    windows.createMain = ({ spaceId }) => create(3, spaceId)
    const api = profiles(mocks)
    api.sessions.set('work', session)
    const { open } = api.notificationHooks(session, 'work')
    assert.equal(open(url, target), target, peer)
    assert.deepEqual(revealed, [[peer === 'blank' ? 2 : 3, today.id]], peer)
    assert.equal(source.state.profileId, 'personal')
    if (peer === 'incognito') assert.deepEqual(state.windows[2].activeTabBySpace, {})
    if (peer === 'copy') assert.equal(windows.byId(2).focusedTabId(), 'local')
  }
})

test('site deletion or revoke and regrant between worker resolution and handoff cancels clicks and shows', async () => {
  const shown = []
  const timers = new Set()
  class Notification extends EventEmitter {
    static isSupported() { return true }
    show() { shown.push(this) }
    close() {}
  }
  const web = notifications({
    electron: { app: { getPath: () => '/fixture' }, Notification },
    'node:path': require('node:path'),
    'node:v8': require('node:v8'),
    'node:crypto': require('node:crypto'),
    './secrets': secretsOver({}),
    './webPushSubscriptions': { PushSubscriptions: class { start() {} clear() {} dispose() {} } }
  }, timers)
  const scope = 'https://work.example.test/'
  let tasks = 0
  const worker = {
    scope, isDestroyed: () => false,
    startTask() {
      tasks++
      return { end() {} }
    },
    send() {}
  }
  const serviceWorkers = Object.assign(new EventEmitter(), { getAllRunning: () => ({}), startWorkerForScope: async () => worker })
  const session = { isPersistent: () => true, serviceWorkers }
  let permission = 'granted'
  const drop = web.setupWebNotifications(session, 'work', { permission: () => permission })
  const notification = {
    title: 'Pending', body: '', tag: '', dir: 'auto', lang: '', icon: '', badge: '', image: '', timestamp: 1000,
    silent: true, renotify: false, requireInteraction: false, vibrate: [], actions: [], data: null
  }
  const show = () => web.sessions.get(session).request({ op: 'show', scope, notification })
  for (const reset of ['clear', 'revoke']) {
    const interrupt = () => {
      if (reset === 'clear') return web.clearWebNotifications(session, origin => origin === new URL(scope).origin)
      permission = 'denied'
      web.refreshWebNotifications(session)
      permission = 'granted'
      web.refreshWebNotifications(session)
    }
    assert.deepEqual(await show(), {})
    shown.pop().emit('click')
    queueMicrotask(interrupt)
    await tick()
    assert.equal(tasks, 0, reset)
    const stale = show()
    queueMicrotask(interrupt)
    assert.equal((await stale).error, 'InvalidStateError', reset)
    assert.equal(shown.length, 0)
    assert.equal(timers.size, 0)
  }
  drop()
})
