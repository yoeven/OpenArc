// Synthetic Web Store and worker timing. No network, Chromium process, or profile files.
const assert = require('node:assert/strict')
const { EventEmitter } = require('node:events')
const fs = require('node:fs')
const ts = require('typescript')

const source = fs.readFileSync('src/main/profiles.ts', 'utf8') + '\nexport { setupExtensions, watchSessionSetup, sessions, extensionsBySession }'
const { outputText } = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } })
const timers = new Map()
const run = delay => {
  const due = [...timers].filter(([, ms]) => ms === delay)
  for (const [fn] of due) if (timers.delete(fn)) fn()
  return due.length
}
const deferred = () => {
  let release
  const promise = new Promise(resolve => { release = resolve })
  return { promise, release }
}
const flush = () => new Promise(done => setImmediate(done))
const id = 'ddkjiahejlhfcafbddmgiahcphecmpfh'
const scope = 'chrome-extension://' + id + '/'
const settings = { defaultExtensionsInstalled: { done: [id] } }
const mocks = {
  electron: { net: { isOnline: () => true }, app: { getPath: () => '/unused', getLocale: () => 'en' } },
  './store': { store: { state: { settings }, update: fn => fn({ settings }) } },
  './extensions': { ExtensionManager: class {
    constructor(_profile, ses) { this.ses = ses }
    isDisabled = () => !!this.ses.disabled
    restoreUnpacked() {}
    refresh() {}
  } },
  './extensionApis': { setupExtensionApis: (_profile, ses) => ({ loaded: () => ses.initialized++, dispose() {} }) },
  './paths': { preloadPath: () => '/unused/preload' },
  './extensionAccess': { prepareExtension() {}, confirmPrepared() {} },
  'electron-chrome-extensions': { ElectronChromeExtensions: class { dispose() {} } },
  'electron-chrome-web-store': {
    installChromeWebStore: async ({ session }) => session.startup,
    installExtension: async (_id, { session, signal }) => {
      session.installs++
      session.installSignal = signal
      await session.download
      signal.throwIfAborted()
      const extension = await session.extensions.loadExtension('default')
      if (signal.aborted) {
        session.extensions.removeExtension(extension.id)
        signal.throwIfAborted()
      }
      // The installer awaits removal of its staging directory after committing activation.
      await session.cleanup
      return extension
    }
  }
}
const api = {}
Function('exports', 'require', 'setTimeout', 'clearTimeout', outputText)(
  api, key => key.startsWith('node:') ? require(key) : mocks[key] ?? {},
  (fn, ms) => { timers.set(fn, ms); return fn }, timer => timers.delete(timer)
)

{
  const partition = new EventEmitter()
  for (const name of ['cookies', 'extensions', 'serviceWorkers']) {
    Object.defineProperty(partition, name, { get() { assert.fail('Unnecessary private observer snapshot for ' + name) } })
  }
  const untouched = () => {}
  partition.on('will-download', untouched)
  const snapshots = api.watchSessionSetup(partition)
  partition.on('will-download', () => {})
  for (const capture of snapshots) capture()()
  assert.deepEqual(partition.listeners('will-download'), [untouched])
}

function session() {
  const active = new Map()
  const extensions = Object.assign(new EventEmitter(), {
    getExtension: id => active.get(id),
    removeExtension(id) {
      const ext = active.get(id)
      if (active.delete(id)) this.emit('extension-unloaded', {}, ext)
    },
    async loadExtension(path) {
      ses.loads++
      await ses.native
      const ext = { id, url: scope, name: 'Synthetic', path, manifest: { manifest_version: 3, background: { service_worker: 'worker.js' } } }
      active.set(id, ext)
      this.emit('extension-loaded', {}, ext)
      return ext
    }
  })
  const serviceWorkers = Object.assign(new EventEmitter(), {
    getWorkerFromVersionID: version => ({ scope: version === 1 ? scope : 'https://example.invalid/' }),
    startWorkerForScope: async url => ses.starts.push(url)
  })
  const ses = { extensions, serviceWorkers, starts: [], installs: 0, loads: 0, initialized: 0, registerPreloadScript() {}, unregisterPreloadScript() {} }
  return ses
}

function start(ses, profile = 'done') {
  api.sessions.set(profile, ses)
  const captures = api.watchSessionSetup(Object.assign(new EventEmitter(), ses, { cookies: new EventEmitter() }), profile)
  const dispose = api.setupExtensions(profile, ses)
  const detach = captures.map(capture => capture())
  return () => {
    api.sessions.delete(profile)
    api.extensionsBySession.delete(ses)
    ses.extensions.removeExtension(id)
    dispose()
    detach.forEach(stop => stop())
  }
}

function checkContentFrames(ses, ipcMain, live, accessChanged, handlers) {
  const sender = { session: ses }
  const deliveries = []
  const frame = (frameTreeNodeId, wrapper) => ({
    processId: 31, frameToken: 'frame-' + frameTreeNodeId, frameTreeNodeId,
    isDestroyed: () => false,
    send: (...args) => deliveries.push([wrapper, ...args])
  })
  const watch = senderFrame => {
    const event = { sender, senderFrame }
    ipcMain.emit('openarc-content-permissions', event, id)
    assert.deepEqual(event.returnValue, { key: 'fixture', storage: true })
    ipcMain.emit('openarc-content-storage-watch', event, id)
  }
  const update = value => {
    accessChanged(id)
    handlers['storage.sync.set']({ extension: ses.extensions.getExtension(id) }, { item: value })
  }
  for (const n of [1, 2, 3, 4]) {
    const original = frame(n, 'original')
    live.set(original.processId + ':' + original.frameToken, original)
    watch(original)
  }
  watch(frame(1, 'duplicate'))
  live.set('31:frame-1', frame(1, 'current'))
  live.set('31:frame-2', { ...frame(2, 'detached'), detached: true })
  live.delete('31:frame-3')
  live.set('31:frame-4', frame(5, 'different node'))
  update(1)
  assert.deepEqual(deliveries.splice(0), [
    ['current', 'openarc-content-permissions-' + id, true],
    ['current', 'openarc-content-storage-changed-' + id, { item: { newValue: 1 } }, 'sync']
  ], 'Each live frame receives one update through its current wrapper')
  live.delete('31:frame-1')
  for (const n of [2, 3, 4]) live.set('31:frame-' + n, frame(n, 'stale'))
  update(2)
  live.set('31:frame-1', frame(1, 'stale'))
  update(3)
  assert.deepEqual(deliveries, [], 'Missing and detached frames lose their subscriptions')
  for (let n = 10; n < 530; n++) watch(frame(n, 'closed'))
  live.set('31:frame-10', frame(10, 'old'))
  update(4)
  assert.deepEqual(deliveries, [], 'New registrations prune dead frame identifiers even when no events fire')
}

async function checkRelay() {
  const ipcMain = Object.assign(new EventEmitter(), { handle() {} })
  const live = new Map()
  const webFrameMain = { fromFrameToken: (processId, token) => live.get(processId + ':' + token) ?? null }
  const views = []
  class WebContentsView {
    constructor() {
      const load = deferred()
      const wc = this.webContents = Object.assign(new EventEmitter(), {
        id: views.length + 1,
        setAudioMuted() {},
        isDestroyed: () => !!wc.closed,
        close() { wc.closed = true },
        loadURL: () => load.promise,
        fail: () => load.release(Promise.reject(Error('ERR_FAILED'))),
        send: (...args) => ipcMain.emit('openarc-extension-relay', { sender: wc }, ...args)
      })
      views.push(wc)
    }
  }
  const code = fs.readFileSync('src/main/extapi/events.ts', 'utf8')
  const compiled = ts.transpileModule(code, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } })
  const events = {}
  Function('exports', 'require', 'setTimeout', 'clearTimeout', compiled.outputText)(
    events, key => key === 'electron' ? { ipcMain, WebContentsView, webFrameMain } : key.startsWith('node:') ? require(key) : { contentKey: () => 'fixture' },
    (fn, ms) => { timers.set(fn, ms); return fn }, timer => timers.delete(timer)
  )
  const ses = session()
  const sent = []
  const granted = new Set()
  const handlers = {}
  let dispose
  let accessChanged
  const system = {
    ses, extension: ses.extensions.getExtension, send: (...args) => sent.push(args),
    has: (extension, permission) => extension === ses.extensions.getExtension(id) && granted.has(permission),
    file: (_key, data) => ({ data, save() {}, replace(next) { this.data = next } }),
    handle: (key, fn) => { handlers[key] = fn },
    onDispose: fn => { dispose = fn },
    onForget() {}, onAccessChanged: fn => { accessChanged = fn }, onListen() {}
  }
  events.setupEvents(system)
  const load = async () => {
    const extension = await ses.extensions.loadExtension('extension')
    ses.extensions.emit('extension-ready', {}, extension)
    return () => handlers['events.relay']({ extension })
  }
  const request = await load()
  request()
  views[0].fail()
  await flush()
  assert.ok(views[0].closed, 'A failed relay must release its hidden page')
  request()
  assert.equal(run(500), 1, 'Requests during backoff share a single retry')
  assert.equal(views.length, 2)
  views[1].send('ready')
  assert.equal(timers.size, 0, 'The relay handshake is independent of optional grants')
  views[1].send('storage.onChanged', 'ungranted')
  views[1].send('alarms.onAlarm', 'ungranted')
  assert.deepEqual(sent, [], 'A relay cannot forward ungranted events')
  granted.add('storage')
  granted.add('alarms')
  views[0].send('storage.onChanged', 'stale')
  views[1].send('storage.onChanged', 'live')
  views[1].send('alarms.onAlarm', 'alarm')
  assert.deepEqual(sent.splice(0), [[id, 'storage.relayed', 'live'], [id, 'alarms.onAlarm', 'alarm']])
  for (const [permission, event, other, forwarded] of [
    ['alarms', 'alarms.onAlarm', 'storage.onChanged', 'storage.relayed'],
    ['storage', 'storage.onChanged', 'alarms.onAlarm', 'alarms.onAlarm']
  ]) {
    queueMicrotask(() => views[1].send(event, 'queued'))
    granted.delete(permission)
    views[1].send(event, 'revoked')
    views[1].send(other, 'still allowed')
    await flush()
    assert.deepEqual(sent.splice(0), [[id, forwarded, 'still allowed']], permission + ' revocation blocks queued and new events only for that permission')
    granted.add(permission)
  }
  views[1].send('storage.onChanged', 'restored', 'local')
  views[1].send('alarms.onAlarm', { name: 'restored' })
  assert.deepEqual(sent.splice(0), [[id, 'storage.relayed', 'restored', 'local'], [id, 'alarms.onAlarm', { name: 'restored' }]], 'Re-granting resumes the same relay without duplicates')
  checkContentFrames(ses, ipcMain, live, accessChanged, handlers)
  ses.extensions.removeExtension(id)
  await load()
  views[1].emit('render-process-gone')
  views[1].fail()
  await flush()
  assert.equal(views.length, 3)
  assert.ok(!views[2].closed, 'A failure on an old page must not close its replacement')
  views[2].emit('render-process-gone')
  views[2].fail()
  await flush()
  assert.equal(timers.size, 1, 'Two failure reports must not create two retries')
  ses.extensions.removeExtension(id)
  assert.equal(timers.size, 0)
  await load()
  for (const delay of [500, 2000]) {
    views.at(-1).fail()
    await flush()
    assert.equal(run(delay), 1)
  }
  views.at(-1).fail()
  await flush()
  assert.equal(timers.size, 0, 'Persistent failure stops after two retries')
  request()
  assert.equal(run(10000), 1, 'A later explicit request must also recover a missing preload handshake')
  assert.ok(views.at(-1).closed)
  ses.extensions.removeExtension(id)
  assert.equal(timers.size, 0)
  const again = await load()
  again()
  views.at(-1).fail()
  await flush()
  assert.equal(timers.size, 1)
  system.disposed = true
  dispose()
  assert.equal(timers.size, 0, 'Profile disposal cancels pending relay retries')
  assert.equal(ipcMain.listenerCount('openarc-extension-relay'), 1)
}

async function checkWorkerRetry() {
  const ses = session()
  const close = start(ses)
  await api.extensionsLoadingFor(ses)
  let calls = 0
  ses.serviceWorkers.startWorkerForScope = async () => {
    if (++calls !== 2) throw Error('Not registered')
  }
  const load = () => ses.extensions.loadExtension('extension')
  const tick = async ms => {
    assert.equal(run(ms), 1, 'One pending worker start at ' + ms + ' ms')
    await flush()
  }
  await load()
  await tick(500)
  await tick(1000)
  assert.equal(calls, 2)
  assert.equal(timers.size, 0)
  await load()
  await tick(500)
  ses.serviceWorkers.emit('running-status-changed', { runningStatus: 'running', versionId: 1 })
  assert.equal(timers.size, 0, 'Running during backoff cancels retries')
  await load()
  await tick(500)
  ses.extensions.removeExtension(id)
  assert.equal(timers.size, 0)
  await load()
  await tick(500)
  await tick(1000)
  await tick(3000)
  assert.equal(timers.size, 0, 'Permanent failure must stop retrying')
  const late = deferred()
  ses.serviceWorkers.startWorkerForScope = () => late.promise
  await load()
  await tick(500)
  ses.extensions.removeExtension(id)
  await load()
  late.release(Promise.reject(Error('Old worker failed')))
  await flush()
  assert.deepEqual([...timers.values()], [500], 'Old rejection leaves the new worker alone')
  close()
  assert.equal(timers.size, 0)
}

async function checkInitialLoads() {
  const { outputText } = ts.transpileModule(fs.readFileSync('src/main/tabs.ts', 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 }
  })
  const core = {}
  const activations = []
  const state = { tabs: {}, settings: {} }
  const imports = {
    electron: { app: new EventEmitter() },
    './profiles': { extensionsLoadingFor: ses => ses.ready, permitExternalLaunch: wc => activations.push(wc.id) },
    './store': { store: { state } },
    './windows': { windows: { forTab: () => undefined } },
    '@shared/urls': { normalizeInput: value => value, internalUrlFor: value => value }
  }
  Function('exports', 'require', outputText)(core, name => imports[name] ?? {})
  const tabs = core.tabs
  const started = []
  const drm = deferred()
  const extensions = deferred()
  const flags = {}
  tabs.patch = (id, patch) => { flags[id] = patch.loading }
  tabs.destroyView = id => assert.fail('Reload discarded the pending navigation for ' + id)
  tabs.waitForWidevine(drm.promise)
  const open = (id, ready, url = 'https://fixture.invalid/') => {
    const wc = {
      id, session: { ready }, isDestroyed: () => false, isLoading: () => false, getURL: () => '',
      stop() {}, async loadURL(value) { started.push(value) }
    }
    state.tabs[id] = { id, url }
    tabs.views.set(id, { webContents: wc })
    tabs.navigateWhenReady(id, wc, () => started.push(id), url, true)
    return wc
  }
  open('settings', null, 'openarc://browser-settings').getURL = () => 'openarc://browser-settings'
  open('blank', null, 'about:blank').getURL = () => 'about:blank'
  tabs.navigate('settings', 'https://from-settings.invalid/')
  tabs.navigate('blank', 'https://from-blank.invalid/')
  const protectedTab = open('protected')
  protectedTab.navigationHistory = { canGoForward: () => false }
  tabs.forward('protected')
  open('both', extensions.promise)
  open('stopped')
  tabs.stop('stopped')
  assert.equal(flags.stopped, false)
  open('deleted')
  tabs.views.delete('deleted')
  open('navigated').getURL = () => 'https://observed.invalid/'
  open('replaced').isDestroyed = () => true
  open('typed', extensions.promise)
  tabs.navigate('typed', 'https://first.invalid/')
  tabs.navigate('typed', 'https://last.invalid/')
  tabs.reload('typed')
  tabs.reload('typed', true)
  open('retry', extensions.promise)
  tabs.stop('retry')
  tabs.navigate('retry', 'https://retry.invalid/')
  assert.equal(flags.retry, true)
  open('swapped')
  tabs.views.set('swapped', { webContents: {} })
  open('extension', extensions.promise)
  tabs.navigate('extension', 'https://superseded.invalid/')
  tabs.navigateUrl('extension', 'https://extension.invalid/path%20here?text=a+b#page')
  open('cancelled', extensions.promise)
  tabs.navigateUrl('cancelled', 'https://cancelled.invalid/')
  tabs.stop('cancelled')
  assert.deepEqual(activations, [])
  await flush()
  assert.deepEqual(started, ['settings', 'blank'])
  drm.release()
  await flush()
  assert.deepEqual(started, ['settings', 'blank', 'https://from-settings.invalid/', 'https://from-blank.invalid/', 'protected'])
  extensions.release()
  await flush()
  assert.deepEqual(started.slice(5), ['both', 'https://last.invalid/', 'https://retry.invalid/', 'https://extension.invalid/path%20here?text=a+b#page'])
  assert.deepEqual(activations, ['settings', 'blank', 'typed', 'retry'])
  open('warm')
  assert.equal(started.at(-1), 'warm')

  const active = deferred()
  const ops = []
  const withRegistration = name => {
    const wc = open(name)
    wc.session.ready = active.promise
    wc.getURL = () => 'https://open.invalid/'
    wc.isLoading = () => true
    wc.navigationHistory = {
      canGoBack: () => true, canGoForward: () => true,
      goBack: () => ops.push('back'), goForward: () => ops.push('forward')
    }
    wc.reload = () => ops.push('reload')
    wc.reloadIgnoringCache = () => ops.push('hard')
    return wc
  }
  for (const id of ['back', 'forward', 'reload', 'hard', 'superseded', 'stopReload', 'gone']) withRegistration(id)
  tabs.back('back')
  tabs.forward('forward')
  tabs.reload('reload')
  tabs.reload('hard', true)
  tabs.back('superseded')
  tabs.navigate('superseded', 'https://discarded.invalid/')
  tabs.navigate('superseded', 'https://last-while-loading.invalid/')
  tabs.views.get('superseded').webContents.navigationHistory.canGoForward = () => false
  tabs.forward('superseded')
  const resumed = []
  tabs.resumePage = id => resumed.push(id)
  for (const name of ['stale', 'recover', 'stopReload']) {
    if (name !== 'stopReload') withRegistration(name)
    Object.assign(state.tabs[name], { crashed: true, failure: { id: 1 } })
    tabs.reload(name)
  }
  state.tabs.stale.failure = { id: 2 }
  assert.deepEqual(resumed, [], 'Recovery remains visible while reload waits')
  tabs.stop('stopReload')
  tabs.reload('gone')
  tabs.views.delete('gone')
  const loaded = started.length
  assert.deepEqual(ops, [])
  assert.equal(activations.includes('superseded'), false)
  active.release()
  await flush()
  assert.deepEqual(resumed, ['recover'], 'Stop and new failures retire old reload actions')
  assert.deepEqual(ops, ['back', 'forward', 'reload', 'hard', 'reload'])
  assert.deepEqual(started.slice(loaded), ['https://last-while-loading.invalid/'])
  assert.equal(activations.at(-1), 'superseded')

  const first = deferred()
  const second = deferred()
  const handoff = open('handoff', first.promise)
  first.release()
  handoff.session.ready = second.promise
  await flush()
  assert.ok(!started.includes('handoff'), 'A new activation can start while the first promise resumes')
  second.release()
  await flush()
  assert.equal(started.at(-1), 'handoff')
}

async function checkLiveRegistration() {
  const ses = session()
  const stop = start(ses)
  await api.extensionsLoadingFor(ses)
  const load = () => {
    const pending = deferred()
    ses.native = pending.promise
    const task = ses.extensions.loadExtension('extension')
    return { task, ...pending }
  }
  const first = load()
  const ready = api.extensionsLoadingFor(ses)
  assert.ok(ready)
  const second = load()
  assert.equal(api.extensionsLoadingFor(ses), ready)
  first.release()
  await first.task
  assert.equal(api.extensionsLoadingFor(ses), ready, 'All simultaneous registrations must finish')
  second.release(Promise.reject(Error('Registration failed')))
  await assert.rejects(second.task, /Registration failed/)
  await ready
  assert.equal(api.extensionsLoadingFor(ses), null)
  ses.extensions.removeExtension(id)
  assert.equal(timers.size, 0)

  const slow = load()
  const deadline = api.extensionsLoadingFor(ses)
  assert.equal(run(5000), 1)
  await deadline
  assert.equal(api.extensionsLoadingFor(ses), null, 'Slow native activation must not lock a profile')
  const next = load()
  const nextReady = api.extensionsLoadingFor(ses)
  slow.release()
  await slow.task
  assert.equal(api.extensionsLoadingFor(ses), nextReady, 'Late completion cannot release a newer batch')
  stop()
  await nextReady
  assert.equal(api.extensionsLoadingFor(ses), null)
  next.release()
  await assert.rejects(next.task, /Profile closed/)
  assert.equal(timers.size, 0)
}

async function check() {
  await checkInitialLoads()
  await checkLiveRegistration()
  const ses = session()
  const close = start(ses)
  await api.extensionsLoadingFor(ses)
  assert.equal(ses.initialized, 1)
  assert.equal(ses.installs, 0, 'A removed default must stay removed')
  assert.equal(timers.size, 0, 'Settled startup must cancel the navigation timer')

  const load = () => ses.extensions.loadExtension('extension')
  await load()
  ses.serviceWorkers.emit('running-status-changed', { runningStatus: 'running', versionId: 2 })
  assert.equal(timers.size, 1, 'A site worker cannot cancel extension activation')
  ses.serviceWorkers.emit('running-status-changed', { runningStatus: 'running', versionId: 1 })
  assert.equal(timers.size, 0, 'Already running workers need no fallback')
  ses.extensions.removeExtension(id)
  await load()
  ses.extensions.removeExtension(id)
  assert.equal(timers.size, 0, 'Disable cancels the fallback')
  await load()
  await load()
  assert.equal(run(500), 1, 'Rapid reload keeps one fallback per extension')
  assert.deepEqual(ses.starts, [scope])
  await load()
  const stale = ses.extensions.loadExtension
  close()
  assert.equal(timers.size, 0)
  await assert.rejects(stale('stale'), /Profile closed/)
  await assert.rejects(load(), /Profile closed/)

  for (const profile of ['deleted', 'timedOut']) {
    const slow = session()
    const download = deferred()
    slow.download = download.promise
    const stopDownload = start(slow, profile)
    const pending = api.extensionsLoadingFor(slow)
    await flush()
    assert.equal(slow.installs, 1)
    assert.equal(slow.installSignal.aborted, false)
    assert.equal(api.extensionsLoadingFor(slow), pending, 'First navigation waits while the default extension downloads')
    if (profile === 'deleted') stopDownload()
    else assert.equal(run(5000), 1, 'The first install shares the existing startup deadline')
    await pending
    assert.equal(slow.installSignal.aborted, true, 'Cancel the download before releasing navigation')
    assert.equal(api.extensionsLoadingFor(slow), null)
    download.release()
    await flush()
    assert.equal(slow.loads, 0, 'A cancelled download cannot interrupt a running website worker')
    assert.equal(settings.defaultExtensionsInstalled[profile], undefined, 'Cancelled defaults must stay eligible for retry')
    if (profile === 'timedOut') stopDownload()
    assert.equal(timers.size, 0)
  }

  const late = session()
  const native = deferred()
  late.native = native.promise
  const stopNative = start(late, 'installing')
  const registering = api.extensionsLoadingFor(late)
  await flush()
  assert.equal(late.loads, 1)
  assert.equal(api.extensionsLoadingFor(late), registering)
  stopNative()
  await registering
  assert.equal(late.installSignal.aborted, true)
  native.release()
  await flush()
  assert.equal(late.extensions.getExtension(id), undefined, 'Native completion after disposal must unload immediately')
  assert.equal(settings.defaultExtensionsInstalled.installing, undefined)

  const registeringLate = session()
  const registrationDelay = deferred()
  registeringLate.native = registrationDelay.promise
  const stopRegistration = start(registeringLate, 'registrationTimeout')
  const lateGate = api.extensionsLoadingFor(registeringLate)
  await flush()
  assert.equal(registeringLate.loads, 1)
  assert.equal(run(5000), 1)
  await lateGate
  registrationDelay.release()
  await flush()
  assert.equal(registeringLate.extensions.getExtension(id), undefined)
  assert.equal(settings.defaultExtensionsInstalled.registrationTimeout, undefined, 'A rolled-back activation must remain eligible for retry')
  stopRegistration()

  for (const profile of ['removedDuringCleanup', 'deletedDuringCleanup']) {
    const active = session()
    const cleanup = deferred()
    active.cleanup = cleanup.promise
    const dispose = start(active, profile)
    const gate = api.extensionsLoadingFor(active)
    await flush()
    assert.equal(active.extensions.getExtension(id)?.id, id)
    assert.equal(run(5000), 1)
    await gate
    if (profile === 'deletedDuringCleanup') dispose()
    else active.extensions.removeExtension(id)
    cleanup.release()
    await flush()
    if (profile === 'deletedDuringCleanup') {
      assert.equal(settings.defaultExtensionsInstalled[profile], undefined, 'Late cleanup cannot restore a deleted profile’s settings')
    } else {
      assert.deepEqual(settings.defaultExtensionsInstalled[profile], [id], 'A committed install counts even when cleanup finishes after the deadline')
      dispose()
      const next = session()
      const shutdown = start(next, profile)
      await api.extensionsLoadingFor(next)
      assert.equal(next.installs, 0, 'The removed extension must not return on relaunch')
      shutdown()
    }
    assert.equal(timers.size, 0)
  }

  const reused = session()
  const first = deferred()
  reused.startup = first.promise
  const stop = start(reused)
  let settled = false
  void api.extensionsLoadingFor(reused).then(() => { settled = true })
  stop()
  await flush()
  assert.equal(settled, true, 'Deleting the profile unblocks pending navigations')
  assert.equal(timers.size, 0)
  const second = deferred()
  reused.startup = second.promise
  const retire = start(reused)
  const gate = api.extensionsLoadingFor(reused)
  first.release()
  await flush()
  assert.equal(api.extensionsLoadingFor(reused), gate, 'Old startup cannot release the new navigation gate')
  assert.equal(reused.initialized, 0)
  assert.equal(run(5000), 1)
  await gate
  assert.equal(api.extensionsLoadingFor(reused), null)
  second.release()
  await flush()
  assert.equal(reused.initialized, 1)
  await reused.extensions.loadExtension('fresh')
  assert.equal(reused.loads, 1)
  retire()

  const installed = session()
  const download = deferred()
  const registration = deferred()
  installed.download = download.promise
  installed.native = registration.promise
  const stopHappy = start(installed, 'new')
  const startup = api.extensionsLoadingFor(installed)
  assert.ok(startup)
  await flush()
  assert.equal(installed.installs, 1)
  assert.equal(installed.loads, 0)
  assert.equal(api.extensionsLoadingFor(installed), startup)
  download.release()
  await flush()
  assert.equal(installed.loads, 1)
  assert.equal(api.extensionsLoadingFor(installed), startup, 'The page must not start while the network extension is registering')
  assert.equal(settings.defaultExtensionsInstalled.new, undefined)
  registration.release()
  await startup
  assert.equal(api.extensionsLoadingFor(installed), null)
  assert.equal(run(5000), 0)
  assert.equal(installed.installSignal.aborted, false)
  assert.equal(installed.extensions.getExtension(id)?.id, id)
  assert.deepEqual(settings.defaultExtensionsInstalled.new, [id])
  stopHappy()
  mocks.electron.net.isOnline = () => false
  const disconnected = session()
  disconnected.download = deferred().promise
  const stopOffline = start(disconnected, 'offline')
  await flush()
  assert.equal(disconnected.installs, 0)
  assert.equal(api.extensionsLoadingFor(disconnected), null, 'Offline startup must not wait for a new Web Store download')
  assert.equal(settings.defaultExtensionsInstalled.offline, undefined)
  stopOffline()
  const disabled = session()
  disabled.disabled = true
  const stopOff = start(disabled, 'off')
  await flush()
  assert.equal(disabled.installs, 0)
  assert.deepEqual(settings.defaultExtensionsInstalled.off, [id])
  stopOff()
  mocks.electron.net.isOnline = () => true
  const restored = session()
  const stopRestored = start(restored, 'offline')
  await api.extensionsLoadingFor(restored)
  assert.equal(restored.installs, 1)
  assert.deepEqual(settings.defaultExtensionsInstalled.offline, [id])
  stopRestored()
  assert.equal(timers.size, 0)
  const warnings = []
  const warn = console.warn
  try {
    console.warn = message => warnings.push(message)
    await checkWorkerRetry()
    await checkRelay()
  } finally {
    console.warn = warn
  }
  assert.deepEqual(warnings, ['Extension worker for Synthetic did not start: Not registered', 'Extension event relay for Synthetic did not load: ERR_FAILED'])
}

// Node can exit successfully with a pending promise when the fixture controls all timers.
process.exitCode = 1
let deadline
Promise.race([
  check(),
  new Promise((_, reject) => { deadline = setTimeout(() => reject(Error('Unsettled extension startup')), 5000) })
]).finally(() => clearTimeout(deadline)).then(() => {
  console.log('Extension startup, worker and relay recovery, profile deletion and navigation gates passed')
  process.exitCode = 0
}, error => console.error(error))
