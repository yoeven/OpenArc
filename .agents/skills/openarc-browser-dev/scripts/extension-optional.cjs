// node .agents/skills/openarc-browser-dev/scripts/extension-optional.cjs
// Synthetic page and worker. The real preload receives native optional APIs and a separate published one.
const assert = require('node:assert/strict')
const { EventEmitter } = require('node:events')
const { readFileSync } = require('node:fs')
const { test } = require('node:test')
const ts = require('typescript')
const spec = JSON.parse(readFileSync('src/shared/chromeApi.json', 'utf8'))
const source = readFileSync('src/preload/extension-compat.ts', 'utf8') + '\nexport { installExtensionApis }'
const code = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText
const preload = Function('exports', 'require', 'globalThis', code)
const grant = { permissions: ['scripting', 'idle', 'alarms', 'storage'] }
const css = { target: { tabId: 7 }, css: 'body {}' }
const scripts = [{ id: 'sample', matches: ['https://example.invalid/*'], js: ['script.js'] }]
const inputs = {
  executeScript: { target: { tabId: 7 }, func: () => 1 },
  insertCSS: css, removeCSS: css,
  registerContentScripts: scripts, updateContentScripts: scripts, unregisterContentScripts: { ids: ['sample'] }
}
const denied = name => ({ message: `'${name}' is not available in this context.` })
const flush = () => new Promise(resolve => setImmediate(resolve))

function context(worker, pause) {
  const calls = []
  const pending = Promise.withResolvers()
  const step = (name, result) => {
    calls.push(name)
    return name === pause ? pending.promise : Promise.resolve(result)
  }
  const events = {}
  const link = {
    listen(id, name, receive) { events[name] = receive },
    unlisten(id, name) { delete events[name] },
    async invoke(id, name) {
      if (name === 'scripting.registration') return { ok: true, value: await step('registration', { native: true }) }
      if (name === 'scripting.access') return { ok: true, value: await step('access', null) }
      assert(['permissions.request', 'permissions.remove', 'events.relay'].includes(name), name)
      return { ok: true, value: true }
    }
  }
  const native = new EventEmitter()
  const event = name => ({ addListener: fn => native.on(name, fn), removeListener: fn => native.off(name, fn) })
  const chrome = {
    runtime: { id: 'fixture', getManifest: () => ({ manifest_version: 3, ...grant }), getURL: file => file },
    scripting: Object.fromEntries(Object.keys(inputs).map(name => [name, arg => step(arg.files?.[0] === 'openarc-content.js' ? 'shim' : name)])),
    idle: { queryState: () => step('idle.queryState', 'active'), onStateChanged: event('idle') },
    alarms: { onAlarm: event('alarm') },
    storage: { local: {}, onChanged: event('storage') }
  }
  const world = { chrome, setTimeout, fetch: () => step('fetch', { ok: true }) }
  const api = {}
  preload(api, () => ({}), world)
  api.installExtensionApis(link, spec, { worker, kind: worker ? 'worker' : 'tab', key: 'fixture', granted: [], published: { optional_permissions: grant.permissions } })
  return { chrome, browser: world.browser, events, native, calls, pending }
}

test('A page and its worker stop saved calls and events on removal and resume them on regrant', async () => {
  const page = context(false)
  const worker = context(true)
  const change = async add => {
    await page.chrome.permissions[add ? 'request' : 'remove'](grant)
    worker.events[add ? 'permissions.onAdded' : 'permissions.onRemoved'](grant)
  }
  await change(true)
  const saved = { ...worker.browser.scripting }
  const query = page.chrome.idle.queryState
  const heard = []
  page.chrome.idle.onStateChanged.addListener(state => heard.push(state))
  page.chrome.storage.onChanged.addListener((changes, area) => heard.push(area))
  worker.browser.storage.local.onChanged.addListener(changes => heard.push(changes.key.newValue))
  worker.browser.alarms.onAlarm.addListener(alarm => heard.push(alarm.name))
  const fire = () => {
    page.native.emit('idle', 'active')
    page.native.emit('storage', {}, 'local')
    worker.events['storage.relayed']({ key: { newValue: 42 } }, 'local')
    worker.events['alarms.onAlarm']({ name: 'wake' })
  }
  worker.chrome.permissions.onRemoved.addListener(() => {
    heard.push('removed')
    fire()
  })
  fire()
  assert.deepEqual(heard.splice(0), ['active', 'local', 42, 'wake'])
  await change(false)
  fire()
  assert.deepEqual(heard.splice(0), ['removed'])
  await assert.rejects(query(60), denied('idle.queryState'))
  for (const [name, input] of Object.entries(inputs)) await assert.rejects(saved[name](input), denied('scripting.' + name))
  const callbacks = []
  assert.equal(saved.executeScript(inputs.executeScript, (...args) => callbacks.push([args.length, worker.chrome.runtime.lastError?.message])), undefined)
  assert.deepEqual(callbacks, [])
  await flush()
  assert.deepEqual(callbacks, [[0, denied('scripting.executeScript').message]])
  assert.equal(worker.chrome.runtime.lastError, undefined)
  assert.deepEqual([...page.calls, ...worker.calls], [])
  await change(true)
  fire()
  assert.deepEqual(heard, ['active', 'local', 42, 'wake'])
  assert.equal(await query(60), 'active')
  for (const [name, input] of Object.entries(inputs)) await saved[name](input)
  assert.deepEqual(worker.calls.filter(name => name in inputs), Object.keys(inputs))
})

test('Storage area listeners get one argument and run before the independent global event', () => {
  for (const worker of [true, false]) {
    const { chrome, events } = context(worker)
    events['permissions.onAdded'](grant)
    const heard = []
    chrome.storage.onChanged.addListener((...args) => heard.push(args))
    chrome.storage.sync.onChanged.addListener((...args) => {
      heard.push(args.length)
      args[0].item.newValue = 'changed by first listener'
    })
    events['storage.onChanged']({ item: { newValue: 3 } }, 'sync')
    assert.deepEqual(heard, [1, [{ item: { newValue: 3 } }, 'sync']])
  }
})

async function revokeDuring(name, stage, result, input = inputs[name]) {
  const worker = context(true, stage)
  worker.events['permissions.onAdded'](grant)
  const call = worker.chrome.scripting[name](input)
  await flush()
  assert.equal(worker.calls.at(-1), stage, name)
  const before = [...worker.calls]
  worker.events['permissions.onRemoved'](grant)
  if (result instanceof Error) worker.pending.reject(result)
  else worker.pending.resolve(result)
  await assert.rejects(call, denied('scripting.' + name))
  assert.deepEqual(worker.calls, before, name + ' continued after revocation during ' + stage)
}

test('Revocation during host access blocks script and stylesheet injection', async () => {
  for (const name of ['executeScript', 'insertCSS', 'removeCSS']) await revokeDuring(name, 'access', null)
  await revokeDuring('executeScript', 'access', null, { ...inputs.executeScript, world: 'MAIN' })
})

test('Revocation while the main process checks a registered script blocks all native actions', async () => {
  for (const name of ['registerContentScripts', 'updateContentScripts', 'unregisterContentScripts']) await revokeDuring(name, 'registration', { native: true })
})

test('Revocation during the shim lookup blocks injection and registration', async () => {
  for (const name of ['executeScript', 'registerContentScripts', 'updateContentScripts']) {
    for (const ok of [true, false]) await revokeDuring(name, 'fetch', { ok })
  }
  await revokeDuring('executeScript', 'fetch', { ok: true }, { target: { tabId: 7 }, files: ['script.js'] })
})

test('Revocation during shim execution blocks the extension function even if the shim fails', async () => {
  await revokeDuring('executeScript', 'shim', [])
  await revokeDuring('executeScript', 'shim', new Error('Shim failed'))
})
