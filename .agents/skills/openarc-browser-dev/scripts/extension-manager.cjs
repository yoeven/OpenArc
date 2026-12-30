// Synthetic session boundaries and restart behavior. Never loads an extension into a browser.
const assert = require('node:assert/strict')
const { EventEmitter } = require('node:events')
const fs = require('node:fs')
const os = require('node:os')
const { join } = require('node:path')
const ts = require('typescript')
const tmp = fs.mkdtempSync(join(os.tmpdir(), 'oa-extension-manager-'))
const ipcMain = new EventEmitter()
const store = { state: { profiles: [{ id: 'one', partition: 'one' }, { id: 'two', partition: 'two' }], extensions: {}, settings: { shortcuts: {}, pinnedExtensions: [] } }, update: fn => fn(store.state) }
const owner = { win: Object.assign(new EventEmitter(), { isDestroyed: () => false, isFocused: () => true, isVisible: () => true, isMinimized: () => false }), focusedTabId: () => 'tab' }
const watchers = new Set()
store.onChange = fn => { watchers.add(fn); return () => watchers.delete(fn) }
let wc, response = 1, prompt
const electron = {
  app: Object.assign(new EventEmitter(), { getPath: () => tmp }),
  ipcMain,
  webContents: { fromFrame: () => wc },
  dialog: { showMessageBox: async (parent, opts) => {
    assert.equal(parent, owner.win)
    prompt = opts
    return { response }
  } }
}

function source(file, mocks = {}) {
  const text = fs.readFileSync(join('src/main', file + '.ts'), 'utf8')
  const { outputText } = ts.transpileModule(text, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } })
  const api = {}
  Function('exports', 'require', outputText)(api, key => key === 'electron' ? electron : mocks[key] ?? (key.startsWith('node:') ? require(key) : {}))
  return api
}

const access = source('extensionAccess')
const core = source('extapi/core', { '../extensionAccess': access })
const runtime = source('extapi/runtime', { '../extensionAccess': access })
const removed = []
let packageForImport
let downloads = 0
const { ExtensionManager } = source('extensions', {
  './extensionAccess': access,
  './store': { store },
  './windows': { windows: { forTab: () => owner } },
  './tabs': { tabs: { tabForWebContents: () => ({ id: 'tab' }) } },
  './extapi/core': { forgetExtension: (profile, id) => removed.push([profile, id]) },
  './extapi/runtime': runtime,
  'electron-chrome-web-store': { downloadExtension: async (id, dir, options) => {
    downloads++
    assert.equal(await options?.fetch('https://store.invalid/' + id, { signal: 'fixture' }), 'profile network')
    const path = join(dir, id, '1.0_0')
    fs.mkdirSync(path, { recursive: true })
    fs.writeFileSync(join(path, 'manifest.json'), JSON.stringify(packageForImport.manifest))
    return path
  }, uninstallExtension: async (id, { session, extensionsPath }) => {
    if (session.extensions.getExtension(id)) session.extensions.removeExtension(id)
    assert(extensionsPath.startsWith(tmp + '/'))
    session.beforeDelete?.(id)
    fs.rmSync(join(extensionsPath, id), { recursive: true, force: true })
  } }
})

const root = profile => join(tmp, profile, 'Extensions')
const managed = (profile, key) => {
  const manifest = { key: Buffer.from(key).toString('base64'), version: '1.0', name: 'Test ' + key, manifest_version: 3, permissions: ['storage'], content_scripts: [{ matches: ['https://test.invalid/*'] }] }
  const id = access.extensionIdFor('', manifest)
  const path = join(root(profile), id, '1.0_0')
  fs.mkdirSync(path, { recursive: true })
  fs.writeFileSync(join(path, 'manifest.json'), JSON.stringify(manifest))
  return { id, path, manifest }
}
function createProfile(name) {
  const active = new Map()
  const signal = new AbortController()
  const loaded = []
  const rejected = new Set()
  const extensions = Object.assign(new EventEmitter(), {
    getExtension: id => active.get(id),
    getAllExtensions: () => [...active.values()],
    async loadExtension(path) {
      access.prepareExtension(path, root(name), 'en')
      if (rejected.has(path)) throw Error('Synthetic load failure')
      const manifest = JSON.parse(fs.readFileSync(join(path, 'manifest.json')))
      const id = access.extensionIdFor(path, manifest)
      const extension = { ...manifest, id, manifest, path }
      active.set(id, extension)
      loaded.push(id)
      this.emit('extension-loaded', {}, extension)
      return extension
    },
    removeExtension(id) {
      const ext = active.get(id)
      if (active.delete(id)) this.emit('extension-unloaded', {}, ext)
    }
  })
  const requests = []
  const ses = { extensions, unregisterPreloadScript() {}, fetch: async (url, init) => {
    requests.push({ url, ...init })
    return 'profile network'
  } }
  const manager = new ExtensionManager(name, ses, root(name), signal.signal)
  return { manager, active, loaded, ses, signal, rejected, requests }
}
async function profile(name, fixtures) {
  const instance = createProfile(name)
  const { manager, ses: { extensions } } = instance
  for (const { path, id, manifest } of fixtures) if (manager.shouldLoad(path, id, manifest)) await extensions.loadExtension(path)
  await manager.restoreUnpacked()
  manager.refresh()
  return instance
}

async function importChecks() {
  const target = createProfile('two')
  const sheet = { parent: owner.win, current: () => true }
  packageForImport = managed('synthetic-source', 'store-import')
  const { id } = packageForImport
  const install = () => target.manager.importStore(id, sheet)
  response = 1
  assert.equal(await install(), 'skipped')
  assert.equal(prompt.defaultId, 1)
  assert.match(prompt.detail, /test\.invalid/)
  assert.equal(target.active.size, 0)
  assert(!fs.existsSync(join(root('two'), id)))
  response = 2
  assert.equal(await install(), 'stop')
  response = 0
  const bad = managed('synthetic-source', 'wrong').id
  await assert.rejects(target.manager.importStore(bad, sheet), /Unexpected extension identity/)
  assert.equal(await install(), 'added')
  assert.deepEqual(target.loaded, [id])
  assert.equal(await install(), 'skipped')
  await target.manager.setEnabled(id, false)
  assert.equal(await install(), 'skipped')
  assert.equal(downloads, 4)
  assert.deepEqual(target.requests[0], { url: 'https://store.invalid/' + id, signal: 'fixture', credentials: 'omit', cache: 'no-store' })
  packageForImport = managed('synthetic-source', 'disabled')
  assert.equal(await target.manager.importStore(packageForImport.id, sheet, true), 'added')
  assert.equal(target.manager.isDisabled(packageForImport.id), true)
  assert.match(prompt.detail, /stays off/)
  assert.deepEqual(target.loaded, [id])
  assert.equal(target.active.size, 0)
  assert(!fs.readdirSync(join(tmp, 'two')).some(file => file.startsWith('.extension-import-')))
  assert(fs.existsSync(packageForImport.path))
}

async function check() {
  const a = managed('one', 'a')
  const b = managed('one', 'b')
  const other = await profile('two', [managed('two', 'a')])
  const first = await profile('one', [a, b])
  assert.deepEqual(first.manager.details(a.id), { permissions: ['storage'], origins: ['https://test.invalid/*'], optionalPermissions: [], optionalOrigins: [], grantedPermissions: [], grantedOrigins: [], siteAccess: { mode: 'all', sites: [] } })
  await Promise.all([first.manager.setEnabled(a.id, false), first.manager.setEnabled(b.id, false)])
  assert.equal(first.active.size, 0)
  assert.equal(other.active.size, 1)
  assert(store.state.extensions.two[0].enabled)
  const external = join(tmp, 'source')
  const file = join(external, 'manifest.json')
  fs.mkdirSync(external)
  const original = JSON.stringify({ name: 'Developer', version: '1', manifest_version: 3 })
  fs.writeFileSync(file, original)
  const unpacked = access.extensionIdFor(external, {})
  await first.manager.loadUnpacked(external)
  first.signal.abort()
  await assert.rejects(first.manager.setEnabled(a.id, true), /Profile closed/)
  const next = await profile('one', [a, b])
  assert.deepEqual(next.loaded, [unpacked])
  assert.equal(next.manager.getDisabled().find(ext => ext.id === a.id).name, 'Test a')
  await next.manager.setEnabled(a.id, true)
  assert.deepEqual(next.loaded, [unpacked, a.id])
  assert(!next.active.has(b.id))
  await next.manager.uninstall(b.id)
  assert(!fs.existsSync(b.path))
  assert.equal(next.manager.getDisabled().length, 0)
  await assert.rejects(next.manager.uninstall('missing'), /no longer installed/)
  await next.manager.reload(a.id)
  assert.deepEqual(next.loaded, [unpacked, a.id, a.id])
  await next.manager.setEnabled(unpacked, false)
  fs.writeFileSync(file, JSON.stringify(a.manifest))
  await assert.rejects(next.manager.setEnabled(unpacked, true), /ID changed/)
  assert(!next.active.has(unpacked))
  fs.writeFileSync(file, original)
  await next.manager.uninstall(unpacked)
  assert.equal(fs.readFileSync(file, 'utf8'), original)
  assert.deepEqual(removed, [['one', b.id], ['one', unpacked]])
  assert.deepEqual((await profile('one', [a])).loaded, [a.id])

  const frame = { url: 'https://chromewebstore.google.com/detail/test', origin: 'https://chromewebstore.google.com', isDestroyed: () => false }
  wc = { mainFrame: frame, session: next.ses, isDestroyed: () => false }
  const install = () => next.manager.beforeInstall({ frame, manifest: b.manifest, localizedName: 'Fixture', id: b.id })
  assert.equal((await install()).action, 'deny')
  assert.equal(prompt.defaultId, 1)
  assert.equal(prompt.cancelId, 1)
  assert.match(prompt.detail, /test\.invalid/)
  const installWith = extra => next.manager.beforeInstall({ frame, manifest: { ...b.manifest, ...extra }, localizedName: 'Fixture', id: b.id })
  await installWith({ optional_host_permissions: ['https://optional.invalid/*'] })
  assert.match(prompt.detail, /optional\.invalid/)
  await installWith({ permissions: ['activeTab'] })
  assert.match(prompt.detail, /current tab when you use the extension/)
  assert.doesNotMatch(prompt.detail, /network requests/)
  await installWith({ manifest_version: 2, permissions: ['https://declared.invalid/*'], optional_permissions: ['https://optional.invalid/*'] })
  assert.match(prompt.detail, /declared\.invalid/)
  assert.match(prompt.detail, /Ask for optional access to https:\/\/optional\.invalid/)
  assert.doesNotMatch(prompt.detail, /before you approve/)
  assert.equal(await next.manager.onUninstall(a.id, frame), false)
  assert(next.active.has(a.id))
  response = 0
  assert.equal((await install()).action, 'allow')
  const stale = install()
  frame.url += '/other'
  assert.equal((await stale).action, 'deny')
  owner.win.isFocused = () => false
  assert.equal((await install()).action, 'deny')
  owner.win.isFocused = () => true
  wc.session = other.ses
  assert.equal((await install()).action, 'deny')
  wc.session = next.ses
  assert.equal(await next.manager.onSetEnabled(a.id, false, frame), true)
  assert(!next.active.has(a.id))
  assert.equal(await next.manager.onSetEnabled(a.id, true, frame), true)

  const appFrame = { ...frame, origin: 'openarc://extensions', url: 'openarc://extensions' }
  let applied = 0
  const item = {
    id: a.id, path: a.path, version: '2.0',
    changes: { permissions: ['history'], origins: ['https://new.invalid/*'], optionalOrigins: ['https://optional.invalid/*'], connections: ['https://sender.invalid/*'] },
    apply: async valid => {
      assert.equal(valid(), true)
      applied++
    }
  }
  const pending = () => store.state.extensions.one.find(ext => ext.id === a.id).updateVersion
  next.manager.reviewUpdate({ ...item, path: b.path })
  assert.equal(pending(), undefined)
  next.manager.reviewUpdate(item)
  assert.equal(pending(), '2.0')
  assert.equal(store.state.extensions.two.find(ext => ext.id === a.id).updateVersion, undefined)
  await next.manager.confirmUpdate(a.id, frame)
  wc.mainFrame = appFrame
  wc.session = other.ses
  await next.manager.confirmUpdate(a.id, appFrame)
  wc.session = next.ses
  response = 1
  await next.manager.confirmUpdate(a.id, appFrame)
  assert.equal(prompt.cancelId, 1)
  assert.equal(prompt.defaultId, 1)
  for (const change of ['history', 'https://new.invalid/*', 'https://optional.invalid/*', 'https://sender.invalid/*']) assert(prompt.detail.includes(change))
  assert.equal(pending(), '2.0')
  response = 0
  const staleReview = next.manager.confirmUpdate(a.id, appFrame)
  next.manager.reviewUpdate({ ...item, version: '2.1' })
  await staleReview
  assert.equal(pending(), '2.1')
  const moved = next.manager.confirmUpdate(a.id, appFrame)
  appFrame.url = 'openarc://extensions#other'
  await moved
  assert.equal(applied, 0)
  next.manager.reviewUpdate({ ...item, apply: async () => { throw Error('download failed') } })
  await assert.rejects(next.manager.confirmUpdate(a.id, appFrame), /download failed/)
  assert.equal(pending(), '2.0')
  const failedUpdate = (restore, superseded) => ({
    ...item,
    async apply(valid) {
      await next.manager.mutate(async () => {
        assert.equal(valid(), true)
        const previous = next.active.get(a.id)
        next.ses.extensions.removeExtension(a.id)
        if (restore) await next.ses.extensions.loadExtension(a.path)
        if (superseded) next.manager.reviewUpdate({ ...item, version: '2.2' })
        next.manager.onUpdateRollback(previous, this)
        throw Error('activation failed')
      })
    }
  })
  next.manager.reviewUpdate(failedUpdate(true, false))
  await assert.rejects(next.manager.confirmUpdate(a.id, appFrame), /activation failed/)
  assert.equal(pending(), '2.0')
  next.manager.reviewUpdate(failedUpdate(true, true))
  await assert.rejects(next.manager.confirmUpdate(a.id, appFrame), /activation failed/)
  assert.equal(pending(), '2.2')
  next.manager.reviewUpdate(failedUpdate(false, false))
  await assert.rejects(next.manager.confirmUpdate(a.id, appFrame), /activation failed/)
  assert.equal(next.manager.disabledExtensions().find(ext => ext.id === a.id).path, a.path)
  assert.equal(store.state.extensions.one.find(ext => ext.id === a.id).enabled, false)
  await next.manager.setEnabled(a.id, true)
  next.manager.reviewUpdate(item)
  await Promise.all([next.manager.confirmUpdate(a.id, appFrame), next.manager.confirmUpdate(a.id, appFrame)])
  assert.equal(applied, 1)
  assert.equal(pending(), undefined)
  next.manager.reviewUpdate(item)
  await next.manager.reload(a.id)
  assert.equal(pending(), undefined)
  wc.mainFrame = frame
  console.log('Update review ownership, cancellation, replacement, retry and approval passed')

  const page = Object.assign(new EventEmitter(), { session: next.ses, getURL: () => 'https://fixture.invalid', isDestroyed: () => false })
  const router = { handlers: new Map(), listeners: new Map(), addListener() {}, sendEvent() {}, getHandler() {} }
  const api = core.createExtApi('one', next.ses, { ctx: { router, store: { tabs: new Set([page]) } } })
  core.noteUserGesture(next.ses, a.id)
  assert(core.duringUserGesture(next.ses, a.id))
  assert(!core.duringUserGesture(other.ses, a.id))
  assert(!core.duringUserGesture(next.ses, b.id))
  core.noteInvoked(a.id, page)
  assert(core.wasInvoked(a.id, page))
  await next.manager.setEnabled(a.id, false)
  assert(!core.wasInvoked(a.id, page))
  assert(!core.duringUserGesture(next.ses, a.id))
  api.dispose()
  fs.writeFileSync(join(tmp, 'one', 'disabled-extensions.json'), 'corrupt')
  const warn = console.warn
  const warnings = []
  try {
    console.warn = message => warnings.push(message)
    const recovered = await profile('one', [a])
    assert.deepEqual(recovered.loaded, [])
    await recovered.manager.setEnabled(a.id, true)
    assert(recovered.active.has(a.id))
    assert.deepEqual(warnings, ['Unable to read extension preferences'])
  } finally {
    console.warn = warn
  }
  console.log('Disabled startup, per-profile enable/reload/remove, unpacked source and identity, Store prompt lifecycle and transient grant isolation passed')
}

function savedData() {
  const present = new Set(['a'])
  const heard = []
  const router = {
    handlers: new Map(), listeners: new Map(), sendEvent() {}, getHandler() {},
    // As in the library, which has nowhere to put a listener of an extension that is gone.
    addListener(_listener, id, name) {
      if (!present.has(id)) throw Error('extension not registered in session')
      heard.push([id, name])
    }
  }
  const full = Object.assign(Error('ENOSPC: no space left on device'), { code: 'ENOSPC' })
  let failing = false
  const disk = { ...fs, writeFileSync(path, text, options) {
    fs.writeFileSync(path, failing ? text.slice(0, text.length / 2) : text, options)
    if (failing) throw full
  } }
  const ses = { extensions: Object.assign(new EventEmitter(), { getExtension: id => present.has(id) ? { id } : null }) }
  const open = () => source('extapi/core', { '../extensionAccess': access, 'node:fs': disk }).createExtApi('saves', ses, { ctx: { router: { ...router }, store: { tabs: new Set() } } })
  const api = open()
  const listen = api.library.ctx.router.addListener
  listen({}, 'a', 'tabs.onUpdated')
  present.delete('a')
  listen({}, 'a', 'tabs.onRemoved')
  assert.deepEqual(heard, [['a', 'tabs.onUpdated']])

  const before = new Set(fs.readdirSync(tmp, { recursive: true }))
  const box = api.file('rules.json', {})
  box.data = { kept: 'x'.repeat(200) }
  box.save()
  const added = () => fs.readdirSync(tmp, { recursive: true }).filter(name => !before.has(name) && name.includes('rules.json'))
  assert.equal(added().length, 1)
  const warn = console.warn
  const warnings = []
  console.warn = message => warnings.push(message)
  failing = true
  try {
    box.data = { lost: 'y'.repeat(200) }
    box.save()
  } finally {
    failing = false
    console.warn = warn
  }
  assert.match(warnings.join(), /rules\.json not saved/)
  assert.equal(added().length, 1, 'A failed save left a partial file')
  assert.deepEqual(open().file('rules.json', {}).data, { kept: 'x'.repeat(200) }, 'A failed save lost the previous data')
  assert.equal(fs.statSync(join(tmp, added()[0])).mode & 0o777, 0o600)
  console.log('Failed saves keep the previous extension data, and late listener registrations are ignored')
}

async function failedManagedLoads() {
  const name = 'recovery'
  store.state.profiles.push({ id: name, partition: name })
  const [broken, retry, working, off, removed, late] = ['broken', 'retry', 'working', 'off', 'removed', 'late'].map(key => managed(name, key))
  Object.assign(broken.manifest, { name: '__MSG_extName__', default_locale: 'en' })
  fs.writeFileSync(join(broken.path, 'manifest.json'), JSON.stringify(broken.manifest))
  fs.mkdirSync(join(broken.path, '_locales', 'en'), { recursive: true })
  fs.writeFileSync(join(broken.path, '_locales', 'en', 'messages.json'), JSON.stringify({ extName: { message: 'Localized fixture' } }))
  const prefs = join(tmp, name, 'disabled-extensions.json')
  fs.writeFileSync(prefs, JSON.stringify([off.id]))
  const { manager, ses, rejected, active } = createProfile(name)
  for (const entry of [broken, retry, working, off, removed, late]) {
    if (!manager.shouldLoad(entry.path, entry.id, entry.manifest)) continue
    if (entry === broken || entry === retry || entry === late) {
      rejected.add(entry.path)
      await assert.rejects(ses.extensions.loadExtension(entry.path), /Synthetic load failure/)
    } else await ses.extensions.loadExtension(entry.path)
  }
  const removing = manager.uninstall(removed.id)
  await Promise.resolve()
  assert(!active.has(removed.id))
  const reload = manager.reload(working.id)
  const activation = manager.mutate(async () => {
    rejected.delete(late.path)
    await ses.extensions.loadExtension(late.path)
  })
  await Promise.all([removing, reload, activation, manager.restoreUnpacked()])
  assert.deepEqual(new Set(manager.getDisabled().map(ext => ext.id)), new Set([off.id, broken.id, retry.id]))
  assert.deepEqual(new Set(JSON.parse(fs.readFileSync(prefs))), new Set([off.id, broken.id, retry.id]))
  assert(active.has(working.id) && active.has(late.id) && !manager.isDisabled(late.id))
  const row = store.state.extensions[name].find(entry => entry.id === broken.id)
  assert(row && !row.enabled && !row.unpacked)
  assert.equal(row.name, 'Localized fixture')
  await assert.rejects(manager.setEnabled(broken.id, true), /Synthetic load failure/)
  assert(manager.isDisabled(broken.id))
  const restarted = await profile(name, [broken, retry, working, off, late])
  assert.equal(restarted.manager.getDisabled().find(ext => ext.id === broken.id).name, 'Localized fixture')
  assert.deepEqual(restarted.loaded, [working.id, late.id], 'Failed extensions need an explicit retry after restart')
  await restarted.manager.setEnabled(retry.id, true)
  assert(restarted.active.has(retry.id))
  await restarted.manager.uninstall(broken.id)
  assert(!fs.existsSync(broken.path))
  assert.deepEqual(JSON.parse(fs.readFileSync(prefs)), [off.id])
  const clean = await profile(name, [managed(name, 'broken'), retry, working, off, late])
  assert(clean.active.has(broken.id) && clean.active.has(retry.id) && !clean.active.has(off.id))

  const closed = createProfile('retired')
  const abandoned = managed('retired', 'broken')
  assert(closed.manager.shouldLoad(abandoned.path, abandoned.id, abandoned.manifest))
  closed.signal.abort()
  await closed.manager.restoreUnpacked()
  assert(!fs.existsSync(join(tmp, 'retired', 'disabled-extensions.json')))

  const failedWrite = managed('write-error', 'broken')
  const saved = join(tmp, 'write-error', 'disabled-extensions.json')
  fs.writeFileSync(saved, JSON.stringify([off.id]))
  fs.mkdirSync(saved + '.tmp')
  const isolated = createProfile('write-error')
  assert(isolated.manager.shouldLoad(failedWrite.path, failedWrite.id, failedWrite.manifest))
  const warn = console.warn
  const warnings = []
  try {
    console.warn = message => warnings.push(message)
    await isolated.manager.restoreUnpacked()
  } finally {
    console.warn = warn
  }
  assert.deepEqual(warnings, ['Unable to save disabled extensions'])
  assert.deepEqual(JSON.parse(fs.readFileSync(saved)), [off.id])
  assert(isolated.manager.isDisabled(failedWrite.id))
  console.log('Failed managed startup, preservation of disabled siblings, retry, removal and reinstallation passed')
}

async function siteChoices() {
  const name = 'choice'
  store.state.profiles.push({ id: name, partition: name })
  const example = managed(name, 'same-id')
  const { id, path, manifest } = example
  const permitted = 'https://news.test.invalid'
  const all = { mode: 'all', sites: [] }
  const specific = { mode: 'specific', sites: [permitted] }
  const click = { mode: 'click', sites: [] }
  const script = { matches: ['*://*.test.invalid/articles/*'], exclude_matches: [permitted + '/articles/private/*'], css: ['style.css'], all_frames: true }
  Object.assign(manifest, {
    permissions: ['cookies', 'storage'], host_permissions: ['https://*.test.invalid/*'], optional_host_permissions: ['https://*.optional.invalid/*'],
    content_scripts: [script, { matches: ['https://scripts.invalid/*'], js: ['hidden.js'] }]
  })
  fs.writeFileSync(join(path, 'manifest.json'), JSON.stringify(manifest))
  const peer = await profile('choice-peer', [managed('choice-peer', 'same-id')])
  const first = await profile(name, [example])
  const change = (manager, before, after, valid = true) => manager.setSiteAccess(id, '1.0', before, after, () => valid)
  const native = () => first.active.get(id).manifest
  const data = () => first.manager.details(id)
  await assert.rejects(change(first.manager, all, click, false), /changed/)
  for (const site of ['https://optional.invalid', 'https://test.invalid.fake', 'http://else.invalid', 'file:///tmp', 'https://test.invalid:8080', 'https://test.invalid:443', 'https://user@test.invalid', 'https://*.test.invalid', permitted + '/articles', '']) {
    await assert.rejects(change(first.manager, all, { mode: 'specific', sites: [site] }), /permission|Enter a site/)
  }
  assert.deepEqual(first.loaded, [id])
  first.manager.reviewUpdate({ id, path, version: '2.0' })
  await change(first.manager, all, { mode: 'specific', sites: ['News.Test.Invalid/', permitted] })
  assert.equal(store.state.extensions[name].find(row => row.id === id).updateVersion, '2.0')
  assert.deepEqual(data().siteAccess, specific)
  assert.deepEqual(native().host_permissions, [permitted + '/*'])
  assert.deepEqual(native().permissions, manifest.permissions)
  assert.deepEqual(native().optional_host_permissions, manifest.optional_host_permissions)
  assert.deepEqual(native().content_scripts, [{ ...script, matches: [permitted + '/articles/*'] }])
  assert.deepEqual(data().origins, [...manifest.host_permissions, ...manifest.content_scripts.flatMap(s => s.matches)])
  assert.deepEqual(peer.manager.details(id).siteAccess, all)
  await assert.rejects(change(first.manager, all, click), /changed/)
  await first.manager.setEnabled(id, false)
  await change(first.manager, specific, click)
  assert(first.manager.isDisabled(id))
  assert(!first.active.has(id))
  await first.manager.setEnabled(id, true)
  assert.deepEqual(native().host_permissions, [])
  assert.deepEqual(native().content_scripts, [])
  const updated = { ...manifest, version: '2', host_permissions: ['<all_urls>'] }
  const update = { id, path: join(root(name), id, '2_0'), manifest: updated }
  fs.mkdirSync(update.path)
  fs.writeFileSync(join(update.path, 'manifest.json'), JSON.stringify(updated))
  const next = await profile(name, [update])
  assert.deepEqual(next.manager.details(id).siteAccess, click)
  assert.deepEqual(next.active.get(id).manifest.host_permissions, [])
  await assert.rejects(change(next.manager, click, all), /changed/)
  await next.manager.setSiteAccess(id, '2', click, all, () => true)
  assert.deepEqual(next.active.get(id).manifest.host_permissions, ['<all_urls>'])
  assert.deepEqual(next.active.get(id).manifest.content_scripts[0], script)
  assert.deepEqual(JSON.parse(fs.readFileSync(join(update.path, 'openarc-published-manifest.json'))), updated)
  next.rejected.add(update.path)
  await assert.rejects(next.manager.setSiteAccess(id, '2', all, click, () => true), /Synthetic load failure/)
  assert(next.manager.isDisabled(id) && !next.active.has(id))
  const restart = await profile(name, [update])
  assert(restart.manager.isDisabled(id))
  assert.deepEqual(restart.manager.details(id).siteAccess, click)
  await restart.manager.uninstall(id)
  assert.deepEqual(access.readSiteAccess(root(name), id), all)
  console.log('Native host and script narrowing, disabled state, identity, profile, update and restart checks passed')
}

async function failedUninstall() {
  const name = 'uninstall'
  store.state.profiles.push({ id: name, partition: name })
  const start = removed.length
  const entry = managed(name, 'partial')
  const sibling = managed(name, 'off')
  const peer = managed('peer', 'partial')
  const other = await profile('peer', [peer])
  const first = await profile(name, [entry, sibling])
  const prefs = join(tmp, name, 'disabled-extensions.json')
  const rows = id => store.state.extensions[name].filter(row => row.id === id)
  await first.manager.setEnabled(sibling.id, false)
  fs.mkdirSync(prefs + '.tmp')
  await assert.rejects(first.manager.uninstall(entry.id), { code: 'EISDIR' })
  fs.rmdirSync(prefs + '.tmp')
  assert(first.active.has(entry.id) && fs.existsSync(entry.path))
  const unload = first.ses.extensions.removeExtension
  first.ses.extensions.removeExtension = () => {}
  await assert.rejects(first.manager.uninstall(entry.id), /Unable to unload/)
  assert(first.active.has(entry.id) && fs.existsSync(entry.path))
  first.ses.extensions.removeExtension = () => { throw Error('Native unload refused') }
  await assert.rejects(first.manager.uninstall(entry.id), /Native unload refused/)
  assert(first.active.has(entry.id) && !first.manager.isDisabled(entry.id))
  assert.deepEqual(rows(entry.id).map(row => row.enabled), [true])
  assert.deepEqual(JSON.parse(fs.readFileSync(prefs)), [sibling.id])
  first.ses.extensions.removeExtension = unload

  const leftover = join(entry.path, 'content.js')
  fs.writeFileSync(leftover, 'fixture')
  first.ses.beforeDelete = id => {
    assert.equal(id, entry.id)
    assert(!first.active.has(id))
    fs.unlinkSync(join(entry.path, 'manifest.json'))
    throw Error('Partial removal')
  }
  await assert.rejects(first.manager.uninstall(entry.id), /Partial removal/)
  assert.deepEqual(rows(entry.id).map(row => [row.name, row.enabled]), [['Test partial', false]])
  assert.deepEqual(JSON.parse(fs.readFileSync(prefs)), [sibling.id, entry.id])
  assert.equal(removed.length, start, 'Do not clear grants when deletion fails')
  first.signal.abort()
  const next = await profile(name, [sibling])
  assert.deepEqual(rows(entry.id).map(row => row.enabled), [false])
  assert(fs.existsSync(leftover))
  await next.manager.uninstall(entry.id)
  assert(!fs.existsSync(join(root(name), entry.id)), 'Retry must remove a partially deleted Store folder')
  assert(other.active.has(entry.id) && fs.existsSync(peer.path))
  assert.deepEqual(removed.slice(start), [[name, entry.id]])
  assert.deepEqual(rows(entry.id), [])

  const source = join(tmp, 'developer-source')
  const original = JSON.stringify({ name: 'Developer', version: '1', manifest_version: 3 })
  fs.mkdirSync(source)
  fs.writeFileSync(join(source, 'manifest.json'), original)
  await next.manager.loadUnpacked(source)
  const id = access.extensionIdFor(source, {})
  const paths = join(tmp, name, 'unpacked-extensions.json')
  fs.mkdirSync(paths + '.tmp')
  await assert.rejects(next.manager.uninstall(id), { code: 'EISDIR' })
  assert.deepEqual(rows(id).map(row => [row.unpacked, row.enabled]), [[true, false]])
  assert.deepEqual(JSON.parse(fs.readFileSync(paths)), [[id, fs.realpathSync(source)]])
  assert.deepEqual(removed.slice(start), [[name, entry.id]])
  fs.rmdirSync(paths + '.tmp')
  next.signal.abort()
  const last = await profile(name, [sibling])
  assert.deepEqual(last.loaded, [])
  await last.manager.uninstall(id)
  assert.deepEqual(rows(id), [])
  assert.deepEqual(JSON.parse(fs.readFileSync(paths)), [])
  assert.equal(fs.readFileSync(join(source, 'manifest.json'), 'utf8'), original)
  assert.deepEqual(JSON.parse(fs.readFileSync(prefs)), [sibling.id])
  assert.deepEqual(removed.slice(start), [[name, entry.id], [name, id]])
  console.log('Native unload refusal, partial Store removal and unpacked preference failure remain retryable across restart')
}

async function shortcuts() {
  const keys = source('shortcuts', { './store': { store }, '@shared/commands': { COMMANDS: [], acceleratorFor: id => id === 'tab.close' ? 'CmdOrCtrl+W' : undefined } })
  const page = new EventEmitter()
  keys.watchShortcuts(page)
  const press = (key, options = {}) => {
    let prevented = false
    page.emit('before-input-event', { preventDefault: () => { prevented = true } }, { key, code: key.length === 1 ? 'Key' + key : key, type: 'keyDown', ...options })
    return prevented
  }
  const recording = keys.recordExtensionShortcut(page)
  assert.equal(press('K', { control: true, isComposing: true }), false)
  assert(press('Control'))
  assert(press('K', { control: true }))
  assert.equal((await recording).code, 'KeyK')
  for (const action of ['blur', 'destroyed', 'did-start-navigation', 'Escape', 'Tab', 'cancel']) {
    const attempt = keys.recordExtensionShortcut(page)
    if (action === 'Escape' || action === 'Tab') assert.equal(press(action), action === 'Escape')
    else if (action === 'cancel') keys.cancelExtensionShortcut(page)
    else page.emit(action)
    assert.equal(await attempt, null)
    assert.equal(page.listenerCount('blur') + page.listenerCount('destroyed') + page.listenerCount('did-start-navigation'), 0)
  }
  const reserved = keys.recordExtensionShortcut(page)
  assert(press('W', process.platform === 'darwin' ? { meta: true } : { control: true }))
  await assert.rejects(reserved, /already used/)
  assert.equal(press('K'), false)
  console.log('Shortcut capture cancellation, browser conflicts and listener cleanup passed')
}

async function targets() {
  const optional = 'https://*.optional.invalid/*'
  const site = 'https://granted.optional.invalid/*'
  const setup = async name => {
    const entry = managed(name, 'optional')
    Object.assign(entry.manifest, { permissions: ['debugger', 'activeTab'], optional_permissions: ['bookmarks', 'storage'], optional_host_permissions: [optional], content_scripts: [] })
    fs.writeFileSync(join(entry.path, 'manifest.json'), JSON.stringify(entry.manifest))
    return profile(name, [entry])
  }
  const { manager, ses } = await setup('synthetic')
  const other = await setup('alternate')
  const [extension] = ses.extensions.getAllExtensions()
  extension.url = 'chrome-extension://' + extension.id + '/'
  const main = { ...owner, kind: 'main', state: { profileId: 'synthetic' }, focusedTabId: () => 1 }
  let focused = main
  let popup
  electron.BrowserWindow = { getFocusedWindow: () => popup }
  const events = []
  const handlers = new Map()
  const router = {
    handlers, listeners: new Map(), getHandler() {}, addListener() {},
    handle: (name, fn) => handlers.set(name, fn),
    sendEvent: (id, key) => events.push(key)
  }
  const pages = [1, 2, 3, 4].map(id => Object.assign(new EventEmitter(), {
    id, session: id === 2 ? {} : ses, getTitle: () => '', isDestroyed: () => id === 3,
    getURL: () => {
      if (id === 2 || id === 3) throw Error('Accessed a foreign or destroyed page')
      return id === 4 ? 'openarc://settings/' : 'https://fixture.invalid/'
    },
    debugger: { isAttached: () => false }
  }))
  const tabs = { allWebContents: () => pages, ensureView: id => ({ webContents: pages[id - 1] }), tabForWebContents: wc => ({ id: wc.id }) }
  const mocks = {
    './store': { store }, './windows': { windows: { focused: () => focused } }, './tabs': { tabs },
    './extensionAccess': access, './extapi/core': core, './extapi/runtime': { ...runtime, setupRuntime() {} },
    './extapi/tabs': { setupTabs(api) {
      api.ses.extensions.on('extension-loaded', (_event, extension) => {
        api.ses.atLoad = { permissions: api.granted(extension), origins: api.origins(extension) }
      })
      return { tab: id => ({ id, get url() { return pages[id - 1]?.getURL() } }), contents: id => pages[id - 1] }
    } },
    './extapi/ui': { setupUi: () => ({ onActionChanged() {}, surfaceOf: wc => wc === popup?.webContents ? 'POPUP' : undefined }) }
  }
  for (const name of ['Events', 'Navigation', 'Net', 'OptionalHosts', 'Scripting', 'Data', 'Records', 'System', 'UserScripts', 'WebAuthnProxy']) {
    mocks['./extapi/' + name[0].toLowerCase() + name.slice(1)] = { ['setup' + name]: () => ({}) }
  }
  let refuseSave = false
  mocks['node:fs'] = { ...fs, renameSync(from, to) {
    if (refuseSave) throw Error('Synthetic permission save failure')
    fs.renameSync(from, to)
  } }
  const { setupExtensionApis, extensionHostRequest } = source('extensionApis', mocks)
  const grantsFile = name => join(tmp, 'Profiles', name, 'extension-permissions.json')
  const external = join(tmp, 'permission-source')
  fs.mkdirSync(external)
  const externalId = access.extensionIdFor(external, {})
  const granted = { permissions: ['bookmarks'], origins: [optional] }
  fs.mkdirSync(join(tmp, 'Profiles', 'alternate'), { recursive: true })
  fs.writeFileSync(grantsFile('alternate'), JSON.stringify({ [externalId]: granted }))
  const api = setupExtensionApis('synthetic', ses, { ctx: { router, store: { tabs: new Set(pages) } } }, manager)
  const peer = setupExtensionApis('alternate', other.ses, { ctx: { router: { ...router, handlers: new Map(), handle() {} }, store: { tabs: new Set() } } }, other.manager)
  const list = handlers.get('debugger.getTargets')
  assert.deepEqual(list({ extension }).map(t => t.tabId), [1])
  for (const tabId of [2, 3, 4]) assert.throws(() => handlers.get('debugger.attach')({ extension }, { tabId }), /No tab/)
  assert.throws(() => list({ extension: { ...extension, path: tmp + '/none', id: 'e'.repeat(32), manifest: {} } }), /permission/)
  const count = ses.extensions.listenerCount('extension-unloaded')
  const details = () => manager.details(extension.id)
  assert.deepEqual(details().optionalOrigins, [optional])
  assert.deepEqual(details().origins, [])
  assert.deepEqual(details().grantedOrigins, [])
  const request = { permissions: ['bookmarks'], origins: [site] }
  const ask = (sender, wanted = request) => handlers.get('permissions.request')({ extension: ses.extensions.getExtension(extension.id), type: sender ? 'frame' : 'service-worker', sender }, wanted)
  core.noteUserGesture(ses, extension.id)
  response = 0
  prompt = undefined
  for (const target of [null, { ...main, kind: 'incognito' }, { ...main, state: { profileId: 'alternate' } }]) {
    focused = target
    assert.equal(await ask(), false)
  }
  focused = main
  for (const sender of pages.slice(1)) assert.equal(await ask(sender), false)
  owner.win.isFocused = () => false
  assert.equal(await ask(), false)
  popup = { webContents: { ...pages[0], session: other.ses, getURL: () => extension.url } }
  assert.equal(await ask(), false)
  assert.equal(prompt, undefined)
  popup.webContents.session = ses
  response = 1
  assert.equal(await ask(), false)
  assert.match(prompt.detail, /granted\.optional\.invalid/)
  assert.equal(prompt.cancelId, 1)
  assert.equal(prompt.defaultId, 1)
  owner.win.isFocused = () => true
  response = 0
  for (const event of ['closed', 'hide', 'minimize']) {
    const stale = ask()
    owner.win.emit(event)
    assert(prompt.signal.aborted)
    assert.equal(await stale, false)
    assert.equal(owner.win.listenerCount(event), 0)
  }
  const changed = ask()
  main.state.profileId = 'alternate'
  for (const fn of watchers) fn()
  main.state.profileId = 'synthetic'
  assert.equal(await changed, false)
  const switched = ask()
  focused = { ...main, kind: 'incognito' }
  assert.equal(await switched, false)
  focused = main
  pages[0].mainFrame = { isDestroyed: () => false }
  const navigated = ask(pages[0])
  pages[0].mainFrame = { isDestroyed: () => false }
  assert.equal(await navigated, false)
  const leaving = ask(pages[0])
  pages[0].emit('did-start-navigation', { isMainFrame: false, isSameDocument: false })
  pages[0].emit('did-start-navigation', { isMainFrame: true, isSameDocument: true })
  assert(!prompt.signal.aborted)
  pages[0].emit('did-start-navigation', { isMainFrame: true, isSameDocument: false })
  assert(prompt.signal.aborted)
  assert.equal(await leaving, false)
  assert.equal(pages[0].listenerCount('did-start-navigation') + pages[0].listenerCount('destroyed'), 0)
  const pending = ask()
  ses.extensions.emit('extension-unloaded', {}, extension)
  assert.equal(await pending, false)
  ses.extensions.emit('extension-loaded', {}, extension)
  assert(!details().grantedOrigins.length && !details().grantedPermissions.length)
  core.noteUserGesture(ses, extension.id)
  refuseSave = true
  assert.equal(await ask(), false)
  assert.deepEqual(details().grantedOrigins, [])
  assert(!fs.existsSync(grantsFile('synthetic')))
  refuseSave = false
  assert.deepEqual(await Promise.all([ask(pages[0]), ask()]), [true, true])
  assert.equal(events.filter(type => type === 'permissions.onAdded').length, 1)
  assert.deepEqual(details().grantedOrigins, [site])
  assert.deepEqual(details().grantedPermissions, ['bookmarks'])
  const click = { mode: 'click', sites: [] }
  const all = { mode: 'all', sites: [] }
  await manager.setSiteAccess(extension.id, '1.0', all, click, () => true)
  const permissions = () => handlers.get('permissions.getAll')({ extension: ses.extensions.getExtension(extension.id) })
  assert.deepEqual(permissions().origins, [])
  assert(permissions().permissions.includes('bookmarks'))
  assert.deepEqual(details().grantedOrigins, [site])
  core.noteUserGesture(ses, extension.id)
  assert.equal(await ask(), false)
  await manager.setSiteAccess(extension.id, '1.0', click, all, () => true)
  assert.deepEqual(permissions().origins, [site])
  await manager.removeSiteGrant(extension.id, site)
  assert.deepEqual(permissions().origins, [])
  assert.deepEqual(details().grantedPermissions, ['bookmarks'])
  assert.deepEqual(JSON.parse(fs.readFileSync(grantsFile('synthetic')))[extension.id].origins, [])
  const addRequest = (tabId, pattern) => handlers.get('permissions.addHostAccessRequest')({ extension: ses.extensions.getExtension(extension.id) }, { tabId, pattern })
  const wanted = 'https://second.optional.invalid/path'
  const page = pages[0]
  page.getURL = () => wanted
  addRequest(1, wanted)
  const pendingHost = extensionHostRequest(page, extension.id)
  assert.equal(pendingHost.site, 'https://second.optional.invalid')
  await assert.rejects(pendingHost.approve(() => false), /Unable to grant/)
  assert.deepEqual(permissions().origins, [])
  page.getURL = () => wanted + '/elsewhere'
  assert.equal(extensionHostRequest(page, extension.id), undefined)
  page.getURL = () => wanted
  await pendingHost.approve(() => true)
  assert.deepEqual(permissions().origins, ['https://second.optional.invalid/*'])
  assert.equal(extensionHostRequest(page, extension.id), undefined)
  assert.deepEqual(other.manager.details(extension.id).grantedOrigins, [])
  await manager.removeSiteGrant(extension.id, permissions().origins[0])
  const second = pages[3]
  second.getURL = () => wanted
  addRequest(4)
  const stale = extensionHostRequest(second, extension.id)
  second.getURL = () => 'https://elsewhere.invalid/'
  second.emit('did-navigate')
  second.getURL = () => wanted
  assert.equal(extensionHostRequest(second, extension.id), undefined)
  await assert.rejects(stale.approve(() => true), /Unable to grant/)
  assert.deepEqual(permissions().origins, [])
  assert.equal(second.listenerCount('did-navigate'), 0)
  console.log('Host access requests follow the current tab, path filter, origin, optional grants and profile')
  core.noteUserGesture(ses, extension.id)
  assert.equal(await ask(), true)
  assert.deepEqual(other.manager.details(extension.id).grantedOrigins, [])
  assert.deepEqual(other.manager.details(extension.id).grantedPermissions, [])
  await manager.setEnabled(extension.id, false)
  assert.deepEqual(details().grantedOrigins, [site])
  await manager.setEnabled(extension.id, true)
  assert.deepEqual(details().grantedOrigins, [site])
  const current = ses.extensions.getExtension(extension.id)
  refuseSave = true
  assert.throws(() => handlers.get('permissions.remove')({ extension: current }, request), /next launch/)
  assert.deepEqual(details().grantedOrigins, [])
  assert.deepEqual(JSON.parse(fs.readFileSync(grantsFile('synthetic')))[extension.id], request)
  refuseSave = false
  assert.equal(handlers.get('permissions.remove')({ extension: current }, request), true)
  assert.deepEqual(JSON.parse(fs.readFileSync(grantsFile('synthetic')))[extension.id].origins, [])
  assert.deepEqual(details().grantedOrigins, [])
  assert.deepEqual(details().grantedPermissions, [])
  assert.deepEqual(details().optionalOrigins, [optional])
  core.noteUserGesture(ses, extension.id)
  prompt = undefined
  assert.equal(await ask(undefined, { permissions: ['storage'] }), true)
  assert.equal(prompt, undefined)
  assert.deepEqual(details().grantedPermissions, ['storage'])
  assert.equal(ses.extensions.listenerCount('extension-unloaded'), count)

  const dropped = 'https://retired.optional.invalid/*'
  assert.equal(await ask(undefined, { permissions: ['bookmarks'], origins: [site, dropped] }), true)
  const updated = join(root('synthetic'), extension.id, '2.0_0')
  fs.mkdirSync(updated)
  fs.writeFileSync(join(updated, 'manifest.json'), JSON.stringify({
    name: 'Updated', key: extension.manifest.key, version: '2.0', manifest_version: 3,
    permissions: ['activeTab'], optional_permissions: ['storage', 'history'], optional_host_permissions: ['https://*.granted.optional.invalid/*']
  }))
  ses.extensions.removeExtension(extension.id)
  const replacement = await ses.extensions.loadExtension(updated)
  const kept = { permissions: ['storage'], origins: [site] }
  assert.deepEqual(ses.atLoad, kept, 'A replacement must expose only grants still covered by the published manifest')
  assert.deepEqual(details().grantedOrigins, kept.origins)
  assert.deepEqual(details().grantedPermissions, kept.permissions)
  assert.deepEqual(handlers.get('permissions.getAll')({ extension: replacement }), { origins: [site], permissions: ['activeTab', 'storage'] })
  assert.equal(handlers.get('permissions.contains')({ extension: replacement }, { origins: [dropped] }), false)
  assert.deepEqual(JSON.parse(fs.readFileSync(grantsFile('synthetic')))[extension.id], kept)

  const writeSource = options => fs.writeFileSync(join(external, 'manifest.json'), JSON.stringify({ name: 'Reload', version: '1', manifest_version: 3, ...options }))
  const optionalSource = { optional_permissions: ['bookmarks'], optional_host_permissions: [optional] }
  writeSource(optionalSource)
  await other.manager.loadUnpacked(external)
  assert.deepEqual(other.ses.atLoad, granted)
  writeSource({ optional_host_permissions: [site] })
  await other.manager.reload(externalId)
  assert.deepEqual(other.ses.atLoad, { permissions: [], origins: [] }, 'A single optional host cannot retain a wildcard grant')
  assert.equal(JSON.parse(fs.readFileSync(grantsFile('alternate')))[externalId], undefined)
  writeSource(optionalSource)
  await other.manager.reload(externalId)
  assert.deepEqual(other.ses.atLoad, { permissions: [], origins: [] }, 'Restoring a manifest must not resurrect old grants')
  assert.deepEqual(details().grantedOrigins, [site])
  core.noteUserGesture(ses, extension.id)
  const retiring = ask(undefined, { permissions: ['history'] })
  api.dispose()
  assert.equal(await retiring, false)
  assert.equal(watchers.size, 0)
  assert.equal(manager.optionalGrants, undefined)
  peer.dispose()
  const restarted = await profile('synthetic', [])
  const fresh = setupExtensionApis('synthetic', restarted.ses, { ctx: { router: { ...router, handlers: new Map(), handle() {} }, store: { tabs: new Set() } } }, restarted.manager)
  await restarted.ses.extensions.loadExtension(extension.path)
  assert.deepEqual(restarted.ses.atLoad, kept, 'A restart with the original manifest must keep only grants that survived the update')
  fresh.dispose()
  console.log('Debugger profiles, optional permission owners, cancellation and grants across updates and reloads passed')
}

async function capture() {
  const ses = { extensions: new EventEmitter() }
  const extension = { id: 'synthetic', name: 'Synthetic' }
  const page = Object.assign(new EventEmitter(), { session: ses, isDestroyed: () => false })
  const window = { ...owner, state: { profileId: 'one' }, kind: 'main' }
  const handlers = new Map()
  let dispose, choose, canceled = 0
  const api = {
    ses, profileId: 'one', extension: () => extension, has: () => true,
    onDispose: fn => { dispose = fn },
    handle: (name, fn) => handlers.set(name, fn)
  }
  const pickScreenSource = () => ({
    picked: new Promise(resolve => { choose = resolve }),
    cancel: () => {
      canceled++
      choose(null)
    }
  })
  source('extapi/system', { '../windows': { windows: { focused: () => window } }, '../profiles': { pickScreenSource } })
    .setupDesktopCapture(api, { contents: id => id === 1 ? page : { ...page, session: {} } })
  const ask = (id = 1) => handlers.get('desktopCapture.chooseDesktopMedia')({ extension, type: 'frame', sender: page }, 'key', ['window'], id)
  const cancel = id => handlers.get('desktopCapture.cancelChooseDesktopMedia')({ extension: { id } }, 'key')
  assert.equal((await ask(2)).streamId, '')
  window.kind = 'incognito'
  assert.equal((await ask()).streamId, '')
  window.kind = 'main'
  window.state.profileId = 'two'
  assert.equal((await ask()).streamId, '')
  assert.equal(choose, undefined)
  window.state.profileId = 'one'
  const valid = ask()
  cancel('other')
  page.emit('did-start-navigation', { isMainFrame: true, isSameDocument: true })
  assert.equal(canceled, 0)
  choose({ id: 'synthetic' })
  assert.equal((await valid).streamId, 'synthetic')
  for (const stop of [
    () => cancel(extension.id),
    () => page.emit('did-start-navigation', { isMainFrame: true, isSameDocument: false }),
    () => ses.extensions.emit('extension-unloaded', {}, extension),
    () => page.emit('destroyed'),
    () => dispose()
  ]) {
    const pending = ask()
    stop()
    assert.equal((await pending).streamId, '')
    assert.equal(page.listenerCount('destroyed') + page.listenerCount('did-start-navigation'), 0)
  }
  assert.equal(canceled, 5)
  assert.equal(ses.extensions.listenerCount('extension-unloaded'), 0)
}

process.exitCode = 1
let deadline
Promise.race([
  check().then(savedData).then(failedManagedLoads).then(failedUninstall).then(siteChoices).then(shortcuts).then(targets).then(capture).then(importChecks),
  new Promise((_, reject) => { deadline = setTimeout(() => reject(Error('Unsettled extension management checks')), 5000) })
]).finally(() => {
  clearTimeout(deadline)
  fs.rmSync(tmp, { recursive: true, force: true })
}).then(() => {
  console.log('Desktop picker profile, cancellation, navigation and disposal boundaries passed')
  process.exitCode = 0
}, error => console.error(error))
