// Single-use sender for the manual ArcMod comparison and the opt-in Chrome receiver.
const crypto = require('node:crypto')
const http = require('node:http')
delete process.env.ECE_KEYLOG
const { encrypt, decrypt } = require('http_ece')

const random = () => crypto.randomBytes(24).toString('base64url')
const digest = bytes => crypto.createHash('sha256').update(bytes).digest('base64')

function fixture() {
  const { privateKey, publicKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' })
  const { x, y } = publicKey.export({ format: 'jwk' })
  const key = Buffer.concat([Buffer.from([4]), Buffer.from(x, 'base64url'), Buffer.from(y, 'base64url')]).toString('base64url')
  const encode = value => Buffer.from(JSON.stringify(value)).toString('base64url')
  const authorize = origin => {
    const claims = { aud: origin, exp: Math.floor(Date.now() / 1000) + 300, sub: 'https://example.invalid/contact' }
    const token = encode({ typ: 'JWT', alg: 'ES256' }) + '.' + encode(claims)
    const signature = crypto.sign('sha256', Buffer.from(token), { key: privateKey, dsaEncoding: 'ieee-p1363' })
    return 'vapid t=' + token + '.' + signature.toString('base64url') + ', k=' + key
  }
  return { key, authorize, scope: '/' + random() + '/', csrf: random(), challenge: Buffer.from(random()), expires: Date.now() + 180000, claimed: false, sent: false }
}

// Check the entire raw string before URL normalization, both in the page and in Node.
function pushRoute(endpoint) {
  // Chromium 159 uses the same host for /wp and /preprod/wp.
  if (typeof endpoint !== 'string') return
  if (/^https:\/\/fcm\.googleapis\.com\/(?:fcm\/send|wp)\/[a-zA-Z0-9:_-]{1,2048}$/.test(endpoint)) return 'production'
  if (/^https:\/\/(?:jmt17\.google\.com\/fcm\/send|fcm\.googleapis\.com\/preprod\/wp)\/[a-zA-Z0-9:_-]{1,2048}$/.test(endpoint)) return 'staging'
}

function prepare(test, { endpoint, keys }) {
  const decode = (value, length) => {
    if (typeof value !== 'string') throw Error()
    const bytes = Buffer.from(value, 'base64url')
    if (bytes.length !== length || bytes.toString('base64url') !== value) throw Error()
    return bytes
  }
  if (!pushRoute(endpoint)) throw Error()
  const dh = decode(keys.p256dh, 65)
  if (dh[0] !== 4) throw Error()
  const privateKey = crypto.createECDH('prime256v1')
  privateKey.generateKeys()
  const body = encrypt(test.challenge, { version: 'aes128gcm', privateKey, salt: crypto.randomBytes(16), dh, authSecret: decode(keys.auth, 16) })
  const headers = { Authorization: test.authorize(new URL(endpoint).origin), TTL: '30', 'Content-Type': 'application/octet-stream', 'Content-Encoding': 'aes128gcm' }
  return { endpoint, body, headers }
}

async function send({ endpoint, body, headers }, request) {
  const response = await request(endpoint, { method: 'POST', body, headers, credentials: 'omit', redirect: 'error', signal: AbortSignal.timeout(11000) })
  await response.body?.cancel()
  return response.status
}

function bounded(promise, ms = 5000) {
  let timer
  const timeout = new Promise((_, reject) => { timer = setTimeout(() => reject(new DOMException('Timeout', 'TimeoutError')), ms) })
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer))
}

async function cleanup(registration, subscription) {
  const result = { notificationsClosed: false, unsubscribed: false, unregistered: false }
  try {
    for (const item of await bounded(registration.getNotifications())) item.close()
    result.notificationsClosed = true
  } catch {}
  try {
    const current = subscription || await bounded(registration.pushManager.getSubscription())
    result.unsubscribed = current ? await bounded(current.unsubscribe()) : 'no subscription'
  } catch {}
  try { result.unregistered = await bounded(registration.unregister()) } catch {}
  return result
}

function worker(expected) {
  const registration = self.registration
  self.addEventListener('message', event => {
    if (event.source?.url === registration.scope && event.data === 'cleanup') event.waitUntil(cleanup(registration))
  })
  self.addEventListener('push', event => event.waitUntil((async () => {
    if (!event.isTrusted || !event.data) return
    const hash = await crypto.subtle.digest('SHA-256', event.data.arrayBuffer())
    if (btoa(String.fromCharCode(...new Uint8Array(hash))) !== expected) return
    let shown = false
    try {
      await bounded(registration.showNotification('OpenArc delivery test', { body: 'Test push received', tag: 'openarc-test', silent: true }))
      shown = true
      await new Promise(resolve => setTimeout(resolve, 1100))
    } catch {}
    try {
      for (const item of await bounded(registration.getNotifications())) item.close()
    } finally {
      const windows = await self.clients.matchAll({ includeUncontrolled: true, type: 'window' })
      const page = windows.find(client => client.url === registration.scope)
      if (page) page.postMessage(shown ? 'verified' : 'verified without notification')
      else await cleanup(registration)
    }
  })()))
}

async function page({ key, csrf, expires }) {
  const button = document.querySelector('#test')
  const report = (label, value) => { document.querySelector('pre').textContent += label + ' ' + value + '\n' }
  const workers = navigator.serviceWorker
  let registration, subscription, timer, finished
  let leaving = false
  function finish() {
    button.disabled = true
    clearTimeout(timer)
    if (!finished && registration) finished = cleanup(registration, subscription).then(result => {
      for (const [name, value] of Object.entries(result)) report(name, value)
    })
    return finished
  }
  window.addEventListener('pagehide', () => {
    leaving = true
    if (registration?.active && !finished) {
      try { registration.active.postMessage('cleanup') } catch { finish() }
    } else finish()
  })
  function failure(error) {
    const names = ['NotAllowedError', 'NotSupportedError', 'AbortError', 'InvalidStateError', 'TimeoutError', 'SecurityError']
    report('Stopped', names.includes(error?.name) ? error.name : 'error')
    if (/push service error/i.test(error?.message)) report('Reason', 'push service error')
  }

  try {
    report('Engine', navigator.userAgent.match(/Chrom(?:e|ium)\/[.0-9]+/)?.[0] || 'unknown')
    if (!isSecureContext || !workers || !self.Notification || !self.PushManager) return report('Web Push', 'unavailable')
    report('Initial permission', Notification.permission)
    if (Notification.permission !== 'default' || workers.controller || (await bounded(workers.getRegistrations())).length) return report('Stopped', 'use a fresh origin')
    const pending = workers.register('worker.js')
    registration = await bounded(pending).catch(error => {
      pending.then(reg => cleanup(reg)).catch(() => {})
      throw error
    })
    const ready = await bounded(workers.ready)
    if (leaving || ready.scope !== location.href || ready.active?.scriptURL !== new URL('worker.js', location.href).href) throw Error()
    const applicationServerKey = Uint8Array.from(atob(key.replaceAll('-', '+').replaceAll('_', '/')), char => char.charCodeAt(0))
    const options = { userVisibleOnly: true, applicationServerKey }
    const manager = registration.pushManager
    report('Push permission', await bounded(manager.permissionState(options)))
    if (await bounded(manager.getSubscription())) throw Error()
    timer = setTimeout(finish, Math.max(0, expires - Date.now()))
    button.disabled = false
    button.onclick = async event => {
      if (!event.isTrusted || !navigator.userActivation.isActive || button.disabled || finished || leaving) return
      button.disabled = true
      clearTimeout(timer)
      try {
        if (Date.now() >= expires) throw Error()
        const subscribing = manager.subscribe(options)
        subscription = await bounded(subscribing, 45000).catch(error => {
          subscribing.then(sub => sub.unsubscribe()).catch(() => {})
          throw error
        })
        const listed = await bounded(manager.getSubscription())
        const boundKey = new Uint8Array(subscription.options.applicationServerKey)
        const fresh = listed?.endpoint === subscription.endpoint && boundKey.length === applicationServerKey.length && boundKey.every((byte, i) => byte === applicationServerKey[i])
        report('Subscription listed and bound to test key', fresh)
        if (leaving || !fresh || !pushRoute(subscription.endpoint)) return report('Stopped', 'unrecognized subscription')
        report('Provider', new URL(subscription.endpoint).hostname + ' ' + pushRoute(subscription.endpoint))
        const receipt = new Promise(resolve => workers.addEventListener('message', event => {
          if (event.isTrusted && event.origin === location.origin && event.source === registration.active && ['verified', 'verified without notification'].includes(event.data)) resolve(event.data)
        }))
        const { endpoint, keys } = subscription.toJSON()
        if (endpoint !== subscription.endpoint) throw Error()
        const response = await fetch('send', {
          method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Fixture': csrf }, body: JSON.stringify({ endpoint, keys }),
          mode: 'same-origin', credentials: 'omit', redirect: 'error', signal: AbortSignal.timeout(14000)
        })
        if (!response.ok) return report('Local sender failed', response.status)
        const status = await response.json()
        report('Provider response', status)
        if (status >= 200 && status < 300) report('Worker delivery', await bounded(receipt, 35000))
      } catch (error) {
        failure(error)
      } finally {
        report('Final permission', Notification.permission)
        await finish()
      }
    }
  } catch (error) {
    failure(error)
    await finish()
  }
}

const html = [
  '<!doctype html><html lang="en"><meta charset="utf-8"><title>Web Push comparison</title>',
  '<h1>Web Push comparison</h1><p>Use only a verified disposable ArcMod window. Keep this tab open through cleanup.</p>',
  '<p>This button requests permission and sends one encrypted test push through Google. A silent notification may appear briefly.</p>',
  '<button id="test" disabled>Test delivery</button><pre aria-live="polite"></pre>',
  '<p>When finished, reset notification permission and clear site data for this temporary origin only, including after a failure.</p>',
  '<script src="page.js"></script></html>'
].join('\n')

async function handle(test, req, res, request) {
  const host = '127.0.0.1:' + req.socket.localPort
  const { headers, url, method } = req
  const reply = (code, body = '', type = 'text/plain') => res.writeHead(code, { 'Content-Type': type }).end(body)
  res.setHeader('Cache-Control', 'no-store')
  // A no-referrer policy can turn the same-origin POST's Origin into "null".
  res.setHeader('Referrer-Policy', 'strict-origin')
  res.setHeader('Cross-Origin-Resource-Policy', 'same-origin')
  res.setHeader('Cross-Origin-Opener-Policy', 'same-origin')
  res.setHeader('X-Content-Type-Options', 'nosniff')
  res.setHeader('Content-Security-Policy', "default-src 'none'; script-src 'self'; worker-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'")
  if (headers.host !== host || Date.now() >= test.expires) return reply(403)
  const site = headers['sec-fetch-site']
  const dest = headers['sec-fetch-dest']
  if (method === 'GET' && dest === 'document' && headers['sec-fetch-mode'] === 'navigate' && !test.claimed) {
    if (url === '/' && site === 'none') return res.writeHead(302, { Location: test.scope }).end()
    if (url === test.scope && (site === 'none' || site === 'same-origin')) return reply(200, html, 'text/html')
  }
  if (site !== 'same-origin' || !url.startsWith(test.scope)) return reply(403)
  const route = url.slice(test.scope.length)
  const script = (fn, args) => reply(200, [bounded, cleanup, pushRoute, '(' + fn + ')(' + JSON.stringify(args) + ')'].join('\n'), 'application/javascript')
  if (method === 'GET' && route === 'page.js' && dest === 'script' && !test.claimed) {
    test.claimed = true
    return script(page, { key: test.key, csrf: test.csrf, expires: test.expires })
  }
  if (method === 'GET' && route === 'worker.js' && dest === 'serviceworker' && test.claimed) return script(worker, digest(test.challenge))
  if (method !== 'POST' || route !== 'send' || headers.origin !== 'http://' + host || headers['x-fixture'] !== test.csrf || headers['content-type'] !== 'application/json') return reply(403)
  if (!test.claimed || test.sent) return reply(409)
  const size = Number(headers['content-length'])
  if (headers['transfer-encoding'] || headers['content-encoding'] || !Number.isInteger(size) || size < 1 || size > 4096) return reply(413)
  test.sent = true
  let push
  try {
    const data = []
    let length = 0
    for await (const chunk of req) {
      length += chunk.length
      if (length > size) return reply(413)
      data.push(chunk)
    }
    if (length !== size || Date.now() >= test.expires) return reply(400)
    push = prepare(test, JSON.parse(Buffer.concat(data).toString()))
  } catch {
    return reply(422)
  }
  try {
    return reply(200, JSON.stringify(await send(push, request)), 'application/json')
  } catch {
    return reply(502)
  }
}

function live() {
  if (process.env.NODE_DEBUG || process.env.NODE_TLS_REJECT_UNAUTHORIZED === '0') throw Error()
  const test = fixture()
  const server = http.createServer({ headersTimeout: 5000, requestTimeout: 10000, keepAliveTimeout: 2000, maxHeaderSize: 16384 }, (req, res) => {
    handle(test, req, res, fetch).catch(() => res.destroy())
  })
  server.maxConnections = 12
  server.setTimeout(16000, socket => socket.destroy())
  server.listen(0, '127.0.0.1', () => {
    console.log('In a verified disposable ArcMod window, type http://127.0.0.1:' + server.address().port)
    console.log('Complete permission within 3 minutes. After cleanup reset this origin’s permissions and site data. Press Ctrl-C to stop.')
  })
  setTimeout(() => {
    server.close()
    server.closeAllConnections()
  }, 300000).unref()
}

async function selfTest() {
  const assert = require('node:assert/strict')
  const { runInNewContext } = require('node:vm')
  const { receiverOptions, envelope, viaChrome } = await import('./chrome-receiver.mjs')
  const consent = { OA_CHROME_NOTIFICATIONS: '1' }
  const demo = ['push-signops']
  const { validateGoogle } = require('./push-sites.cjs')
  validateGoogle(demo, undefined, {}, true)
  validateGoogle(demo, undefined, {}, 'site')
  assert.throws(() => validateGoogle(['push-playground'], undefined, {}, 'site'))
  assert.throws(() => validateGoogle(demo, { kind: 'stable' }, {}, true))
  assert.deepEqual(receiverOptions('stable', demo, consent), { kind: 'stable' })
  for (const names of [[], ['push-reddit'], ['web-push-delivery'], [...demo, ...demo]]) {
    assert.throws(() => validateGoogle(names, undefined, {}, true))
    assert.throws(() => receiverOptions('stable', names, consent))
  }
  for (const env of [{ OA_CHROME_NOTIFICATIONS: '0' }, { CI: 'true' }, { NODE_DEBUG: 'http' }, { NODE_TLS_REJECT_UNAUTHORIZED: '0' }, { ECE_KEYLOG: '1' }, { SSLKEYLOGFILE: 'x' }]) {
    assert.throws(() => receiverOptions('stable', demo, { ...consent, ...env }))
    if (!env.OA_CHROME_NOTIFICATIONS) assert.throws(() => validateGoogle(demo, undefined, env, true))
  }
  assert.throws(() => receiverOptions('other', demo, consent))
  assert.throws(() => receiverOptions('testing', demo, consent))
  for (const size of [0, 102, 2801]) assert.throws(() => envelope(Buffer.alloc(size)))
  const inner = crypto.randomBytes(500)
  await assert.rejects(viaChrome({ kind: 'stable' }, inner), /isolated OpenArc test relay/)
  const proof = envelope(inner)
  const copied = Buffer.from(proof.challenge)
  assert.equal(proof.accept(copied, '0'), false)
  proof.start()
  assert.throws(() => proof.start())
  assert.equal(proof.accept(copied, '1'), false)
  assert.equal(proof.accept(envelope(inner).challenge, '0'), false)
  assert.equal(proof.accept(Buffer.alloc(0), '0'), false)
  assert.equal(proof.received, undefined)
  assert.equal(proof.accept(copied, '0'), true)
  assert.deepEqual(proof.received, inner)
  assert.equal(proof.count, 1)
  assert.equal(proof.accept(copied, '0'), false)
  assert.equal(proof.count, 2)
  const test = fixture()
  const host = '127.0.0.1:54321'
  const location = new URL('http://' + host + test.scope)
  const receiver = crypto.createECDH('prime256v1')
  const endpoint = 'https://fcm.googleapis.com/fcm/send/synthetic'
  const keys = { p256dh: receiver.generateKeys('base64url'), auth: crypto.randomBytes(16).toString('base64url') }
  const data = JSON.stringify({ endpoint, keys })
  const posted = []
  const request = async (url, headers, body) => {
    const req = { url, method: body ? 'POST' : 'GET', socket: { localPort: 54321 }, headers: { host, 'sec-fetch-site': 'same-origin', ...headers }, async *[Symbol.asyncIterator]() { yield Buffer.from(body) } }
    const res = {
      setHeader() {},
      writeHead(code) {
        this.code = code
        return this
      },
      end(value) { this.value = value }
    }
    await handle(test, req, res, (endpoint, options) => {
      posted.push({ endpoint, ...options })
      return { status: 201 }
    })
    return res
  }
  const post = (headers, body = data) => request(test.scope + 'send', { origin: location.origin, 'content-type': 'application/json', 'x-fixture': test.csrf, 'content-length': String(Buffer.byteLength(body)), ...headers }, body)
  assert.notEqual(test.key, fixture().key)
  assert.equal(pushRoute(endpoint), 'production')
  assert.equal(pushRoute('https://fcm.googleapis.com/wp/synthetic:a-B_2'), 'production')
  assert.equal(pushRoute('https://jmt17.google.com/fcm/send/synthetic'), 'staging')
  assert.equal(pushRoute('https://fcm.googleapis.com/preprod/wp/synthetic'), 'staging')
  assert.equal(pushRoute('https://jmt17.google.com/preprod/wp/synthetic'), undefined)
  assert.equal(pushRoute('https://jmt17.google.com/wp/synthetic'), undefined)
  for (const target of ['http://127.0.0.1/wp/x', 'https://example.invalid/wp/x', 'https://fcm.googleapis.com.evil.invalid/wp/x', 'https://user@' + 'jmt17.google.com/wp/x',
    'https://fcm.googleapis.com:9443/wp/x', 'https://fcm.googleapis.com/x/../wp/x', endpoint + '?', endpoint + '#', endpoint + '/extra', endpoint + '%2f', endpoint + '\n']) {
    assert.throws(() => prepare(test, { endpoint: target, keys }))
  }
  for (const bad of [{ auth: 'a' }, { p256dh: Buffer.alloc(65, 4).toString('base64url') }, { p256dh: keys.p256dh + '=' }]) {
    assert.throws(() => prepare(test, { endpoint, keys: { ...keys, ...bad } }))
  }
  assert.equal((await post()).code, 409)
  const nav = { 'sec-fetch-site': 'none', 'sec-fetch-dest': 'document', 'sec-fetch-mode': 'navigate' }
  assert.equal((await request('/', { ...nav, 'sec-fetch-site': 'cross-site' })).code, 403)
  assert.equal((await request('/', nav)).code, 302)
  assert.equal((await request(test.scope, nav)).code, 200)
  const script = await request(test.scope + 'page.js', { 'sec-fetch-dest': 'script' })
  const sw = await request(test.scope + 'worker.js', { 'sec-fetch-dest': 'serviceworker' })
  for (const bad of [{ host: 'localhost' }, { origin: 'null' }, { 'sec-fetch-site': 'cross-site' }, { 'x-fixture': '' }, { 'content-type': 'text/plain' }]) {
    assert.equal((await post(bad)).code, 403)
  }
  assert.equal((await post({}, 'x'.repeat(4097))).code, 413)
  assert.equal(posted.length, 0)
  const events = {}
  const messages = []
  const actions = []
  let subscription, listener
  const pushManager = {
    permissionState: async () => 'prompt',
    getSubscription: async () => subscription,
    subscribe: async options => {
      subscription = {
        options, endpoint, toJSON: () => ({ endpoint, keys }),
        unsubscribe: async () => {
          actions.push('unsubscribed')
          return true
        }
      }
      return subscription
    }
  }
  const registration = {
    scope: location.href, active: { scriptURL: location.href + 'worker.js' }, pushManager,
    showNotification: async () => actions.push('shown'),
    getNotifications: async () => actions.at(-1) === 'shown' ? [{ close: () => actions.push('closed') }] : [],
    unregister: async () => {
      actions.push('removed')
      return true
    }
  }
  const pageClient = { url: location.href, postMessage: data => listener({ data, origin: location.origin, source: registration.active, isTrusted: true }) }
  const clients = { matchAll: async () => [{ url: location.origin + '/', postMessage: message => messages.push(message) }, pageClient] }
  const self = { registration, clients, addEventListener: (name, listener) => { events[name] = listener } }
  runInNewContext(sw.value, { self, btoa, crypto: crypto.webcrypto, setTimeout, clearTimeout })
  const push = (bytes, isTrusted = true) => events.push({ isTrusted, data: { arrayBuffer: () => bytes }, waitUntil: promise => promise })
  await push(test.challenge, false)
  await push(crypto.randomBytes(32))
  assert.deepEqual(actions, [])
  const serviceWorker = { getRegistrations: async () => [], register: async () => registration, ready: Promise.resolve(registration), addEventListener: (_, callback) => { listener = callback } }
  const button = { disabled: true }
  const log = { textContent: '' }
  const document = { querySelector: id => id === '#test' ? button : log }
  const Notification = { permission: 'default' }
  const localFetch = async (url, options) => {
    assert.equal(url, 'send')
    const result = await post({ 'x-fixture': options.headers['X-Fixture'] }, options.body)
    const { body, headers } = posted[0]
    const decrypted = decrypt(body, { version: 'aes128gcm', privateKey: receiver, authSecret: keys.auth })
    assert.deepEqual(decrypted, test.challenge)
    const [, head, payload, signature, key] = /^vapid t=([\w-]+)\.([\w-]+)\.([\w-]+), k=([\w-]+)$/.exec(headers.Authorization)
    assert.equal(key, test.key)
    const raw = Buffer.from(key, 'base64url')
    const jwk = { kty: 'EC', crv: 'P-256', x: raw.subarray(1, 33).toString('base64url'), y: raw.subarray(33).toString('base64url') }
    const publicKey = crypto.createPublicKey({ key: jwk, format: 'jwk' })
    const claims = JSON.parse(Buffer.from(payload, 'base64url'))
    assert.equal(claims.aud, new URL(endpoint).origin)
    assert(claims.exp > Date.now() / 1000 && claims.exp <= Date.now() / 1000 + 300)
    assert(crypto.verify('sha256', Buffer.from(head + '.' + payload), { key: publicKey, dsaEncoding: 'ieee-p1363' }, Buffer.from(signature, 'base64url')))
    await push(decrypted)
    return { ok: result.code === 200, json: () => JSON.parse(result.value) }
  }
  await runInNewContext(script.value, { isSecureContext: true, location, window: { addEventListener() {} }, document, self: { Notification, PushManager: {} }, Notification,
    navigator: { userAgent: '', serviceWorker, userActivation: { isActive: true } }, fetch: localFetch, URL, atob, setTimeout, clearTimeout, AbortSignal, DOMException })
  await button.onclick({ isTrusted: false })
  assert.equal(subscription, undefined)
  await button.onclick({ isTrusted: true })
  assert.match(log.textContent, /Worker delivery verified/)
  assert.match(log.textContent, /fcm.googleapis.com production/)
  for (const hidden of [test.csrf, test.scope, test.key, endpoint, keys.auth, keys.p256dh]) assert(!log.textContent.includes(hidden))
  assert.deepEqual(actions, ['shown', 'closed', 'unsubscribed', 'removed'])
  assert.deepEqual(messages, [])
  assert.equal((await post()).code, 409)
  test.expires = 0
  assert.equal((await post()).code, 403)
  assert.equal(posted.length, 1)
  const sent = posted[0]
  assert.equal(sent.endpoint, endpoint)
  assert.equal(sent.method, 'POST')
  assert.equal(sent.redirect, 'error')
  assert.equal(sent.credentials, 'omit')
  assert.equal(sent.headers.TTL, '30')
  assert.equal(sent.headers['Content-Encoding'], 'aes128gcm')
  const fail = async () => { throw Error() }
  assert.deepEqual(await cleanup({ ...registration, getNotifications: fail }, { unsubscribe: fail }), { notificationsClosed: false, unsubscribed: false, unregistered: true })
  console.log('Offline Web Push reference checks passed')
}

async function main() {
  if (process.argv.length === 3 && process.argv[2] === '--self-test') return selfTest()
  if (process.argv.length === 3 && process.argv[2] === '--live') return live()
  console.error('Specify --self-test for offline checks or --live for a manual comparison.')
  process.exitCode = 2
}

module.exports = { fixture, pushRoute, prepare, send }

if (require.main === module) main().catch(() => {
  console.error('Web Push reference check failed. Check the Node runtime and disable debug or insecure TLS options.')
  process.exitCode = 1
})
