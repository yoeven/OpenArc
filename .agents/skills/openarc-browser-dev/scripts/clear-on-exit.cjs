// Synthetic regular, private and UI sessions. No Electron process or profile files.
const assert = require('node:assert/strict')
const fs = require('node:fs')
const ts = require('typescript')

function load(file, imports) {
  const source = fs.readFileSync(file, 'utf8')
  const { outputText } = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } })
  const api = {}
  Function('exports', 'require', outputText)(api, name => {
    assert(Object.hasOwn(imports, name), 'Unexpected import ' + name)
    return imports[name]
  })
  return api
}

const calls = []
const indexed = new Set()
const pages = []
let fail
const ses = {
  isPersistent: () => true,
  cookies: { flushStore: async () => { calls.push('flush') } },
  async clearData(options) {
    calls.push(options)
    if (options.dataTypes.includes(fail)) throw Error('Storage unavailable')
  },
  async clearStorageData(options) { calls.push(options) }
}
const other = { ...ses }
const privateSession = { ...ses, isPersistent: () => false }
const page = (session, ...origins) => ({
  session,
  isDestroyed: () => false,
  isCrashed: () => false,
  mainFrame: { framesInSubtree: origins.map(origin => ({ origin })) }
})
const affected = (kind, session, matches) => {
  assert.equal(session, ses)
  const origins = [...indexed, ...pages.flatMap(wc => wc.mainFrame.framesInSubtree.map(f => f.origin))]
  calls.push([kind, ...new Set(origins.filter(matches))])
}
const tldts = require('tldts')
const cookiePatterns = load('src/shared/cookiePatterns.ts', { tldts })
const { clearOnExit } = load('src/main/clearOnExit.ts', {
  electron: { webContents: { getAllWebContents: () => pages } },
  '@shared/domains': load('src/shared/domains.ts', { tldts, './cookiePatterns': cookiePatterns }),
  './profiles': { profileIdForSession: session => session === other ? undefined : 'regular' },
  './browserSettings': {
    async deleteSite(session, domain, reset) {
      assert.equal(session, ses)
      calls.push(['delete', domain, reset])
      if (domain === fail) throw Error('Storage unavailable')
    }
  },
  './siteData': {
    async finishStorageChecks(session) { assert.equal(session, ses) },
    storageOrigins(session, deleting) {
      assert.equal(session, ses)
      assert.equal(deleting, true)
      if (fail === 'index') throw Error('No storage index')
      return new Set(indexed)
    },
    forgetLocalStorage: (...args) => affected('forget', ...args)
  },
  './webNotifications': { clearWebNotifications: (...args) => affected('notifications', ...args) }
})

async function run() {
  await clearOnExit(ses, 'allow', [])
  await clearOnExit(other, 'clear', [])
  await clearOnExit(privateSession, 'allow', ['example.com'])
  for (const mode of ['allow', 'clear']) {
    for (const bad of [undefined, null, {}, 'example.com', Array(1), ['example.com', null], ['example.com', 'sub.example.com'], ['https://example.com'], ['[*.]example.com'], ['github.io'], ['']]) {
      await assert.rejects(clearOnExit(ses, mode, bad), /Invalid/)
    }
  }
  await assert.rejects(clearOnExit(ses, 'invalid', []), /Invalid/)
  assert.deepEqual(calls, [])

  await clearOnExit(ses, 'allow', ['example.com', 'example.com'])
  assert.deepEqual(calls.splice(0), [['delete', 'example.com', false], 'flush'])
  fail = 'example.com'
  await assert.rejects(clearOnExit(ses, 'allow', ['example.com', 'example.org']))
  assert.deepEqual(calls.splice(0), [['delete', 'example.com', false], ['delete', 'example.org', false], 'flush'])
  fail = undefined

  await clearOnExit(ses, 'clear', [])
  assert.deepEqual(calls.splice(0), [{ dataTypes: ['cookies'], excludeOrigins: [] }, 'flush'])
  const keep = ['example.com', 'kept.github.io']
  const remove = ['https://other.github.io', 'http://site.example.org:8181', 'https://frame.example.net:8080']
  for (const origin of ['https://sub.example.com:8123', 'http://example.com', 'https://sub.kept.github.io', 'chrome-extension://abc', 'openarc://settings', 'null', ...remove.slice(0, 2)]) indexed.add(origin)
  pages.push(page(other, 'https://other-profile.net'), page(ses, 'https://kept.github.io', remove[2], remove[0]))
  pages[1].mainFrame.framesInSubtree.push({ origin: 'https://detached.org', detached: true })
  const cookies = { dataTypes: ['cookies'], excludeOrigins: ['https://example.com', 'https://kept.github.io'] }
  const storage = { dataTypes: ['localStorage', 'indexedDB', 'fileSystems', 'serviceWorkers', 'backgroundFetch'], origins: remove, originMatchingMode: 'origin-in-all-contexts' }
  const cache = { dataTypes: ['cache'], origins: remove, originMatchingMode: 'origin-in-all-contexts' }
  await clearOnExit(ses, 'clear', keep)
  assert.deepEqual(calls.splice(0), [cookies, storage, ['forget', ...remove], ['notifications', ...remove], cache, 'flush'])
  fail = 'indexedDB'
  await assert.rejects(clearOnExit(ses, 'clear', keep))
  assert.deepEqual(calls.splice(0), [cookies, storage, cache, 'flush'])
  fail = 'index'
  await assert.rejects(clearOnExit(ses, 'clear', keep))
  assert.deepEqual(calls.splice(0), [cookies, 'flush'])
  console.log('Clear-on-exit scope, exceptions and failure handling passed')
}

run().catch(error => {
  console.error(error)
  process.exitCode = 1
})
