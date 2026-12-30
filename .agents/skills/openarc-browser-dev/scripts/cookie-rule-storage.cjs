// Exercise the real store against in-memory primary and recovery files. No browser or profile is opened.
const assert = require('node:assert/strict')
const fs = require('node:fs')
const ts = require('typescript')
const files = new Map()
const file = '/fixture/state.json'
let failPrimary = false
const modules = {
  electron: { app: { getVersion: () => 'test', getPath: () => '/fixture' } },
  'node:fs': {
    mkdirSync() {},
    existsSync: path => files.has(path),
    readFileSync: path => files.get(path),
    writeFileSync: (path, text) => files.set(path, text),
    linkSync: (from, to) => files.set(to, files.get(from)),
    rmSync: path => files.delete(path),
    renameSync(from, to) {
      if (failPrimary && to === file) throw Error('Write failed')
      files.set(to, files.get(from))
      files.delete(from)
    }
  },
  'node:fs/promises': {
    writeFile: async (path, text) => files.set(path, text),
    unlink: async path => files.delete(path)
  },
  '@shared/theme': { DEFAULT_THEME: {} },
  '@shared/urls': { SEARCH_ENGINES: { google: {} } },
  './tabHistory': { repairReferences() {} },
  './uiSecurity': {},
  './selfUpdate': {},
  './perf': { timed: (_, fn) => fn() }
}

function compile(path) {
  const code = ts.transpileModule(fs.readFileSync(path, 'utf8'), {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS }
  }).outputText
  const run = new Function('exports', 'require', 'setTimeout', 'setImmediate', code)
  return () => {
    const exports = {}
    run(exports, id => modules[id] ?? require(id), () => 1, () => {})
    return exports
  }
}
modules['@shared/cookiePatterns'] = modules['./cookiePatterns'] = compile('src/shared/cookiePatterns.ts')()
modules['@shared/domains'] = compile('src/shared/domains.ts')()
modules['@shared/sidebar'] = compile('src/shared/sidebar.ts')()
const fresh = compile('src/main/store.ts')
const load = () => {
  const { store } = fresh()
  store.load()
  return store
}
const profile = store => store.state.profiles[0]
const saved = (suffix = '') => JSON.parse(files.get(file + suffix)).profiles[0].cookieRules
const seed = (cookieRules, partition = 'persist:profile-default') => {
  const data = JSON.parse(fresh().store.serialize())
  Object.assign(data.profiles[0], { cookieRules, partition })
  files.set(file, JSON.stringify(data))
}

async function run() {
  const clear = { mode: 'clear', domains: ['one.github.io'] }
  const optOut = { mode: 'allow', domains: [] }
  const exceptions = ['[*.]example.com', 'https://ok.test:443']
  for (const onExit of [null, {}, [], 'clear', { mode: 'clear' }, { mode: 'allow', domains: null },
    { ...clear, extra: true }, { ...clear, mode: 'other' }, ...[null, '', 'github.io', 'sub.one.github.io', 'ONE.GITHUB.IO', 'https://ok.test'].map(bad => ({ mode: 'clear', domains: ['one.github.io', bad] }))]) {
    seed({ onExit, doNotTrack: true, exceptions: [...exceptions, ...exceptions, null, '[*.]github.io', 'bad.test/path', 'UPPER.TEST'] })
    assert.deepEqual(profile(load()).cookieRules, { exceptions, doNotTrack: true })
  }
  seed({ exceptions: {}, doNotTrack: 'yes', onExit: { mode: 'clear', domains: [...clear.domains, ...clear.domains] } })
  assert.deepEqual(profile(load()).cookieRules, { onExit: clear })
  seed({ exceptions, onExit: clear }, 'persist:profile-other')
  assert.equal(profile(load()).cookieRules, undefined)
  seed({ exceptions, doNotTrack: true, onExit: clear })
  const store = load()
  const owner = profile(store)
  assert.deepEqual(owner.cookieRules, { exceptions, doNotTrack: true, onExit: clear })
  assert.equal(store.stateFor({}).profiles[0].cookieRules, undefined)
  assert.throws(() => store.commitCookieRules({ ...owner }, undefined))
  assert.throws(() => store.commitCookieRules(owner, { onExit: { mode: 'clear', domains: Array(1) } }))
  assert.throws(() => store.commitCookieRules(owner, { exceptions: ['[*.]github.io'] }))
  assert.deepEqual(owner.cookieRules, saved())

  // An earlier async snapshot must not win a race with a new keep exception.
  store.update(() => {})
  const oldWrite = store.persistAsync()
  const keep = { ...owner.cookieRules, onExit: { mode: 'clear', domains: [...clear.domains, 'keep.test'] } }
  store.commitCookieRules(owner, keep)
  await oldWrite
  for (const suffix of ['', '.bak']) assert.deepEqual(saved(suffix), keep)
  assert.deepEqual(profile(load()).cookieRules, keep)
  store.commitCookieRules(owner, { ...keep, onExit: optOut })
  for (const suffix of ['', '.bak']) assert.deepEqual(saved(suffix).onExit, optOut)
  assert.deepEqual(profile(load()).cookieRules.onExit, optOut)

  failPrimary = true
  assert.throws(() => store.commitCookieRules(owner, keep), /Write failed/)
  failPrimary = false
  assert.deepEqual(owner.cookieRules.onExit, optOut)
  assert.deepEqual(saved().onExit, optOut)
  // A partially written or older recovery copy cannot re-enable deletion.
  files.delete(file)
  assert.deepEqual(profile(load()).cookieRules, { exceptions, doNotTrack: true })
  store.persistNow(true)
  assert.deepEqual(profile(load()).cookieRules.onExit, optOut)
  store.commitCookieRules(owner, undefined)
  for (const suffix of ['', '.bak']) assert.equal(saved(suffix), undefined)
  assert.equal(profile(load()).cookieRules, undefined)
  console.log('Cookie rules survived restart and opt-out, rejected malformed entries and recovered without widening deletion')
}

run().catch(error => {
  console.error(error)
  process.exitCode = 1
})
