// Standalone. Exercise the browser and extension settings together with in-memory sessions and request headers.
const assert = require('node:assert/strict')
const { EventEmitter } = require('node:events')
const { readFileSync } = require('node:fs')
const ts = require('typescript')

const session = (id, incognito = false) => Object.assign(new EventEmitter(), {
  id, extensions: new EventEmitter(), headers: {}, isPersistent: () => !incognito
})
const regular = session('default')
const work = session('work')
const privatePage = session('default', true)
const group = { pages: privatePage, cookieExceptions: [], sessionId: 'fixture' }
const state = { profiles: [{ id: 'default' }, { id: 'work' }], settings: { thirdPartyCookies: 'incognito' } }
const store = { state, commitCookieRules(profile, rules) { profile.cookieRules = rules } }
const profileSession = id => id === 'default' ? regular : work
const profiles = {
  profileSession, activePrivatePages: () => [privatePage], retirePrivateUiAfterUse() {},
  cookieScope: ses => ({
    profile: state.profiles.find(p => p.id === ses.id), regular: profileSession(ses.id),
    group: ses.id === 'default' ? group : undefined, incognito: !ses.isPersistent()
  }),
  contentSettingResolvers: new Set(), restorePreconnectBlocked: new WeakSet(),
  broadcastPermissionStates() {}, refreshSiteSound() {}, checkRuleWatchers() {}
}
const requests = { requestHub: ses => ({ set(event, key, fn) { if (key === 'cookies') ses.headers[event] = fn } }) }
const mocks = {
  electron: { app: new EventEmitter(), screen: new EventEmitter(), webContents: { getAllWebContents: () => [] } },
  './tabs': { tabs: { allWebContents: () => [] } },
  './store': { store, readSavedState: () => ({ settings: { thirdPartyCookies: 'incognito' } }) }, '../store': { store },
  './profiles': profiles, '../profiles': profiles, './requestHub': requests, '../requestHub': requests,
  '../siteContent': { setContentRules() {} },
  tldts: require('tldts')
}
function load(file) {
  const mod = {}
  const js = ts.transpileModule(readFileSync('src/' + file + '.ts', 'utf8'), {
    compilerOptions: { target: ts.ScriptTarget.ES2023, module: ts.ModuleKind.CommonJS }
  }).outputText
  Function('exports', 'require', js)(mod, key => mocks[key] ?? {})
  return mod
}
const cookiePatterns = load('shared/cookiePatterns')
mocks['./cookiePatterns'] = mocks['@shared/cookiePatterns'] = cookiePatterns
mocks['@shared/domains'] = load('shared/domains')
mocks['./embeddedStorage'] = load('main/embeddedStorage')
mocks['./privateCookies'] = load('main/privateCookies')
const browser = mocks['../browserSettings'] = load('main/browserSettings')
const { setupSystem } = load('main/extapi/system')
const cookie = 'thirdPartyCookiesAllowed'
const tracking = 'doNotTrackEnabled'
const owner = { id: 'owner' }
const peer = { id: 'peer' }
const events = []
const event = (name, value, levelOfControl, id = 'peer') => [id, name, { levelOfControl, value }]
const free = 'controllable_by_this_extension'
const other = 'controlled_by_other_extensions'
const held = 'controlled_by_this_extension'
const locked = 'not_controllable'
const settle = () => new Promise(setImmediate)
function setup(ses) {
  const hooks = {}
  const cleanup = []
  let privacy, changed, forget
  const active = new Set([owner, peer])
  const api = {
    ses, profileId: ses.id, file: (_name, data) => ({ data, save() {} }),
    extension: id => [...active].find(e => e.id === id), has: (extension, permission) => permission === 'privacy' && !extension.revoked,
    handle() {}, handleUnder(name, fn) { if (name === 'privacy.') privacy = fn },
    onListen(name, fn) { hooks[name] = fn },
    sendEach(name, build) {
      for (const extension of active) {
        const args = build(extension)
        if (args) events.push([extension.id, name.split('.')[2], ...args])
      }
    },
    track(set, item) { set.add(item); cleanup.push(() => set.delete(item)) },
    onAccessChanged(fn) { changed = fn }, onForget(fn) { forget = fn }, onDispose(fn) { cleanup.push(fn) }
  }
  setupSystem(api, {})
  for (const name of [cookie, tracking]) for (const extension of active) hooks['privacy.websites.' + name + '.onChange'](extension.id)
  return {
    call: (name, method, details = {}, extension = owner) => privacy({ extension }, 'websites.' + name + '.' + method, details),
    revoke(value) { owner.revoked = value; changed(owner.id) },
    unload() { ses.extensions.emit('extension-unloaded', {}, owner); active.delete(owner) },
    reload() { active.add(owner); ses.extensions.emit('extension-loaded', {}, owner) },
    forget: () => forget(owner.id),
    dispose() { api.disposed = true; for (const fn of cleanup) fn() }
  }
}
const mode = thirdPartyCookies => {
  state.settings.thirdPartyCookies = thirdPartyCookies
  browser.applyBrowserSettings({ thirdPartyCookies })
}
function headers(ses) {
  const requestHeaders = { Cookie: 'fixture' }
  const request = { requestHeaders, resourceType: 'subFrame', frame: { top: { url: 'https://top.test/' } }, url: 'https://other.test/' }
  return ses.headers.beforeSendHeaders?.(request)?.requestHeaders ?? requestHeaders
}
const byRecipient = (a, b) => a[0].localeCompare(b[0]) || a[1].localeCompare(b[1])
const expect = (...expected) => assert.deepEqual(events.splice(0).sort(byRecipient), expected.sort(byRecipient))
const both = (name, value, first, second = first) => [event(name, value, first, owner.id), event(name, value, second)]
async function run() {
  const ext = setup(regular)
  const call = ext.call
  mode('incognito')
  assert.deepEqual(headers(regular), { Cookie: 'fixture' })
  assert.deepEqual(headers(privatePage), {})
  await assert.rejects(call(cookie, 'get', { incognito: true }), /incognito/)
  await assert.rejects(call(tracking, 'set', { scope: 'incognito_session_only', value: true }), /incognito/)
  // Regular Settings can still manage exceptions for the current Incognito session.
  await call(cookie, 'set', { value: false })
  expect(...both(cookie, false, held, other))
  const add = { action: 'add', pattern: 'top.test', privateOnly: true, sessionId: group.sessionId }
  assert.throws(() => browser.cookieSettings(regular, { ...add, privateOnly: false }), /Cannot allow/)
  assert.throws(() => browser.cookieSettings(regular, { ...add, sessionId: 'expired' }), /session has ended/)
  browser.cookieSettings(regular, { ...add, pattern: 'old.test' })
  assert.deepEqual(headers(privatePage), {})
  const edited = browser.cookieSettings(regular, { ...add, action: 'edit', previous: 'old.test' })
  assert.deepEqual(edited.exceptions, [{ pattern: 'top.test', privateOnly: true }])
  assert.deepEqual(headers(regular), {})
  assert.deepEqual(headers(privatePage), { Cookie: 'fixture' })
  mode('block')
  expect(...both(cookie, false, locked))
  assert.deepEqual(headers(privatePage), {})
  assert.throws(() => browser.cookieSettings(regular, { ...add, pattern: 'another.test' }), /Cannot allow/)
  mode('incognito')
  expect(...both(cookie, false, held, other))
  assert.deepEqual(headers(privatePage), { Cookie: 'fixture' })
  browser.cookieSettings(regular, { ...add, action: 'remove' })
  assert.deepEqual(headers(privatePage), {})
  await call(cookie, 'clear')
  expect(...both(cookie, true, free))
  browser.cookieSettings(work, { action: 'tracking', enabled: true })
  assert.deepEqual(headers(work), { Cookie: 'fixture', DNT: '1' })
  expect()
  browser.cookieSettings(regular, { action: 'tracking', enabled: true })
  expect(...both(tracking, true, free))
  assert.deepEqual(await call(tracking, 'get'), { value: true, levelOfControl: free })
  await call(tracking, 'set', { value: false })
  expect(...both(tracking, false, held, other))
  assert.deepEqual(headers(regular), { Cookie: 'fixture' })
  assert.deepEqual(headers(privatePage), { DNT: '1' })
  assert.equal(browser.cookieSettings(regular, { action: 'list' }).trackingControlled, true)
  assert.throws(() => browser.cookieSettings(regular, { action: 'tracking', enabled: true }), /Do Not Track/)
  await call(tracking, 'clear')
  expect(...both(tracking, true, free))
  browser.resetCookieSettings(regular)
  expect(...both(tracking, false, free))
  assert.deepEqual(headers(privatePage), {})

  mode('filter')
  expect(...both(cookie, false, free))
  await call(cookie, 'set', { value: true })
  expect(...both(cookie, true, held, other))
  await call(cookie, 'set', { value: true })
  expect()
  // The value is unchanged, but who controls it changed for each listener.
  await call(cookie, 'set', { value: true }, peer)
  expect(...both(cookie, true, other, held))
  await call(cookie, 'clear', {}, peer)
  expect(...both(cookie, true, held, other))
  assert.deepEqual(headers(regular), { Cookie: 'fixture' })
  assert.deepEqual(headers(work), { DNT: '1' })
  mode('block')
  expect(...both(cookie, false, locked))
  assert.deepEqual(await call(cookie, 'get'), { value: false, levelOfControl: locked })
  await assert.rejects(call(cookie, 'set', { value: true }), /Third-party cookies are blocked/)
  // Reapplying the entire extension override object must not lose the masked cookie override.
  await call(tracking, 'set', { value: true })
  expect(...both(tracking, true, held, other))
  assert.deepEqual(headers(regular), { DNT: '1' })
  mode('filter')
  expect(...both(cookie, true, held, other))
  assert.deepEqual(headers(regular), { Cookie: 'fixture', DNT: '1' })
  assert.deepEqual(headers(privatePage), {})
  mode('filter')
  expect()
  ext.revoke(true)
  await settle()
  expect(event(cookie, false, free), event(tracking, false, free))
  ext.revoke(false)
  await settle()
  expect(...both(cookie, true, held, other), ...both(tracking, true, held, other))
  ext.unload()
  await settle()
  expect(event(cookie, false, free), event(tracking, false, free))
  ext.reload()
  await settle()
  expect(...both(cookie, true, held, other), ...both(tracking, true, held, other))
  mode('block')
  expect(...both(cookie, false, locked))
  await call(cookie, 'clear')
  mode('filter')
  expect(...both(cookie, false, free))
  ext.forget()
  await settle()
  expect(...both(tracking, false, free))
  ext.dispose()
  assert.equal(browser.cookiePreferenceListeners.has(regular), false)
  mode('incognito')
  expect()
  console.log('Extension cookie controls, pending blocking, DNT, profile isolation and restoration passed')
}
run().catch(error => { console.error(error); process.exitCode = 1 })
