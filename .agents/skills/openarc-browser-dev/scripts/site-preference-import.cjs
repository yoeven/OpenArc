// Offline only. Use the real parser, queue and import flow with disposable files and simulated Electron dialogs.
const assert = require('node:assert/strict')
const fs = require('node:fs')
const { tmpdir } = require('node:os')
const path = require('node:path')
const { test } = require('node:test')
const ts = require('typescript')

const project = path.resolve(__dirname, '../../../..')
const resources = path.join(project, 'resources')
const origin = 'https://display.test:8443'
const other = 'https://other.test'
const row = (preferences = { theme: 'dark' }, site = origin) => ({ format: 'openarc-site-appearance', version: 1, origin: site, preferences })
const version2 = (fields, site = other) => ({ ...row({}, site), version: 2, ...fields })
const durable = version2({ preferences: { theme: 'dark' }, idbKeyval: { theme: 'light' }, localForage: { theme: 'system' }, themeCookie: 'dark' })
const mixed = { ...durable, sessionPreferences: { theme: 'sepia' } }

function compile(name) {
  const source = fs.readFileSync(path.join(project, 'src/main', name + '.ts'), 'utf8')
  const js = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true } }).outputText
  const run = new Function('exports', 'require', 'process', js)
  return (deps, process = {}) => {
    const exports = {}
    run(exports, id => {
      assert.ok(Object.hasOwn(deps, id), 'Unexpected dependency ' + id)
      return deps[id]
    }, process)
    return exports
  }
}

const siteModule = compile('siteAppearance')
const importModule = compile('importAppearance')
function loadSites(files = fs) {
  return siteModule({
    'node:fs': files, 'node:path': path, 'node:crypto': require('node:crypto'),
    '../../resources/site-preferences/appearance.json': require('../../../../resources/site-preferences/appearance.json')
  })
}

function fixture(t) {
  const root = fs.mkdtempSync(path.join(tmpdir(), 'oa-site-import-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const sites = loadSites()
  const session = { isPersistent: () => true, storagePath: path.join(root, 'profile') }
  fs.mkdirSync(session.storagePath)
  sites.initSiteAppearance(session)
  const queue = path.join(session.storagePath, 'openarc-site-appearance.json')
  const write = (name, data = row()) => {
    const file = path.join(root, name)
    fs.writeFileSync(file, typeof data === 'string' || Buffer.isBuffer(data) ? data : JSON.stringify(data))
    return file
  }
  return { root, sites, session, queue, write }
}

function page(session, site = origin) {
  const mainFrame = { origin: site, url: site + '/article?story=1#text', detached: false }
  return { session, mainFrame }
}

test('accept supported settings verbatim and reject malformed origins, envelopes and unsupported entries', () => {
  const { parseAppearance } = loadSites()
  const preferences = { theme: '"dark"', language: 'zh-Hant-TW', isDark: 'false', layout: 'grid', density: 'compact', fontSize: '16px' }
  assert.deepEqual(parseAppearance(row(preferences)), { origin, preferences })
  const invalid = [
    null, 'text', [], {}, { ...row(), version: 3 }, { ...row(), format: 'other' }, { ...row(), extra: true },
    ...[null, 'null', 'about:blank', 'http://display.test', 'https://', 'https://DISPLAY.test', 'https://display.test:443', 'https://user@display.test',
      origin + '/', origin + '?query', origin + '#fragment', 'https://' + 'a'.repeat(300) + '.test'].map(site => row(preferences, site)),
    ...[null, [], {}, 'dark', { theme: true }, { theme: ['dark'] }, { theme: 'dark', unsupported: 'light' }, { theme: 'darkish' }, { theme: '"dark' },
      { layout: 'large' }, { fontSize: '73px' }, { language: 'english' }, { mode: 'a'.repeat(33) }].map(values => row(values))
  ]
  for (const item of invalid) assert.throws(() => parseAppearance(item), /Invalid site settings/, JSON.stringify(item))
})

test('v2 applies the same display rules to every supported store and restricts theme cookies to default HTTPS', () => {
  const { parseAppearance, maxAppearanceBytes } = loadSites()
  assert.equal(maxAppearanceBytes, 16 * 1024)
  const invalid = [
    version2({}), version2({ sessionPreferences: {}, idbKeyval: {}, localForage: {} }),
    { ...mixed, version: 1 }, { ...mixed, origin }, { ...mixed, origin: 'http://other.test' },
    { ...mixed, cookies: { theme: 'light' } }, { ...mixed, databases: {} }, { ...mixed, anotherStore: { theme: 'dark' } }
  ]
  const missing = { ...mixed }
  delete missing.preferences
  invalid.push(missing)
  for (const field of ['preferences', 'sessionPreferences', 'idbKeyval', 'localForage']) {
    const values = { theme: '"light"', locale: 'zh-Hant-TW', layout: 'grid' }
    assert.deepEqual(parseAppearance(version2({ [field]: values }, origin))[field], values)
    if (field !== 'preferences') invalid.push({ ...row(), [field]: values })
    for (const value of [null, [], 'dark', { theme: true }, { theme: 'dim', extra: 'dark' }, { layout: 'night' }, { theme: 'a'.repeat(33) }]) {
      invalid.push({ ...mixed, [field]: value })
    }
  }
  for (const themeCookie of ['light', 'dark', 'system']) assert.equal(parseAppearance(version2({ themeCookie })).themeCookie, themeCookie)
  for (const themeCookie of [null, true, 'LIGHT', 'sepia', '"dark"', { theme: 'dark' }, ['light']]) invalid.push({ ...mixed, themeCookie })
  for (const item of invalid) assert.throws(() => parseAppearance(item), /Invalid site settings/, JSON.stringify(item))
})

test('only one eligible main frame can claim session settings and session-only imports leave no file', t => {
  const { sites, session, queue } = fixture(t)
  const value = version2({ sessionPreferences: { layout: 'list' } }, origin)
  const add = () => sites.queueSiteAppearance(session, [sites.parseAppearance(value)])
  const owner = page(session)
  const second = page(session)
  assert.equal(add(), 1)
  assert.equal(add(), 0)
  assert.deepEqual([...sites.pendingAppearanceOrigins(session)], [origin])
  assert.deepEqual(fs.readdirSync(session.storagePath), [])
  assert.equal(sites.pendingAppearance(owner, second.mainFrame), undefined)
  for (const wc of [page(session, 'https://display.test'), page(session, 'https://sub.display.test:8443'), page({ ...session })]) {
    assert.equal(sites.pendingAppearance(wc, wc.mainFrame), undefined)
  }
  const claim = sites.pendingAppearance(owner, owner.mainFrame)
  assert.deepEqual(claim.sessionPreferences, value.sessionPreferences)
  assert.equal(sites.pendingAppearance(second, second.mainFrame)?.sessionPreferences, undefined)
  assert.equal(sites.finishAppearance(owner, owner.mainFrame, claim.id), origin)
  assert.deepEqual([...sites.pendingAppearanceOrigins(session)], [])
  assert.equal(add(), 1)
  assert.equal(fs.existsSync(queue), false)
  sites.releaseSiteAppearance(session)
  sites.initSiteAppearance(session)
  assert.deepEqual([...sites.pendingAppearanceOrigins(session)], [])
  assert.equal(sites.pendingAppearance(second, second.mainFrame), undefined)
})

test('restore database-only and theme-only imports without ever taking session preferences from disk', t => {
  const { sites, session, queue } = fixture(t)
  const rows = [
    version2({ idbKeyval: { layout: 'list' } }, origin),
    version2({ localForage: { locale: 'de' } }, 'https://library.test'),
    version2({ themeCookie: 'system' })
  ]
  assert.equal(sites.queueSiteAppearance(session, rows.map(sites.parseAppearance)), 3)
  assert.deepEqual(JSON.parse(fs.readFileSync(queue, 'utf8')), rows)
  sites.releaseSiteAppearance(session)
  sites.initSiteAppearance(session)
  for (const item of rows) {
    const wc = page(session, item.origin)
    const claim = sites.pendingAppearance(wc, wc.mainFrame)
    for (const field of ['preferences', 'idbKeyval', 'localForage', 'themeCookie']) assert.deepEqual(claim[field], item[field])
    assert.equal(sites.finishAppearance(wc, wc.mainFrame, claim.id), item.origin)
  }
  assert.equal(fs.existsSync(queue), false)
  sites.releaseSiteAppearance(session)
  fs.writeFileSync(queue, JSON.stringify([mixed, version2({ sessionPreferences: { layout: 'grid' } }, origin)]))
  sites.initSiteAppearance(session)
  for (const wc of [page(session), page(session, other)]) assert.equal(sites.pendingAppearance(wc, wc.mainFrame)?.sessionPreferences, undefined)
})

test('persist only unfinished stores and invalidate pending work after a merge, completion or clearing', t => {
  const { sites, session, queue } = fixture(t)
  const wc = page(session, other)
  const frame = wc.mainFrame
  const add = item => sites.queueSiteAppearance(session, [sites.parseAppearance(item)])
  const pending = () => sites.pendingAppearance(wc, frame)
  const current = id => sites.appearanceCurrent(wc, frame, id)
  const saved = () => JSON.parse(fs.readFileSync(queue, 'utf8'))
  assert.equal(add(mixed), 5)
  const first = pending()
  assert.equal(current(first.id), true)
  assert.equal(sites.appearanceCurrent(wc, { ...frame }, first.id), false)
  assert.equal(sites.finishAppearance(wc, frame, first.id, ['preferences', 'sessionPreferences']), other)
  const remaining = { ...durable, preferences: {} }
  assert.deepEqual(saved(), [remaining])
  sites.releaseSiteAppearance(session)
  sites.initSiteAppearance(session)
  const restored = pending()
  assert.equal(current(first.id), false)
  assert.equal(current(restored.id), true)
  assert.deepEqual(restored.preferences, {})
  assert.equal(restored.sessionPreferences, undefined)
  for (const field of ['idbKeyval', 'localForage', 'themeCookie']) assert.deepEqual(restored[field], remaining[field])
  assert.equal(add(version2({ idbKeyval: { theme: 'dark', layout: 'grid' } })), 1)
  assert.equal(current(restored.id), false)
  assert.equal(sites.finishAppearance(wc, frame, restored.id, ['idbKeyval', 'themeCookie']), undefined)
  assert.deepEqual(saved(), [{ ...remaining, idbKeyval: { theme: 'light', layout: 'grid' } }])
  const merged = pending()
  assert.equal(current(merged.id), true)
  assert.equal(sites.finishAppearance(wc, frame, merged.id, ['idbKeyval', 'localForage', 'themeCookie']), other)
  assert.equal(current(merged.id), false)
  assert.equal(fs.existsSync(queue), false)
  assert.equal(add(mixed), 5)
  const removed = pending()
  assert.equal(current(removed.id), true)
  sites.forgetSiteAppearance(session)
  assert.equal(current(removed.id), false)
  assert.equal(fs.existsSync(queue), false)
})

test('merge v1 and v2 by store, origin and profile and clear one origin without affecting the others', t => {
  const { sites, session, root, queue } = fixture(t)
  const sibling = { ...session, storagePath: root }
  sites.initSiteAppearance(sibling)
  const add = (target, ...items) => sites.queueSiteAppearance(target, items.map(sites.parseAppearance))
  const siblingData = version2({ preferences: { theme: 'light' }, sessionPreferences: { theme: 'night' }, themeCookie: 'light' })
  const localAndSession = version2({ preferences: { theme: 'dark' }, sessionPreferences: { theme: 'night' } }, origin)
  assert.equal(add(session, row(mixed.preferences, other), mixed, mixed), 5)
  assert.equal(add(session, siblingData), 0)
  assert.equal(add(session, localAndSession), 2)
  assert.equal(add(sibling, siblingData), 3)
  assert.deepEqual(JSON.parse(fs.readFileSync(queue, 'utf8')), [durable, row(localAndSession.preferences)])
  const added = version2({
    preferences: { theme: 'auto', layout: 'grid' }, sessionPreferences: { theme: 'auto', layout: 'list' },
    idbKeyval: { theme: 'auto', layout: 'cards' }, localForage: { theme: 'auto', layout: 'tiles' }, themeCookie: 'system'
  })
  assert.equal(add(session, added), 4)
  assert.equal(add(session, added), 0)
  const owner = page(session, other)
  const claim = sites.pendingAppearance(owner, owner.mainFrame)
  for (const field of ['preferences', 'sessionPreferences', 'idbKeyval', 'localForage']) {
    assert.deepEqual(claim[field], { ...added[field], ...mixed[field] })
  }
  assert.equal(claim.themeCookie, mixed.themeCookie)
  const second = page(session, other)
  assert.equal(sites.pendingAppearance(second, second.mainFrame)?.sessionPreferences, undefined)
  sites.forgetSiteAppearance(session, site => site === other)
  assert.equal(sites.finishAppearance(owner, owner.mainFrame, claim.id), undefined)
  assert.deepEqual(JSON.parse(fs.readFileSync(queue, 'utf8')), [row(localAndSession.preferences)])
  const remaining = page(session)
  assert.deepEqual(sites.pendingAppearance(remaining, remaining.mainFrame).sessionPreferences, localAndSession.sessionPreferences)
  sites.forgetSiteAppearance(session)
  assert.equal(fs.existsSync(queue), false)
  assert.equal(sites.pendingAppearance(remaining, remaining.mainFrame), undefined)
  const separate = page(sibling, other)
  const result = sites.pendingAppearance(separate, separate.mainFrame)
  assert.deepEqual(result.preferences, siblingData.preferences)
  assert.deepEqual(result.sessionPreferences, siblingData.sessionPreferences)
  assert.equal(result.themeCookie, siblingData.themeCookie)
})

test('deliver and acknowledge only on the exact profile and HTTPS top frame, including host and port', t => {
  const { sites, session, root } = fixture(t)
  const sibling = { ...session, storagePath: root }
  const regular = page(session)
  const frame = regular.mainFrame
  sites.initSiteAppearance(sibling)
  sites.queueSiteAppearance(session, [sites.parseAppearance(row())])
  const pending = sites.pendingAppearance(regular, frame)
  assert.deepEqual(pending.preferences, { theme: 'dark' })
  assert.equal(pending.origin, origin)
  assert.ok(pending.id)
  function denied(wc, from = wc.mainFrame) {
    assert.equal(sites.pendingAppearance(wc, from), undefined)
    assert.equal(sites.finishAppearance(wc, from, pending.id), undefined)
  }
  denied(page(sibling))
  denied(regular, null)
  denied(regular, { ...frame })
  denied({ ...regular, mainFrame: { ...frame, detached: true } })
  for (const site of ['https://display.test', 'https://display.test:8444', 'https://sub.display.test:8443', other, 'http://display.test:8443']) {
    denied(page(session, site))
    denied({ ...regular, mainFrame: { ...frame, url: site + '/article' } })
    denied({ ...regular, mainFrame: { ...frame, origin: site } })
  }
  for (const url of ['about:blank', 'blob:' + origin + '/example']) denied({ ...regular, mainFrame: { ...frame, url } })
  sites.queueSiteAppearance(sibling, [sites.parseAppearance(row({ theme: 'light' }))])
  const second = page(sibling)
  assert.equal(sites.finishAppearance(second, second.mainFrame, pending.id), undefined)
  assert.equal(sites.finishAppearance(regular, frame, pending.id), origin)
  assert.equal(sites.pendingAppearance(regular, frame), undefined)
  assert.deepEqual(sites.pendingAppearance(second, second.mainFrame).preferences, { theme: 'light' })
})

test('keep first values, reject stale acknowledgements and persist partial clearing across restarts', t => {
  const { sites, session, queue } = fixture(t)
  const wc = page(session)
  const pending = () => sites.pendingAppearance(wc, wc.mainFrame)
  const add = (...items) => sites.queueSiteAppearance(session, items.map(sites.parseAppearance))
  assert.equal(add(row(), row({ theme: 'light' })), 1)
  const first = pending().id
  assert.equal(add(row({ theme: 'system' })), 0)
  assert.equal(pending().id, first)
  assert.equal(add(row({ theme: 'light', layout: 'list' }), row({ theme: 'light' }, other)), 2)
  assert.equal(sites.finishAppearance(wc, wc.mainFrame, first), undefined)
  const merged = pending()
  assert.deepEqual(merged.preferences, { theme: 'dark', layout: 'list' })
  assert.equal(fs.statSync(queue).mode & 0o777, 0o600)
  assert.deepEqual(JSON.parse(fs.readFileSync(queue, 'utf8')), [row(merged.preferences), row({ theme: 'light' }, other)])
  sites.releaseSiteAppearance(session)
  assert.equal(pending(), undefined)
  const restarted = loadSites()
  restarted.initSiteAppearance(session)
  assert.equal(restarted.finishAppearance(wc, wc.mainFrame, merged.id), undefined)
  assert.deepEqual(restarted.pendingAppearance(wc, wc.mainFrame).preferences, merged.preferences)
  restarted.forgetSiteAppearance(session, site => site === other)
  assert.deepEqual(JSON.parse(fs.readFileSync(queue, 'utf8')), [row(merged.preferences)])
  sites.initSiteAppearance(session)
  assert.deepEqual([...sites.pendingAppearanceOrigins(session)], [origin])
  assert.equal(sites.finishAppearance(wc, wc.mainFrame, pending().id), origin)
  assert.equal(fs.existsSync(queue), false)
  assert.equal(add(row(), row({ theme: 'night' }, other)), 2)
  sites.forgetSiteAppearance(session)
  assert.equal(fs.existsSync(queue), false)
  sites.releaseSiteAppearance(session)
  sites.initSiteAppearance(session)
  assert.deepEqual([...sites.pendingAppearanceOrigins(session)], [])
})

test('ignore corrupted or linked queues and refuse nonpersistent or uninitialized sessions', t => {
  const { session, queue, write } = fixture(t)
  const sites = loadSites()
  const selected = [sites.parseAppearance(row())]
  for (const invalid of [session, { ...session, isPersistent: () => false }, { ...session, storagePath: null }]) {
    if (invalid !== session) sites.initSiteAppearance(invalid)
    assert.throws(() => sites.queueSiteAppearance(invalid, selected), /regular profile/)
  }
  const rejected = () => {
    sites.initSiteAppearance(session)
    assert.deepEqual([...sites.pendingAppearanceOrigins(session)], [])
    sites.releaseSiteAppearance(session)
    fs.unlinkSync(queue)
  }
  for (const data of ['{', JSON.stringify(row()), JSON.stringify([row(), row({ unknown: 'dark' }, other)]),
    JSON.stringify(Array(129).fill(row())), JSON.stringify([row()]).padEnd(128 * sites.maxAppearanceBytes + 1)]) {
    fs.writeFileSync(queue, data)
    rejected()
  }
  const source = write('linked.json', [row()])
  fs.symlinkSync(source, queue)
  rejected()
  fs.linkSync(source, queue)
  rejected()
  assert.deepEqual(JSON.parse(fs.readFileSync(source, 'utf8')), [row()])
})

test('capacity and failed writes leave the queue intact, failed deletion rewrites do not restore removed settings', t => {
  const { session, queue } = fixture(t)
  const files = { ...fs }
  const sites = loadSites(files)
  sites.initSiteAppearance(session)
  const rows = Array.from({ length: 128 }, (_, index) => sites.parseAppearance(row({ theme: 'dark' }, 'https://display' + index + '.test')))
  assert.equal(sites.queueSiteAppearance(session, rows), 128)
  const before = fs.readFileSync(queue)
  assert.throws(() => sites.queueSiteAppearance(session, [sites.parseAppearance(row())]), /Too many sites/)
  files.renameSync = () => { throw Error('Disk unavailable') }
  assert.throws(() => sites.queueSiteAppearance(session, [sites.parseAppearance(row({ layout: 'list' }, rows[0].origin))]), /Disk unavailable/)
  assert.deepEqual(fs.readFileSync(queue), before)
  assert.deepEqual(fs.readdirSync(session.storagePath), [path.basename(queue)])
  const wc = page(session, rows[0].origin)
  assert.deepEqual(sites.pendingAppearance(wc, wc.mainFrame).preferences, rows[0].preferences)
  sites.forgetSiteAppearance(session, site => site === rows[0].origin)
  assert.equal(sites.pendingAppearance(wc, wc.mainFrame), undefined)
  assert.equal(fs.existsSync(queue), false)
})

function chooser({ sites, session }, filePaths, { choice = 0, canceled = false, confirm = 1, change, packaged = false, files = fs.promises } = {}) {
  const dialogs = [], revealed = []
  const parent = {}
  let current = change !== 'before'
  function record(stage, owner, options) {
    dialogs.push({ stage, owner, options })
    if (change === stage) current = false
  }
  const dialog = {
    async showMessageBox(owner, options) {
      const start = dialogs.at(-1)?.stage !== 'picker'
      record(start ? 'question' : 'review', owner, options)
      return { response: start ? choice : confirm }
    },
    async showOpenDialog(owner, options) {
      record('picker', owner, options)
      return { canceled, filePaths }
    }
  }
  const app = { isPackaged: packaged, getAppPath: () => packaged ? undefined : project }
  const shell = { showItemInFolder: folder => revealed.push(folder) }
  const { importAppearance } = importModule({
    electron: { dialog, app, shell }, './siteAppearance': sites, 'node:fs': fs, 'node:path': path,
    'node:fs/promises': {
      ...files,
      async open(...args) {
        const file = await files.open(...args)
        if (change === 'read') current = false
        return file
      }
    }
  }, packaged ? { resourcesPath: resources } : {})
  const run = () => importAppearance({ parent, current: () => current, name: 'Second Profile' }, session)
  return { run, dialogs, parent, revealed }
}

test('cancel at any step and recheck the destination after every asynchronous choice or file read', async t => {
  const f = fixture(t)
  const file = f.write('valid.json')
  const cases = [
    [{ change: 'before' }, 0], [{ change: 'question' }, 1], [{ change: 'picker' }, 2], [{ change: 'read' }, 2], [{ change: 'review' }, 3],
    [{ choice: 2 }, 1], [{ canceled: true }, 2], [{ confirm: 0 }, 3]
  ]
  for (const [options, count] of cases) {
    const flow = chooser(f, [file], options)
    assert.deepEqual(await flow.run(), {}, JSON.stringify(options))
    assert.equal(flow.dialogs.length, count)
    assert.deepEqual([...f.sites.pendingAppearanceOrigins(f.session)], [])
    assert.equal(fs.existsSync(f.queue), false)
  }
  const privateSession = { ...f.session, isPersistent: () => false }
  const unavailable = chooser({ ...f, session: privateSession }, [file])
  assert.deepEqual(await unavailable.run(), {})
  assert.deepEqual(unavailable.dialogs, [])
  const empty = chooser(f, [])
  assert.deepEqual(await empty.run(), {})
  assert.equal(empty.dialogs.length, 2)
})

test('review distinct sites in the chosen profile once and merge missing settings across files', async t => {
  const f = fixture(t)
  const first = f.write('one.JSON', JSON.stringify(row()).padEnd(f.sites.maxAppearanceBytes))
  const second = f.write('two.json', row({ theme: 'light', language: 'en-US' }))
  const third = f.write('three.json', row({ layout: 'grid' }, other))
  const flow = chooser(f, [first, second, third])
  const pending = flow.run()
  assert.deepEqual(await flow.run(), {}, 'second import launched on the same window')
  assert.deepEqual(await pending, { added: 3 })
  assert.deepEqual(flow.dialogs.map(entry => entry.stage), ['question', 'picker', 'review'])
  for (const entry of flow.dialogs) assert.equal(entry.owner, flow.parent)
  const [, { options: picker }, { options: review }] = flow.dialogs
  assert.deepEqual(picker.properties, ['openFile', 'multiSelections'])
  assert.deepEqual(picker.filters.flatMap(filter => filter.extensions), ['json'])
  assert.match(review.message, /Second Profile/)
  assert.deepEqual(review.detail.split('\n').filter(line => line.startsWith('https://')), [origin, other])
  assert.equal(review.buttons[review.defaultId], 'Cancel')
  assert.equal(review.cancelId, review.defaultId)
  assert.deepEqual(JSON.parse(fs.readFileSync(f.queue, 'utf8')), [row({ theme: 'dark', language: 'en-US' }), row({ layout: 'grid' }, other)])
  assert.deepEqual(await flow.run(), { added: 0 }, 'the window can import again after completion')
  assert.deepEqual(await chooser(f, Array(12).fill(second)).run(), { added: 0 })
  const wc = page(f.session)
  assert.deepEqual(f.sites.pendingAppearance(wc, wc.mainFrame).preferences, { theme: 'dark', language: 'en-US' })
})

test('review mixed files together, then restart with only durable settings and fresh acknowledgements', async t => {
  const f = fixture(t)
  const legacy = f.write('legacy.json')
  const input = f.write('mixed.json', JSON.stringify(mixed).padEnd(16 * 1024))
  const canceled = chooser(f, [legacy, input], { confirm: 0 })
  assert.deepEqual(await canceled.run(), {})
  assert.equal(canceled.dialogs.at(-1).stage, 'review')
  assert.deepEqual([...f.sites.pendingAppearanceOrigins(f.session)], [])
  assert.equal(fs.existsSync(f.queue), false)
  const flow = chooser(f, [legacy, input])
  assert.deepEqual(await flow.run(), { added: 6, tabOnly: 1 })
  const review = flow.dialogs.at(-1).options
  assert.match(review.message, /Second Profile/)
  assert.match(review.detail, /one tab|first tab/i)
  assert.match(review.detail, /theme cookie/i)
  assert.match(review.detail, /database|IndexedDB/i)
  assert.deepEqual(review.detail.split('\n').filter(line => line.startsWith('https://')), [origin, other])
  assert.deepEqual(await flow.run(), { added: 0 })
  assert.deepEqual(JSON.parse(fs.readFileSync(f.queue, 'utf8')), [row(), durable])
  const wc = page(f.session, other)
  const claim = f.sites.pendingAppearance(wc, wc.mainFrame)
  assert.deepEqual(claim.sessionPreferences, mixed.sessionPreferences)
  f.sites.releaseSiteAppearance(f.session)
  const restarted = loadSites()
  restarted.initSiteAppearance(f.session)
  const restored = restarted.pendingAppearance(wc, wc.mainFrame)
  assert.equal(restored.sessionPreferences, undefined)
  for (const field of ['preferences', 'idbKeyval', 'localForage', 'themeCookie']) assert.deepEqual(restored[field], durable[field])
  assert.equal(restarted.finishAppearance(wc, wc.mainFrame, claim.id), undefined)
  assert.equal(restarted.finishAppearance(wc, wc.mainFrame, restored.id), other)
  assert.deepEqual(JSON.parse(fs.readFileSync(f.queue, 'utf8')), [row()])
})

test('count only new tab settings across duplicate files, repeated imports and distinct sites', async t => {
  const f = fixture(t)
  const first = f.write('first.json', version2({ sessionPreferences: { layout: 'list', theme: 'dark' } }))
  const second = f.write('second.json', version2({ sessionPreferences: { layout: 'grid' } }, origin))
  const local = f.write('local.json', row({ layout: 'grid' }, other))
  const flow = chooser(f, [first, first, second])
  assert.deepEqual(await flow.run(), { added: 3, tabOnly: 3 })
  const review = flow.dialogs.at(-1).options
  assert.match(review.detail, /one tab|first tab/i)
  assert.doesNotMatch(review.detail, /theme cookie|database|IndexedDB/i)
  assert.equal(fs.existsSync(f.queue), false)
  assert.deepEqual(await chooser(f, [first, local]).run(), { added: 1 })
  assert.deepEqual(JSON.parse(fs.readFileSync(f.queue, 'utf8')), [row({ layout: 'grid' }, other)])
  f.sites.forgetSiteAppearance(f.session, site => site === other)
  assert.equal(fs.existsSync(f.queue), false)
  assert.deepEqual([...f.sites.pendingAppearanceOrigins(f.session)], [origin])
})

test('report a failed queue write and let the same window retry when storage returns', async t => {
  const f = fixture(t)
  const flow = chooser(f, [f.write('valid.json')])
  fs.rmdirSync(f.session.storagePath)
  assert.match((await flow.run()).error, /save these settings/)
  assert.deepEqual([...f.sites.pendingAppearanceOrigins(f.session)], [])
  fs.mkdirSync(f.session.storagePath)
  assert.deepEqual(await flow.run(), { added: 1 })
  assert.deepEqual(JSON.parse(fs.readFileSync(f.queue, 'utf8')), [row()])
})

test('reject malformed, oversized, linked or changed files before review without importing partial selections', async t => {
  const f = fixture(t)
  const valid = f.write('valid.json')
  const directory = path.join(f.root, 'folder.json')
  const link = path.join(f.root, 'link.json')
  fs.mkdirSync(directory)
  fs.symlinkSync(valid, link)
  const invalid = [
    directory, link, path.join(f.root, 'missing.json'), f.write('settings.txt'), f.write('empty.json', ''),
    f.write('invalid.json', '{'), f.write('wrong.json', row({ theme: 'dark', extra: 'ignored' })),
    f.write('unsupported.json', { ...mixed, idbKeyval: { unsupported: 'light' } }),
    f.write('cookie-port.json', { ...mixed, origin }),
    f.write('oversize.json', JSON.stringify(mixed).padEnd(16 * 1024 + 1)),
    f.write('encoding.json', Buffer.from([0xff, 0xfe]))
  ]
  for (const file of invalid) {
    const flow = chooser(f, [valid, file])
    const { error } = await flow.run()
    assert.match(error, /No settings were imported/, path.basename(file))
    assert.equal(flow.dialogs.length, 2)
    assert.equal(fs.existsSync(f.queue), false)
  }
  const files = {
    ...fs.promises,
    async open(...args) {
      const file = await fs.promises.open(...args)
      return {
        stat: () => file.stat(),
        read: buffer => {
          fs.appendFileSync(valid, ' ')
          return file.read(buffer)
        },
        close: () => file.close()
      }
    }
  }
  assert.match((await chooser(f, [valid], { files }).run()).error, /No settings were imported/)
  assert.match((await chooser(f, Array(13).fill(valid)).run()).error, /12 site files/)
  assert.deepEqual([...f.sites.pendingAppearanceOrigins(f.session)], [])
  assert.equal(fs.existsSync(f.queue), false)
})

test('copy all and only the exporter files to a new directory for both development and packaged paths', async t => {
  const f = fixture(t)
  const files = ['appearance.js', 'appearance.json', 'manifest.json', 'popup.css', 'popup.html', 'popup.js']
  const folders = new Set()
  for (const packaged of [false, true]) {
    const flow = chooser(f, [f.root], { choice: 1, packaged })
    assert.deepEqual(await flow.run(), { exported: true })
    assert.equal(flow.dialogs.length, 2)
    assert.equal(flow.dialogs[1].owner, flow.parent)
    assert.deepEqual(flow.dialogs[1].options.properties, ['openDirectory', 'createDirectory'])
    assert.equal(flow.revealed.length, 1)
    const [folder] = flow.revealed
    folders.add(folder)
    assert.equal(path.dirname(folder), f.root)
    assert.deepEqual(fs.readdirSync(folder).sort(), files)
    for (const file of files) assert.deepEqual(fs.readFileSync(path.join(folder, file)), fs.readFileSync(path.join(resources, 'site-preferences', file)))
  }
  assert.equal(folders.size, 2)
  assert.equal(fs.existsSync(f.queue), false)
})

test('leave no exporter behind after cancellation, destination changes or an interrupted copy', async t => {
  const f = fixture(t)
  const before = fs.readdirSync(f.root)
  for (const [paths, options] of [[[f.root], { canceled: true }], [[f.root], { change: 'picker' }], [[f.root, f.root], {}]]) {
    const flow = chooser(f, paths, { choice: 1, ...options })
    assert.deepEqual(await flow.run(), {})
    assert.deepEqual(flow.revealed, [])
  }
  let copies = 0
  const files = {
    ...fs.promises,
    async copyFile(...args) {
      if (++copies === 2) throw Error('Storage full')
      await fs.promises.copyFile(...args)
    }
  }
  const failed = chooser(f, [f.root], { choice: 1, files })
  assert.match((await failed.run()).error, /save the exporter/)
  assert.equal(copies, 2)
  assert.deepEqual(failed.revealed, [])
  assert.deepEqual(fs.readdirSync(f.root), before)
})
