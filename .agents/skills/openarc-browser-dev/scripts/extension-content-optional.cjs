// Run the generated content shim against synthetic storage bindings and a local permission bridge.
const assert = require('node:assert/strict')
const fs = require('node:fs')
const { tmpdir } = require('node:os')
const { join } = require('node:path')
const ts = require('typescript')
const access = {}
const source = fs.readFileSync('src/main/extensionAccess.ts', 'utf8')
const code = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText
Function('exports', 'require', code)(access, require)

function fixture(root, required, reply) {
  const dir = fs.mkdtempSync(join(root, 'extension-'))
  const file = join(dir, 'manifest.json')
  const manifest = {
    manifest_version: 3, name: 'Storage', version: '1',
    permissions: required ? ['storage'] : [], optional_permissions: required ? [] : ['storage'],
    content_scripts: [{ matches: ['https://example.invalid/*'], js: ['one.js', 'two.js'] }]
  }
  fs.writeFileSync(file, JSON.stringify(manifest))
  access.prepareExtension(dir, root, 'en-US')
  const loaded = JSON.parse(fs.readFileSync(file, 'utf8'))
  assert.deepEqual(loaded.permissions, ['storage'])
  assert.equal(loaded.content_scripts[0].js[0], access.CONTENT_SHIM)
  const shim = Function('globalThis', 'window', fs.readFileSync(join(dir, access.CONTENT_SHIM), 'utf8'))
  const key = 'oa' + access.contentKey(dir)
  const window = new EventTarget()
  const send = (name, detail) => window.dispatchEvent(new CustomEvent(name, { detail }))
  const grant = allowed => send(key + 'p', allowed ? '1' : '0')
  let requests = 0
  window.addEventListener('openarc-content-permissions', () => {
    requests++
    if (reply !== undefined) grant(reply)
  })
  window.addEventListener('openarc-content-hello', () => send(key + 'r', JSON.stringify({ ready: true })))
  const changes = () => {
    const listeners = new Set()
    return {
      addListener: f => listeners.add(f),
      removeListener: f => listeners.delete(f),
      hasListener: f => listeners.has(f),
      hasListeners: () => !!listeners.size,
      fire: () => { for (const f of listeners) f({ item: { newValue: 1 } }, 'local') }
    }
  }
  let reads = 0
  const whole = changes()
  const native = {
    local: Object.freeze({ get: async () => ++reads, onChanged: changes(), QUOTA_BYTES: 1024 }),
    session: { get: async () => ++reads, onChanged: changes() },
    onChanged: whole
  }
  const runtime = { id: 'a'.repeat(32), getManifest: () => structuredClone(loaded) }
  const world = { chrome: { runtime, storage: native }, browser: { runtime, storage: native } }
  const inject = () => shim(world, window)
  inject()
  const refresh = () => {
    // Chromium visits available API roots in name order and stops at the first rejected definition.
    for (const [name, value] of Object.entries({ dom: {}, runtime, storage: native })) {
      for (const api of [world.chrome, world.browser]) {
        if (!Reflect.defineProperty(api, name, { value, configurable: true, enumerable: true, writable: true })) return
      }
    }
  }
  const fire = () => {
    whole.fire()
    native.local.onChanged.fire()
    send(key + 'r', JSON.stringify({ changes: { item: { newValue: 2 } }, area: 'sync' }))
  }
  const visible = shown => {
    for (const api of [world.chrome, world.browser]) {
      assert.equal(typeof api.storage, shown ? 'object' : 'undefined')
      assert.equal(Object.keys(api).includes('storage'), shown)
    }
  }
  return { ...world, grant, inject, refresh, fire, visible, requests: () => requests, reads: () => reads }
}

async function run(root) {
  const required = fixture(root, true)
  required.inject()
  required.visible(true)
  assert.equal(required.requests(), 0)
  assert.equal(await required.chrome.storage.local.get(), 1)
  const received = []
  required.chrome.storage.sync.onChanged.addListener((...args) => {
    received.push(args.length)
    args[0].item.newValue = 0
  })
  required.chrome.storage.onChanged.addListener((changes, area) => received.push([area, changes.item.newValue]))
  required.fire()
  assert.deepEqual(received, [['local', 1], 1, ['sync', 2]])
  const missing = fixture(root, false)
  missing.visible(false)
  missing.refresh()
  missing.visible(false)
  missing.grant(true)
  missing.visible(true)
  const active = fixture(root, false, false)
  active.visible(false)
  active.refresh()
  active.inject()
  active.visible(false)
  active.grant(true)
  active.visible(true)
  const { storage, runtime } = active.chrome
  assert.notEqual(typeof runtime[Symbol.for('openarc.content.gate')], 'object', 'A later file must not get the mutable permission state')
  assert.deepEqual(runtime.getManifest().optional_permissions, ['storage'])
  assert.equal(storage.local.QUOTA_BYTES, 1024)
  assert.equal(storage.sync.QUOTA_BYTES, 102400)
  const read = active.browser.storage.local.get
  assert.equal(await read(), 1)
  const heard = []
  const events = [storage.onChanged, storage.local.onChanged, active.browser.storage.sync.onChanged]
  const listeners = events.map((event, index) => {
    const listener = () => heard.push(index)
    event.addListener(listener)
    event.addListener(listener)
    assert(event.hasListener(listener))
    return listener
  })
  active.fire()
  assert.deepEqual(heard, [0, 1, 2, 0])
  active.grant(false)
  active.refresh()
  active.inject()
  active.visible(true)
  assert.equal(active.requests(), 1)
  assert.equal(active.chrome.storage, storage)
  active.fire()
  assert.deepEqual(heard, [0, 1, 2, 0])
  await assert.rejects(read(), /'storage.get' is not available in this context/)
  await assert.rejects(active.browser.storage.session.get(), /storage.get/)
  await assert.rejects(storage.sync.set({ x: 1 }), /storage.set/)
  const message = await new Promise(resolve => storage.local.get(null, () => resolve(runtime.lastError?.message)))
  assert.match(message, /storage.get/)
  assert.equal(runtime.lastError, undefined)
  assert.equal(active.reads(), 1)
  events[0].removeListener(listeners[0])
  events[0].addListener(() => heard.push('added while denied'))
  active.grant(true)
  assert.equal(await read(), 2)
  active.fire()
  assert.deepEqual(heard, [0, 1, 2, 0, 1, 2])
  const existing = fixture(root, false, true)
  existing.visible(true)
  existing.grant(false)
  await assert.rejects(existing.browser.storage.local.get(), /storage.get/)
}

const root = fs.mkdtempSync(join(tmpdir(), 'oa-content-storage-'))
let timer
const timeout = new Promise((_, reject) => { timer = setTimeout(() => reject(Error('Storage callback timed out')), 5000) })
Promise.race([run(root), timeout]).then(() => console.log('Synthetic content storage grants, refresh, revocation and required access passed'))
  .finally(() => {
    clearTimeout(timer)
    fs.rmSync(root, { recursive: true, force: true })
  })
