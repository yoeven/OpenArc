// Exercise the same session multiplexer used by extensions, HTTPS upgrades and Web Share.
const assert = require('node:assert/strict')
const ts = require('typescript')
const { readFileSync } = require('node:fs')
function load(name, imports = {}) {
  const source = readFileSync('src/main/' + name + '.ts', 'utf8')
  const { outputText } = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } })
  const exports = {}
  Function('exports', 'require', outputText)(exports, id => imports[id])
  return exports
}
const hubModule = load('requestHub')
const { watchWebSharePolicy, webShareBlocked } = load('webSharePolicy', { './requestHub': hubModule })
const installed = []
const session = { webRequest: { onResponseStarted: (...args) => installed.push(args) } }
const current = () => installed.at(-1)
const hub = hubModule.requestHub(session)
watchWebSharePolicy(session)
const scope = { urls: ['https://*/*', 'http://*/*'], types: ['mainFrame'] }
assert.deepEqual(current()[0], scope)
const origins = ['https://*/*']
const noop = () => {}
hub.set('responseStarted', 'script', noop, origins, ['script'])
assert.deepEqual(current()[0], { urls: scope.urls, types: ['mainFrame', 'script'] })
hub.set('responseStarted', 'script', noop, origins, ['image'])
assert.deepEqual(current()[0], { urls: scope.urls, types: ['mainFrame', 'image'] })
hub.set('responseStarted', 'script', null)
assert.deepEqual(current()[0], scope)
hub.set('responseStarted', 'unknown', noop, origins)
assert.deepEqual(current()[0], { urls: scope.urls })
hub.set('responseStarted', 'extensions', noop)
assert.equal(current().length, 1)
assert.equal(typeof current()[0], 'function')

const tab = {}
const url = 'https://app.example.test/page'
const restricted = (directive, options = {}) => current().at(-1)({
  statusCode: 200, resourceType: 'mainFrame', webContents: tab, url,
  responseHeaders: { 'Permissions-Policy': [directive] }, ...options
})
for (const directive of ['web-share=()', 'camera=(), web-share = ( )', 'web-share=("https://other.test")', 'web-share=("https://app.example.test:8443")']) {
  restricted(directive)
  assert.ok(webShareBlocked(tab, url + '#section'), directive)
  assert.ok(!webShareBlocked({}, url))
  assert.ok(!webShareBlocked(tab, url + '/other'))
}
restricted('web-share=*', { resourceType: 'image' })
restricted('web-share=*', { statusCode: 302 })
restricted('web-share=*', { statusCode: 204 })
assert.ok(webShareBlocked(tab, url))
for (const directive of ['web-share=*', 'web-share=(self)', 'web-share=("https://app.example.test")', 'web-share=("https://*.example.test")', 'camera=()']) {
  restricted(directive)
  assert.ok(!webShareBlocked(tab, url), directive)
}
restricted('', { responseHeaders: { 'feature-policy': ["geolocation 'self'; web-share 'none'"] } })
assert.ok(webShareBlocked(tab, url))
restricted('', { responseHeaders: {} })
assert.ok(!webShareBlocked(tab, url))
hub.set('responseStarted', 'extensions', null)
hub.set('responseStarted', 'unknown', null)
assert.deepEqual(current()[0], scope)
hub.set('responseStarted', 'all', noop, undefined, ['mainFrame'])
assert.deepEqual(current()[0], { urls: ['<all_urls>'], types: ['mainFrame'] })
hub.dispose()
assert.deepEqual(current(), [null])

const { configurePdfDownloads } = load('pdfDocuments', { './requestHub': hubModule })
const pdfSession = { webRequest: { onHeadersReceived: (...args) => installed.push(args) } }
const pdfHub = hubModule.requestHub(pdfSession)
const headers = { 'content-type': ['Application/PDF; version=1.7'], 'Content-Security-Policy': ["default-src 'none'"] }
const received = (more = {}, overrides = {}) => {
  let response
  const details = { url, resourceType: 'mainFrame', method: 'GET', statusCode: 200, responseHeaders: { ...headers, ...more }, ...overrides }
  const before = structuredClone(details)
  current().at(-1)(details, result => { response = result })
  assert.deepEqual(details, before)
  return response
}
configurePdfDownloads(pdfSession, true)
assert.deepEqual(current()[0], { urls: ['http://*/*', 'https://*/*'], types: ['mainFrame'] })
assert.deepEqual(received(), { responseHeaders: { ...headers, 'Content-Disposition': ['attachment'] } })
const filename = "; filename=\"name; version.pdf\"; filename*=UTF-8''r%C3%A9sum%C3%A9.pdf"
assert.deepEqual(received({ 'content-disposition': ['InLiNe' + filename] }, { method: 'POST' }),
  { responseHeaders: { ...headers, 'content-disposition': ['attachment' + filename] } })
// A broader extension listener must not broaden the built-in policy.
pdfHub.set('headersReceived', 'extensions', noop)
for (const request of [
  { statusCode: 206 }, { statusCode: 302 }, { statusCode: 304 }, { statusCode: 404 }, { method: 'HEAD' },
  { url: 'file:///fixture.pdf' }, { url: 'blob:https://example.test/id' }, { resourceType: 'subFrame' },
  { resourceType: 'xhr' }, { resourceType: 'object' }, { responseHeaders: undefined }
]) assert.deepEqual(received({}, request), {})
for (const extra of [
  { 'Content-Disposition': ['attachment' + filename] }, { 'Content-Disposition': ['custom'] },
  { 'Content-Disposition': ['inline', 'attachment'] }, { 'Content-Disposition': ['inline'], 'content-disposition': ['attachment'] },
  { 'content-type': ['text/html'] }, { 'content-type': ['application/pdf+xml'] }, { 'Content-Type': ['text/html'] },
  { 'Content-Range': ['bytes 0-3/55'] }
]) assert.deepEqual(received(extra), {})
pdfHub.set('headersReceived', 'extensions', () => ({ cancel: true }))
assert.deepEqual(received(), { cancel: true })
pdfHub.set('headersReceived', 'extensions', null)
configurePdfDownloads(pdfSession, false)
assert.deepEqual(current(), [null])
console.log('Mixed request filters, release, scoped Web Share and PDF policies passed')

// An untyped rejection from an async stage must not strand Chromium's request callback.
async function rejectedStages() {
  const warn = console.warn
  const warnings = []
  console.warn = message => warnings.push(message)
  try {
    for (const [event, method] of [['beforeRequest', 'onBeforeRequest'], ['beforeSendHeaders', 'onBeforeSendHeaders'], ['headersReceived', 'onHeadersReceived']]) {
      let route
      const session = { webRequest: { [method]: fn => { route = fn } } }
      const request = hubModule.requestHub(session)
      request.set(event, 'first', () => { throw null })
      request.set(event, 'second', () => Promise.reject())
      request.set(event, 'last', () => ({ cancel: true }))
      const replies = []
      route({ url }, result => replies.push(result))
      await new Promise(resolve => setImmediate(resolve))
      assert.deepEqual(replies, [{ cancel: true }], event)
      request.dispose()
    }
    assert.equal(warnings.length, 6)
  } finally {
    console.warn = warn
  }
}
rejectedStages().then(() => console.log('Synchronous and asynchronous stage failure recovery passed')).catch(error => {
  console.error(error)
  process.exitCode = 1
})
