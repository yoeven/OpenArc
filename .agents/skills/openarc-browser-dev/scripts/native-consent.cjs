// Synthetic native messaging. Both the host directory and child processes exist only in memory.
const assert = require('node:assert/strict')
const { EventEmitter } = require('node:events')
const { readFileSync } = require('node:fs')
const { test } = require('node:test')
const ts = require('typescript')
const source = readFileSync('src/main/extapi/runtime.ts', 'utf8')
const { outputText } = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } })
const load = new Function('exports', 'require', 'setTimeout', outputText)
const name = 'com.openarc.synthetic'
const tick = () => new Promise(resolve => setImmediate(resolve))
const extension = id => ({ id, url: 'chrome-extension://' + id + '/', manifest: {} })
const first = extension('a'.repeat(32))
const second = extension('b'.repeat(32))

function caller(ext = first, versionId = 1) {
  const sender = Object.assign(new EventEmitter(), {
    versionId, ipc: new EventEmitter(), sent: [], tasks: 0,
    isDestroyed: () => false,
    send(...args) { this.sent.push(args) },
    startTask() {
      this.tasks++
      return { end: () => this.tasks-- }
    }
  })
  return { sender, type: versionId ? 'service-worker' : 'frame', extension: ext }
}

function child() {
  const host = Object.assign(new EventEmitter(), { stdout: new EventEmitter(), exitCode: null, writes: [], ends: 0 })
  host.stdin = Object.assign(new EventEmitter(), {
    writable: true,
    write(frame) {
      assert.equal(frame.readUInt32LE(), frame.length - 4)
      host.writes.push(JSON.parse(frame.subarray(4).toString()))
    },
    end() { host.ends++ }
  })
  host.reply = value => {
    const body = Buffer.from(JSON.stringify(value))
    const header = Buffer.alloc(4)
    header.writeUInt32LE(body.length)
    host.stdout.emit('data', Buffer.concat([header, body]))
  }
  return host
}

function profile() {
  const active = new Map([first, second].map(ext => [ext.id, ext]))
  const grants = new Set(active.keys())
  const extensions = Object.assign(new EventEmitter(), { getAllExtensions: () => [...active.values()] })
  const serviceWorkers = new EventEmitter()
  const handlers = {}
  const forget = []
  const hosts = []
  const manifest = { name, type: 'stdio', path: 'host', allowed_origins: [first.url, second.url] }
  const api = {
    ses: { extensions, serviceWorkers }, disposed: false, listening: () => [],
    handle: (name, fn) => { handlers[name] = fn },
    extension: id => active.get(id),
    has: (ext, permission) => permission === 'nativeMessaging' && grants.has(ext.id),
    onForget: fn => forget.push(fn),
    onAccessChanged: fn => { api.changed = fn },
    onDispose(fn) {
      api.dispose = () => {
        api.disposed = true
        fn()
      }
    }
  }
  const files = {
    lstat: async () => ({ isDirectory: () => true, isFile: () => true, nlink: 1 }),
    readFile: async () => JSON.stringify(manifest)
  }
  const modules = {
    electron: { app: { on() {}, getPath: () => '/synthetic', commandLine: { hasSwitch: () => true } } },
    'node:path': require('node:path'),
    'node:fs': { promises: files, existsSync: () => true },
    'node:child_process': { spawn() {
      const host = child()
      hosts.push(host)
      return host
    } }
  }
  const runtime = {}
  load(runtime, id => modules[id] ?? {}, () => {})
  runtime.setupRuntime(api, { ids: () => [] }, {}, { disabledExtensions: () => [] })
  return {
    api, files, hosts, grants, manifest,
    connect: (event, id = 'port') => handlers['runtime.connectNative'](event, id, name),
    disconnect: (event, id = 'port') => handlers['runtime.disconnectNative'](event, id),
    send: event => handlers['runtime.sendNativeMessage'](event, name, { text: 'hello' }),
    unload() {
      active.delete(first.id)
      extensions.emit('extension-unloaded', {}, first)
      active.set(first.id, { ...first })
    },
    forget: () => forget.forEach(fn => fn(first.id)),
    revoke() {
      grants.delete(first.id)
      api.changed(first.id)
    },
    stop: () => serviceWorkers.emit('running-status-changed', { runningStatus: 'stopped', versionId: 1 })
  }
}

test('permission and host allowlist are both required, with Chrome errors for missing hosts', async () => {
  const f = profile()
  const event = caller()
  f.revoke()
  await assert.rejects(f.connect(event), /forbidden/)
  await assert.rejects(f.send(event), /forbidden/)
  f.grants.add(first.id)
  f.manifest.allowed_origins = [second.url]
  await assert.rejects(f.connect(event), /forbidden/)
  f.manifest.name = 'com.openarc.other'
  await assert.rejects(f.send(event), /Specified native messaging host not found/)
  assert.equal(f.hosts.length, 0)
  assert.equal(event.sender.tasks, 0)
  assert.deepEqual(event.sender.ipc.eventNames(), [])
})

for (const [reason, cancel] of Object.entries({
  reload: f => f.unload(),
  uninstall: f => f.forget(),
  revocation: f => f.revoke(),
  disposal: f => f.api.dispose(),
  'worker stop': f => f.stop()
})) {
  test(reason + ' releases active and pending ports and one-shot requests', async () => {
    const f = profile()
    const event = caller()
    await f.connect(event)
    const active = assert.rejects(f.send(event), /forbidden/)
    await tick()
    assert.equal(f.hosts.length, 2)
    let release
    const reading = new Promise(resolve => { release = resolve })
    f.files.readFile = () => reading
    const pending = [assert.rejects(f.connect(event, 'second'), /forbidden/), assert.rejects(f.send(event), /forbidden/)]
    await tick()
    assert.equal(event.sender.tasks, 4)
    cancel(f)
    await Promise.all([active, ...pending])
    assert.equal(event.sender.tasks, 0)
    assert.deepEqual(event.sender.ipc.eventNames(), [])
    assert.deepEqual(f.hosts.map(host => host.ends), [1, 1])
    f.grants.add(first.id)
    release(JSON.stringify(f.manifest))
    await tick()
    assert.equal(f.hosts.length, 2)
    for (const host of f.hosts) host.reply('late')
    assert.deepEqual(event.sender.sent.map(([name]) => name), ['crx-native-msg-port-disconnect'])
  })
}

test('recheck permission immediately before launch even without an access change event', async () => {
  const f = profile()
  const event = caller()
  const pending = assert.rejects(f.send(event), /forbidden/)
  f.grants.delete(first.id)
  await pending
  assert.equal(f.hosts.length, 0)
  assert.equal(event.sender.tasks, 0)
})

test('a retired worker cannot interrupt cleanup for the rest of the profile', async () => {
  const f = profile()
  const retired = caller()
  retired.sender.startTask = () => ({ end() { throw new Error('Worker stopped') } })
  const other = caller(second, 2)
  await f.connect(retired)
  await f.connect(other, 'other')
  f.api.dispose()
  assert.equal(other.sender.tasks, 0)
  assert.deepEqual(f.hosts.map(host => host.ends), [1, 1])
  await assert.rejects(f.send(other), /forbidden/)
})

test('disconnect during lookup and reuse of the same port leave only its new owner connected', async () => {
  const f = profile()
  const a = caller()
  const b = caller(second, 2)
  const pending = f.connect(a)
  f.disconnect(a)
  const open = f.connect(b)
  b.sender.ipc.emit('crx-native-msg-port', {}, 'first 🚀')
  await Promise.all([pending, open])
  assert.equal(f.hosts.length, 1)
  assert.equal(a.sender.tasks, 0)
  f.disconnect(a)
  f.disconnect({ ...a, sender: b.sender })
  f.disconnect(caller(second, 3))
  f.unload()
  f.stop()
  f.revoke()
  assert.equal(b.sender.tasks, 1)
  b.sender.ipc.emit('crx-native-msg-port', {}, 'second')
  assert.deepEqual(f.hosts[0].writes, ['first 🚀', 'second'])
  f.hosts[0].reply('reply')
  assert.deepEqual(b.sender.sent, [['crx-native-msg-port', 'reply']])
  f.disconnect(b)
  f.disconnect(b)
  assert.equal(f.hosts[0].ends, 1)
  assert.equal(b.sender.tasks, 0)
})

test('one-shot success and host exit each release exactly once', async () => {
  const f = profile()
  const event = caller()
  const result = f.send(event)
  await tick()
  assert.deepEqual(f.hosts[0].writes, [{ text: 'hello' }])
  f.hosts[0].reply('answer')
  f.hosts[0].reply('late')
  assert.equal(await result, 'answer')
  assert.equal(f.hosts[0].ends, 1)
  await f.connect(event)
  f.hosts[1].exitCode = 0
  f.hosts[1].emit('exit')
  f.hosts[1].stdin.emit('error', new Error('closed'))
  assert.equal(event.sender.tasks, 0)
  assert.deepEqual(event.sender.ipc.eventNames(), [])
  assert.deepEqual(event.sender.sent, [['crx-native-msg-port-disconnect', 'Native host has exited.']])
})

test('page requests share lifetime listeners and drop them after navigation or destruction', async () => {
  const f = profile()
  const event = caller(first, 0)
  await f.connect(event)
  const one = assert.rejects(f.send(event), /forbidden/)
  assert.equal(event.sender.listenerCount('destroyed'), 1)
  event.sender.emit('did-start-navigation', { isMainFrame: true, isSameDocument: true })
  assert.equal(f.hosts[0].ends, 0)
  event.sender.emit('did-start-navigation', { isMainFrame: true, isSameDocument: false })
  await one
  assert.deepEqual(event.sender.eventNames(), [])
  assert.equal(f.hosts[0].ends, 1)
  const pending = assert.rejects(f.connect(event), /forbidden/)
  event.sender.emit('destroyed')
  await pending
  await tick()
  assert.equal(f.hosts.length, 1)
  assert.deepEqual(event.sender.eventNames(), [])
  assert.deepEqual(event.sender.ipc.eventNames(), [])
})
