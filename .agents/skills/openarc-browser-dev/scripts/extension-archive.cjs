// Signed, offline store fixtures. No browser profile, Web Store request or private production key.
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { tmpdir } = require('node:os')
const { author, fromStore, id, productionKey, sha, sign, spki, store } = require('./store-package.cjs')
const Pbf = fromStore('pbf').default
const root = process.argv[2] || 'node_modules/electron-chrome-web-store'
const source = fs.readFileSync(path.join(root, 'dist/verified-store.cjs'), 'utf8')
const manifest = { name: 'Fixture', manifest_version: 3, version: '1.2.3.4', permissions: ['storage'] }
const base = 'https://downloads.invalid/store/'
const name = id + '_1_2_3_4.crx'

function verifier(test) {
  assert.ok(source.includes(productionKey))
  const module = {}
  const code = test ? source.replace(productionKey, sha(spki(store))) : source
  Function('require', 'module', code)(fromStore, module)
  return module.exports
}

function signed({ version = manifest.version, extra = {}, reserved, ...options } = {}) {
  const files = { 'manifest.json': JSON.stringify({ ...manifest, version, ...extra }), 'content/nested/file.js': '// fixture' }
  if (reserved) files[reserved] = '{}'
  return sign(files, options)
}

function adapter(file, bindings) {
  const code = fs.readFileSync(path.join(root, file), 'utf8')
  const part = (a, b) => {
    const start = code.indexOf(a)
    const end = code.indexOf(b, start)
    assert.ok(start > 0 && end > start, 'Check the packaged adapter source for ' + a)
    return code.slice(start, end)
  }
  const script = part('function readCrxFileHeader(', '// src/browser/id.ts') +
    part('function convertHexadecimalToIDAlphabet(', 'function generateIdFromHash(') +
    part('function parseCrx(', 'async function uninstallExtension(') +
    part('function compareVersions(', 'var getDefaultExtensionsPath') +
    part('async function extensionSearch(', 'async function discoverExtensions(') +
    part('async function fetchAvailableUpdates(', 'async function installUpdates(')
  const inputs = {
    Pbf, fs, fs3: fs, path2: path, path4: path, d2() {}, d4() {},
    manifestExists: dir => fs.existsSync(path.join(dir, 'manifest.json')),
    getChromeVersion: () => '152', getOmahaPlatform: () => 'mac', getOmahaArch: () => 'arm64', getSessionId: () => 'fixture',
    filterWebStoreExtension: () => true, getExtensionCrxURL: () => base + name, findExtensionInstall: () => null,
    ...bindings
  }
  return Function(...Object.keys(inputs), script +
    '\nreturn { parseCrx, compareVersions, installExtension, extensionSearch, checkForUpdates, updateExtension }')(...Object.values(inputs))
}

async function check(file) {
  const directory = fs.mkdtempSync(path.join(tmpdir(), 'openarc-store-'))
  try {
    const storePackage = verifier(true)
    const buffer = signed()
    const old = { id, version: '1.2.3.3', path: path.join(directory, id, '1.2.3.3_0') }
    const target = path.join(directory, id, '1.2.3.4_0')
    const currentPath = path.join(directory, id)
    const active = new Map()
    let inQueue = false
    let failLoad = false
    let disable = false
    let stages = 0
    const session = { extensions: {
      getExtension: id => active.get(id),
      getAllExtensions: () => [...active.values()],
      removeExtension: id => active.delete(id),
      async loadExtension(dir) {
        assert.equal(inQueue, true)
        if (dir === target && failLoad) throw Error('Activation failed')
        const record = { id, path: dir, version: path.basename(dir).split('_')[0] }
        active.set(id, record)
        return record
      }
    } }
    const rollbacks = []
    const state = {
      extensionsPath: directory,
      onUpdateRollback: (extension, review) => {
        assert.equal(inQueue, true)
        assert.equal(extension.path, old.path)
        rollbacks.push(review)
      },
      isDisabled: () => disable,
      mutate: async fn => {
        assert.equal(inQueue, false)
        inQueue = true
        try { return await fn() } finally { inQueue = false }
      }
    }
    let archive = buffer
    let afterDownload
    let requests = 0
    const updatecheck = {
      status: 'ok', urls: { url: [{ codebase: 'http://unsafe.invalid/' }, { codebase: base }] },
      manifest: { version: manifest.version, packages: { package: [{ name, hash_sha256: sha(buffer) }] } }
    }
    const api = adapter(file, {
      storePackage,
      updatingSessions: new Map([[session, state]]),
      fetch: () => assert.fail('A store request skipped the profile network')
    })
    state.fetch = async (url, options) => {
      requests++
      if (options.method === 'POST') {
        const app = [{ appid: 'unknown', updatecheck }, { appid: id, updatecheck }]
        return new Response(")]}'\n" + JSON.stringify({ response: { app } }))
      }
      assert.equal(url, base + name)
      assert.equal(inQueue, false)
      const folder = fs.readdirSync(directory).find(s => s.startsWith('.openarc-install-'))
      assert.ok(folder)
      const partial = path.join(directory, folder, 'partial')
      fs.mkdirSync(partial)
      fs.writeFileSync(path.join(partial, 'manifest.json'), '{}')
      assert.equal((await api.extensionSearch(directory)).includes(partial), false)
      stages++
      afterDownload?.()
      return new Response(archive)
    }
    for (const version of ['0', '0.0', '-1', '01.2', '1.65536', '1.2.3.4.5', '2/3', 2]) assert.equal(storePackage.validVersion(version), false)
    for (const version of ['1', '0.0.0.1', '65535.0', manifest.version]) assert.ok(storePackage.validVersion(version))
    assert.equal(api.compareVersions('1', '1.0.0.0'), 0)
    assert.equal(api.compareVersions('1', '1.0.0.1'), -1)
    for (const part of ['../a.crx', 'http://other.invalid/file.crx', '/file.crx', '', '.zip']) assert.throws(() => storePackage.updateUrl(base, part))
    assert.equal(api.parseCrx(buffer).extensionId, id)
    const production = adapter(file, { storePackage: verifier(false) })
    assert.throws(() => production.parseCrx(buffer), /Web Store proof/)
    for (const proofs of [[], [author], [store]]) assert.throws(() => api.parseCrx(signed({ proofs })), /proof/)
    assert.throws(() => api.parseCrx(signed({ declared: Buffer.alloc(16) })), /proof/)
    const altered = Buffer.from(buffer)
    altered[altered.length - 1] ^= 1
    assert.throws(() => api.parseCrx(altered), /signature/)
    for (const [position, value] of [[0, 0], [4, 2], [4, 4], [8, 0], [8, 0xffffffff]]) {
      const bad = Buffer.from(buffer)
      bad.writeUInt32LE(value, position)
      assert.throws(() => api.parseCrx(bad))
    }
    const install = opts => api.installExtension(id, { ...state, session, extensionsPath: directory, ...opts })
    await assert.rejects(api.installExtension('b'.repeat(32), { session, fetch: state.fetch, extensionsPath: directory }), /Incorrect extension ID/)
    await assert.rejects(install({ approved: { ...manifest, permissions: [] } }), /new permissions/)
    archive = signed({ version: '../1' })
    await assert.rejects(install(), /version/)
    archive = signed({ reserved: 'OpenArc-published-manifest.json' })
    await assert.rejects(install(), /Reserved/)
    archive = buffer
    afterDownload = () => { disable = true }
    await assert.rejects(install(), /cancelled/)
    disable = false
    afterDownload = undefined
    assert.deepEqual(fs.readdirSync(directory), [])
    const result = await install({ approved: manifest })
    assert.equal(result.path, target)
    assert.equal(fs.readFileSync(path.join(target, 'content/nested/file.js'), 'utf8'), '// fixture')
    assert.equal(JSON.parse(fs.readFileSync(path.join(target, 'manifest.json'))).key, spki(author).toString('base64'))
    fs.renameSync(target, old.path)
    active.set(id, old)
    fs.writeFileSync(path.join(old.path, 'openarc-published-manifest.json'), JSON.stringify({ ...manifest, version: old.version }))
    fs.writeFileSync(path.join(old.path, 'manifest.json'), JSON.stringify({ ...manifest, host_permissions: ['<all_urls>'] }))
    const updates = await api.checkForUpdates(session)
    assert.deepEqual(updates, [{ extension: old, id, version: manifest.version, url: base + name, hash: sha(buffer) }])
    const update = overrides => api.updateExtension(session, { ...updates[0], ...overrides })
    await assert.rejects(update({ hash: '0'.repeat(64) }), /digest/)
    await assert.rejects(update({ version: '1.2.3.5' }), /version/)
    for (const extra of [{ permissions: ['cookies'] }, { host_permissions: ['<all_urls>'] }, { content_scripts: [{ matches: ['https://*.invalid/*'] }] }]) {
      archive = signed({ extra })
      await assert.rejects(update({ hash: sha(archive) }), /new permissions/)
      assert.equal(active.get(id).path, old.path)
    }
    // An open page holds back an automatic update, before the download or while it is staged.
    let busy = true
    state.isBusy = key => {
      assert.equal(key, id)
      return busy
    }
    archive = buffer
    const waits = async expected => {
      requests = 0
      await update()
      assert.equal(requests, expected)
      assert.equal(active.get(id).path, old.path, 'An update closed the pages of its extension')
      assert.deepEqual(fs.readdirSync(currentPath), ['1.2.3.3_0'])
      assert.deepEqual(fs.readdirSync(directory), [id])
    }
    await waits(1)
    await waits(0)
    state.waiting.clear()
    let asked = 0
    state.isBusy = () => ++asked === 3
    await waits(1)
    assert.equal(asked, 3, 'A page opened during the move was missed')
    state.waiting.clear()
    state.isBusy = () => busy
    // An update that needs more access is still offered, and approving it applies it.
    let pending
    state.reviewUpdate = review => { pending = review }
    const optional = ['https://optional.invalid/*']
    assert.throws(() => storePackage.checkAccess({}, { optional_host_permissions: optional }), /new permissions/)
    assert.throws(() => storePackage.checkAccess({ manifest_version: 2 }, { manifest_version: 2, optional_permissions: optional }), /new permissions/)
    storePackage.checkAccess({}, { optional_permissions: ['alarms'] })
    storePackage.checkAccess({ host_permissions: optional }, { optional_host_permissions: optional })
    assert.throws(() => storePackage.checkAccess({ optional_host_permissions: optional }, { host_permissions: optional }), /new permissions/)
    archive = signed({ extra: { optional_host_permissions: optional } })
    await update({ hash: sha(archive) })
    assert.deepEqual(pending.changes.optionalOrigins, optional)
    assert.equal(active.get(id).path, old.path)
    archive = signed({ extra: { permissions: ['cookies'], host_permissions: ['https://example.invalid/*'] } })
    await update({ hash: sha(archive) })
    assert.equal(pending.id, id)
    assert.equal(pending.path, old.path)
    assert.equal(pending.version, manifest.version)
    assert.deepEqual(pending.changes, { permissions: ['cookies'], origins: ['https://example.invalid/*'], optionalOrigins: [], connections: [] })
    assert.equal(active.get(id).path, old.path)
    assert.deepEqual(fs.readdirSync(currentPath), ['1.2.3.3_0'])
    await assert.rejects(pending.apply(() => false), /cancelled/)
    const accepted = archive
    archive = buffer
    await assert.rejects(pending.apply(() => true), /digest/)
    archive = accepted
    let fresh = true
    afterDownload = () => { fresh = false }
    await assert.rejects(pending.apply(() => fresh), /cancelled/)
    afterDownload = undefined
    assert.equal(active.get(id).path, old.path)
    archive = buffer
    failLoad = true
    busy = false
    await assert.rejects(update(), /Activation failed/)
    busy = true
    assert.equal(active.get(id).path, old.path)
    assert.deepEqual(fs.readdirSync(currentPath), ['1.2.3.3_0'])
    assert.deepEqual(rollbacks, [undefined])
    archive = accepted
    await assert.rejects(pending.apply(() => true), /Activation failed/)
    assert.deepEqual(rollbacks, [undefined, pending])
    assert.equal(active.get(id).path, old.path)
    failLoad = false
    assert.equal(busy, true)
    await pending.apply(() => true)
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(target, 'manifest.json'))).permissions, ['cookies'])
    assert.equal(active.get(id).path, target)
    assert.deepEqual(fs.readdirSync(directory), [id])
    assert.deepEqual(fs.readdirSync(currentPath), ['1.2.3.4_0'])
    console.log(file, stages, 'staged packages, proofs, access, updater and rollback passed')
  } finally {
    fs.rmSync(directory, { recursive: true, force: true })
  }
}

Promise.all(['dist/cjs/browser/index.js', 'dist/esm/browser/index.mjs'].map(check)).catch(error => {
  console.error(error)
  process.exitCode = 1
})
