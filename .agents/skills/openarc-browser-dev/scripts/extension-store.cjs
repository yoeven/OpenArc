// Isolate the packaged store adapter from the network, the user's profile and Electron dialogs.
const assert = require('node:assert/strict')
const { EventEmitter } = require('node:events')
const { readFileSync } = require('node:fs')
const { join } = require('node:path')
const root = process.argv[2] || 'node_modules/electron-chrome-web-store'

function section(source, from, to) {
  const start = source.indexOf(from)
  const end = source.indexOf(to, start)
  assert(start > 0 && end > start, 'Check the current store adapter source')
  return source.slice(start, end)
}

const origin = 'https://chromewebstore.google.com'
const enabled = 'a'.repeat(32)
const disabled = 'b'.repeat(32)
const candidate = 'c'.repeat(32)
const manifest = { name: 'Fixture', version: '1', manifest_version: 3 }

async function check(file) {
  const source = readFileSync(join(root, file), 'utf8')
  const handlers = new Map()
  const loaded = new Map()
  const events = []
  const iconRequests = []
  const electron = {
    ipcMain: { handle: (channel, fn) => handlers.set(channel, fn) },
    nativeImage: { createEmpty: () => ({}) },
    BrowserWindow: { fromWebContents: () => null }
  }
  const enumFor = (names) => Object.fromEntries(names.split(' ').map(name => [name, name]))
  const bindings = {
    ...electron,
    import_electron3: electron,
    Result: enumFor('SUCCESS USER_CANCELLED INSTALL_IN_PROGRESS INVALID_ID UNKNOWN_ERROR'),
    ExtensionInstallStatus: enumFor('INSTALLABLE DISABLED ENABLED'),
    d: () => {},
    d3: () => {},
    discoverExtensions: async () => [enabled, disabled].map(id => ({ id, path: id, manifest, type: 'store' })),
    filterOutdatedExtensions: list => list,
    fetch: async url => {
      iconRequests.push(url)
      throw Error('Offline icon host')
    },
    installExtension: (id, state) => state.session.extensions.loadExtension(id)
  }
  const script = section(source, 'async function loadAllExtensions', 'async function findExtensionInstall') + section(source, 'var WEBSTORE_URL', '// src/browser/updater.ts')
  const { loadAllExtensions, registerWebStoreApi } = Function(...Object.keys(bindings), script + '\nreturn { loadAllExtensions, registerWebStoreApi }')(...Object.values(bindings))
  const session = {
    extensions: {
      getExtension: id => loaded.get(id),
      getAllExtensions: () => [...loaded.values()],
      loadExtension(id) {
        const ext = { id, manifest }
        loaded.set(id, ext)
        return ext
      }
    }
  }
  await loadAllExtensions(session, 'unused', { shouldLoad: (path, id) => id !== disabled })
  assert.deepEqual([...loaded.keys()], [enabled], 'Disabled extension ran on startup')
  const frame = { origin, isDestroyed: () => false, send: (...args) => events.push(args) }
  const sender = { session, mainFrame: frame, isDestroyed: () => false }
  const run = (method, ...args) => handlers.get(method)({ senderFrame: frame, sender }, ...args)
  const info = { id: disabled, enabled: false }
  let allowed = false
  let confirmations = 0
  const state = {
    session,
    installing: new Set(),
    isDisabled: id => id === disabled,
    getDisabled: () => [info],
    beforeInstall: async () => {
      confirmations++
      return { action: allowed ? 'allow' : 'deny' }
    },
    onUninstall: async (id, owner) => allowed && owner === frame && id === enabled,
    onSetEnabled: async (id, on, owner) => owner === frame && id === disabled && on
  }
  registerWebStoreApi(state)
  assert.deepEqual((await run('chrome.management.getAll')).at(-1), info)
  assert.equal(await run('chromeWebstore.getExtensionStatus', disabled, '{}'), 'DISABLED')
  assert.equal(await run('chrome.management.setEnabled', disabled, true), true)
  assert.equal(await run('chrome.management.setEnabled', disabled, 'false'), false)
  assert.equal(await run('chrome.management.uninstall', enabled), 'USER_CANCELLED')
  assert.deepEqual(events, [])
  frame.origin = origin + '.invalid'
  assert.equal(await run('chrome.management.getAll'), undefined)
  frame.origin = origin
  sender.mainFrame = {}
  assert.equal(await run('chrome.management.getAll'), undefined)
  sender.mainFrame = frame
  const install = id => run('chromeWebstore.beginInstall', { id, manifest: JSON.stringify(manifest), iconUrl: 'https://fixture.invalid/icon' })
  assert.equal((await install('invalid')).result, 'INVALID_ID')
  const results = await Promise.all([install(candidate), install(candidate)])
  assert.deepEqual(results.map(r => r.result), ['USER_CANCELLED', 'INSTALL_IN_PROGRESS'])
  assert.equal(confirmations, 1)
  for (const iconUrl of [undefined, 'broken', 'http://image.invalid/icon']) {
    const result = await run('chromeWebstore.beginInstall', { id: candidate, manifest: JSON.stringify(manifest), iconUrl })
    assert.equal(result.result, 'USER_CANCELLED')
  }
  assert.equal(confirmations, 4)
  assert.deepEqual(iconRequests, [], 'Installing an extension must not depend on an icon fetch')
  assert.equal(loaded.has(candidate), false)
  allowed = true
  const stale = install(candidate)
  sender.mainFrame = {}
  assert.equal((await stale).result, 'USER_CANCELLED')
  assert.equal(loaded.has(candidate), false)
  sender.mainFrame = frame
  assert.equal((await install(candidate)).result, 'SUCCESS')
  assert.equal(loaded.has(candidate), true)
  assert.equal(state.installing.size, 0)
  assert.equal(await run('chrome.management.uninstall', enabled), 'SUCCESS')
  assert.deepEqual(events.map(([event, payload]) => [event, payload.id || payload]), [['chrome.management.onInstalled', candidate], ['chrome.management.onUninstalled', enabled]])
  const old = { id: enabled, version: '1', path: join('/managed', enabled, '1_0') }
  const unpacked = { id: disabled, version: '1', path: join('/source', disabled, '1_0') }
  const removed = []
  const updater = {
    path4: require('node:path'),
    fs3: { promises: { rm: async path => removed.push(path) } },
    filterWebStoreExtension: () => true,
    fetchAvailableUpdates: async list => list,
    updatingSessions: new Map([[session, { extensionsPath: '/managed' }]]),
    downloadExtensionFromURL: async (_url, _root, id, options) => {
      assert.equal(id, enabled)
      assert.ok(options.current())
      loaded.delete(enabled)
      assert.equal(options.current(), false, 'An update can still commit after uninstall')
      throw new Error('Extension installation was cancelled')
    },
    d4: () => {}
  }
  const methods = section(source, 'async function updateExtension(session, update)', 'async function installUpdates')
  const { checkForUpdates, updateExtension } = Function(...Object.keys(updater), methods + '\nreturn { checkForUpdates, updateExtension }')(...Object.values(updater))
  loaded.clear()
  loaded.set(enabled, old)
  loaded.set(disabled, unpacked)
  assert.deepEqual(await checkForUpdates(session), [old])
  await assert.rejects(updateExtension(session, { extension: old, id: enabled, version: '2' }), /cancelled/)
  assert.deepEqual(removed, [], 'Aborted update removed the old extension')
  assert.equal(loaded.has(enabled), false)
  console.log(file, 'disabled startup, scoped management, cancellation, duplicate installation, stale frames and update isolation passed')
}

async function checkPreload() {
  const vm = require('node:vm')
  const source = readFileSync(join(root, 'dist/chrome-web-store.preload.js'), 'utf8')
  const button = (...parts) => {
    const node = { get textContent() { return this.texts.map(t => t.data).join('') } }
    node.texts = parts.flatMap(part => typeof part === 'string' ? [{ data: part, parentElement: { closest: () => node } }] : part.texts)
    return node
  }
  const add = button('Add to ', 'Chrome')
  const remove = button(' Remove from Chrome ')
  const product = button('Chrome Remote Desktop')
  const other = button('Add to Chrome Beta')
  const nested = button('Add to ', button('Chrome'))
  const document = {
    querySelectorAll(selector) {
      assert.equal(selector, 'button, [role="button"]')
      return [add, remove, product, other, nested]
    },
    createTreeWalker(node) {
      const texts = node.texts.values()
      return { nextNode: () => texts.next().value }
    }
  }
  const inject = (chrome, site = origin, top = true) => {
    const page = vm.createContext({ chrome, navigator: {} })
    const window = {}
    window.top = top ? window : {}
    const ipcRenderer = Object.assign(new EventEmitter(), {
      async invoke(channel, id, option) {
        if (channel === 'chromeWebstore.getFullChromeVersion') return { app_name: 'OpenArc', version_number: '152' }
        if (channel === 'chromeWebstore.beginInstall') return id
        if (channel === 'chrome.management.uninstall') return option?.result ?? 'user_cancelled'
        if (channel === 'chrome.management.setEnabled') return id === disabled
        if (channel === 'chrome.management.getAll') return [enabled]
        assert.fail(channel)
      }
    })
    const electron = {
      ipcRenderer,
      contextBridge: { executeInMainWorld: ({ func, args }) => vm.runInContext('(' + func + ')', page)(...args.map(Object.freeze)) },
      webFrame: { executeJavaScript: async script => vm.runInContext(script, page) }
    }
    vm.runInNewContext(source, {
      window, document, location: { origin: site }, navigator: { userAgent: 'Chrome/152' }, NodeFilter: { SHOW_TEXT: 4 },
      require: name => {
        assert.equal(name, 'electron')
        return electron
      },
      process: new EventEmitter(), requestAnimationFrame: fn => fn(), setTimeout: () => {}
    })
    assert.equal(page.ipcRenderer, undefined)
    return ipcRenderer
  }
  for (const [site, top] of [[origin + '.invalid', true], [origin, false]]) {
    const chrome = {}
    assert.deepEqual(inject(chrome, site, top).eventNames(), [])
    assert.deepEqual(chrome, {})
  }
  const chrome = {}
  const ipcRenderer = inject(chrome)
  const { management } = chrome
  const called = []
  const callback = (...args) => called.push(args)
  management.onInstalled.addListener(callback)
  management.onInstalled.addListener(callback)
  ipcRenderer.emit('chrome.management.onInstalled', {}, enabled)
  management.onInstalled.removeListener(callback)
  ipcRenderer.emit('chrome.management.onInstalled', {}, disabled)
  assert.deepEqual(called, [[enabled]])
  assert.deepEqual(await management.getAll(), [enabled])
  assert.deepEqual(add.texts.map(t => t.data), ['Add to ', 'OpenArc'])
  assert.equal(remove.textContent, ' Remove from OpenArc ')
  assert.equal(product.textContent, 'Chrome Remote Desktop')
  assert.equal(other.textContent, 'Add to Chrome Beta')
  assert.equal(nested.textContent, 'Add to Chrome')
  const getter = () => undefined
  const native = {
    runtime: Object.defineProperty({ id: 'native' }, 'lastError', { get: getter }),
    extension: Object.defineProperty({}, 'lastError', { configurable: true, get: getter })
  }
  inject(native)
  for (const { runtime, extension, webstorePrivate, management } of [chrome, native]) {
    const error = () => {
      assert.equal(runtime.lastError, extension.lastError)
      return runtime.lastError?.message
    }
    const seen = []
    const record = (...args) => seen.push([args, error()])
    const failure = { result: 'install_error', message: 'Fixture install failure' }
    assert.equal(await webstorePrivate.beginInstallWithManifest3(failure, record), failure.result)
    assert.equal(error(), undefined)
    assert.equal(await webstorePrivate.beginInstallWithManifest3(failure), failure.result)
    assert.equal(error(), undefined)
    assert.equal(await management.uninstall(enabled, record), 'user_cancelled')
    assert.equal(await management.uninstall(enabled, { result: 'unknown_error' }, record), 'unknown_error')
    assert.equal(await management.uninstall(enabled, { result: 'success' }, record), 'success')
    assert.equal(await management.setEnabled(enabled, false, record), false)
    assert.equal(await management.setEnabled(disabled, true, record), true)
    assert.equal(await webstorePrivate.beginInstallWithManifest3({ result: 'success' }, record), 'success')
    assert.deepEqual(seen, [
      [['install_error'], failure.message], [[], 'Extension uninstall canceled.'], [[], 'Extension uninstall failed.'],
      [[], undefined], [[false], 'Could not change extension state.'], [[true], undefined], [['success'], undefined]
    ])
    await assert.rejects(management.uninstall(enabled, () => { throw Error('callback failed') }), /callback failed/)
    assert.equal(error(), undefined)
  }
  assert.equal(native.runtime.id, 'native')
  assert.equal(Object.getOwnPropertyDescriptor(native.extension, 'lastError').get, getter)
  console.log('Web Store preload isolation, events, callback errors and button branding passed')
}

Promise.all([check('dist/cjs/browser/index.js'), check('dist/esm/browser/index.mjs'), checkPreload()]).catch(err => {
  console.error(err)
  process.exitCode = 1
})
