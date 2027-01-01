// Fault injection for private cleanup. No native session, files in a profile or network access.
const assert = require('node:assert/strict')
const { EventEmitter } = require('node:events')
const { readFileSync } = require('node:fs')
const ts = require('typescript')
const modules = {
  electron: { webContents: { getAllWebContents: () => [] } },
  './siteContent': { releaseContentRules() {} }
}
function load(name, extra = '') {
  const source = readFileSync('src/main/' + name + '.ts', 'utf8') + '\n' + extra
  const code = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText
  const api = {}
  Function('exports', 'require', code)(api, id => modules[id] ?? {})
  modules['./' + name] = api
  return api
}
load('requestHub')
load('pageIpc')
modules['./certificateExceptions'] = { releaseCertificateExceptions() {} }
const { recent } = load('embeddedStorage', 'export { recent }')
const { policies, setPrivateCookiePolicy, watchPrivateCookies } = load('privateCookies', 'export { policies }')
const { setPushProxyReady, pushNetworkReady } = load('pushNetwork')
const { cookiePolicies, proxyWrites } = load('browserSettings', 'export { cookiePolicies, proxyWrites }')
const { discardPrivateStorage, noteLocalStorage, localIndexes, closingPages } = load('siteData', 'export { localIndexes, closingPages }')
const sessions = load('profiles', 'export { clearPrivateData, scopedPermissions, cleanPrivateUi, localPrivateUi, activePrivateUi, privateGroups }')
const { clearPrivateData, releasePrivateUi, leavePrivateGroup, releaseBrowserSession, privatePageSession, scopedPermissions, cleanPrivateUi, localPrivateUi, activePrivateUi, privateGroups } = sessions
const operations = ['closeAllConnections', 'clearStorageData', 'clearData', 'clearAuthCache', 'clearHostResolverCache']
function partition(fail, persistent = false) {
  const calls = []
  const ses = {
    isPersistent: () => persistent, calls,
    webRequest: {
      onBeforeRequest(fn) { this.before = fn },
      onBeforeSendHeaders(fn) { this.send = fn },
      onHeadersReceived(fn) { this.receive = fn }
    },
    setCertificateVerifyProc() {}, setDisplayMediaRequestHandler() {},
    setPermissionRequestHandler(fn) { this.request = fn },
    setPermissionCheckHandler(fn) { this.check = fn },
    setDevicePermissionHandler(fn) { this.device = fn }
  }
  for (const name of operations) ses[name] = () => {
    calls.push(name)
    if (fail === name) {
      if (name === 'closeAllConnections') throw Error('Native failure')
      return Promise.reject(Error('Asynchronous failure'))
    }
    return Promise.resolve()
  }
  return ses
}
const origin = 'https://fixture.test'
function associate(id, ui, group) {
  group.members.add(id)
  privateGroups.set(group.profileId, group)
  activePrivateUi.set(id, { ui, group })
  scopedPermissions.set(ui, { entries: group.entries, group })
  localPrivateUi.add(ui)
  if (group.pages) scopedPermissions.set(group.pages, { entries: group.entries, group })
}

function closeCookiePage(session) {
  const ipc = new EventEmitter()
  const debug = Object.assign(new EventEmitter(), { attach() {}, isAttached: () => false, sendCommand: async () => {} })
  const page = Object.assign(new EventEmitter(), { session, ipc, debugger: debug, getType: () => 'window' })
  const events = [[ipc, 'private-cookie-frame-ready'], [debug, 'message'], [debug, 'detach']]
  const unrelated = () => {}
  for (const [source, event] of events) source.on(event, unrelated)
  watchPrivateCookies(page)
  for (const [source, event] of events) assert.equal(source.listenerCount(event), 2, event)
  page.emit('destroyed')
  for (const [source, event] of events) assert.deepEqual(source.listeners(event), [unrelated], event)
}

async function run() {
  const regular = partition(null, true)
  assert.equal(await clearPrivateData(regular), false)
  assert.deepEqual(regular.calls, [])
  for (const fail of operations) {
    const ui = partition(fail)
    associate(1, ui, { members: new Set(), profileId: 'one', entries: {}, cookieExceptions: [] })
    assert.equal(leavePrivateGroup(1), undefined)
    await releasePrivateUi(1, ui, [])
    assert.deepEqual(ui.calls, operations, fail + ' suppressed independent cleanup')
    assert.ok(!localPrivateUi.has(ui) && !cleanPrivateUi.includes(ui), fail + ' returned a dirty partition to the pool')
    assert.deepEqual(await new Promise(resolve => ui.webRequest.before({}, resolve)), { cancel: true })
  }
  const ses = partition('clearStorageData')
  const group = { members: new Set(), profileId: 'one', cookieExceptions: ['temporary.test'], entries: { [origin]: { camera: 'allow' } }, pages: ses }
  const a = partition()
  const b = partition()
  associate(2, a, group)
  associate(3, b, group)
  const policy = { mode: 'filter', exceptions: [url => url.hostname === 'temporary.test'] }
  setPrivateCookiePolicy(ses, policy)
  cookiePolicies.set(ses, policy)
  recent.set(ses, new Map([[origin, Date.now()]]))
  proxyWrites.set(ses, Promise.resolve())
  setPushProxyReady(ses, true)
  const sessionMaps = [policies, cookiePolicies, recent, proxyWrites]
  closeCookiePage(ses)
  assert.equal(leavePrivateGroup(2), undefined)
  assert.deepEqual(group.cookieExceptions, ['temporary.test'])
  await releasePrivateUi(2, a, [])
  assert.equal(cleanPrivateUi.pop(), a)
  assert.equal(privatePageSession(3), ses)
  assert.ok(sessionMaps.every(map => map.has(ses)) && pushNetworkReady(ses))
  closeCookiePage(ses)
  assert.equal(sessions.getSitePermissions(origin, ses).camera, 'allow')
  assert.deepEqual(ses.calls, [])
  const wc = { session: ses, isDestroyed: () => false }
  assert.ok(noteLocalStorage(wc, origin, true, Date.now()))
  assert.ok(localIndexes.get(ses).origins.has(origin))
  let closed = 0
  closingPages.set(ses, new Map([[{ ...wc, close: () => closed++ }, Promise.resolve()]]))
  assert.equal(leavePrivateGroup(3), ses)
  assert.deepEqual(group.cookieExceptions, [])
  discardPrivateStorage(ses)
  releaseBrowserSession(ses)
  assert.ok(sessionMaps.every(map => !map.has(ses)) && !pushNetworkReady(ses))
  assert.equal(closed, 1)
  assert.ok(!localIndexes.has(ses) && !closingPages.has(ses))
  assert.deepEqual(sessions.getSitePermissions(origin, ses), {})
  assert.notEqual(sessions.allSitePermissions(ses), sessions.allSitePermissions())
  assert.equal(ses.check(), false)
  assert.equal(ses.device(), false)
  assert.equal(await new Promise(resolve => ses.request(null, 'media', resolve)), false)
  assert.deepEqual(await new Promise(resolve => ses.webRequest.before({}, resolve)), { cancel: true })
  assert.deepEqual(await new Promise(resolve => ses.webRequest.send({}, resolve)), { cancel: true })
  assert.deepEqual(await new Promise(resolve => ses.webRequest.receive({}, resolve)), { cancel: true })
  await releasePrivateUi(3, b, [])
  assert.deepEqual(ses.calls, operations)
  assert.ok(!cleanPrivateUi.includes(ses))
  assert.equal(privateGroups.size, 0)
  assert.equal(activePrivateUi.size, 0)
  console.log('Private cleanup survived five injected failures, dropped closed page state and preserved the last live sibling')
}
run().catch(error => { console.error(error); process.exitCode = 1 })
