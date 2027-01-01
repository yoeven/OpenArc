// Run from the repository root. All data, vaults, symlinks and simulated late writes live under a private temporary directory.
const assert = require('node:assert/strict')
const fs = require('node:fs')
const { join } = require('node:path')
const ts = require('typescript')
const root = fs.mkdtempSync(join(require('node:os').tmpdir(), 'oa-delete-profile-'))
const userData = join(root, 'userData')
const sessionData = join(root, 'sessionData')
const app = Object.assign(new (require('node:events').EventEmitter)(), {
  getPath: key => key === 'sessionData' ? sessionData : userData,
  getVersion: () => ''
})
const modules = {
  electron: { app, BrowserWindow: { getAllWindows: () => [] } },
  './requestHub': { requestHub: () => ({ dispose() {} }) },
  './windows': { windows: { all: () => [] } },
  './menu': { rebuildMenu() {} },
  './webNotifications': { clearWebNotifications() {} },
  './secrets': require('./secrets-fixture.cjs')({ isEncryptionAvailable: () => true, encryptString: Buffer.from, decryptString: String }),
  './perf': { timed: (_, f) => f() }
}
function load(name, additional = '') {
  const source = fs.readFileSync('src/main/' + name + '.ts', 'utf8') + '\n' + additional
  const js = ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS } }).outputText
  const exports = {}
  new Function('exports', 'require', 'setTimeout', 'setImmediate', js)(
    exports, id => id.startsWith('node:') ? require(id) : modules[id] || {}, () => 1, () => {}
  )
  return (modules['./' + name] = exports)
}
const write = (file, value) => {
  fs.mkdirSync(require('node:path').dirname(file), { recursive: true })
  fs.writeFileSync(file, JSON.stringify(value))
}
const read = file => JSON.parse(fs.readFileSync(file, 'utf8'))
const profile = id => ({ id, name: id, partition: 'persist:profile-' + id })
const files = id => join(userData, 'Profiles', id)
const partition = id => join(sessionData, 'Partitions', 'profile-' + id)
const state = join(userData, 'state.json')
const vault = join(userData, 'autofill.json')
const keys = join(userData, 'passkeys.json')

async function run() {
  modules['@shared/urls'] = load('../shared/urls')
  modules['@shared/theme'] = load('../shared/theme')
  modules['@shared/sidebar'] = load('../shared/sidebar')
  load('tabHistory')
  load('siteContent')
  load('certificateExceptions')
  modules['../../resources/site-preferences/appearance.json'] = { default: require('../../../../resources/site-preferences/appearance.json') }
  const appearance = load('siteAppearance')
  load('siteData')
  load('embeddedStorage')
  const { store } = load('store')
  const { profileHistory } = load('history')
  load('storageImport')
  const { canDeleteProfile, removeProfileFiles } = load('profileData')
  const { sessions, scopedPermissions, allSitePermissions } = load('profiles', 'export { sessions, scopedPermissions }')
  const { pending } = load('passkeys', 'export { pending }')
  const { listAddresses, listCards, saves } = load('autofill', 'export { saves }')
  const reopened = name => load(name, name === 'autofill' ? 'export { saveAddress as save }' : 'export { saveVault as save }')
  const { handlers } = load('ipc', 'export { handlers }')
  store.load()
  const ctx = { sender: { session: { isPersistent: () => true } }, win: null }
  const remove = id => handlers['profile.delete']({ profileId: id }, ctx)
  const target = 'aabbccddeeff'
  const kept = '112233445566'
  const folder = files(target)
  const site = join(folder, 'site-permissions.json')
  const external = join(root, 'external')
  const download = join(external, 'download.pdf')
  const outside = join(external, 'developer-extension', 'manifest.json')
  write(outside, 'unpacked')
  write(download, 'downloaded')
  write(site, { 'https://target.test': { camera: 'allow' } })
  write(join(files(kept), 'site-permissions.json'), 'kept')
  for (const id of [target, kept]) write(join(files(id), 'Passwords', 'passwords.bin'), 'fixture')
  write(join(folder, 'extension-permissions.json'), 'grants')
  write(join(folder, 'Extensions', 'sample', 'manifest.json'), 'installed')
  write(join(folder, 'extension-storage.json'), 'storage')
  fs.symlinkSync(external, join(folder, 'Extensions', 'linked'), 'dir')
  write(join(partition(target), 'Cookies'), 'retired')
  write(join(partition(kept), 'Cookies'), 'kept')
  fs.symlinkSync(external, join(partition(target), 'nested'), 'dir')
  const history = profileHistory(target)
  history.recordVisit('https://target.test/', 'Synthetic visit', null)
  profileHistory('default').recordVisit('https://keep.test/', 'Keep', null)
  store.update(s => {
    s.profiles.push(profile(target), profile(kept))
    s.spaces[0].profileId = target
    s.archive.push({ id: 'archived', profileId: target }, { id: 'keep', profileId: kept })
    s.downloads.push({ id: 'transfer', state: 'paused', profileId: target, savePath: download }, { id: 'stored', state: 'completed', profileId: kept })
    s.extensions[target] = []
    s.settings.defaultExtensionsInstalled[target] = ['sample']
  })
  store.persistNow()
  const p = store.state.profiles[1]
  const candidates = [store.state.profiles[0], p]
  assert.ok(canDeleteProfile(p, candidates))
  assert.ok(!canDeleteProfile(p, [...candidates, { ...profile(kept), partition: p.partition }]))
  assert.ok(!canDeleteProfile(p, [...candidates, profile(target.toUpperCase())]))
  await remove('default')
  assert.equal(store.state.profiles.length, 3)
  await handlers['profile.delete']({ profileId: target }, { ...ctx, win: { kind: 'incognito' } })
  assert.equal(store.state.profiles.length, 3)
  for (const id of ['default', '../external', '', 'Default', 'a/b']) {
    await assert.rejects(removeProfileFiles(id, [], true))
  }
  const linked = 'aabb11223344'
  fs.symlinkSync(folder, files(linked), 'dir')
  await assert.rejects(removeProfileFiles(linked, [], true))
  assert.ok(!canDeleteProfile(p, [...candidates, profile(linked)]))
  fs.unlinkSync(files(linked))
  fs.symlinkSync(external, partition(linked), 'dir')
  await assert.rejects(removeProfileFiles(linked, [], true))
  fs.unlinkSync(partition(linked))
  const partitionRoot = join(sessionData, 'Partitions')
  fs.renameSync(partitionRoot, partitionRoot + '.original')
  fs.symlinkSync(external, partitionRoot, 'dir')
  assert.equal(await remove(target), 'storage')
  fs.unlinkSync(partitionRoot)
  fs.renameSync(partitionRoot + '.original', partitionRoot)

  const survivor = { profileId: kept, id: 'keep', encrypted: true, number: 'sealed-fixture' }
  const deleted = { profileId: target, id: 'discard', encrypted: true, number: 'discarded-fixture' }
  const entry = { profileId: kept, id: 'saved-key' }
  write(vault, { addresses: [survivor, deleted], cards: [survivor, deleted] })
  assert.equal(listAddresses(target).length, 1)
  assert.equal(listCards(target).length, 1)
  assert.equal(await remove(target), 'downloads')
  store.state.downloads[0].state = 'progressing'
  assert.equal(await remove(target), 'downloads')
  store.state.downloads[0].state = 'completed'
  write(keys, [{ profileId: target }, entry])
  assert.equal(await remove(target), 'passkeys')
  assert.equal(read(vault).addresses.length, 2)
  assert.equal(read(keys).length, 2)
  fs.writeFileSync(keys, '{')
  assert.equal(await remove(target), 'vault')
  write(keys, [entry])
  fs.writeFileSync(vault, '{')
  assert.equal(await remove(target), 'vault')
  assert.ok(fs.existsSync(site))
  write(vault, { addresses: [survivor, deleted], cards: [survivor, deleted] })
  const win = { showingRequest: () => false }
  const offer = profileId => ({ profileId, offer: { requestId: profileId } })
  saves.set(win, [offer(target), offer(kept), offer(target)])
  let cancelled = false
  pending.set('target', { win, profileId: target, resolve: result => { cancelled = !result.ok } })
  pending.set('other', { win, profileId: kept })
  const cleared = []
  // Website data an import set aside, and vault copies kept from a damaged file.
  const setAside = id => join(userData, 'pre-import-20250101-000000-00000000-0000-0000-0000-000000000000', 'Partitions', 'profile-' + id)
  for (const id of [target, kept]) write(join(setAside(id), 'Local Storage', '000001.log'), 'signed in')
  const damagedVaults = [vault + '.invalid-1700000000000', vault + '.invalid-1700000000001']
  for (const copy of damagedVaults) fs.writeFileSync(copy, '{"addresses":[{"profileId":"' + target)
  write(vault + '.invalid-notes', 'kept')
  const storageIndex = id => join(partition(id), 'Local Storage', 'openarc-origins.json')
  write(storageIndex(target), ['https://target.test'])
  write(storageIndex(kept), ['https://kept.test'])
  const session = {
    isPersistent: () => true, storagePath: partition(target),
    extensions: { getAllExtensions: () => [] },
    setCertificateVerifyProc() {}, setDisplayMediaRequestHandler() {}, setDevicePermissionHandler() {},
    setPermissionCheckHandler() {}, setPermissionRequestHandler() {}
  }
  for (const name of ['closeAllConnections', 'clearCache', 'clearAuthCache', 'clearStorageData']) {
    session[name] = async () => { cleared.push(name) }
  }
  sessions.set(target, session)
  appearance.initSiteAppearance(session)
  assert.equal(appearance.queueSiteAppearance(session, [{ origin: 'https://pending.test', preferences: { theme: 'dark' } }]), 1)
  const settingsFile = join(partition(target), 'openarc-site-appearance.json')
  assert.ok(fs.existsSync(settingsFile))
  scopedPermissions.set(session, { entries: read(site), file: site })
  store.update(() => {})
  const writing = store.persistAsync()
  assert.equal(await remove(target), undefined)
  await writing
  assert.equal(cleared.length, 4)
  assert.ok(!damagedVaults.some(copy => fs.existsSync(copy)), 'A damaged vault copy can hold the deleted addresses')
  assert.equal(read(vault + '.invalid-notes'), 'kept')
  fs.unlinkSync(vault + '.invalid-notes')
  assert.ok(!fs.existsSync(setAside(target)), 'Website data set aside by an import belongs to the deleted profile')
  assert.equal(read(join(setAside(kept), 'Local Storage', '000001.log')), 'signed in')
  assert.ok(!fs.existsSync(storageIndex(target)))
  assert.ok(!fs.existsSync(settingsFile))
  assert.deepEqual([...appearance.pendingAppearanceOrigins(session)], [])
  assert.equal(read(join(files(kept), 'Passwords', 'passwords.bin')), 'fixture')
  assert.deepEqual(read(storageIndex(kept)), ['https://kept.test'])
  store.setDownload({ profileId: target, id: 'late', state: 'completed' })
  assert.deepEqual(store.state.downloads.map(d => d.id), ['stored'])
  assert.ok(cancelled && pending.has('other') && !pending.has('target'))
  assert.deepEqual(saves.get(win), [offer(kept)])
  allSitePermissions(session)['https://late.test'] = { camera: 'allow' }
  assert.equal(allSitePermissions()['https://late.test'], undefined)
  history.recordVisit('https://late.test/', 'Late title', null)
  history.updateVisit('https://target.test/', { title: 'Late title' })
  assert.deepEqual(await history.searchHistory('late'), [])
  assert.ok(!fs.existsSync(folder))
  assert.ok(!fs.existsSync(state + '.tmp'))
  assert.equal(read(download), 'downloaded')
  assert.equal(read(outside), 'unpacked')
  assert.equal(read(join(files(kept), 'site-permissions.json')), 'kept')
  assert.deepEqual(read(keys), [entry])
  assert.deepEqual(read(vault), { addresses: [survivor], cards: [survivor] })
  assert.equal(listAddresses(target).length, 0)
  assert.equal(listCards(target).length, 0)
  assert.equal(profileHistory('default').listHistory({}).length, 1)
  assert.ok(!store.serialize().includes(target))
  for (const saved of [read(state), read(state + '.bak')]) {
    assert.deepEqual(saved.pendingProfileDeletions, [target])
    delete saved.pendingProfileDeletions
    assert.ok(!JSON.stringify(saved).includes(target))
    assert.equal(saved.downloads[0].profileId, kept)
    assert.equal(saved.spaces[0].profileId, 'default')
  }
  // Clearing one profile's site data removes only its own copy, and reports one it could not remove.
  const other = { ...session, storagePath: partition(kept), clearData: async () => {} }
  sessions.set(kept, other)
  const clear = what => handlers['profile.clearData']({ profileId: kept, what }, ctx)
  await clear(['cookies', 'cache'])
  assert.ok(fs.existsSync(setAside(kept)))
  fs.chmodSync(setAside(kept), 0o500)
  await assert.rejects(clear(['siteData']))
  fs.chmodSync(setAside(kept), 0o700)
  await clear(['siteData'])
  assert.ok(!fs.existsSync(join(setAside(kept), '..', '..')), 'An empty backup leaves no folder')
  write(join(setAside(kept), 'Local Storage', '000001.log'), 'signed in')
  // Simulate delayed writes, then a launch from the backup. Failed cleanup must remain queued.
  write(join(folder, 'Extensions', 'late'), 'late')
  write(join(setAside(target), 'Local Storage', '000001.log'), 'signed in')
  fs.unlinkSync(state)
  const restored = load('store').store
  restored.load()
  assert.deepEqual(restored.state.profiles.map(p => p.id), ['default', kept])
  await restored.finishProfileDeletions(async () => { throw Error('busy') })
  restored.persistNow()
  assert.ok(fs.existsSync(folder))
  const finish = () => restored.finishProfileDeletions(id => removeProfileFiles(id, restored.state.profiles, true))
  assert.ok(fs.existsSync(partition(target)))
  fs.chmodSync(setAside(target), 0o500)
  await finish()
  assert.ok(!fs.existsSync(partition(target)), 'A locked import copy does not keep the profile itself')
  assert.ok(fs.existsSync(setAside(target)))
  fs.chmodSync(setAside(target), 0o700)
  await finish()
  restored.persistNow()
  assert.ok(!fs.existsSync(setAside(target)), 'The next launch finishes an interrupted deletion')
  assert.ok(fs.existsSync(setAside(kept)))
  assert.ok(!fs.existsSync(folder))
  assert.equal(read(join(partition(kept), 'Cookies')), 'kept')
  assert.equal(read(outside), 'unpacked')
  assert.deepEqual(read(state).profiles.map(p => p.id), ['default', kept])
  assert.ok(!read(state).pendingProfileDeletions)

  // The next save replaces the vault file, so a damaged one must stay available for recovery.
  for (const [name, file, wrongShape] of [['autofill', vault, '[]'], ['passkeys', keys, '{}']]) {
    const copies = () => fs.readdirSync(userData).filter(entry => entry.startsWith(name + '.json.invalid-'))
    for (const damaged of ['{"cut', '', wrongShape]) {
      fs.writeFileSync(file, damaged)
      const module = reopened(name)
      assert.equal((module.listPasskeys ?? module.listAddresses)(kept).length, 0)
      await module.save(name === 'autofill' ? { profileId: kept, name: 'New' } : [])
      assert.deepEqual(copies().map(entry => fs.readFileSync(join(userData, entry), 'utf8')), [damaged], name)
      for (const entry of copies()) fs.unlinkSync(join(userData, entry))
    }
    await reopened(name).save(name === 'autofill' ? { profileId: kept, name: 'New' } : [])
    assert.deepEqual(copies(), [], 'A healthy file is not moved')
  }
  console.log('Profile deletion, stale writes, backup recovery, symlink, session, transfer, vault and passkey checks passed')
}

run().catch(err => { console.error(err); process.exitCode = 1 }).finally(() => {
  app.emit('will-quit')
  fs.rmSync(root, { recursive: true, force: true })
})
