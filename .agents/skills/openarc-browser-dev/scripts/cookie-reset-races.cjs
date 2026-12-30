// Two Settings tabs sharing a synthetic session. Hold the real handlers at their first await.
const assert = require('node:assert/strict')
const { readFileSync } = require('node:fs')
const ts = require('typescript')

let pending
function pause() {
  let resume
  pending = new Promise(resolve => { resume = resolve })
  return resume
}
const session = persistent => ({
  isPersistent: () => persistent, cookies: { async get() { return [] } },
  async clearData() {}, async clearStorageData() {}, async clearAuthCache() {}
})
const regular = session(true)
const privatePage = session(false)
const profile = { id: 'default' }
const group = { pages: privatePage, cookieExceptions: [], sessionId: 'private' }
const mocks = {
  electron: { webContents: { getAllWebContents: () => [] } },
  tldts: require('tldts'),
  './store': {
    readSavedState: () => null, DEFAULT_SETTINGS: {},
    store: {
      state: { profiles: [profile], settings: { thirdPartyCookies: 'incognito' }, archive: [] },
      commitCookieRules(owner, rules) { owner.cookieRules = structuredClone(rules) }
    }
  },
  './profiles': {
    checkRuleWatchers() {},
    cookieScope: ses => ({ profile, group, regular, incognito: ses === privatePage }),
    profileIdForSession: ses => ses === regular ? profile.id : undefined,
    allSitePermissions: () => ({}), resetSitePermissions() {}, webProtocolsFor() {},
    setPdfDownloads() {}, setSiteContentDefault() {}, setSoundDefault() {}
  },
  './history': { profileHistory: () => ({ siteOrigins: () => [] }) },
  './tabs': { tabs: { allWebContents: () => [], tabForWebContents: () => ({}), resetSiteZoom() {} } },
  './siteData': { finishStorageChecks: () => pending, storageOrigins: () => new Set(), forgetLocalStorage() {} },
  './webNotifications': { clearWebNotifications() {} },
  './requestHub': { requestHub: () => ({ set() {} }) }
}
function load(path, extra = '') {
  const source = readFileSync('src/' + path + '.ts', 'utf8') + '\n' + extra
  const code = ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS } }).outputText
  const exports = {}
  new Function('exports', 'require', code)(exports, id => mocks[id] ?? {})
  return exports
}
mocks['./cookiePatterns'] = mocks['@shared/cookiePatterns'] = load('shared/cookiePatterns')
mocks['@shared/domains'] = load('shared/domains')
mocks['./embeddedStorage'] = load('main/embeddedStorage')
mocks['./privateCookies'] = load('main/privateCookies')
const { cookieSettings, deleteSite } = mocks['./browserSettings'] = load('main/browserSettings')
const { handlers } = load('main/ipc', 'export { handlers }')
handlers['settings.update'] = () => pending
const reset = () => handlers['browser.resetSettings'](undefined, { sender: { session: regular } })
const add = (pattern, ses = regular) => cookieSettings(ses, { action: 'add', pattern, privateOnly: ses === privatePage, sessionId: group.sessionId })
const exit = (next, previous = cookieSettings(regular, { action: 'list' }).onExit) => cookieSettings(regular, { action: 'exit', ...next, previous })

async function run() {
  const old = { mode: 'clear', domains: [] }
  const keep = { mode: 'clear', domains: ['example.com'] }
  exit(old)
  add('old.example.com')
  add('other.test')
  let resume = pause()
  const site = deleteSite(regular, 'example.com', true)
  add('new.example.com')
  exit(keep)
  resume()
  await site
  assert.deepEqual(profile.cookieRules, { onExit: keep, exceptions: ['other.test', 'new.example.com'] })
  await deleteSite(regular, 'example.com', false)
  assert.deepEqual(profile.cookieRules, { onExit: keep, exceptions: ['other.test', 'new.example.com'] })

  add('old.example.com', privatePage)
  resume = pause()
  const all = deleteSite(privatePage, undefined, true)
  add('new.example.com', privatePage)
  resume()
  await all
  assert.deepEqual(group.cookieExceptions, ['new.example.com'])
  assert.deepEqual(profile.cookieRules, { onExit: keep, exceptions: ['other.test', 'new.example.com'] })

  resume = pause()
  const full = reset()
  const optOut = { mode: 'allow', domains: [] }
  exit(optOut)
  assert.throws(() => exit(old, keep), /changed/)
  add('later.test')
  cookieSettings(regular, { action: 'tracking', enabled: true })
  resume()
  await full
  assert.deepEqual(profile.cookieRules, { onExit: optOut, exceptions: ['later.test'], doNotTrack: true })
  await reset()
  assert.equal(profile.cookieRules, undefined)
  assert.deepEqual(group.cookieExceptions, ['new.example.com'])
  console.log('Site deletion and settings reset preserved newer cookie choices across regular and private sessions')
}

run().catch(error => {
  console.error(error)
  process.exitCode = 1
})
