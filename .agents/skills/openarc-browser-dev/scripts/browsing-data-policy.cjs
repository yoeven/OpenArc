// Run the extension's real browsingData handlers with in-memory visits and synthetic sessions.
const assert = require('node:assert/strict')
const { readFileSync } = require('node:fs')
const ts = require('typescript')
const { outputText } = ts.transpileModule(readFileSync('src/main/extapi/records.ts', 'utf8'), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 }
})

const closed = 'https://closed.test:8443'
const live = 'http://live.test:8080'
const old = 'https://old.test'
const foreign = 'https://foreign.test'
const since = 100

function fixture(storagePath = null) {
  const visits = new Map([[old, since - 1], [closed, since]])
  const local = new Set([closed, live, old, foreign])
  const cleared = []
  const legacy = []
  const paths = []
  const warnings = []
  const ses = {
    storagePath,
    cookies: { on() {}, async flushStore() {}, async get() { return [] } },
    async clearData(options) { cleared.push(options) },
    async clearStorageData(options) { legacy.push(options) }
  }
  const page = (session, url, dead = false) => ({ session, getURL: () => url, isDestroyed: () => dead })
  const tabs = [
    page(ses, live + '/a'), page(ses, live + '/b'), page(ses, 'openarc://history'),
    page(ses, old, true), page({}, foreign)
  ]
  const mocks = {
    'node:fs': { existsSync(path) { paths.push(path); return false } },
    'node:path': require('node:path'), 'node:sqlite': {}, '@shared/urls': {}, '../store': {},
    '../tabs': { tabs: { allWebContents: () => tabs } },
    '../history': { profileHistory: () => ({
      historyWatchers: {},
      deleteHistory({ all, since }) {
        for (const [origin, at] of visits) if (all || at >= since) visits.delete(origin)
      },
      originsVisited: since => [...visits].filter(([, at]) => at >= since).map(([origin]) => origin)
    }) },
    '../certificateExceptions': { forgetCertificateExceptions(session) { assert.equal(session, ses); warnings.push('back') } },
    '../webNotifications': { clearWebNotifications(session) { assert.equal(session, ses) } },
    '../siteData': { forgetLocalStorage(session, matches) {
      assert.equal(session, ses)
      for (const origin of local) if (matches(origin)) local.delete(origin)
    } }
  }
  const handlers = {}
  const mod = {}
  Function('exports', 'require', outputText)(mod, name => mocks[name] ?? assert.fail('Unexpected module ' + name))
  mod.setupRecords({
    ses, profileId: 'fixture', track() {}, file: (_, data) => ({ data }),
    handle(name, fn) { handlers[name] = fn }
  }, {})
  const remove = (options, types) => handlers['browsingData.remove']({}, options, types)
  return { warnings, visits, local, cleared, legacy, paths, ses, remove }
}

async function verify() {
  const combined = fixture()
  await combined.remove({ since }, { history: true, localStorage: true, indexedDB: true, cacheStorage: true })
  assert.deepEqual([...combined.visits.keys()], [old])
  assert.deepEqual(combined.cleared, [{ dataTypes: ['localStorage', 'indexedDB'], origins: [closed, live] }])
  assert.deepEqual(combined.legacy, [closed, live].map(origin => ({ origin, storages: ['cachestorage'] })))
  assert.deepEqual([...combined.local], [old, foreign])
  // History names the sites with a certificate exception.
  assert.deepEqual(combined.warnings, ['back'])

  const cacheOnly = fixture()
  await cacheOnly.remove({ since }, { history: true, cacheStorage: true })
  assert.deepEqual(cacheOnly.legacy, combined.legacy)
  assert.deepEqual(cacheOnly.cleared, [])
  assert.ok(cacheOnly.local.has(closed))

  const excluded = fixture()
  await excluded.remove({ since, excludeOrigins: [closed] }, { localStorage: true })
  assert.deepEqual([...excluded.local], [closed, old, foreign])
  assert.deepEqual(excluded.warnings, [])
  const scoped = fixture()
  await scoped.remove({ since, origins: [closed + '/path'] }, { localStorage: true })
  assert.deepEqual([...scoped.local], [live, old, foreign])
  const unmatched = fixture()
  await unmatched.remove({ since, origins: [old] }, { localStorage: true })
  assert.deepEqual(unmatched.cleared, [])
  assert.ok(unmatched.local.has(old))

  const interrupted = fixture()
  interrupted.ses.clearData = async () => { throw Error('Removal failed') }
  await assert.rejects(interrupted.remove({ since }, { localStorage: true }), /Removal failed/)
  assert.ok(interrupted.local.has(closed))

  for (const root of [null, '', 'relative']) {
    const memory = fixture(root)
    await memory.remove({ since }, { cookies: true })
    assert.deepEqual(memory.paths, [])
  }
  const persistent = fixture('/synthetic/profile')
  await persistent.remove({ since }, { cookies: true })
  assert.deepEqual(persistent.paths, ['/synthetic/profile/Network/Cookies', '/synthetic/profile/Cookies'])
  console.log('Browsing data retained closed origins through history deletion and scoped cookie lookups to the session')
}

verify().catch(error => {
  console.error(error)
  process.exitCode = 1
})
