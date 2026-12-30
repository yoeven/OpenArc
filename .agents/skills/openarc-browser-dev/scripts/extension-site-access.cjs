// Offline policy and lifecycle coverage. Run extension-site-journey separately for real Electron bindings.
const assert = require('node:assert/strict')
const { EventEmitter } = require('node:events')
const fs = require('node:fs')
const { tmpdir } = require('node:os')
const { join } = require('node:path')
const { test } = require('node:test')
const vm = require('node:vm')
const ts = require('typescript')

const ipcMain = new EventEmitter()
const ipcHandlers = new Map()
ipcMain.handle = (name, run) => ipcHandlers.set(name, run)
const electron = { ipcMain, app: { getPath: () => dataRoot } }
function load(path, imports = {}, extra = '', window) {
  const source = fs.readFileSync('src/' + path + '.ts', 'utf8') + extra
  const result = {}
  const { outputText } = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } })
  Function('exports', 'require', 'window', outputText)(result, id => imports[id] ?? (id === 'electron' ? electron : id.startsWith('node:') ? require(id) : {}), window)
  return result
}
const access = load('main/extensionAccess')
const core = load('main/extapi/core', { '../extensionAccess': access })
const { setupEvents } = load('main/extapi/events', { '../extensionAccess': access })
const requests = load('main/requestHub')
const ui = load('main/extapi/ui')
const { patternCovers } = load('main/extensionApis', {}, '\nexport { patternCovers }')
const { setupOptionalHosts } = load('main/extapi/optionalHosts', { '../extensionAccess': access, './core': core, '../requestHub': requests })
const { setupScripting } = load('main/extapi/scripting', { '../extensionAccess': access, './core': core, './ui': ui })
const id = 'a'.repeat(32)
const origin = 'chrome-extension://' + id
const site = 'https://news.example.invalid'
const sibling = 'https://other.example.invalid'
const optional = 'https://*.example.invalid/*'
const required = 'https://required.invalid/*'
const manifest = {
  manifest_version: 3, name: 'Fixture', version: '1',
  permissions: ['activeTab', 'scripting'], host_permissions: [required], optional_host_permissions: [optional]
}
const dataRoot = fs.mkdtempSync(join(tmpdir(), 'openarc-extension-sites-'))
require('node:test').after(() => fs.rmSync(dataRoot, { recursive: true, force: true }))
const write = (dir, name, value) => fs.writeFileSync(join(dir, name), JSON.stringify(value))
const read = (dir, name) => JSON.parse(fs.readFileSync(join(dir, name)))
const fresh = () => fs.mkdtempSync(join(dataRoot, 'managed-'))

test('Migrate an old activeTab and optional host expansion for both manifest versions and keep the published values', () => {
  const mv2 = {
    manifest_version: 2, name: 'Legacy', version: '1',
    permissions: ['activeTab', required], optional_permissions: [optional]
  }
  for (const item of [manifest, mv2]) {
    const dir = fresh()
    write(dir, 'openarc-published-manifest.json', item)
    const extra = item === mv2 ? { permissions: [...item.permissions, optional, '<all_urls>'], optional_permissions: [] } : { host_permissions: [required, optional, '<all_urls>'], optional_host_permissions: [] }
    write(dir, 'manifest.json', { ...item, ...extra })
    for (let i = 0; i < 2; i++) {
      access.prepareExtension(dir, dataRoot, 'en')
      assert.deepEqual(read(dir, 'manifest.json'), item)
      assert.deepEqual(read(dir, 'openarc-published-manifest.json'), item)
      const declared = access.declaredPermissions({ path: dir, manifest: read(dir, 'manifest.json') })
      assert.deepEqual(declared.origins, [required])
      assert.deepEqual(declared.optionalOrigins, [optional])
      assert(declared.activeTab)
    }
  }
})

test('A missing, corrupt or mismatched published copy cannot restore the old permissions', () => {
  const dir = fresh()
  write(dir, 'manifest.json', { ...manifest, optional_permissions: ['storage', 'scripting'], permissions: ['activeTab'] })
  access.prepareExtension(dir, dataRoot, 'en')
  const loaded = read(dir, 'manifest.json')
  assert.deepEqual(loaded.permissions, ['activeTab', 'storage'])
  assert.deepEqual(loaded.optional_permissions, ['scripting'])
  assert.deepEqual(loaded.host_permissions, [required])
  write(dir, 'manifest.json', { ...loaded, host_permissions: ['<all_urls>'] })
  fs.rmSync(join(dir, 'openarc-published-manifest.json'))
  assert.throws(() => access.prepareExtension(dir, dataRoot, 'en'), /permissions are missing/)
  fs.writeFileSync(join(dir, 'openarc-published-manifest.json'), '{')
  assert.throws(() => access.prepareExtension(dir, dataRoot, 'en'), SyntaxError)
  write(dir, 'openarc-published-manifest.json', { ...manifest, version: '2' })
  assert.throws(() => access.prepareExtension(dir, dataRoot, 'en'), /does not match/)
})

test('New manifests and unpacked source folders keep their published site declarations', () => {
  const managed = fresh()
  const dir = fresh()
  write(dir, 'manifest.json', manifest)
  access.prepareExtension(dir, managed, 'en')
  assert.deepEqual(fs.readdirSync(dir), ['manifest.json'])
  for (let i = 0; i < 2; i++) {
    access.prepareExtension(dir, dataRoot, 'en')
    assert.deepEqual(read(dir, 'manifest.json'), manifest)
  }
})

let serial = 0
function fixture(t, options = {}) {
  const root = options.choice ? join(fresh(), 'Extensions') : dataRoot
  const folder = options.folder ?? (options.choice ? join(root, id, '1') : fresh())
  fs.mkdirSync(folder, { recursive: true })
  const profile = options.profile ?? 'test-' + ++serial
  const published = options.manifest ?? manifest
  write(folder, 'manifest.json', published)
  fs.writeFileSync(join(folder, 'mark.js'), "document.mark = 'approved'")
  fs.writeFileSync(join(folder, 'style.css'), 'body { outline: 0 }')
  if (options.choice) access.writeSiteAccess(root, access.extensionIdFor(folder, published), options.choice)
  access.prepareExtension(folder, root, 'en')
  const extension = { id, name: published.name, url: origin + '/', version: published.version, path: folder, manifest: read(folder, 'manifest.json') }
  let active = extension
  let granted = options.grants ?? []
  let apis = options.apis ?? []
  const extensions = Object.assign(new EventEmitter(), {
    getExtension: key => key === id ? active : undefined,
    getAllExtensions: () => active ? [active] : []
  })
  const routes = {}
  const webRequest = Object.fromEntries(['onBeforeRequest', 'onHeadersReceived', 'onCompleted', 'onErrorOccurred'].map(name =>
    [name, (...args) => { routes[name] = args.at(-1) }]))
  const ses = { extensions, webRequest }
  const source = { extension, type: 'service-worker' }
  const router = {
    handlers: new Map(), listeners: new Map(), getHandler() {}, sendEvent() {}, addListener() {},
    handle(name, callback) { this.handlers.set(name, { callback }) }
  }
  const pages = new Map()
  const api = core.createExtApi(profile, ses, { ctx: { router, store: { tabs: new Set() } } })
  api.siteAccess = () => options.choice
  api.requestedOrigins = ext => [...access.declaredPermissions(ext).origins, ...granted]
  api.origins = ext => access.allowedSites(api.requestedOrigins(ext), options.choice)
  api.granted = () => apis
  setupOptionalHosts(api, () => granted)
  const schedules = setupScripting(api, {
    tab: tabId => pages.get(tabId), contents: tabId => pages.get(tabId),
    detailsFor: wc => pages.get(wc.id) === wc ? { id: wc.id, active: true } : undefined
  }, patternCovers)
  const call = (name, ...args) => router.handlers.get('scripting.' + name).callback(source, ...args)
  const register = (method, value) => call('registration', method + 'ContentScripts', value)
  const load = () => {
    active = extension
    extensions.emit('extension-loaded', {}, extension)
  }
  const unload = () => {
    extensions.emit('extension-unloaded', {}, extension)
    active = undefined
  }
  const grant = (origins, names = apis) => {
    granted = origins
    apis = names
    api.accessChanged(id)
  }
  const dispose = () => {
    api.dispose()
    requests.requestHub(ses).dispose()
  }
  t.after(dispose)
  load()

  function tab(address = site + '/index') {
    const wc = Object.assign(new EventEmitter(), {
      id: ++serial, isDestroyed: () => false, session: ses, getURL: () => wc.mainFrame.url
    })
    const document = {}
    const sheets = new Map()
    const worlds = {}
    const messages = []
    const packets = []
    const window = new EventEmitter()
    window.addEventListener = window.on
    const hide = (isTrusted = true) => window.emit('pagehide', { isTrusted })
    const frame = {
      url: address, origin: new URL(address).origin, frameToken: 'frame-' + wc.id, parent: null,
      isDestroyed: () => false, send: (...args) => messages.push(args)
    }
    frame.framesInSubtree = [frame]
    wc.mainFrame = frame
    const send = (name, ...args) => {
      const event = { sender: wc, senderFrame: { ...frame } }
      ipcMain.emit(name, event, ...args)
      if (event.returnValue?.code) packets.push(event.returnValue)
      return event.returnValue
    }
    const invoke = async (name, ...args) => ipcHandlers.get(name)({ sender: wc, senderFrame: { ...frame } }, ...args)
    const ipcRenderer = Object.assign(new EventEmitter(), { send, sendSync: send, invoke })
    const contextBridge = { exposeInIsolatedWorld: (key, name, value) => { worlds[key][name] = value } }
    const children = new Map()
    const webFrame = {
      frameToken: frame.frameToken,
      findFrameByToken: key => children.get(key),
      setIsolatedWorldInfo: key => { worlds[key] = vm.createContext({ document, URL }) },
      executeJavaScriptInIsolatedWorld: async (key, [item]) => vm.runInContext(item.code, worlds[key]),
      executeJavaScript: async code => vm.runInNewContext(code, { document, page: true }),
      insertCSS: text => {
        sheets.set(text, text)
        return text
      },
      removeInsertedCSS: key => sheets.delete(key)
    }
    const registeredPreload = () => loadPreload({ ipcRenderer, webFrame, contextBridge }, window)
    const preload = registeredPreload()
    preload.acceptScopedScripts()
    const release = () => {
      const [name, ...args] = messages.shift()
      ipcRenderer.emit(name, {}, ...args)
    }
    const navigate = url => {
      frame.url = url
      frame.origin = new URL(url).origin
      frame.frameToken += '-next'
      wc.emit('did-navigate')
    }
    const target = { tabId: wc.id }
    const inject = details => call('inject', { target, kind: 'executeScript', ...details })
    const run = details => {
      const result = inject(details)
      release()
      return result
    }
    pages.set(wc.id, wc)
    api.internals.ctx.store.tabs.add(wc)
    return { wc, frame, document, sheets, children, webFrame, messages, target, preload, registeredPreload, release, inject, run, navigate, hide, packets, worlds, invoke }
  }
  return { api, extension, routes, tab, call, register, schedules, load, unload, grant, dispose, folder, profile }
}
function loadPreload(electron, window) {
  return load('preload/scopedScripts', { electron }, '', window)
}

function messagesFor(f) {
  const sent = []
  const event = 'scripting.contentMessage'
  const router = f.api.internals.ctx.router
  const listen = (...listeners) => router.listeners.set(event, listeners.map(listener => ({ extensionId: id, type: 'service-worker', ...listener })))
  listen({})
  f.api.send = (extensionId, name, token, message, sender) => {
    assert.equal(name, event)
    sent.push({ extensionId, token, message, sender })
  }
  const reply = (value, error, extension = f.extension, token = sent.at(-1).token) =>
    f.api.handlerFor('scripting.contentReply')({ extension }, token, value, error)
  return { sent, reply, listen }
}

test('An isolated clicked script gets its published manifest and can message only its own extension', async t => {
  const requested = { ...manifest, permissions: [], host_permissions: [], content_scripts: [{ matches: [site + '/index*'], js: ['mark.js'] }] }
  const f = fixture(t, { choice: { mode: 'click', sites: [] }, manifest: requested })
  const { sent, reply, listen } = messagesFor(f)
  const tab = f.tab()
  core.noteInvoked(id, tab.wc)
  tab.release()
  const packet = tab.packets[0]
  assert(packet.channel)
  assert.deepEqual(packet.manifest, requested)
  const runtime = tab.worlds[packet.world].chrome.runtime
  runtime.getManifest().permissions.push('scripting')
  assert.deepEqual(JSON.parse(JSON.stringify(runtime.getManifest())), requested)
  assert(!f.api.canAccessIn(f.extension, tab.wc, tab.frame.url))
  const siblingTab = f.tab()
  const foreign = fixture(t).tab()
  for (const other of [siblingTab, foreign]) {
    await assert.rejects(other.invoke('openarc-scoped-message', packet.channel, {}), /invalidated/)
    ipcMain.emit('openarc-scoped-release', { sender: other.wc, senderFrame: other.frame }, packet.channel)
  }
  await assert.rejects(runtime.sendMessage('b'.repeat(32), { test: 1 }), /Receiving end/)
  assert.equal(sent.length, 0)
  listen({}, { type: 'frame' }, { type: 'frame', frame: { isDestroyed: () => true } })
  const pending = runtime.sendMessage({ test: 'own' })
  const { token, ...delivered } = sent[0]
  assert.deepEqual(delivered, { extensionId: id, message: { test: 'own' }, sender: {
    id, url: tab.frame.url, origin: site, frameId: 0, tab: { id: tab.wc.id, active: true }, documentLifecycle: 'active'
  } })
  reply('incorrect', undefined, { ...f.extension, id: 'b'.repeat(32) })
  reply('incorrect', undefined, { ...f.extension, dynamicId: 'replaced' })
  reply(undefined)
  reply({ echoed: true })
  reply('late', undefined, f.extension, token)
  assert.equal((await pending).echoed, true)
  const unhandled = runtime.sendMessage(null)
  reply(undefined)
  reply(undefined)
  assert.equal(await unhandled, undefined)
  const callback = new Promise(resolve => runtime.sendMessage('message', () => resolve(runtime.lastError?.message)))
  reply(undefined, 'Fixture error')
  assert.equal(await callback, 'Fixture error')
  assert.equal(runtime.lastError, undefined)
  listen()
  await assert.rejects(runtime.sendMessage('nothing'), /Receiving end/)
  listen({})
  tab.hide(false)
  const pagehide = runtime.sendMessage('hide')
  tab.hide()
  await assert.rejects(pagehide, /invalidated/)
  await assert.rejects(runtime.sendMessage('again'), /invalidated/)
  assert.equal(tab.wc.listenerCount('did-start-navigation'), 0)
})

test('Tab messages reuse a live scoped listener and discard a pending reply on revocation', async t => {
  const f = fixture(t, { grants: [site + '/*'] })
  const tab = f.tab()
  const sibling = f.tab()
  const source = { type: 'service-worker', extension: f.extension, sender: { scriptURL: origin + '/worker.js' } }
  const deliver = f.api.handlerFor('scripting.tabMessage')
  const send = (message, frameId) => {
    const result = deliver(source, tab.wc.id, message, frameId)
    tab.release()
    return result
  }
  assert.equal(await deliver(source, tab.wc.id, 'before'), null)
  await tab.run({ func: '() => 1' })
  const event = tab.worlds[tab.packets[0].world].chrome.runtime.onMessage
  let finish
  let count = 0
  const listener = (message, sender, respond) => {
    count++
    assert.equal(sender.id, id)
    assert.equal(sender.url, source.sender.scriptURL)
    if (message === 'promise') return Promise.resolve('later')
    if (message === 'silent') return
    if (message === 'hold') {
      finish = respond
      return true
    }
    respond(message)
    respond('duplicate')
  }
  event.addListener(listener)
  event.addListener(listener)
  assert(event.hasListener(listener))
  assert.equal(await deliver(source, sibling.wc.id, 'wrong tab'), null)
  assert.equal(await deliver(source, tab.wc.id, 'wrong frame', 3), null)
  assert.equal(await deliver({ ...source, sender: { scriptURL: site + '/worker.js' } }, tab.wc.id, 'wrong extension'), null)
  assert.equal((await send('first', 0)).value, 'first')
  assert.equal((await send('promise')).value, 'later')
  assert.deepEqual(await send('silent'), {})
  event.removeListener(listener)
  assert.equal(await send('removed'), null)
  assert.equal(count, 3)
  event.addListener(listener)
  const pending = send('hold')
  f.grant([])
  finish('stale')
  await assert.rejects(pending, /Cannot access/)
  assert.equal(await deliver(source, tab.wc.id, 'after'), null)
  assert.equal(count, 4)
})

test('Scoped message channels close on grant loss, document replacement, extension reload and profile retirement', async t => {
  for (const reason of ['revoke', 'navigate', 'render-process-gone', 'unload', 'dispose']) {
    const f = fixture(t, { grants: [site + '/*'] })
    const { sent, reply } = messagesFor(f)
    const tab = f.tab()
    await tab.run({ func: '() => 1' })
    const { channel, world } = tab.packets[0]
    assert(channel)
    const runtime = tab.worlds[world].chrome.runtime
    const pending = runtime.sendMessage(reason)
    if (reason === 'navigate') tab.navigate(tab.frame.url)
    if (reason === 'render-process-gone') tab.wc.emit(reason)
    if (reason === 'unload') { f.unload(); f.load() }
    if (reason === 'dispose') f.dispose()
    if (reason === 'revoke') { f.grant([]); f.grant([site + '/*']) }
    reply('stale')
    await assert.rejects(pending, /invalidated/)
    await assert.rejects(tab.invoke('openarc-scoped-message', channel, 'late'), /invalidated/)
    assert.equal(sent.length, 1)
    assert.equal(tab.wc.listenerCount('did-start-navigation'), 0)
    if (reason === 'revoke') {
      await tab.run({ func: '() => 2' })
      assert.notEqual(tab.packets.at(-1).channel, channel)
      const after = runtime.sendMessage('again')
      reply(null)
      assert.equal(await after, null)
    }
  }
})

test('Direct subframe messaging needs the actual sender and releases on late pagehide or replacement', async t => {
  const f = fixture(t, { choice: { mode: 'click', sites: [] }, manifest: {
    ...manifest, permissions: [], host_permissions: [], content_scripts: [{ matches: [optional], js: ['mark.js'], all_frames: true }]
  } })
  const { sent } = messagesFor(f)
  const tab = f.tab()
  core.noteInvoked(id, tab.wc)
  tab.release()
  for (const reason of ['detached', 'orphan']) {
    const child = { ...tab.frame, frameToken: reason, frameTreeNodeId: 17, parent: tab.frame }
    tab.frame.framesInSubtree.push(child)
    const event = { sender: tab.wc, senderFrame: child }
    const [work] = f.schedules.plans(child.url, false, event)
    ipcMain.emit('openarc-extension-registered', event, work.registration)
    const { channel } = event.returnValue
    assert(channel)
    await assert.rejects(tab.invoke('openarc-scoped-message', channel, 'wrong'), /invalidated/)
    const pending = ipcHandlers.get('openarc-scoped-message')(event, channel, 'correct')
    assert.equal(sent.at(-1).sender.frameId, 17)
    tab.frame.framesInSubtree.pop()
    child.detached = true
    if (reason === 'detached') ipcMain.emit('openarc-scoped-release', { sender: tab.wc, senderFrame: null }, channel)
    else {
      const other = { ...tab.frame, frameToken: 'new', frameTreeNodeId: 18, parent: tab.frame }
      tab.frame.framesInSubtree.push(other)
      const replacement = { sender: tab.wc, senderFrame: other }
      const [plan] = f.schedules.plans(other.url, false, replacement)
      ipcMain.emit('openarc-extension-registered', replacement, plan.registration)
    }
    await assert.rejects(pending, /invalidated/)
  }
})

test('A cold worker can subscribe at startup, and startup failures release pending messages', async t => {
  const f = fixture(t, { grants: [site + '/*'], manifest: { ...manifest, background: { service_worker: 'worker.js' } } })
  const { sent, listen, reply } = messagesFor(f)
  const tab = f.tab()
  await tab.run({ func: '() => 1' })
  const runtime = tab.worlds[tab.packets[0].world].chrome.runtime
  listen()
  f.api.ses.serviceWorkers = { startWorkerForScope() { throw Error('Unavailable') } }
  await assert.rejects(runtime.sendMessage('failed'), /Receiving end/)
  f.api.ses.serviceWorkers.startWorkerForScope = async () => { throw Error('Worker unavailable') }
  await assert.rejects(runtime.sendMessage('rejected'), /Receiving end/)
  f.api.ses.serviceWorkers.startWorkerForScope = async url => {
    assert.equal(url, f.extension.url)
    listen({})
    f.api.internals.ctx.router.addListener({}, id, 'scripting.contentMessage')
  }
  const pending = runtime.sendMessage('wake')
  assert.deepEqual(sent.map(item => item.message), ['wake'])
  reply(7)
  assert.equal(await pending, 7)
})

test('Narrowing managed hosts never promotes content scripts, widens paths or touches an unpacked source', () => {
  const parent = fresh()
  const root = join(parent, 'Extensions')
  const choice = { mode: 'specific', sites: [site] }
  const path = '*://*.example.invalid:8080/section/*'
  assert.deepEqual(access.allowedSites([path], choice), [site + ':8080/section/*'])
  assert.deepEqual(access.allowedSites(['https://other.example.invalid/*', 'http://*.example.invalid/*'], choice), [])
  for (const version of [2, 3]) {
    const original = {
      version: '1', name: 'Sites', manifest_version: version,
      permissions: ['cookies', ...(version === 2 ? ['<all_urls>'] : [])],
      ...(version === 3 ? { host_permissions: ['<all_urls>'] } : {}),
      content_scripts: [{ matches: [path], exclude_globs: ['*private*'], js: ['mark.js'] }]
    }
    const dir = join(root, 'managed-' + version)
    fs.mkdirSync(dir, { recursive: true })
    const stable = access.extensionIdFor(dir, original)
    write(dir, 'manifest.json', original)
    access.writeSiteAccess(root, stable, choice)
    access.prepareExtension(dir, root, 'en')
    const scoped = read(dir, 'manifest.json')
    assert.deepEqual(scoped.host_permissions ?? scoped.permissions.slice(1), [site + '/*'])
    assert.deepEqual(scoped.content_scripts[0].matches, [site + ':8080/section/*'])
    assert.deepEqual(scoped.content_scripts[0].exclude_globs, ['*private*'])
    const file = join(parent, 'extension-site-access', stable + '.json')
    for (const damaged of ['{', '{"mode":"all","sites":[]}', '{"mode":"specific","sites":["*"]}']) {
      fs.writeFileSync(file, damaged)
      access.prepareExtension(dir, root, 'en')
      const blocked = read(dir, 'manifest.json')
      assert.deepEqual(blocked.host_permissions ?? blocked.permissions.slice(1), [])
      assert.deepEqual(blocked.content_scripts, [])
      assert.deepEqual(blocked.permissions, ['cookies'])
    }
    access.writeSiteAccess(root, stable, { mode: 'all', sites: [] })
    access.prepareExtension(dir, root, 'en')
    assert.deepEqual(read(dir, 'openarc-published-manifest.json'), original)
    assert.deepEqual(read(dir, 'manifest.json').content_scripts[0].matches, [path])
  }
})

test('Withheld sites require an invocation on the requesting tab and never provide background network access', async t => {
  const f = fixture(t, { choice: { mode: 'click', sites: [] }, manifest: {
    ...manifest, permissions: ['scripting'], host_permissions: [optional],
    content_scripts: [{ matches: [optional], exclude_matches: [site + '/secret/*'], include_globs: ['*/index*'], exclude_globs: ['*private*'], js: ['mark.js'], css: ['style.css'] }]
  } })
  assert.deepEqual(f.extension.manifest.content_scripts, [])
  assert.deepEqual(f.extension.manifest.host_permissions, [])
  const target = f.tab()
  const other = f.tab()
  const denied = /Cannot access/
  assert.throws(() => f.call('access', target.target), denied)
  core.noteInvoked(id, target.wc)
  assert.equal(target.messages.length, 1)
  target.release()
  assert.equal(target.document.mark, 'approved')
  assert.equal(target.sheets.size, 1)
  core.noteInvoked(id, target.wc)
  assert.equal(target.messages.length, 0)
  assert.equal(f.call('access', target.target).scoped, true)
  assert.equal((await target.run({ func: '() => chrome.runtime.id' }))[0].result, id)
  assert.throws(() => f.call('access', other.target), denied)
  assert(!f.api.canAccess(f.extension, target.frame.url))
  assert.throws(() => f.register('register', [{ id: 'persistent', matches: [optional], js: ['mark.js'] }]), denied)
  target.navigate(sibling + '/index')
  assert.throws(() => f.call('access', target.target), denied)
  core.noteInvoked(id, other.wc)
  other.navigate(site + '/secret/index')
  other.release()
  assert.equal(other.document.mark, undefined)
  for (const url of [site + '/secret/index', site + '/index?private', site + '/else', 'https://foreign.invalid/index']) {
    const tab = f.tab(url)
    core.noteInvoked(id, tab.wc)
    assert.equal(tab.messages.length, 0)
    if (url.includes('foreign')) assert.throws(() => f.call('access', tab.target), denied)
  }
})

test('Script-only declarations run on click without granting host API access or duplicating allowed native scripts', t => {
  const f = fixture(t, { choice: { mode: 'specific', sites: [site] }, manifest: {
    ...manifest, permissions: [], host_permissions: [], content_scripts: [{ matches: [optional], js: ['mark.js'] }]
  } })
  assert.deepEqual(f.extension.manifest.content_scripts[0].matches, [site + '/*'])
  const automatic = f.tab()
  core.noteInvoked(id, automatic.wc)
  assert.equal(automatic.messages.length, 0)
  assert.equal(f.schedules.needed(), false)
  const target = f.tab(sibling + '/index')
  core.noteInvoked(id, target.wc)
  target.release()
  assert.equal(target.document.mark, 'approved')
  assert(!f.api.canAccessIn(f.extension, target.wc, target.frame.url))
})

test('Clicked scripts follow the same tab on reload with once-only document stages and no new API grants', t => {
  const f = fixture(t, { choice: { mode: 'click', sites: [] }, manifest: {
    ...manifest, permissions: [], host_permissions: [], content_scripts: [
      { matches: [site + '/docs/*'], js: ['mark.js'], run_at: 'document_start' },
      { matches: [site + '/docs/*'], js: ['mark.js'], css: ['style.css'], exclude_globs: ['*/draft*'], run_at: 'document_end' }
    ]
  } })
  fs.writeFileSync(join(f.folder, 'mark.js'), 'document.runs = (document.runs || 0) + 1')
  const tab = f.tab(site + '/docs/start')
  const peer = f.tab(tab.frame.url)
  const plan = (page = tab) => f.schedules.plans(page.frame.url, true, { sender: page.wc, senderFrame: page.frame })
  const changes = []
  f.schedules.onChange(() => changes.push(f.schedules.needed()))
  assert.deepEqual(plan(), [])
  core.noteInvoked(id, tab.wc)
  tab.release()
  tab.release()
  assert.equal(tab.document.runs, 2)
  assert.deepEqual(changes, [true])
  tab.navigate(site + '/docs/next')
  const loaded = tab.registeredPreload()
  const run = job => loaded.runRegisteredScript(job.registration)
  tab.document.runs = 0
  tab.sheets.clear()
  const first = plan()
  assert.deepEqual(first.map(job => job.runAt), ['document_start', 'document_start', 'document_end'])
  assert.deepEqual(plan(peer), [])
  peer.preload.runRegisteredScript(first[0].registration)
  assert.equal(peer.document.runs, undefined)
  // A fresh preload replaces even a pending plan from the very same URL and frame.
  const second = plan()
  first.forEach(run)
  assert.equal(tab.document.runs, 0)
  second.slice(0, 2).forEach(run)
  assert.equal(tab.document.runs, 1)
  assert.equal(tab.sheets.size, 1)
  core.noteInvoked(id, tab.wc)
  assert.equal(tab.messages.length, 0, 'A repeated click must leave scheduled work to its original stage')
  second.forEach(run)
  second.forEach(run)
  assert.equal(tab.document.runs, 2)
  assert(!f.api.canAccessIn(f.extension, tab.wc, tab.frame.url))
  tab.navigate(site + '/elsewhere')
  assert.deepEqual(plan(), [])
  tab.navigate(site + '/docs/draft')
  const delayed = plan()
  assert.equal(delayed.length, 1)
  tab.navigate(sibling + '/docs/next')
  assert.deepEqual(changes, [true, false])
  tab.navigate(site + '/docs/draft')
  delayed.forEach(run)
  assert.deepEqual(plan(), [])
  assert.equal(tab.document.runs, 2)
})

test('A pending on-click script cannot survive a detached frame, unload, renderer loss or tab close', t => {
  const f = fixture(t, { choice: { mode: 'click', sites: [] }, manifest: {
    ...manifest, permissions: [], host_permissions: [], content_scripts: [{ matches: [optional], js: ['mark.js'], all_frames: true }]
  } })
  const tab = f.tab()
  const plan = frame => f.schedules.plans(frame.url, !frame.parent, { sender: tab.wc, senderFrame: frame })
  const child = { ...tab.frame, frameToken: 'child', parent: tab.frame }
  const foreign = { ...child, url: sibling + '/index', origin: sibling, frameToken: 'foreign' }
  core.noteInvoked(id, tab.wc)
  tab.release()
  tab.frame.framesInSubtree.push(child, foreign)
  assert.deepEqual(plan(foreign), [])
  const [work] = plan(child)
  assert.equal(work.runAt, 'document_idle')
  tab.frame.framesInSubtree.splice(1)
  const gone = { sender: tab.wc, senderFrame: child }
  ipcMain.emit('openarc-extension-registered', gone, work.registration)
  assert.equal(gone.returnValue, null)
  const [waiting] = plan(tab.frame)
  f.unload()
  assert(!f.schedules.needed())
  f.load()
  delete tab.document.mark
  tab.preload.runRegisteredScript(waiting.registration)
  assert.equal(tab.document.mark, undefined)
  for (const reason of ['render-process-gone', 'destroyed']) {
    const page = f.tab()
    core.noteInvoked(id, page.wc)
    page.release()
    assert(f.schedules.needed())
    page.wc.emit(reason)
    assert(!f.schedules.needed())
    assert.equal(page.wc.listenerCount('destroyed'), 0)
  }
})

function storageFixture(t, profile) {
  const f = fixture(t, { profile, apis: ['storage'], manifest: { ...manifest, optional_permissions: ['storage'] } })
  const sent = []
  f.api.send = (...args) => sent.push(args)
  setupEvents(f.api).loaded()
  const { frame, wc, messages } = f.tab()
  electron.webFrameMain = { fromFrameToken: (_, token) => token === frame.frameToken ? frame : undefined }
  const event = { sender: wc, senderFrame: frame }
  ipcMain.emit('openarc-content-storage-watch', event, id)
  const content = (area, method, ...args) => ipcHandlers.get('openarc-content-storage')(event, id, area, method, args)
  const call = (path, ...args) => f.api.handlerFor('storage.' + path)({ extension: f.extension, type: 'service-worker' }, ...args)
  return { ...f, sent, messages, call, content }
}

test('Storage access follows each area and profile across revocation, reload, restart and reinstall', t => {
  const f = storageFixture(t)
  const trusted = { accessLevel: 'TRUSTED_CONTEXTS' }
  const shared = { accessLevel: 'TRUSTED_AND_UNTRUSTED_CONTEXTS' }
  const denied = /Access to storage is not allowed from this context/
  assert.throws(() => f.content('sync', 'setAccessLevel', trusted), /Context cannot set/)
  assert.throws(() => f.call('sync.setAccessLevel', { accessLevel: 'unknown' }), /Invalid storage/)
  f.content('sync', 'set', { initial: 1 })
  assert.equal(f.messages.length, 1)
  f.call('sync.setAccessLevel', trusted)
  f.call('sync.set', { hidden: 2 })
  assert.deepEqual(f.call('sync.get'), { initial: 1, hidden: 2 })
  assert.equal(f.messages.length, 1)
  assert.equal(f.sent.length, 2)
  for (const action of ['get', 'getKeys', 'getBytesInUse', 'set', 'remove', 'clear', 'seeded', 'seed', 'setAccessLevel']) {
    assert.throws(() => f.content('sync', action, shared), denied)
  }
  assert.deepEqual(f.content('managed', 'get'), {})
  f.call('managed.setAccessLevel', trusted)
  f.call('sync.setAccessLevel', shared)
  assert.throws(() => f.content('managed', 'get'), denied)
  f.call('sync.set', { visible: 3 })
  assert.equal(f.messages.length, 2)
  f.grant([], [])
  assert.throws(() => f.call('sync.setAccessLevel', trusted), /not available/)
  assert.throws(() => f.call('sync.get'), /not available/)
  f.grant([], ['storage'])
  f.call('sync.setAccessLevel', trusted)
  f.unload()
  f.load()
  assert.throws(() => f.content('sync', 'get'), denied)
  f.dispose()
  const other = storageFixture(t)
  assert.deepEqual(other.content('sync', 'get'), {})
  const restored = storageFixture(t, f.profile)
  assert.equal(restored.call('sync.get').hidden, 2)
  for (const area of ['sync', 'managed']) assert.throws(() => restored.content(area, 'get'), denied)
  restored.unload()
  core.forgetExtension(f.profile, id)
  restored.load()
  for (const area of ['sync', 'managed']) assert.deepEqual(restored.content(area, 'get'), {})
})

test('Content access stays restricted after a failed preference write or an unreadable access file', t => {
  const f = storageFixture(t)
  f.call('sync.setAccessLevel', { accessLevel: 'TRUSTED_CONTEXTS' })
  const file = join(dataRoot, 'Profiles', f.profile, 'extension-storage-access.json')
  fs.renameSync(file, file + '.original')
  fs.mkdirSync(file)
  const share = () => f.call('sync.setAccessLevel', { accessLevel: 'TRUSTED_AND_UNTRUSTED_CONTEXTS' })
  assert.throws(share, /Could not save/)
  assert.throws(() => f.content('sync', 'get'), /Access to storage/)
  f.dispose()
  fs.rmdirSync(file)
  for (const value of ['{', '{"bad":1}']) {
    fs.writeFileSync(file, value)
    const restored = storageFixture(t, f.profile)
    restored.call('sync.set', { value })
    assert.equal(restored.messages.length, 0)
    assert.throws(() => restored.content('sync', 'get'), /Access to storage/)
    assert.throws(() => restored.call('sync.setAccessLevel', { accessLevel: 'TRUSTED_AND_UNTRUSTED_CONTEXTS' }), /unavailable/)
    restored.dispose()
  }
})

test('Sync storage counts UTF-8 bytes, treats property names as data and only announces committed changes', t => {
  const f = storageFixture(t)
  const unusual = JSON.parse('{"__proto__":{"a":1},"toString":4,"constructor":2}')
  assert.deepEqual(f.call('sync.get', ['constructor', 'toString', '__proto__']), {})
  assert.deepEqual(f.call('managed.get', unusual), unusual)
  f.call('sync.set', unusual)
  assert.deepEqual(f.call('sync.get'), unusual)
  assert.deepEqual(f.sent[0][2].__proto__, { newValue: { a: 1 } })
  f.call('sync.remove', Object.keys(unusual))
  assert.deepEqual(f.call('sync.get'), {})
  f.call('sync.set', { 例: '🪐', nested: { a: 1, b: 2 } })
  assert.equal(f.call('sync.getBytesInUse', '例'), 9)
  f.call('sync.set', { nested: { b: 2, a: 1 } })
  assert.equal(f.sent.length, 3)
  assert.throws(() => f.call('sync.set', { valid: true, big: '🪐'.repeat(2048) }), /kQuotaBytesPerItem/)
  assert.throws(() => f.call('sync.set', Object.fromEntries(Array.from({ length: 13 }, (_, index) => [index, '例'.repeat(2700)]))), /kQuotaBytes quota/)
  const file = join(dataRoot, 'Profiles', f.profile, 'extension-sync-storage.json')
  fs.renameSync(file, file + '.original')
  fs.mkdirSync(file)
  for (const action of ['set', 'remove', 'clear']) {
    assert.throws(() => f.call('sync.' + action, action === 'set' ? { valid: true } : 'nested'), /Could not save/)
  }
  assert.deepEqual(f.call('sync.get'), { 例: '🪐', nested: { a: 1, b: 2 } })
  assert.equal(f.sent.length, 3)
  assert.equal(f.messages.length, 3)
})

test('Ordinary origins, unknown initiators, unopened hosts and cross-origin redirects receive no exemption', t => {
  const f = fixture(t)
  assert(!f.routes.onBeforeRequest)
  const tab = f.tab()
  core.noteInvoked(id, tab.wc)
  assert(!f.routes.onHeadersReceived)
  f.grant([site + '/*'])
  const start = (details = {}) => {
    const raw = { id: 1, method: 'GET', url: site + '/private', initiatorOrigin: origin, resourceType: 'xhr', ...details }
    f.routes.onBeforeRequest(raw, () => {})
    return raw
  }
  const finish = raw => {
    let reply
    const responseHeaders = { 'access-control-allow-origin': ['https://original.invalid'], 'Content-Type': ['text/plain'] }
    f.routes.onHeadersReceived({ ...raw, responseHeaders }, result => { reply = result })
    return reply
  }
  const response = finish(start())
  assert.deepEqual(response.responseHeaders, {
    'Content-Type': ['text/plain'], 'Access-Control-Allow-Origin': [origin], 'Access-Control-Allow-Credentials': ['true']
  })
  for (const args of [
    { initiatorOrigin: undefined }, { initiatorOrigin: 'null' }, { initiatorOrigin: site },
    { initiatorOrigin: origin.replaceAll('a', 'b') }, { resourceType: 'mainFrame' },
    { url: sibling + '/private' }, { url: 'http://news.example.invalid/' }, { url: 'file:///a' },
    { url: 'https://required.invalid/private' }
  ]) assert.deepEqual(finish(start(args)), {})
  assert.deepEqual(finish({ ...start(), url: sibling + '/redirect' }), {})
  start()
  assert.deepEqual(finish(start({ url: sibling + '/redirect' })), {})
  for (const end of ['onErrorOccurred', 'onCompleted']) {
    const raw = start()
    f.routes[end](raw)
    assert.deepEqual(finish(raw), {})
  }
  const pending = start()
  const old = f.routes.onHeadersReceived
  f.grant([])
  assert.equal(f.routes.onHeadersReceived, null)
  f.grant([site + '/*'])
  assert.deepEqual(finish(pending), {})
  const stopped = start()
  f.unload()
  f.load()
  assert.deepEqual(finish(stopped), {})
  f.dispose()
  old(pending, result => assert.deepEqual(result, {}))
})

test('activeTab targets the invoked tab and origin only, including cross-origin frames and renderer loss', async t => {
  const f = fixture(t)
  const tab = f.tab()
  const siblingTab = f.tab()
  const child = { ...tab.frame, parent: tab.frame, origin: sibling, url: sibling + '/frame', frameTreeNodeId: 82 }
  const blank = { ...tab.frame, parent: tab.frame, url: 'about:blank', frameTreeNodeId: 87, frameToken: 'child' }
  tab.frame.framesInSubtree.push(child, blank)
  const denied = /Cannot access contents/
  assert.throws(() => f.call('access', tab.target), denied)
  core.noteInvoked(id, tab.wc)
  assert.deepEqual(f.call('access', { ...tab.target, allFrames: true }), { scoped: true, frameIds: [0, 87] })
  assert.throws(() => f.call('access', { ...tab.target, frameIds: [82] }), denied)
  assert.throws(() => f.call('access', siblingTab.target), denied)
  assert.throws(() => f.register('register', [{ id: 'later', js: ['mark.js'], matches: [site + '/*'] }]), denied)
  assert.deepEqual(await tab.run({ func: '(value) => chrome.runtime.id + value', args: [1] }), [{ frameId: 0, result: id + '1' }])
  assert.deepEqual(await tab.run({ world: 'MAIN', func: '() => page' }), [{ frameId: 0, result: true }])
  assert.equal(tab.packets.at(-1).channel, undefined)
  await tab.run({ files: ['mark.js'] })
  assert.equal(tab.document.mark, 'approved')
  await tab.run({ kind: 'insertCSS', files: ['style.css'] })
  assert.equal(tab.packets.at(-1).channel, undefined)
  assert.equal(tab.sheets.size, 1)
  await tab.run({ kind: 'removeCSS', files: ['style.css'] })
  assert.equal(tab.sheets.size, 0)
  tab.navigate(site + '/another')
  assert(f.call('access', tab.target).scoped)
  const waiting = tab.inject({ func: '() => document.replaced = true' })
  tab.navigate(sibling + '/away')
  tab.navigate(site + '/back')
  tab.release()
  await assert.rejects(waiting, denied)
  assert.equal(tab.document.replaced, undefined)
  assert.throws(() => f.call('access', tab.target), denied)
  core.noteInvoked(id, tab.wc)
  tab.wc.emit('render-process-gone')
  assert.throws(() => f.call('access', tab.target), denied)
  core.noteInvoked(id, tab.wc)
  f.unload()
  f.load()
  assert.throws(() => f.call('access', tab.target), denied)
})

test('An empty iframe runs in its own document through its same-origin parent and loses the route on replacement', async t => {
  const f = fixture(t)
  const tab = f.tab()
  const child = f.tab()
  const blank = { ...child.frame, parent: tab.frame, url: 'about:blank', frameTreeNodeId: 87 }
  tab.frame.framesInSubtree.push(blank)
  tab.children.set(blank.frameToken, child.webFrame)
  const target = { ...tab.target, frameIds: [87] }
  core.noteInvoked(id, tab.wc)
  assert.deepEqual(await tab.run({ target, func: '() => document.identity = chrome.runtime.id' }), [{ frameId: 87, result: id }])
  assert.equal(child.document.identity, id)
  assert.equal(tab.packets.at(-1).channel, undefined)
  assert.equal(tab.document.identity, undefined)
  assert.deepEqual(await tab.run({ func: '() => chrome.runtime.id' }), [{ frameId: 0, result: id }])
  await tab.run({ target, kind: 'insertCSS', css: 'body { outline: 0 }' })
  assert.equal(child.sheets.size, 1)
  assert.equal(tab.sheets.size, 0)
  await tab.run({ target, kind: 'removeCSS', css: 'body { outline: 0 }' })
  assert.equal(child.sheets.size, 0)
  const leaving = tab.inject({ target, files: ['mark.js'] })
  const siblingRequest = tab.inject({ func: '() => chrome.runtime.id' })
  tab.wc.emit('did-start-navigation', { isMainFrame: false, isSameDocument: false, frame: blank })
  tab.release()
  tab.release()
  await assert.rejects(leaving, /Cannot access/)
  assert.deepEqual(await siblingRequest, [{ frameId: 0, result: id }])
  tab.hide()
  assert.equal(tab.wc.listenerCount('did-start-navigation'), 0)
  const beforeReply = tab.inject({ target, func: '() => document.identity' })
  tab.release()
  blank.frameToken += '-different-document'
  await assert.rejects(beforeReply, /Cannot access/)
  blank.frameToken = child.webFrame.frameToken
  const stale = tab.inject({ target, files: ['mark.js'] })
  blank.frameToken += '-new'
  tab.release()
  await assert.rejects(stale, /Cannot access/)
  assert.equal(child.document.mark, undefined)
  blank.processId = 42
  assert.throws(() => f.call('access', target), /Cannot access/)
  blank.processId = tab.frame.processId
  blank.origin = sibling
  f.grant([sibling + '/*'])
  assert.throws(() => f.call('access', target), /Cannot access/)
})

test('Teardown releases every pending frame request and its listeners before timeout', async t => {
  for (const event of ['destroyed', 'render-process-gone', 'did-navigate']) {
    const f = fixture(t, { grants: [site + '/*'] })
    const tab = f.tab()
    const baseline = tab.wc.listenerCount(event)
    const requests = Array.from({ length: 30 }, () => tab.inject({ files: ['mark.js'] }))
    assert.equal(tab.wc.listenerCount(event), baseline + 1)
    tab.wc.emit(event)
    await Promise.all(requests.map(request => assert.rejects(request, /Cannot access/)))
    assert.equal(tab.wc.listenerCount(event), baseline)
    assert.equal(tab.document.mark, undefined)
  }
})

test('Dynamic scripts, styles and pending one-off injections stop on revocation without a reload', async t => {
  const f = fixture(t)
  const tab = f.tab()
  const script = { id: 'dynamic', js: ['mark.js'], css: ['style.css'], matches: [site + '/*'], runAt: 'document_end' }
  const add = () => f.register('register', [script])
  assert.throws(add, /Cannot access/)
  f.grant([site + '/*'])
  add()
  assert.throws(() => f.register('update', [{ id: 'dynamic', matches: ['<all_urls>'] }]), /Cannot access/)
  assert.deepEqual(f.schedules.plans(site + '/', false), [])
  assert.deepEqual(f.schedules.plans(sibling + '/', true), [])
  assert.deepEqual(f.schedules.plans('https://chromewebstore.google.com/', true), [])
  const [plan] = f.schedules.plans(site + '/', true)
  assert.equal(plan.runAt, 'document_end')
  const waiting = tab.inject({ files: ['mark.js'] })
  f.grant([])
  f.grant([site + '/*'])
  tab.release()
  await assert.rejects(waiting, /Cannot access/)
  tab.preload.runRegisteredScript(plan.registration)
  assert.equal(tab.document.mark, undefined)
  assert.equal(tab.sheets.size, 0)
  assert.equal(f.schedules.needed(), false)
  add()
  f.register('update', [{ id: script.id, allFrames: true }])
  assert.equal(f.schedules.plans(site + '/', false).length, 1)
  const [current] = f.schedules.plans(site + '/', true)
  f.register('register', [{ ...script, id: 'other' }])
  assert.equal(f.register('getRegistered', {}).value.length, 2)
  assert.throws(() => f.register('unregister', { ids: [0] }), /Invalid script filter/)
  f.register('unregister', { ids: ['other'] })
  tab.preload.runRegisteredScript(current.registration)
  assert.equal(tab.document.mark, 'approved')
  assert.equal(tab.sheets.size, 1)
  assert.throws(() => f.register('register', [{ ...script, id: 'bad', js: ['../unknown.js'] }]), /Could not load/)
  for (const change of [{ excludeMatches: false }, { allFrames: 'false' }, { runAt: '' }, { world: 1 }]) {
    assert.throws(() => f.register('update', [{ id: 'dynamic', ...change }]), /Invalid/)
  }
  f.register('unregister', { ids: ['dynamic'] })
  assert.equal(f.schedules.needed(), false)
})

test('Only approved persistent registrations survive pause and restart, and a narrower update cannot revive one', t => {
  const siteGrant = [site + '/*']
  const f = fixture(t, { grants: siteGrant })
  const script = { id: 'keep', matches: siteGrant, js: ['mark.js'] }
  f.register('register', [script, { ...script, id: 'drop', persistAcrossSessions: false }])
  assert.equal(f.schedules.plans(site + '/', true).length, 2)
  const [before] = f.schedules.plans(site + '/', true)
  const tab = f.tab()
  f.unload()
  assert(!f.schedules.needed())
  f.load()
  tab.preload.runRegisteredScript(before.registration)
  assert.equal(tab.document.mark, undefined)
  assert.deepEqual(f.register('getRegistered').value, [script])
  f.dispose()
  const options = { profile: f.profile, folder: f.folder, grants: siteGrant }
  const restored = fixture(t, options)
  assert.deepEqual(restored.register('getRegistered').value, [script])
  restored.dispose()
  const updated = fixture(t, { profile: f.profile, grants: [], manifest: { ...manifest, version: '2', optional_host_permissions: [sibling + '/*'] } })
  assert.equal(updated.schedules.needed(), false)
  updated.dispose()
  const again = fixture(t, options)
  assert.equal(again.schedules.needed(), false)
})

test('Fixed required access stays native, optional scripting is revocable, and matches never become site grants', async t => {
  const fixed = fixture(t, { manifest: { ...manifest, optional_host_permissions: [], content_scripts: [{ matches: [site + '/*'], js: ['mark.js'] }] } })
  assert.equal(fixed.call('access', fixed.tab('https://required.invalid/test').target), null)
  const script = { id: 'declared', matches: [required], js: ['mark.js'] }
  assert.deepEqual(fixed.register('register', [script]), { native: true })
  assert.throws(() => fixed.register('register', [{ ...script, matches: [site + '/*'] }]), /Cannot access/)
  const optionalAPI = fixture(t, { manifest: { ...manifest, permissions: [], optional_permissions: ['scripting'] } })
  const tab = optionalAPI.tab('https://required.invalid/test')
  assert.throws(() => optionalAPI.register('register', [script]), /not available/)
  optionalAPI.grant([], ['scripting'])
  optionalAPI.register('register', [script])
  assert.equal(optionalAPI.call('access', tab.target).scoped, true)
  optionalAPI.grant([], [])
  assert(!optionalAPI.schedules.needed())
  await assert.rejects(tab.inject({ files: ['mark.js'] }), /Cannot access/)
})
