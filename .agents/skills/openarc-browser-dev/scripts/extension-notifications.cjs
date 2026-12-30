// Exercise the actual handlers without showing notifications, accessing profiles or fetching icons.
const assert = require('node:assert/strict')
const { EventEmitter } = require('node:events')
const { readFileSync } = require('node:fs')
const { test } = require('node:test')
const ts = require('typescript')
const source = readFileSync('src/main/extapi/ui.ts', 'utf8')
const { outputText } = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } })
const load = new Function('exports', 'require', outputText)
const extension = id => ({ id, url: 'chrome-extension://' + id + '/', name: 'Fixture ' + id, manifest: { manifest_version: 3 } })
const first = extension('a'.repeat(32))
const second = extension('b'.repeat(32))
const basic = { type: 'basic', title: 'First', message: 'Message', iconUrl: 'data:image/png;base64,AA==' }
const slow = { title: 'Replacement', iconUrl: 'https://icon.invalid/image.png' }

function profile() {
  const active = new Map([first, second].map(ext => [ext.id, ext]))
  const grants = new Set(active.keys())
  const extensions = Object.assign(new EventEmitter(), { getAllExtensions: () => [...active.values()] })
  const handlers = {}
  const forget = []
  const dispose = []
  const access = []
  const events = []
  const gestures = []
  const shown = []
  const pending = []
  const ses = {
    extensions, serviceWorkers: new EventEmitter(),
    fetch: (_url, options) => new Promise((resolve, reject) => {
      // Resolve even after cancellation to exercise a late network callback.
      pending.push({ signal: options?.signal, reject, finish: (response = new Response(new Uint8Array(1))) => resolve(response) })
    })
  }
  class Notification extends EventEmitter {
    static isSupported() { return true }
    constructor(options) {
      super()
      if (options.title === 'ctor-failure') throw Error('Synthetic native failure')
      this.options = options
    }
    show() {
      if (this.options.title === 'show-failure') throw Error('Synthetic native failure')
      shown.push(this)
    }
    close() {
      this.closed = true
      this.emit('close', { reason: 'applicationHidden' })
    }
  }
  const api = {
    ses, disposed: false, library: {}, internals: { api: { browserAction: { activateClick() {} } }, ctx: { store: new EventEmitter() } },
    file: (_name, data) => ({ data, save() {} }), track() {},
    handle: (name, fn) => { handlers[name] = fn },
    extension: id => active.get(id),
    has: (ext, permission) => permission === 'notifications' && grants.has(ext.id),
    onForget: fn => forget.push(fn), onAccessChanged: fn => access.push(fn), onDispose: fn => dispose.push(fn),
    send: (...args) => events.push(args)
  }
  const modules = {
    electron: { Notification, ipcMain: new EventEmitter(), nativeImage: { createFromDataURL() {}, createFromBuffer(bytes) { return { bytes, isEmpty: () => false } } } },
    '../tabs': { tabs: { allWebContents: () => [] } },
    './core': { noteUserGesture(session, id) {
      assert.equal(session, ses)
      gestures.push(id)
    } },
    'node:crypto': require('node:crypto')
  }
  const ui = {}
  load(ui, id => modules[id] ?? {})
  ui.setupUi(api, {})
  const invoke = ext => async (name, ...args) => handlers['notifications.' + name]({ extension: ext }, ...args)
  return {
    invoke, call: invoke(first), events, gestures, shown, pending, grants,
    changed: id => access.forEach(fn => fn(id)),
    unload() {
      active.delete(first.id)
      extensions.emit('extension-unloaded', {}, first)
      active.set(first.id, { ...first })
    },
    forget: () => forget.forEach(fn => fn(first.id)),
    dispose() {
      api.disposed = true
      dispose.forEach(fn => fn())
    },
    revoke() {
      grants.delete(first.id)
      access.forEach(fn => fn(first.id))
    }
  }
}

test('create, update, clicks, actions and programmatic clear', async () => {
  const f = profile()
  const id = await f.call('create', basic)
  assert.ok(id)
  assert.equal(await f.call('getPermissionLevel'), 'granted')
  assert.equal(await f.call('update', 'absent', {}), false)
  assert.equal(await f.call('update', id, { message: 'Updated', buttons: [{ title: 'Action' }] }), true)
  const [before, after] = f.shown
  assert.equal(before.closed, true)
  assert.deepEqual(before.eventNames(), [])
  assert.equal(after.options.body, 'Updated')
  assert.equal(after.options.subtitle, first.name)
  after.emit('click', {})
  after.emit('action', { actionIndex: 0 }, 1)
  assert.deepEqual(f.events, [[first.id, 'notifications.onClicked', id], [first.id, 'notifications.onButtonClicked', id, 0]])
  assert.deepEqual(f.gestures, [first.id, first.id])
  assert.deepEqual(await f.call('getAll'), { [id]: true })
  assert.equal(await f.call('clear', id), true)
  assert.equal(await f.call('clear', id), false)
  assert.equal(f.events.length, 2)
  assert.deepEqual(after.eventNames(), [])
})

test('a late icon cannot replace a newer update', async () => {
  const f = profile()
  const pending = f.call('create', 'id', { ...basic, ...slow })
  await f.call('update', 'id', { iconUrl: basic.iconUrl, message: 'Last' })
  f.pending[0].finish()
  await pending
  assert.deepEqual(f.shown.map(n => [n.options.title, n.options.body]), [['Replacement', 'Last']])
  assert.equal(f.pending[0].signal?.aborted, true)
})

test('creating an existing ID replaces it even when the new icon fails', async () => {
  const f = profile()
  await f.call('create', 'id', basic)
  const previous = f.shown[0]
  const pending = f.call('create', 'id', { ...basic, ...slow })
  previous.emit('close', { reason: 'userCanceled' })
  f.pending[0].reject(Error('Synthetic unavailable icon'))
  assert.equal(await pending, 'id')
  assert.equal(previous.closed, true)
  assert.deepEqual(f.shown.map(n => n.options.title), ['First', 'Replacement'])
  assert.deepEqual(f.events, [])
})

for (const reason of ['failed', 'timedOut', 'applicationHidden']) test('old ' + reason + ' preserves a pending replacement', async () => {
  const f = profile()
  await f.call('create', 'id', basic)
  const pending = f.call('update', 'id', slow)
  f.shown[0].emit(reason === 'failed' ? 'failed' : 'close', { reason })
  f.pending[0].finish()
  await pending
  assert.deepEqual(f.shown.map(note => note.options.title), ['First', 'Replacement'])
  assert.deepEqual(f.events, [])
  assert.deepEqual(await f.call('getAll'), { id: true })
  assert.deepEqual(f.shown[0].eventNames(), [])
})

test('a user dismissal stops a pending update', async () => {
  const f = profile()
  await f.call('create', 'id', basic)
  const pending = f.call('update', 'id', slow)
  f.shown[0].emit('close', { reason: 'userCanceled' })
  f.pending[0].finish()
  await pending
  assert.deepEqual(f.events, [[first.id, 'notifications.onClosed', 'id', true]])
  assert.deepEqual(await f.call('getAll'), {})
  assert.equal(f.shown.length, 1)
})

test('close and failure clean up exactly once', async () => {
  const f = profile()
  for (const reason of [undefined, 'timedOut', 'failed']) {
    await f.call('create', 'id', basic)
    const native = f.shown.at(-1)
    native.emit(reason === 'failed' ? 'failed' : 'close', { reason })
    native.emit('close', {})
    assert.deepEqual(native.eventNames(), [])
    assert.deepEqual(await f.call('getAll'), {})
  }
  assert.deepEqual(f.events, [true, false].map(user => [first.id, 'notifications.onClosed', 'id', user]))
})

for (const operation of ['clear', 'unload', 'forget', 'revoke', 'dispose']) test(operation + ' cancels icon work and stale events', async () => {
  const f = profile()
  await f.call('create', 'id', basic)
  const old = f.shown[0]
  const pending = f.call('update', 'id', slow)
  if (operation === 'clear') await f.call('clear', 'id')
  else f[operation]()
  old.emit('click', {})
  old.emit('action', {}, 1)
  old.emit('close', { reason: 'userCanceled' })
  f.pending[0].finish()
  await pending
  assert.equal(old.closed, true)
  assert.deepEqual(old.eventNames(), [])
  assert.deepEqual(f.events, [])
  assert.deepEqual(f.gestures, [])
  assert.equal(f.shown.length, 1)
  assert.equal(f.pending[0].signal?.aborted, true)
})

test('revocation affects only the owning extension and profile', async () => {
  const a = profile()
  const b = profile()
  const peer = a.invoke(second)
  for (const call of [a.call, peer, b.call]) await call('create', 'id', basic)
  a.changed(second.id)
  a.revoke()
  await assert.rejects(a.call('create', 'id', basic), /notifications permission/)
  assert.deepEqual(await peer('getAll'), { id: true })
  assert.deepEqual(await b.call('getAll'), { id: true })
  a.grants.add(first.id)
  a.changed(first.id)
  assert.deepEqual(await a.call('getAll'), {})
})

test('late native callbacks and late icon completions recheck the permission', async () => {
  const f = profile()
  await f.call('create', 'id', basic)
  const pending = f.call('update', 'id', slow)
  f.grants.delete(first.id)
  f.shown[0].emit('click', {})
  f.shown[0].emit('action', { actionIndex: 0 })
  f.pending[0].finish()
  await pending
  assert.deepEqual(f.events, [])
  assert.deepEqual(f.gestures, [])
  assert.equal(f.shown.length, 1)
  assert.equal(f.shown[0].closed, true)
  for (const name of ['update', 'clear', 'getAll', 'getPermissionLevel']) await assert.rejects(f.call(name, 'id', basic), /notifications permission/)
})

test('bad options and native errors never leave phantom registrations', async () => {
  const f = profile()
  for (const invalid of [{ type: 'list', items: [null] }, { buttons: [null] }, { title: 'ctor-failure' }, { title: 'show-failure' }]) {
    await assert.rejects(f.call('create', 'broken', { ...basic, ...invalid }))
    assert.deepEqual(await f.call('getAll'), {})
  }
  await f.call('create', 'id', basic)
  await assert.rejects(f.call('update', 'id', { buttons: [null] }))
  assert.equal(f.shown[0].closed, undefined)
  await f.call('update', 'id', { title: 'Valid' })
  assert.equal(f.shown.at(-1).options.title, 'Valid')
})

test('bounded remote icon preserves the received bytes', async () => {
  const f = profile()
  const create = f.call('create', 'remote', { ...basic, ...slow })
  f.pending[0].finish(new Response(new Uint8Array([4, 8, 15, 16])))
  await create
  assert.deepEqual([...f.shown[0].options.icon.bytes], [4, 8, 15, 16])
})

for (const mode of ['declared', 'streamed', 'stalled']) test('fall back to an iconless notification for ' + mode + ' response limits', async t => {
  const f = profile()
  const deadline = new AbortController()
  t.mock.method(AbortSignal, 'timeout', () => deadline.signal)
  let canceled = false
  const response = new Response(new ReadableStream({
    start(controller) {
      controller.enqueue(new Uint8Array(mode === 'streamed' ? 2 * 1024 * 1024 : 1))
      controller.enqueue(Uint8Array.of(5))
      if (mode !== 'stalled') controller.enqueue(Uint8Array.of(9))
    },
    cancel() { canceled = true }
  }), { headers: mode === 'declared' ? { 'Content-Length': '2097153' } : {} })
  const create = f.call('create', 'remote', { ...basic, ...slow })
  f.pending[0].finish(response)
  await new Promise(resolve => setImmediate(resolve))
  if (mode === 'stalled') deadline.abort()
  await new Promise(resolve => setImmediate(resolve))
  assert.ok(canceled)
  assert.equal(await create, 'remote')
  assert.equal(f.shown[0].options.icon, undefined)
})
