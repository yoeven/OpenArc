// Exercise packaged recovery and worker handoff using a private scratch directory,
// opaque in-memory vault tokens and a synthetic macOS notification center.
const assert = require('node:assert/strict')
const { randomBytes, randomUUID } = require('node:crypto')
const { EventEmitter } = require('node:events')
const { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } = require('node:fs')
const { tmpdir } = require('node:os')
const { join } = require('node:path')
const { test } = require('node:test')
const secretsOver = require('./secrets-fixture.cjs')
const tick = secretsOver.settle
const { deserialize, serialize } = require('node:v8')
const ts = require('typescript')
const source = ts.transpileModule(readFileSync('src/main/webNotifications.ts', 'utf8'), {
  compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS }
}).outputText
const load = new Function('exports', 'require', 'process', source)
const scope = 'https://one.example.test/alerts/'
const other = 'https://two.example.test/updates/'
const site = new URL(scope).origin
const channel = 'openarc-web-notifications'
const fields = (title, tag = 'news') => ({
  title, body: 'Private test detail', tag, dir: 'auto', lang: 'en', icon: '', badge: '', image: '', timestamp: 1000,
  silent: true, renotify: false, requireInteraction: true, vibrate: [],
  actions: [{ title: 'Read', action: 'open', icon: '' }], data: { message: title, bytes: new Uint8Array([5, 3, 1]) }
})

class IPC extends EventEmitter {
  handlers = new Map()
  handle(name, callback) {
    assert(!this.handlers.has(name))
    this.handlers.set(name, callback)
  }
  removeHandler(name) { this.handlers.delete(name) }
}

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'openarc-notification-history-'))
  t.after(() => rmSync(root, { force: true, recursive: true }))
  const delivered = new Map()
  const history = []
  const vault = new Map()
  const counters = { history: 0, reads: 0, writes: 0, shows: 0 }
  const machine = { delivered, counters, locked: false, error: false, hold: null, os: 'granted' }
  machine.observer = id => history.find(n => n.id === id && n.listenerCount('click'))
  machine.savedIds = file => {
    const value = vault.get(readFileSync(file).toString('hex'))
    assert(value, 'Expected an encrypted notification ledger')
    return deserialize(Buffer.from(value, 'base64')).items.map(item => item.notification.id)
  }
  machine.appendRecord = (file, record) => {
    const key = readFileSync(file).toString('hex')
    const data = deserialize(Buffer.from(vault.get(key), 'base64'))
    data.items.push(record)
    vault.set(key, serialize(data).toString('base64'))
  }
  const safeStorage = {
    isEncryptionAvailable: () => !machine.locked,
    encryptString(text) {
      counters.writes++
      assert(!machine.locked)
      const token = randomBytes(32)
      vault.set(token.toString('hex'), text)
      return token
    },
    decryptString(token) {
      counters.reads++
      assert(!machine.locked)
      const text = vault.get(token.toString('hex'))
      if (!text) throw Error('Invalid test token')
      return text
    }
  }
  class Notification extends EventEmitter {
    static isSupported() { return true }
    static async getHistory() {
      counters.history++
      const result = [...delivered.keys()].map(id => new Notification({ id, restored: true }))
      if (machine.hold) await machine.hold.promise
      if (machine.error) throw Error('Simulated history exception')
      history.push(...result)
      return result
    }
    static remove(ids) {
      for (const id of [ids].flat()) delivered.delete(id)
    }
    constructor(options) {
      super()
      Object.assign(this, options)
    }
    show() {
      if (machine.failShow) throw Error('Simulated display failure')
      counters.shows++
      delivered.set(this.id, this)
      queueMicrotask(() => this.emit('show', {}))
    }
    close() {
      // Electron's macOS history wrappers only observe the original banner.
      if (!this.restored) delivered.delete(this.id)
      this.emit('close', { reason: 'applicationHidden' })
    }
    user(event) {
      delivered.delete(this.id)
      this.emit(event, event === 'action' ? { actionIndex: 0 } : { reason: 'userCanceled' })
    }
  }
  class PushSubscriptions {
    constructor(_file, _permission, dispatch, session) {
      session.push = signal => dispatch(scope, { type: 'push' }, signal)
    }
    start() {}
    clear() {}
    dispose() {}
    retrySave() {}
  }
  machine.foreign = () => {
    const n = new Notification({ id: 'web-' + randomUUID(), title: 'Identical' })
    delivered.set(n.id, n)
    return n
  }
  machine.boot = ({ isolated = false } = {}) => {
    const app = Object.assign(new EventEmitter(), {
      isPackaged: true,
      getPath(name) {
        assert.equal(name, 'userData')
        return root
      }
    })
    const ipcMain = new IPC()
    const secrets = secretsOver(safeStorage)
    const imports = {
      electron: { app, ipcMain, Notification },
      './secrets': secrets,
      './vaultIsolation': { isolatedTestVault: isolated },
      './webPushSubscriptions': { PushSubscriptions }
    }
    const api = {}
    load(api, id => imports[id] ?? (id.startsWith('node:') ? require(id) : assert.fail('Unexpected dependency ' + id)), { platform: 'darwin' })
    api.registerWebNotifications()
    // As in index.ts, a quit retries what could not be saved and waits for what is on its way.
    const quit = async () => {
      api.retryNotificationSaves()
      await secrets.unfinishedSaves()
      app.emit('will-quit')
    }
    t.after(quit)
    const profile = (id = 'default', { persistent = true, refreshOnStart = true } = {}) => {
      const log = { begins: 0, ends: 0, messages: [], denied: new Set(), startup: null, manual: false }
      const workers = []
      const services = Object.assign(new EventEmitter(), {
        getAllRunning: () => Object.fromEntries(workers.filter(worker => worker.running).map(worker => [worker.versionId, { scope: worker.scope }])),
        getWorkerFromVersionID: id => workers.find(w => w.versionId === id && w.running),
        async startWorkerForScope(scope) {
          if (log.startup) await log.startup.promise
          const current = workers.find(worker => worker.scope === scope)
          if (!current) throw Error('Unregistered test worker')
          if (!current.running) current.start()
          return current
        }
      })
      function worker(scope) {
        const ipc = new IPC()
        const entry = {
          ipc, scope, versionId: workers.length + 1, running: false,
          isDestroyed: () => !entry.running,
          startTask() {
            log.begins++
            return { end() {
              assert(entry.running, 'ServiceWorkerMain is destroyed')
              log.ends++
            } }
          },
          send(name, permission, token, event) {
            assert.equal(name, 'openarc-notification-event')
            if (!event) {
              entry.permission = permission
              return
            }
            log.messages.push({ permission, token, event })
            if (!log.manual) queueMicrotask(() => entry.ack(token))
          },
          unregistered: (token, success) => ipc.emit('openarc-worker-unregistered', {}, { op: 'unregistered', scope, token, success }),
          ack: token => ipc.emit('openarc-notification-ack', {}, token, true),
          stop() {
            entry.running = false
            services.emit('running-status-changed', { versionId: entry.versionId, runningStatus: 'stopped' })
          },
          start() {
            entry.running = true
            for (const runningStatus of ['starting', 'running']) services.emit('running-status-changed', { versionId: entry.versionId, runningStatus })
          },
          request: (op, fields) => ipc.handlers.get(channel)({ serviceWorker: entry, session, type: 'service-worker', versionId: entry.versionId }, { op, scope, ...fields })
        }
        workers.push(entry)
        entry.start()
        return entry
      }
      const active = worker(scope)
      worker(other)
      const session = { isPersistent: () => persistent, serviceWorkers: services }
      const drop = api.setupWebNotifications(session, id, {
        permission: (origin, siteOnly) => log.denied.has(origin) ? 'denied' : siteOnly ? 'granted' : machine.os,
        hasVisibleTab: origin => log.visibleOrigin === origin,
        open: (url, target) => log.open?.(url, target)
      })
      const refresh = (mode = machine.os === 'granted' ? 'ready' : 'system-off', change) => api.refreshWebNotifications(session, mode, change)
      const request = (scope, req) => {
        const frame = { isDestroyed: () => false, origin: new URL(scope).origin }
        frame.top = frame
        const sender = { isDestroyed: () => false, session, mainFrame: frame }
        return ipcMain.handlers.get(channel)({ sender, senderFrame: frame }, { scope, ...req })
      }
      const show = (title, target = scope, tag) => request(target, { op: 'show', notification: fields(title, tag) })
      const list = async (target = scope) => (await request(target, { op: 'list', tag: '' })).notifications ?? []
      const titles = async target => (await list(target)).map(n => n.title).sort()
      const post = async (title, target = scope, tag) => {
        assert.deepEqual(await show(title, target, tag), {})
        const item = (await list(target)).find(n => n.title === title)
        assert(item)
        const native = delivered.get(item.id)
        assert(native)
        return native
      }
      const clear = origin => api.clearWebNotifications(session, origin && (candidate => candidate === origin))
      const file = join(root, 'Profiles', id, 'notifications.bin')
      if (refreshOnStart) void refresh()
      return { active, clear, drop, file, list, log, post, push: session.push, refresh, request, services, session, show, titles, worker }
    }
    return { profile, quit, client: api.notificationClientForFrame }
  }
  return machine
}

test('only live, profile-owned IDs from the encrypted ledger survive a restart', async t => {
  const m = fixture(t)
  let app = m.boot()
  let a = app.profile()
  let b = app.profile('other')
  const [left, right, stale] = await Promise.all([a.post('Identical'), b.post('Identical'), a.post('Dismissed', other)])
  const foreign = m.foreign()
  assert.notEqual(left.id, right.id)
  for (const p of [a, b]) {
    assert.equal(statSync(p.file).mode & 0o777, 0o600)
    assert.equal(readFileSync(p.file).length, 32)
  }
  await app.quit()
  assert.equal(left.listenerCount('click'), 0)
  assert.equal(a.services.listenerCount('running-status-changed'), 0)
  stale.close()
  app = m.boot()
  a = app.profile()
  b = app.profile('other')
  await tick()
  assert.equal(m.counters.shows, 3)
  assert.equal((await a.list())[0].id, left.id)
  assert.equal((await b.list())[0].id, right.id)
  assert.deepEqual(await a.list(other), [])
  assert.deepEqual(foreign.eventNames(), [])
  assert(!m.observer(foreign.id))
  await a.refresh()
  await a.refresh()
  assert.equal(m.counters.history, 2)
  const restored = m.observer(left.id)
  restored.user('action')
  restored.emit('click')
  m.observer(right.id).user('close')
  await tick()
  assert.equal(a.log.messages.length, 1)
  const { event } = a.log.messages[0]
  assert.equal(event.type, 'notificationclick')
  assert.equal(event.action, 'open')
  assert.deepEqual(event.notification.data, fields('Identical').data)
  assert.deepEqual(b.log.messages.map(m => m.event.type), ['notificationclose'])
  assert.equal(a.log.ends, 1)
  assert.equal(b.log.ends, 1)
  assert(!existsSync(a.file))
  assert(!existsSync(b.file))
  assert(m.delivered.has(foreign.id))
})

test('a full-size site payload survives recovery with its browser-assigned ID', async t => {
  const m = fixture(t)
  const app = m.boot()
  const p = app.profile()
  const limit = 256 * 1024
  const notification = { ...fields('Boundary'), data: new Uint8Array(limit) }
  const overhead = serialize(notification).length - limit
  notification.data = new Uint8Array(limit - overhead + 1)
  assert.deepEqual(await p.request(scope, { op: 'show', notification }), { error: 'TypeError' })
  notification.data = new Uint8Array(limit - overhead)
  assert.equal(serialize(notification).length, limit)
  assert.deepEqual(await p.request(scope, { op: 'show', notification }), {})
  const [saved] = await p.list()
  await app.quit()
  const next = m.boot().profile()
  await tick()
  assert.deepEqual((await next.list()).map(n => n.id), [saved.id])
})

test('recovery writes only when it prunes an outdated notification', async t => {
  const m = fixture(t)
  const app = m.boot()
  const p = app.profile()
  const saved = await p.post('Preserved')
  const stale = await p.post('Stale', other)
  await app.quit()
  const writes = m.counters.writes
  const next = m.boot()
  next.profile()
  await tick()
  assert(m.observer(saved.id))
  assert.equal(m.counters.writes, writes)
  await next.quit()
  stale.close()
  m.boot().profile()
  await tick()
  assert.deepEqual(m.savedIds(p.file), [saved.id])
  assert.equal(m.counters.writes, writes + 1)
})

test('private or isolated profiles cannot inspect or present signed application history', async t => {
  const m = fixture(t)
  const app = m.boot()
  const profile = app.profile()
  const item = await profile.post('Untouched')
  await app.quit()
  const isolated = m.boot({ isolated: true }).profile()
  const incognito = m.boot().profile('private', { persistent: false })
  for (const p of [isolated, incognito]) {
    assert.deepEqual(await p.list(), [])
    assert((await p.show('Never visible')).error)
  }
  assert.equal(m.counters.history, 0)
  assert.equal(m.counters.reads, 0)
  assert(m.delivered.has(item.id))
})

test('explicit Allow after unlocking reloads an unavailable store without a pending reset', async t => {
  const m = fixture(t)
  const first = m.boot()
  const source = first.profile()
  const saved = await source.post('Original')
  await first.quit()

  m.locked = true
  const next = m.boot()
  const p = next.profile()
  const second = new URL(other).origin
  p.log.denied.add(second)
  await tick()
  m.locked = false
  await p.refresh()
  assert.equal(m.counters.reads, 0, 'routine refresh must not prompt for storage')
  p.log.denied.delete(second)
  await p.refresh('ready', 'grant')
  await tick()
  const fresh = await p.post('Just allowed', other)
  assert.deepEqual((await p.list()).map(n => n.id), [saved.id])
  assert.deepEqual((await p.list(other)).map(n => n.id), [fresh.id])
  assert.deepEqual(m.savedIds(source.file).sort(), [saved.id, fresh.id].sort())
  const reads = m.counters.reads
  await p.refresh('ready', 'grant')
  assert.equal(m.counters.reads, reads, 'a readable ledger does not need a second load')
})

for (const record of [null, { scope: other, notification: {} }]) {
  test('a valid record before a damaged ' + (record ? 'notification' : 'entry') + ' stays private', async t => {
    const m = fixture(t)
    const app = m.boot()
    const source = app.profile()
    const saved = await source.post('Private')
    await app.quit()
    m.appendRecord(source.file, record)
    const original = readFileSync(source.file)
    const next = m.boot().profile()
    await tick()
    assert.deepEqual(await next.list(), [])
    assert.equal(m.counters.history, 0)
    assert(!m.observer(saved.id))
    assert.deepEqual(await next.show('Untracked'), { error: 'AbortError' })
    assert.deepEqual(readFileSync(source.file), original)
  })
}

test('locked and damaged stores cannot expose metadata or inspect unrelated notifications', async t => {
  const m = fixture(t)
  const app = m.boot()
  const source = app.profile()
  await source.post('Stored')
  await app.quit()
  m.locked = true
  const locked = m.boot()
  const unavailable = locked.profile()
  await unavailable.refresh()
  await unavailable.refresh()
  await tick()
  assert.deepEqual(await unavailable.list(), [])
  assert.deepEqual(await unavailable.show('Untracked'), { error: 'AbortError' })
  assert.equal(m.counters.reads, 0)
  assert.equal(m.counters.history, 0)
  await unavailable.clear()
  assert(!existsSync(source.file))
  await locked.quit()
  m.locked = false
  writeFileSync(source.file, 'unrecognized')
  const bad = m.boot().profile()
  await tick()
  assert.deepEqual(await bad.list(), [])
  assert.equal(m.counters.history, 0)
})

for (const when of ['before restore', 'after restore']) {
  test('scoped history deletion can be retried in place when the vault locks ' + when, async t => {
    const m = fixture(t)
    const first = m.boot()
    const source = first.profile()
    const remove = await source.post('Target alert')
    const keep = await source.post('Sibling alert', other)
    await first.quit()

    m.locked = when === 'before restore'
    const p = m.boot().profile()
    await tick()
    if (!m.locked) assert(m.observer(keep.id))
    m.locked = true
    const saved = readFileSync(p.file)
    await p.refresh('site-change')
    await p.refresh()
    await tick()
    assert.deepEqual(readFileSync(p.file), saved)
    assert(m.delivered.has(remove.id) && m.delivered.has(keep.id))

    await assert.rejects(async () => p.clear(site), error => {
      assert(error instanceof Error && error.message)
      assert.doesNotMatch(error.message, /example\.test|notifications\.bin|openarc-notification-history-|Target alert|Sibling alert/i)
      return true
    })
    assert.deepEqual(readFileSync(p.file), saved)
    assert(m.delivered.has(keep.id))

    m.locked = false
    await p.clear(site)
    assert.deepEqual(m.savedIds(p.file), [keep.id])
    assert(!m.delivered.has(remove.id) && m.delivered.has(keep.id))
    assert.deepEqual(await p.titles(), [])
    assert.deepEqual(await p.titles(other), ['Sibling alert'])
  })
}

test('copying a valid ledger to another profile cannot reattach it', async t => {
  const m = fixture(t)
  const app = m.boot()
  const p = app.profile()
  const native = await p.post('Original')
  await app.quit()
  const copy = join(p.file, '..', '..', 'duplicate')
  mkdirSync(copy)
  writeFileSync(join(copy, 'notifications.bin'), readFileSync(p.file))
  const otherProfile = m.boot().profile('duplicate')
  await tick()
  assert.deepEqual(await otherProfile.list(), [])
  assert.equal(native.listenerCount('click'), 0)
  assert.equal(m.counters.history, 0)
})

test('a nonempty tag replaces across scopes of one origin while lists stay registration-specific', async t => {
  const m = fixture(t)
  const p = m.boot().profile()
  const sibling = new URL('/new-scope/', scope).href
  p.worker(sibling)
  const original = await p.post('Original')
  const unrelated = await p.post('Unrelated', other)
  const replacement = await p.post('Replacement', sibling)
  assert(!m.delivered.has(original.id))
  assert(m.delivered.has(replacement.id))
  assert(m.delivered.has(unrelated.id))
  assert.deepEqual(await p.titles(), [])
  assert.deepEqual(await p.titles(sibling), ['Replacement'])
  await p.post('No tag', scope, '')
  await p.post('Also no tag', sibling, '')
  assert.deepEqual(await p.titles(), ['No tag'])
  assert.deepEqual(await p.titles(sibling), ['Also no tag', 'Replacement'])
})

test('explicit revocation after unlock retires only matching alerts even before the permission refresh', async t => {
  const m = fixture(t)
  const app = m.boot()
  const p = app.profile()
  const revoked = await p.post('Retire')
  const keep = await p.post('Keep', other)
  await app.quit()
  m.locked = true
  const next = m.boot().profile()
  assert.equal(m.counters.reads, 0)
  m.locked = false
  await next.refresh('ready', [site])
  assert(!m.delivered.has(revoked.id))
  assert(m.delivered.has(keep.id))
  assert.deepEqual(await next.titles(), [])
  assert.deepEqual(await next.titles(other), ['Keep'])
  assert.deepEqual(m.savedIds(p.file), [keep.id])
  m.locked = true
  await next.refresh('site-change', 'all')
  assert(!existsSync(p.file))
  assert(!m.delivered.has(keep.id))
})

test('regranting while the vault is locked cannot restore an alert revoked after a locked launch', async t => {
  const m = fixture(t)
  const first = m.boot()
  const source = first.profile()
  const revoked = await source.post('Revoked while locked')
  const keep = await source.post('Still allowed', other)
  await first.quit()

  m.locked = true
  const locked = m.boot()
  const p = locked.profile()
  p.log.denied.add(site)
  await p.refresh('ready', [site])
  assert.equal(p.active.permission, 'denied')
  p.log.denied.delete(site)
  await p.refresh('ready')
  assert.equal(p.active.permission, 'granted')
  assert.equal(m.counters.reads, 0)
  assert(m.delivered.has(keep.id))

  await locked.quit()
  m.locked = false
  const restored = m.boot().profile()
  await tick()
  assert.deepEqual(await restored.titles(), [], 'Regrant must not revive an older banner')
  assert.deepEqual(await restored.titles(other), ['Still allowed'])
  assert(!m.delivered.has(revoked.id) && !m.observer(revoked.id))
  assert(m.delivered.has(keep.id) && m.observer(keep.id))
  assert.deepEqual(m.savedIds(restored.file), [keep.id])
})

for (const startsLocked of [false, true]) {
  test(`Allow retries a scoped reset after unlock without reviving alerts (locked on startup: ${startsLocked})`, async t => {
    const m = fixture(t)
    let app = m.boot()
    let p = app.profile()
    const old = await p.post('No longer visible')
    await p.post('Other site', other)
    const peer = app.profile('peer')
    const kept = await peer.post('Other profile')
    m.locked = true
    if (startsLocked) {
      await app.quit()
      app = m.boot()
      p = app.profile()
    }
    p.log.denied.add(site)
    await p.refresh('ready', [site])
    p.log.denied.delete(site)
    await p.refresh('ready', 'grant')
    assert.deepEqual(await p.show('Too soon'), { error: 'AbortError' })
    m.locked = false
    const reads = m.counters.reads
    await p.refresh('pending')
    await p.refresh('ready')
    assert.equal(m.counters.reads, reads, 'background refresh cannot retry the vault')
    await p.refresh('ready', 'grant')
    await tick()
    assert.deepEqual(await p.titles(), [])
    assert.deepEqual(await p.titles(other), ['Other site'])
    assert(!m.delivered.has(old.id))
    assert(m.delivered.has(kept.id))
    await p.post('New permission')
    await app.quit()
    const next = m.boot()
    const fresh = next.profile()
    const sibling = next.profile('peer')
    await tick()
    assert.deepEqual(await fresh.titles(), ['New permission'])
    assert.deepEqual(await fresh.titles(other), ['Other site'])
    assert.deepEqual(await sibling.titles(), ['Other profile'])
  })
}

test('OS uncertainty updates workers without discarding history or delaying explicit site revocation', async t => {
  const m = fixture(t)
  const app = m.boot()
  const p = app.profile()
  const revoked = await p.post('Removed by user')
  const keep = await p.post('Still allowed', other)
  await app.quit()
  m.hold = Promise.withResolvers()
  const next = m.boot().profile()
  assert.equal(next.active.permission, 'granted')
  m.os = 'denied'
  await next.refresh('pending')
  assert.equal(next.active.permission, 'denied')
  assert(m.delivered.has(revoked.id) && m.delivered.has(keep.id))
  next.log.denied.add(site)
  await next.refresh('site-change')
  assert(!m.delivered.has(revoked.id))
  m.hold.resolve()
  await tick()
  assert(m.delivered.has(keep.id))
  m.os = 'granted'
  next.log.denied.clear()
  await next.refresh()
  assert.equal(next.active.permission, 'granted')
  assert.deepEqual(await next.titles(), [])
  assert.deepEqual(await next.titles(other), ['Still allowed'])
})

test('denied OS or site access retires only matching native alerts without a website event', async t => {
  const m = fixture(t)
  let app = m.boot()
  let p = app.profile()
  const first = await p.post('Still allowed')
  const second = await p.post('Revoked', other)
  await app.quit()
  app = m.boot()
  m.hold = Promise.withResolvers()
  p = app.profile()
  p.log.denied.add(new URL(other).origin)
  await p.refresh()
  m.hold.resolve()
  await tick()
  assert.deepEqual(await p.titles(), ['Still allowed'])
  assert(!m.delivered.has(second.id))
  assert(m.delivered.has(first.id))
  m.os = 'denied'
  await p.refresh()
  assert.deepEqual(await p.list(), [])
  assert.equal(m.delivered.size, 0)
  m.os = 'granted'
  await p.refresh()
  first.emit('click', {})
  assert(!m.observer(first.id))
  assert.deepEqual(await p.list(), [])
  await tick()
  assert.deepEqual(p.log.messages, [])
  assert(!existsSync(p.file))
})

test('closing, replacing or revoking a restored notification removes its macOS banner', async t => {
  const m = fixture(t)
  const previous = m.boot()
  const original = previous.profile()
  const closed = await original.post('Close', scope, 'close')
  const replaced = await original.post('Replace', scope, 'replace')
  const revoked = await original.post('Revoke', other)
  await previous.quit()
  const p = m.boot().profile()
  assert.deepEqual(await p.titles(), ['Close', 'Replace'])
  const observers = [closed, replaced, revoked].map(n => m.observer(n.id))
  await p.request(scope, { op: 'close', id: closed.id })
  const keep = await p.post('Replacement', scope, 'replace')
  p.log.denied.add(new URL(other).origin)
  await p.refresh()
  assert.deepEqual([...m.delivered.keys()], [keep.id])
  for (const observer of observers) {
    assert.deepEqual(observer.eventNames(), [])
    observer.emit('click', {})
  }
  await tick()
  assert.deepEqual(p.log.messages, [])
  assert.deepEqual(await p.titles(), ['Replacement'])
})

test('a permission change during the history lookup removes the denied banner', async t => {
  const { m, profile, old, keep } = await pendingRecovery(t)
  profile.log.denied.add(site)
  m.hold.resolve()
  await tick()
  assert(!m.delivered.has(old.id))
  assert(!m.observer(old.id))
  assert(m.delivered.has(keep.id))
  assert.deepEqual(await profile.titles(other), ['Unaffected'])
})

test('a transient history error recovers without replaying notifications or reading the vault twice', async t => {
  const m = fixture(t)
  const app = m.boot()
  const original = await app.profile().post('Original')
  await app.quit()
  m.error = true
  const p = m.boot().profile()
  await tick()
  assert.deepEqual(await p.list(), [])
  assert.equal(original.listenerCount('click'), 0)
  assert.equal(m.counters.shows, 1)
  m.error = false
  await p.refresh()
  await tick()
  assert.deepEqual(await p.titles(), ['Original'])
  assert.equal(m.observer(original.id).listenerCount('click'), 1)
  assert.equal(m.counters.shows, 1)
  assert.equal(m.counters.reads, 1)
})

test('targeted deletion before macOS returns its permission decision preserves only the sibling site', async t => {
  const m = fixture(t)
  const previous = m.boot()
  const original = previous.profile()
  const old = await original.post('Deleted early')
  await original.post('Kept', other)
  await previous.quit()
  const p = m.boot().profile('default', { refreshOnStart: false })
  p.clear(site)
  await p.refresh()
  await tick()
  assert.deepEqual(await p.titles(), [])
  assert.deepEqual(await p.titles(other), ['Kept'])
  assert(!m.delivered.has(old.id))
})

async function pendingRecovery(t) {
  const m = fixture(t)
  const app = m.boot()
  const p = app.profile()
  const old = await p.post('Pending')
  const keep = await p.post('Unaffected', other)
  await app.quit()
  m.hold = Promise.withResolvers()
  const next = m.boot()
  const profile = next.profile()
  await tick()
  assert.equal(m.counters.history, 1)
  return { m, next, profile, old, keep }
}

test('the first list query sees the same restored items as later queries', async t => {
  const { m, profile } = await pendingRecovery(t)
  const initial = profile.titles()
  await tick()
  m.hold.resolve()
  assert.deepEqual(await initial, ['Pending'])
  assert.deepEqual(await profile.titles(), ['Pending'])
  assert.equal(m.counters.history, 1)
})

test('targeted site data deletion wins over a delayed history read', async t => {
  const { m, profile, old, keep } = await pendingRecovery(t)
  profile.clear(site)
  m.hold.resolve()
  await tick()
  assert.deepEqual(await profile.titles(), [])
  assert.deepEqual(await profile.titles(other), ['Unaffected'])
  assert.equal(old.listenerCount('click'), 0)
  assert(!m.delivered.has(old.id))
  assert(m.delivered.has(keep.id))
})

test('a targeted clear persists if the browser quits before history responds', async t => {
  const { m, profile, next } = await pendingRecovery(t)
  profile.clear(site)
  await next.quit()
  m.hold.resolve()
  await tick()
  const restarted = m.boot().profile()
  await tick()
  assert.deepEqual(await restarted.titles(), [])
  assert.deepEqual(await restarted.titles(other), ['Unaffected'])
})

test('full reset retires stale macOS entries even while restoration is pending', async t => {
  const { m, profile, old, keep } = await pendingRecovery(t)
  profile.clear()
  m.hold.resolve()
  await tick()
  assert(!existsSync(profile.file))
  assert.deepEqual(await profile.titles(), [])
  assert.deepEqual(await profile.titles(other), [])
  assert(!m.delivered.has(old.id))
  assert(!m.delivered.has(keep.id))
})

test('profile disposal stops an outstanding history request from attaching callbacks', async t => {
  const { m, profile, old, keep } = await pendingRecovery(t)
  profile.drop()
  m.hold.resolve()
  await tick()
  assert.equal(old.listenerCount('click'), 0)
  assert.equal(keep.listenerCount('action'), 0)
  assert.equal(profile.services.listenerCount('running-status-changed'), 0)
  assert(!existsSync(profile.file))
})

test('show during restore replaces its older tag and preserves unrelated records', async t => {
  const { m, profile, old, keep, next } = await pendingRecovery(t)
  const posting = profile.show('Newer')
  await tick()
  m.hold.resolve()
  assert.deepEqual(await posting, {})
  await tick()
  assert.deepEqual(await profile.titles(), ['Newer'])
  assert.deepEqual(await profile.titles(other), ['Unaffected'])
  assert(!m.delivered.has(old.id))
  assert(m.delivered.has(keep.id))
  await next.quit()
  const restarted = m.boot().profile()
  await tick()
  assert.deepEqual(await restarted.titles(), ['Newer'])
  assert.deepEqual(await restarted.titles(other), ['Unaffected'])
})

test('quit while awaiting history keeps opaque records available on next launch', async t => {
  const { m, profile, old, next } = await pendingRecovery(t)
  await next.quit()
  m.hold.resolve()
  await tick()
  assert.equal(old.listenerCount('click'), 0)
  assert(existsSync(profile.file))
  const restarted = m.boot().profile()
  await tick()
  assert.deepEqual(await restarted.titles(), ['Pending'])
})

test('a failed native post leaves the older same-tag record intact', async t => {
  const m = fixture(t)
  const p = m.boot().profile()
  const old = await p.post('Old')
  m.failShow = true
  assert.equal((await p.show('Never shown')).error, 'AbortError')
  assert.deepEqual(await p.titles(), ['Old'])
  assert(m.delivered.has(old.id))
})

async function clickNavigation(t, url = site + '/redirect') {
  const app = fixture(t).boot()
  const p = app.profile()
  p.log.manual = true
  const notification = await p.post('Open')
  notification.user('click')
  await tick()
  const { token } = p.log.messages[0]
  const target = Object.assign(new EventEmitter(), {
    session: p.session,
    isDestroyed: () => false,
    mainFrame: { origin: site, url: site + '/inbox', isDestroyed: () => false }
  })
  p.log.open = address => {
    assert.equal(address, url)
    return target
  }
  const request = () => p.active.request('open', { url, token, focus: false })
  const result = request()
  await tick()
  return { app, p, target, result, request, token }
}

test('only the opened top frame can identify a same-origin redirected client, once', async t => {
  const { app, p, target, result, request, token } = await clickNavigation(t)
  const otherTab = { ...target, mainFrame: { ...target.mainFrame } }
  assert.equal(app.client(otherTab, otherTab.mainFrame), undefined)
  assert.equal(app.client(target, { ...target.mainFrame, parent: target.mainFrame }), undefined)
  assert.deepEqual(app.client(target, target.mainFrame), { token, scope })
  assert.equal(app.client(target, target.mainFrame), undefined)
  assert.deepEqual(await result, { success: true })
  assert.deepEqual(await request(), { success: false })
  assert.deepEqual(target.eventNames(), [])
  p.active.ack(token)
})

test('the registering origin alone can claim the final client after a cross-origin click', async t => {
  const foreign = new URL(other).origin
  for (const final of [site, foreign]) {
    const { app, target, p, token, result } = await clickNavigation(t, foreign + '/open')
    target.mainFrame.origin = final
    assert.deepEqual(app.client(target, target.mainFrame), final === site ? { token, scope } : undefined)
    assert.deepEqual(await result, { success: final === site })
    p.active.ack(token)
  }
})

test('cross-origin redirects, ended clicks and cancelled navigations cannot identify a client', async t => {
  for (const reason of ['cross-origin', 'revocation', 'worker stop', 'destroyed', 'render-process-gone', 'dom-ready']) {
    const { app, p, target, result } = await clickNavigation(t)
    if (reason === 'cross-origin') target.mainFrame.origin = new URL(other).origin
    else if (reason === 'revocation') {
      p.log.denied.add(site)
      await p.refresh()
    } else if (reason === 'worker stop') p.active.stop()
    else target.emit(reason)
    assert.equal(app.client(target, target.mainFrame), undefined, reason)
    target.mainFrame.origin = site
    assert.equal(app.client(target, target.mainFrame), undefined, reason)
    assert.deepEqual(await result, { success: false }, reason)
    assert.deepEqual(target.eventNames(), [], reason)
  }
})

test('after delivery, revocation, worker stop, teardown and duplicate ACK release exactly one task', async t => {
  for (const reason of ['revoked', 'stopped', 'deleted', 'ack']) {
    const m = fixture(t)
    const p = m.boot().profile()
    p.log.manual = true
    const n = await p.post('Click')
    n.user('click')
    await tick()
    assert.equal(p.log.begins, 1)
    assert.equal(p.log.ends, 0)
    const token = p.log.messages[0].token
    if (reason === 'revoked') {
      m.os = 'denied'
      await p.refresh()
    } else if (reason === 'stopped') p.active.stop()
    else if (reason === 'deleted') p.drop()
    else p.active.ack(token)
    await tick()
    assert.equal(p.log.ends, reason === 'stopped' ? 0 : 1)
    p.active.ack(token)
    await tick()
    assert.equal(p.log.ends, reason === 'stopped' ? 0 : 1)
  }
})

test('worker, profile and app disposal release the worker bridge without removing other handlers', async t => {
  for (const reason of ['stopped', 'deleted', 'quit']) {
    const m = fixture(t)
    const app = m.boot()
    const p = app.profile()
    const { ipc } = p.active
    const independent = () => {}
    ipc.on('independent', independent)
    ipc.handle('unrelated', independent)
    assert.equal(ipc.listenerCount('openarc-worker-permission'), 1)
    assert.equal(ipc.listenerCount('openarc-notification-ack'), 1)
    assert.equal(ipc.listenerCount('openarc-worker-unregistered'), 1)
    assert(ipc.handlers.has(channel))
    if (reason === 'stopped') p.active.stop()
    else if (reason === 'deleted') p.drop()
    else await app.quit()
    await tick()
    assert.equal(ipc.listenerCount('openarc-worker-permission'), 0, reason)
    assert.equal(ipc.listenerCount('openarc-notification-ack'), 0, reason)
    assert.equal(ipc.listenerCount('openarc-worker-unregistered'), 0, reason)
    assert(!ipc.handlers.has(channel), reason)
    assert.deepEqual(ipc.listeners('independent'), [independent])
    assert.equal(ipc.handlers.get('unrelated'), independent)
    if (reason === 'stopped') {
      p.active.start()
      assert.equal(ipc.listenerCount('openarc-worker-permission'), 1)
      assert.equal(ipc.listenerCount('openarc-notification-ack'), 1)
      assert.equal(ipc.listenerCount('openarc-worker-unregistered'), 1)
      assert(ipc.handlers.has(channel))
    }
  }
})

test('clear cancels pending worker startup before the show operation can post', async t => {
  const m = fixture(t)
  const p = m.boot().profile()
  p.log.startup = Promise.withResolvers()
  const posting = p.show('Cancelled')
  await tick()
  p.clear(site)
  p.log.startup.resolve()
  await posting
  assert.equal(m.delivered.size, 0)
  assert.deepEqual(await p.titles(), [])
})

test('clear cancels delayed notification clicks on a worker that has yet to start', async t => {
  const m = fixture(t)
  const p = m.boot().profile()
  const n = await p.post('Alert')
  p.log.startup = Promise.withResolvers()
  n.user('click')
  await tick()
  p.clear(site)
  p.log.startup.resolve()
  await tick()
  assert.equal(p.log.begins, 0)
  assert.deepEqual(p.log.messages, [])
})

test('a different storage partition cannot unregister the first-party notification scope', async t => {
  const m = fixture(t)
  const p = m.boot().profile()
  const current = await p.post('First party')
  const partitioned = p.worker(scope)
  assert.equal((await partitioned.request('list')).error, 'InvalidStateError')
  assert.equal((await partitioned.request('prepareUnregister')).error, 'InvalidStateError')
  const { token } = await p.active.request('prepareUnregister')
  assert(token)
  assert.equal((await partitioned.request('unregistered', { success: true, token })).error, 'InvalidStateError')
  partitioned.unregistered(token, true)
  assert.equal(p.log.ends, 0)
  p.active.unregistered(token, false)
  p.active.unregistered(token, true)
  assert.equal((await p.active.request('unregistered', { success: true, token })).error, 'InvalidStateError')
  assert.equal(p.log.ends, 1)
  assert.deepEqual(await p.titles(), ['First party'])
  assert(m.delivered.has(current.id))
  await p.request(scope, { op: 'unregistered', success: true })
  assert.deepEqual(await p.list(), [])
})

test('a worker can finish unregistering after its registration disappears from scope lookup', async t => {
  const m = fixture(t)
  const p = m.boot().profile()
  const current = await p.post('Removed')
  await p.post('Keep', other)
  const { token } = await p.active.request('prepareUnregister')
  assert(token)
  assert.equal(p.log.begins, 1)
  p.services.startWorkerForScope = async () => { throw Error('Registration is gone') }
  assert(p.active.unregistered(token, true))
  await tick()
  assert.equal(p.log.ends, 1)
  assert(!m.delivered.has(current.id))
  assert.deepEqual(await p.titles(), [])
  assert.deepEqual(await p.titles(other), ['Keep'])
})

test('clearing data or losing a worker invalidates pending unregister confirmations', async t => {
  for (const reason of ['clear', 'stop', 'quit']) {
    const m = fixture(t)
    const app = m.boot()
    const p = app.profile()
    const { token } = await p.active.request('prepareUnregister')
    if (reason === 'clear') p.clear(site)
    if (reason === 'stop') {
      p.active.stop()
      p.active.start()
    }
    if (reason === 'quit') await app.quit()
    assert.equal(p.log.ends, reason === 'stop' ? 0 : 1)
    if (reason === 'quit') continue
    await p.post('New')
    p.active.unregistered(token, true)
    assert.equal((await p.active.request('unregistered', { token, success: true })).error, 'InvalidStateError')
    assert.deepEqual(await p.titles(), ['New'])
  }
})

test('Blink can destroy the last worker before unregister resolves', async t => {
  const m = fixture(t)
  const p = m.boot().profile()
  const current = await p.post('Removed')
  await p.post('Unaffected', other)
  const { token } = await p.active.request('prepareUnregister')
  assert(token)
  const start = p.services.startWorkerForScope
  p.services.startWorkerForScope = async name => {
    if (name === scope) throw Error('No such registration')
    return start(name)
  }
  p.active.stop()
  assert(!p.active.unregistered(token, true))
  await tick()
  await tick()
  assert.equal(p.log.ends, 0)
  assert(!m.delivered.has(current.id))
  assert.deepEqual(await p.titles(other), ['Unaffected'])
})

test('unsubscribe cancels a push before worker startup without waiting for the old worker', async t => {
  const m = fixture(t)
  const p = m.boot().profile()
  p.log.startup = Promise.withResolvers()
  const controller = new AbortController()
  let result
  const pending = p.push(controller.signal).then(success => { result = success })
  await tick()
  controller.abort()
  await tick()
  assert.equal(result, false)
  p.log.startup.resolve()
  await pending
  await tick()
  assert.equal(p.log.begins, 0)
  assert.deepEqual(p.log.messages, [])
  assert.equal(m.counters.shows, 0)
  assert(await p.push(new AbortController().signal))
  assert.equal(p.log.begins, 1)
  assert.equal(m.counters.shows, 1)
})

test('only the delivering profile’s visible origin can suppress the fallback when the worker finishes', async t => {
  const m = fixture(t)
  const app = m.boot()
  const p = app.profile()
  const peer = app.profile('peer')
  peer.log.visibleOrigin = site
  p.log.manual = true
  const push = async visibleOrigin => {
    const pending = p.push()
    await tick()
    p.log.visibleOrigin = visibleOrigin
    p.active.ack(p.log.messages.at(-1).token)
    assert(await pending)
    assert.equal(p.log.ends, p.log.begins)
  }
  await push(site)
  assert.equal(m.counters.shows, 0)
  await push(site + ':8443')
  assert.equal(m.counters.shows, 1)
  await push(undefined)
  assert.equal(m.counters.shows, 1)
  assert.equal(m.delivered.size, 1)
})

test('browser fallback stays private after restart and cannot be replaced or closed through a sibling registration', async t => {
  const m = fixture(t)
  const first = m.boot()
  const p = first.profile()
  const sibling = site + '/other/'
  p.worker(sibling)
  const own = await p.post('Site alert', sibling, 'openarc-web-push')
  assert(await p.push())
  assert.equal(m.delivered.size, 2)
  assert(m.delivered.has(own.id))
  const id = [...m.delivered.keys()].find(key => key !== own.id)
  assert.deepEqual(await p.titles(), [])
  assert.deepEqual(await p.titles(sibling), ['Site alert'])
  await first.quit()
  const q = m.boot().profile()
  assert.deepEqual(await q.titles(), [])
  await q.request(scope, { op: 'close', id })
  assert(m.delivered.has(id))
  assert(await q.push())
  assert.equal(m.counters.shows, 2)
  await q.post('Replacement')
  assert(!m.delivered.has(id))
  assert(m.delivered.has(own.id))
  assert.deepEqual(await q.titles(), ['Replacement'])
  assert(await q.push())
  assert.equal(m.counters.shows, 3)
})

test('the browser alert opens only the delivering origin and checks consent again on click', async t => {
  const m = fixture(t)
  const p = m.boot().profile()
  const urls = []
  p.log.open = url => { urls.push(url) }
  for (const granted of [true, false]) {
    assert(await p.push())
    if (!granted) p.log.denied.add(site)
    const [alert] = m.delivered.values()
    alert.user('click')
    await tick()
    assert.deepEqual(urls, [site + '/'])
    assert.equal(m.delivered.size, 0)
  }
  assert(p.log.messages.every(item => item.event.type === 'push'))
})

test('a timed out background push follows visibility rules and a late ACK cannot create another alert', async t => {
  const m = fixture(t)
  const p = m.boot().profile()
  p.log.manual = true
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const pending = p.push()
  await tick()
  t.mock.timers.tick(30000)
  assert(await pending)
  assert.equal(m.delivered.size, 1)
  const [alert] = m.delivered.values()
  assert(alert.silent)
  assert.deepEqual(await p.list(), [])
  p.active.ack(p.log.messages[0].token)
  alert.user('close')
  await tick()
  assert.equal(m.counters.shows, 1)
  assert.equal(p.log.messages.length, 1)
  assert.equal(p.log.ends, 1)
})

test('unsubscribe prevents a late fallback while leaving existing alerts and click tasks alone', async t => {
  const m = fixture(t)
  const p = m.boot().profile()
  p.log.manual = true
  await p.post('Keep')
  const clicked = await p.post('Click', scope, 'click')
  clicked.user('click')
  const controller = new AbortController()
  const pending = p.push(controller.signal)
  await tick()
  assert.equal(p.log.begins, 2)
  controller.abort()
  assert.equal(await pending, false)
  p.active.ack(p.log.messages.find(m => m.event.type === 'push').token)
  await tick()
  assert.equal(p.log.ends, 1)
  assert.equal(m.counters.shows, 2)
  assert.deepEqual(await p.titles(), ['Keep'])
  p.active.ack(p.log.messages.find(m => m.event.type === 'notificationclick').token)
  await tick()
  assert.equal(p.log.ends, 2)
})
