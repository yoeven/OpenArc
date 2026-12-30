// Exercise extension download ownership and lifecycle with in-memory pages and Electron events.
const assert = require('node:assert/strict')
const { EventEmitter } = require('node:events')
const { Session } = require('node:inspector/promises')
const { readFileSync } = require('node:fs')
const ts = require('typescript')

function compile(name, mocks, clock = globalThis, extra = '') {
  const source = readFileSync('src/main/' + name + '.ts', 'utf8') + extra
  const { outputText } = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } })
  const out = {}
  Function('exports', 'require', 'setTimeout', 'clearTimeout', 'console', outputText)(out, key => mocks[key] ?? {}, clock.setTimeout, clock.clearTimeout, clock.console)
  return out
}

const network = compile('networkAccess', { 'node:net': require('node:net') })
const url = 'http://localhost:8080/start'
const target = 'http://localhost:8080/end'
const tick = () => new Promise(resolve => setImmediate(resolve))
const extension = { id: 'test', name: 'Fixture' }

function fixture(data = { next: 1, items: [] }) {
  const session = Object.assign(new EventEmitter(), { cookies: new EventEmitter(), extensions: new EventEmitter() })
  const timers = new Map()
  const warnings = []
  const clock = {
    console: { warn: message => warnings.push(message) },
    setTimeout(fn, ms) {
      const key = {}
      timers.set(key, { fn, ms })
      return key
    },
    clearTimeout: key => timers.delete(key)
  }
  const fire = ms => {
    for (const [key, timer] of [...timers]) {
      if (timer.ms !== ms || !timers.delete(key)) continue
      timer.fn()
    }
  }
  const pages = []
  const views = []
  class View {
    constructor() {
      views.push(new WeakRef(this))
      this.webContents = Object.assign(new EventEmitter(), {
        id: pages.length + 1, session,
        mainFrame: { detached: false, isDestroyed: () => false },
        debugger: Object.assign(new EventEmitter(), { attach() {}, isAttached: () => true, detach() { this.emit('detach') }, async sendCommand() {} }),
        async loadURL() {}, getURL: () => 'about:blank',
        downloadURL(value) { assert.equal(value, url) },
        close() {
          this.closed = true
          this.emit('destroyed')
        },
        isDestroyed() { return !!this.closed }
      })
      pages.push(this.webContents)
    }
  }
  const items = new Map()
  const profiles = {
    downloadUiHidden: new Set(), downloadClaims: new Set(), downloadWatchers: new Set(),
    downloadItem: key => items.get(key),
    uniquePath(dir, name) {
      if (dir === '/fixture/blocked') throw Error('ENOTDIR')
      return dir + '/' + name
    }
  }
  const store = {
    state: { downloads: [], settings: { downloadPath: '/fixture' } },
    onChange(fn) {
      this.broadcast = fn
      return () => { this.broadcast = undefined }
    },
    update: fn => fn(store.state),
    retired: 0,
    retireBackup() { this.retired++ }
  }
  const inspected = []
  const missing = new Set()
  const hooks = {}
  const opens = []
  const gesture = { active: true }
  const { setupData, flushExtensionDownloads } = compile('extapi/data', {
    electron: { WebContentsView: View },
    'node:path': require('node:path'),
    'node:fs': {
      existsSync(path) {
        inspected.push(path)
        return !missing.has(path)
      }
    },
    '../profiles': profiles, '../store': { store }, '../networkAccess': network,
    './core': { duringUserGesture: () => gesture.active },
    '../downloadSecurity': {
      openDownload: (path, request) => new Promise(resolve => {
        assert.equal(request.current(), true)
        opens.push({ path, request, confirm: () => resolve(request.current() ? '' : 'cancelled') })
      })
    },
    '../requestHub': { requestHub: () => ({ set(event, key, value) { hooks[key] = value } }) }
  }, clock)
  const calls = {}
  const events = []
  const disposers = []
  const saved = []
  const api = {
    ses: session, file: () => ({ data, save: () => saved.push(structuredClone(data)) }), own() {}, listening: () => [],
    handle(name, callback) { calls[name.split('.')[1]] = (...args) => callback({ extension }, ...args) },
    track(set, value) { set.add(value) },
    onDispose(fn) { disposers.push(fn) }, onForget() {}, onAccessChanged(fn) { this.changed = fn },
    extension: () => extension, canAccess: () => true, has: () => true,
    sendEach(name, read) { events.push([name, ...read(extension)]) }
  }
  setupData(api, {})
  const [claim] = profiles.downloadClaims
  const [watch] = profiles.downloadWatchers
  const attach = (key, source, status = 'progressing', path = '/fixture/site.txt') => {
    const item = Object.assign(new EventEmitter(), {
      status, paused: false,
      getURL: () => target, getURLChain: () => [url, target],
      getFilename: () => 'file.txt', getMimeType: () => 'text/plain',
      getReceivedBytes: () => 50, getTotalBytes: () => 100, getStartTime: () => 1,
      getState() { return this.status },
      isPaused() { return this.paused },
      canResume() { return this.paused || this.status === 'interrupted' },
      update(state) {
        this.status = state
        this.emit('updated', {}, state)
      },
      pause() { this.paused = true },
      resume() {
        this.paused = false
        this.update('progressing')
      },
      finish(state) {
        this.status = state
        items.delete(key)
        this.emit('done', {}, state)
      },
      cancel() { this.finish('cancelled') }
    })
    const ownership = claim(session, item, source)
    if (pages.includes(source)) assert.equal(ownership?.path, '/fixture/' + key + '.txt')
    else assert.equal(ownership, undefined)
    items.set(key, item)
    if (path) store.state.downloads.push({ id: key })
    const id = data.next
    const handle = { id: key, item, path: () => ownership?.path ?? path }
    watch(session, handle)
    return { id, item, handle }
  }
  const get = id => calls.search({ id })[0]
  const dispose = () => {
    api.disposed = true
    for (const fn of disposers) fn()
  }
  return { api, calls, get, attach, pages, views, session, claim, hooks, events, dispose, timers, fire, saved, warnings, opens, gesture, store, inspected, missing, flush: flushExtensionDownloads }
}

async function opening() {
  for (const action of ['confirm', 'unload', 'revoke', 'erase', 'dispose']) {
    const { api, calls, attach, opens, session, gesture, dispose, get } = fixture()
    try {
      const { id, item, handle } = attach('site', { id: 31 })
      await assert.rejects(calls.open(id), /complete/)
      let finish
      handle.finalizing = new Promise(resolve => { finish = resolve })
      item.finish('completed')
      await tick()
      assert.equal(get(id).state, 'in_progress')
      await assert.rejects(calls.open(id), /complete/)
      finish()
      await tick()
      gesture.active = false
      await assert.rejects(calls.open(id), /user gesture/)
      gesture.active = true
      const allowed = api.has
      api.has = (_extension, name) => name !== 'downloads.open'
      await assert.rejects(calls.open(id), /permission/)
      api.has = allowed
      const pending = calls.open(id)
      await assert.rejects(calls.open(id), /waiting for confirmation/)
      assert.equal(opens.length, 1)
      const [{ path, request, confirm }] = opens
      assert.equal(path, '/fixture/site.txt')
      assert.equal(request.extension, extension.name)
      assert.equal(request.url, target)
      assert.equal(request.mimeType, 'text/plain')
      if (action === 'unload') session.extensions.emit('extension-unloaded', {}, extension)
      if (action === 'revoke') {
        api.has = (_extension, name) => name !== 'downloads.open'
        api.changed(extension.id)
        api.has = allowed
      }
      if (action === 'erase') calls.erase({ id })
      if (action === 'dispose') dispose()
      confirm()
      if (action === 'confirm') await pending
      else await assert.rejects(pending, /cancelled/)
    } finally {
      if (!api.disposed) dispose()
    }
  }
}

async function loaderLifetime() {
  const { calls, pages, views, attach, dispose } = fixture()
  const gc = new Session()
  gc.connect()
  const collect = async () => {
    await tick()
    await gc.post('HeapProfiler.collectGarbage')
  }
  try {
    const download = filename => calls.download({ url, filename, method: 'POST', body: 'a=1' })
    const pending = download('post.txt')
    const failed = assert.rejects(download('stopped.txt'), /NETWORK_FAILED/)
    await collect()
    assert.ok(views.every(ref => ref.deref()), 'A pending request lost the view that owns its page')
    pages[1].debugger.detach()
    await failed
    const { item, id } = attach('post', pages[0])
    assert.equal(await pending, id)
    await collect()
    assert.ok(views[0].deref(), 'A running download lost its view')
    assert.equal(views[1].deref(), undefined, 'A failed download retained its view')
    assert.equal(pages[1].isDestroyed(), true)
    assert.equal(pages[0].isDestroyed(), false)
    item.finish('completed')
    await collect()
    assert.equal(pages[0].isDestroyed(), true)
    assert.equal(views[0].deref(), undefined, 'A completed download retained its view')
  } finally {
    gc.disconnect()
    dispose()
  }
}

async function loaderFailure(kind) {
  const { calls, pages, claim, hooks, session, timers, fire, dispose } = fixture()
  try {
    const filename = kind === 'destination' ? 'blocked/file.txt' : 'test.txt'
    const pending = calls.download({ url, filename }).catch(error => error.message)
    await tick()
    const [page] = pages
    if (kind === 'continuation') {
      page.debugger.sendCommand = async () => { throw Error('Request no longer paused') }
      page.debugger.emit('message', {}, 'Fetch.requestPaused', { requestId: 'one' })
    } else if (kind === 'network') page.debugger.emit('message', {}, 'Network.loadingFailed', {})
    else if (kind === 'detach') page.debugger.detach()
    else if (kind === 'destroyed') page.close()
    else if (kind === 'renderer') page.emit('render-process-gone')
    else if (kind === 'timeout') fire(60000)
    else if (kind === 'destination' || kind === 'savePath') {
      const profiles = compile('profiles', {
        './windows': { windows: { forContents() {} } },
        './store': { uid: () => 'test', store: { state: { settings: { downloadPath: '/fixture' } } } },
        electron: { app: {} }
      }, globalThis, '\nexport { setupDownloads }')
      profiles.setupDownloads(session)
      profiles.downloadClaims.add(claim)
      let failed = false
      let attempted = false
      const item = Object.assign(new EventEmitter(), {
        getURLChain: () => [url, target],
        setSavePath() {
          attempted = true
          throw Error('Cannot use the destination')
        },
        setSaveDialogOptions() { assert.fail('Must not show a native chooser') }
      })
      session.emit('will-download', { preventDefault() { failed = true } }, item, page)
      assert.equal(attempted, kind === 'savePath')
      assert.equal(failed, true)
    } else dispose()
    const result = await Promise.race([pending, tick().then(() => 'still pending')])
    const expected = kind === 'dispose' ? 'USER_CANCELED' : ['destination', 'savePath'].includes(kind) ? 'FILE_FAILED' : 'NETWORK_FAILED'
    assert.equal(result, expected, kind)
    assert.ok(page.isDestroyed())
    assert.equal(hooks['extension-downloads'], null)
    assert.equal(timers.size, 0)
    assert.equal(page.debugger.listenerCount('message'), 0)
    assert.equal(page.listenerCount('render-process-gone'), 0)
    assert.equal(network.extensionDownloadAllowed(session, page, { id: 1, url, webContentsId: page.id, initiatorOrigin: 'null', resourceType: 'other' }), false)
  } finally {
    dispose()
  }
}

async function lateReply() {
  const { calls, pages, attach, get, dispose } = fixture()
  try {
    const first = calls.download({ url, filename: 'first.txt' })
    await tick()
    const [page] = pages
    let failCommand
    page.debugger.sendCommand = () => new Promise((_resolve, reject) => { failCommand = reject })
    page.debugger.emit('message', {}, 'Fetch.requestPaused', { requestId: 'one' })
    const owned = attach('first', page)
    const next = calls.download({ url, filename: 'next.txt' })
    await tick()
    failCommand(Error('Detached after claim'))
    await tick()
    assert.equal(await first, owned.id)
    assert.equal(get(owned.id).state, 'in_progress')
    assert.equal(page.isDestroyed(), false)
    const other = attach('next', pages[1])
    assert.equal(await next, other.id)
    owned.item.finish('completed')
    other.item.finish('completed')
    await tick()
    assert.ok(pages.every(p => p.isDestroyed()))
  } finally {
    dispose()
  }
}

async function promptHistory() {
  const { attach, get, events, saved, flush, dispose } = fixture()
  try {
    const prompt = key => attach(key, { id: 32 }, 'progressing', '')
    const pending = prompt('pending')
    pending.item.update('progressing')
    await tick()
    flush()
    assert.deepEqual(saved.at(-1).items, [], 'A Save prompt must not be persisted as a transfer')
    pending.item.cancel()
    await tick()
    assert.equal(get(pending.id), undefined)
    assert.deepEqual(events.filter(([name]) => name === 'downloads.onErased'), [['downloads.onErased', pending.id]])
    const started = prompt('started')
    started.handle.path = () => '/fixture/started.txt'
    started.item.update('progressing')
    started.item.cancel()
    const instant = prompt('instant')
    instant.handle.path = () => '/fixture/instant.txt'
    instant.item.finish('completed')
    await tick()
    assert.equal(get(started.id).error, 'USER_CANCELED')
    assert.equal(get(instant.id).state, 'complete')
    flush()
    assert.deepEqual(saved.at(-1).items.map(row => row.filename), ['/fixture/started.txt', '/fixture/instant.txt'])
  } finally {
    dispose()
  }
}

async function clearedWhileNaming() {
  for (const beforeBroadcast of [false, true]) {
    const { api, calls, get, attach, events, saved, flush, dispose, store } = fixture()
    try {
      const pending = attach('pending', { id: 31 }, 'progressing', '')
      const active = attach('active', { id: 31 })
      api.listening = () => [extension.id]
      const file = attach('finished', { id: 31 })
      const token = events.find(([name]) => name === 'downloads.onDeterminingFilename')[1]
      let moved = false
      file.handle.moveTo = () => { moved = true }
      file.item.finish('completed')
      await tick()
      store.update(s => { s.downloads = s.downloads.filter(d => d.id !== 'finished') })
      if (!beforeBroadcast) store.broadcast()
      calls.suggest(token, { filename: 'late.txt' })
      if (beforeBroadcast) store.broadcast()
      await tick()
      assert.equal(moved, false, 'A late suggestion cannot rename a cleared download')
      assert.equal(get(file.id), undefined)
      assert.equal(get(active.id).state, 'in_progress')
      assert.equal(get(pending.id).state, 'in_progress')
      assert.deepEqual(events.filter(([name]) => name === 'downloads.onErased'), [['downloads.onErased', file.id]])
      flush()
      assert.deepEqual(saved.at(-1).items.map(row => row.uid), ['active'])
    } finally {
      dispose()
    }
  }
}

function targetedSearch() {
  const items = Array.from({ length: 300 }, (_, i) => ({ id: i + 1, uid: String(i), state: 'complete', filename: '/fixture/' + i, exists: true }))
  const { calls, get, inspected, missing, dispose } = fixture({ next: 301, items })
  try {
    assert.equal(get(42).exists, true)
    assert.equal(inspected.length, 1, 'Polling one download should only inspect one file')
    assert.equal(get(999), undefined)
    assert.equal(inspected.length, 1)
    missing.add('/fixture/41')
    assert.deepEqual(calls.search({ filename: '/fixture/41', exists: false }).map(row => row.id), [42])
    assert.deepEqual(inspected, ['/fixture/41', '/fixture/41'])
  } finally {
    dispose()
  }
}

async function historyAndFilename() {
  const { api, calls, get, attach, events, saved, fire, flush, dispose } = fixture()
  try {
    assert.throws(() => calls.download({ url, filename: 'parent/..' }), /Invalid filename/)
    assert.throws(() => calls.download({ url, filename: 'bad\0name' }), /Invalid filename/)
    api.listening = () => [extension.id]
    const { id, item } = attach('site', { id: 31 })
    const token = events.find(([name]) => name === 'downloads.onDeterminingFilename')[1]
    item.finish('completed')
    calls.suggest(token, { filename: 'blocked/file.txt' })
    await tick()
    assert.equal(get(id).filename, '/fixture/site.txt')
    assert.equal(get(id).state, 'complete')
    fire(500)
    assert.equal(saved.length, 1)
    assert.equal(saved[0].items.length, 1)
    calls.erase({ id })
    flush()
    fire(500)
    assert.equal(saved.length, 2)
    assert.deepEqual(saved[1].items, [])
    api.listening = () => []
    attach('deleted', { id: 32 }).item.finish('completed')
    await tick()
  } finally {
    dispose()
  }
  flush()
  fire(500)
  assert.equal(saved.length, 2, 'deleted profiles must not be recreated on quit')
}

async function writeFailure() {
  const { saved, flush, attach, warnings, dispose, timers, session, calls, hooks } = fixture()
  try {
    session.downloadURL = () => { throw Error('session request failed') }
    await assert.rejects(calls.download({ url: 'data:text/plain,fixture' }), /NETWORK_FAILED/)
    assert.equal(hooks['extension-downloads'], null)
    assert.equal(timers.size, 0)
    attach('failed-write', { id: 33 }).item.finish('completed')
    await tick()
    saved.push = () => { throw Error('mock disk full') }
    assert.doesNotThrow(flush)
    assert.equal(warnings.length, 1)
    assert.equal(timers.size, 0)
  } finally {
    dispose()
  }
}

async function run() {
  await opening()
  await loaderLifetime()
  for (const kind of ['continuation', 'network', 'detach', 'destroyed', 'renderer', 'timeout', 'destination', 'savePath', 'dispose']) await loaderFailure(kind)
  await lateReply()
  await promptHistory()
  await clearedWhileNaming()
  targetedSearch()
  await historyAndFilename()
  await writeFailure()
  const { api, calls, get, attach, pages, session, claim, hooks, events, dispose, store } = fixture()
  try {
    const pending = ['one', 'two'].map(key => calls.download({ url, filename: key + '.txt' }))
    await tick()
    const [one, two] = pages
    const site = { id: 30, session }
    const details = { initiatorOrigin: 'null', resourceType: 'other', id: 9, url, webContentsId: one.id, frame: one.mainFrame, webContents: one }
    assert.equal(network.extensionDownloadAllowed(session, one, details), true)
    assert.equal(network.extensionDownloadAllowed(session, one, { ...details, url: target }), true)
    assert.equal(claim({}, { getURLChain: () => [url, target] }, one), undefined)
    assert.equal(hooks['extension-downloads']({ ...details, webContents: site, webContentsId: site.id }), undefined)
    assert.equal(hooks['extension-downloads'](details).requestHeaders['Sec-Fetch-Site'], 'cross-site')
    const web = attach('site', site)
    const second = attach('two', two)
    const first = attach('one', one)
    assert.deepEqual(await Promise.all(pending), [first.id, second.id])
    assert.equal(get(web.id).byExtensionId, undefined)
    assert.equal(get(first.id).byExtensionId, extension.id)
    assert.equal(get(first.id).url, url)
    assert.equal(get(first.id).finalUrl, target)
    assert.equal(hooks['extension-downloads'], null)
    assert.equal(network.extensionDownloadAllowed(session, one, details), false)

    const { id, item } = first
    calls.pause(id)
    assert.equal(get(id).paused, true)
    calls.resume(id)
    assert.equal(get(id).paused, false)
    assert.equal(get(id).canResume, false)
    item.update('interrupted')
    assert.equal(get(id).state, 'interrupted')
    assert.equal(get(id).canResume, true)
    assert.equal(get(id).error, 'NETWORK_FAILED')
    assert.equal(get(id).endTime, undefined)
    assert.throws(() => calls.pause(id), /progress/)
    assert.equal(one.isDestroyed(), false)
    calls.resume(id)
    assert.equal(get(id).error, undefined)
    assert.equal(get(id).state, 'in_progress')
    assert.equal(get(id).canResume, false)
    item.finish('completed')
    await tick()
    assert.equal(get(id).state, 'complete')
    assert.equal(get(id).error, undefined)
    assert.equal(one.isDestroyed(), true)
    const deltas = events.filter(([name, delta]) => name === 'downloads.onChanged' && delta.id === id && delta.state).map(([, delta]) => delta)
    assert.deepEqual(deltas.map(delta => delta.state.current), ['interrupted', 'in_progress', 'complete'])
    assert.deepEqual(deltas[1].error, { previous: 'NETWORK_FAILED' })

    second.item.update('interrupted')
    calls.cancel(second.id)
    await tick()
    assert.equal(get(second.id).error, 'USER_CANCELED')
    assert.equal(get(second.id).canResume, false)
    assert.equal(two.isDestroyed(), true)
    assert.throws(() => calls.resume(second.id), /canResume/)
    web.item.update('interrupted')
    const { retired } = store
    assert.deepEqual(calls.erase({ id: web.id }), [web.id])
    assert.equal(store.retired, retired + 1, 'The recovery copy kept an erased download')
    await tick()
    assert.equal(web.item.status, 'cancelled')
    assert.equal(get(web.id), undefined)
    assert.deepEqual(events.at(-1), ['downloads.onErased', web.id])

    const automatic = attach('automatic', site, 'interrupted')
    assert.equal(get(automatic.id).state, 'interrupted')
    assert.equal(get(automatic.id).canResume, true)
    automatic.item.update('progressing')
    assert.equal(get(automatic.id).state, 'in_progress')
    assert.equal(get(automatic.id).error, undefined)
    automatic.item.update('interrupted')
    automatic.item.finish('completed')
    await tick()
    assert.equal(get(automatic.id).state, 'complete')
    assert.equal(get(automatic.id).error, undefined)

    const terminal = attach('terminal', site)
    terminal.item.finish('interrupted')
    await tick()
    assert.equal(get(terminal.id).state, 'interrupted')
    assert.equal(get(terminal.id).canResume, false)
    assert.equal(get(terminal.id).error, 'NETWORK_FAILED')
    assert.ok(get(terminal.id).endTime)
    assert.throws(() => calls.resume(terminal.id), /canResume/)

    const unloaded = calls.download({ url })
    await tick()
    session.extensions.emit('extension-unloaded', {}, extension)
    await assert.rejects(unloaded, /USER_CANCELED/)
    assert.equal(pages.at(-1).isDestroyed(), true)

    const lost = calls.download({ url })
    await tick()
    api.has = () => false
    api.changed(extension.id)
    await assert.rejects(lost, /USER_CANCELED/)
    assert.equal(pages.at(-1).isDestroyed(), true)
    assert.equal(hooks['extension-downloads'], null)
  } finally {
    dispose()
  }

  const restart = fixture({ next: 3, items: [
    { id: 1, uid: 'interrupted', state: 'interrupted', error: 'NETWORK_FAILED', canResume: true, paused: false },
    { id: 2, uid: 'paused', state: 'in_progress', canResume: true, paused: true }
  ] })
  try {
    for (const id of [1, 2]) {
      assert.equal(restart.get(id).state, 'interrupted')
      assert.equal(restart.get(id).canResume, false)
      assert.equal(restart.get(id).paused, false)
      assert.throws(() => restart.calls.resume(id), /canResume/)
    }
    assert.equal(restart.get(1).error, 'NETWORK_FAILED')
    assert.equal(restart.get(2).error, 'CRASH')
  } finally {
    restart.dispose()
  }
  console.log('Extension download view lifetime, ownership, redirects, timeouts, invalid destinations, interruption, resume, erasure, revocation and shutdown passed')
}

run().catch(error => {
  console.error(error)
  process.exitCode = 1
})
