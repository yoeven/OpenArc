// One disposable profile, two worker scopes, an offline Autopush-compatible relay and simulated Notification Center.
const crypto = require('node:crypto')
const http = require('node:http')
const net = require('node:net')
const { join } = require('node:path')
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
const until = async (read, label, timeout = 8000) => {
  const deadline = Date.now() + timeout
  do {
    const value = await read()
    if (value) return value
    await sleep(25)
  } while (Date.now() < deadline)
  throw Error('Timed out waiting for ' + label)
}

async function inspectPush(registration) {
  const checks = {}
  const manager = registration.pushManager
  const subscription = await manager.getSubscription()
  if (!subscription) return { subscribed: false }
  const rejects = async (run, name) => {
    const promise = run()
    return promise instanceof Promise && promise.then(() => false, error => error.name === name)
  }
  const illegal = run => {
    try { run() } catch (error) { return error instanceof TypeError }
    return false
  }
  const getter = (ctor, key) => Object.getOwnPropertyDescriptor(ctor.prototype, key).get
  const { options, endpoint } = subscription
  const key = options.applicationServerKey
  const encoded = btoa(String.fromCharCode(...new Uint8Array(key))).replaceAll('+', '-').replaceAll('/', '_').replaceAll('=', '')
  const reads = []
  const input = {
    get applicationServerKey() {
      reads.push('key')
      return encoded
    },
    get userVisibleOnly() {
      reads.push('visible')
      return true
    }
  }
  checks.permission = await manager.permissionState(input) === 'granted' && reads.join() === 'key,visible'
  checks.silent = await rejects(() => manager.permissionState(), 'NotSupportedError') &&
    await rejects(() => manager.permissionState({ userVisibleOnly: false }), 'NotSupportedError')
  checks.dictionary = await rejects(() => manager.permissionState(1), 'TypeError') && await rejects(() => manager.subscribe(1), 'TypeError')
  checks.managerReceivers = await rejects(() => manager.getSubscription.call({}), 'TypeError') &&
    await rejects(() => manager.permissionState.call({}, input), 'TypeError') && await rejects(() => manager.subscribe.call({}, input), 'TypeError')
  reads.length = 0
  checks.subscribe = (await manager.subscribe(input)).endpoint === endpoint && reads.join() === 'key,visible'
  const subscribe = applicationServerKey => manager.subscribe({ applicationServerKey, userVisibleOnly: true })
  checks.padding = await rejects(() => subscribe(encoded + '='), 'InvalidCharacterError')
  checks.keyLength = await rejects(() => subscribe(new Uint8Array(64)), 'InvalidAccessError')
  checks.resizable = await rejects(() => subscribe(new ArrayBuffer(65, { maxByteLength: 128 })), 'TypeError')
  const bytes = new Uint8Array(key.byteLength + 4)
  bytes.set(new Uint8Array(key), 2)
  checks.view = (await subscribe(new DataView(bytes.buffer, 2, key.byteLength))).endpoint === endpoint
  if (typeof document !== 'undefined') {
    const frame = document.createElement('iframe')
    document.body.append(frame)
    try {
      const foreign = new frame.contentWindow.Uint8Array(new Uint8Array(key)).buffer
      checks.foreignBuffer = !(foreign instanceof ArrayBuffer) && (await subscribe(foreign)).endpoint === endpoint
    } finally {
      frame.remove()
    }
  }
  const proto = PushSubscription.prototype
  checks.getters = getter(PushSubscription, 'endpoint').call(subscription) === endpoint &&
    getter(PushSubscription, 'expirationTime').call(subscription) === null && getter(PushSubscription, 'options').call(subscription) === options &&
    options instanceof PushSubscriptionOptions && getter(PushSubscriptionOptions, 'userVisibleOnly').call(options) === true &&
    getter(PushSubscriptionOptions, 'applicationServerKey').call(options) === key && !Object.keys(subscription).length && !Object.keys(options).length
  checks.methods = proto.getKey.call(subscription, 'auth').byteLength === 16 && proto.getKey.call(subscription, 'p256dh').byteLength === 65 &&
    proto.toJSON.call(subscription).endpoint === endpoint && illegal(() => subscription.getKey('other'))
  checks.receivers = illegal(() => subscription.getKey.call({}, 'auth')) && illegal(() => subscription.toJSON.call({})) &&
    illegal(() => getter(PushSubscription, 'endpoint').call({})) && illegal(() => getter(PushSubscriptionOptions, 'applicationServerKey').call({})) &&
    await rejects(() => subscription.unsubscribe.call({}), 'TypeError') && (await manager.getSubscription())?.endpoint === endpoint
  return checks
}

function installWorker(inspectPush) {
  self.addEventListener('message', event => {
    const port = event.ports[0]
    if (!port || !['unregister', 'inspect'].includes(event.data)) return
    const pending = event.data === 'unregister' ? self.registration.unregister() : inspectPush(self.registration)
    event.waitUntil(pending.then(
      result => port.postMessage(result),
      error => port.postMessage(error.name)
    ).finally(() => port.close()))
  })
  self.addEventListener('push', event => {
    const payload = event.data === null ? { id: 'empty', body: 'No payload' } : event.data.json()
    if (payload.race) {
      const post = self.registration.showNotification('Site alert', { body: payload.body, silent: true, data: new Blob(['test']) })
      event.waitUntil(Promise.all([post, Promise.reject(Error('Ancillary request failed'))]))
      return
    }
    if (payload.reject) event.waitUntil(Promise.reject(Error('Simulated offline follow-up request')))
    if (payload.forward) {
      // Like a foreground messaging SDK, forward to same-origin pages outside this worker's scope.
      event.waitUntil(self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then(clients => {
        for (const client of clients) client.postMessage(payload)
      }))
      return
    }
    let returned = false
    event.waitUntil((async () => {
      await new Promise(resolve => setTimeout(resolve, 40))
      const scope = new URL(self.registration.scope).pathname
      const subscription = await self.registration.pushManager.getSubscription()
      await self.registration.showNotification('Loopback ' + payload.id, {
        tag: payload.id, body: payload.body, data: { scope, id: payload.id }, silent: true
      })
      await fetch('/receipt', {
        method: 'POST',
        body: JSON.stringify({
          id: payload.id, scope, returned, permission: Notification.permission, endpoint: subscription?.endpoint,
          pushEvent: event instanceof PushEvent, hasData: event.data !== null,
          text: event.data && new TextDecoder().decode(event.data.arrayBuffer()) === event.data.text() && await event.data.blob().text() === event.data.text()
        })
      })
    })())
    returned = true
  })
}

async function installPage(inspectPush) {
  const scopes = {}
  const encode = buffer => btoa(String.fromCharCode(...new Uint8Array(buffer))).replaceAll('+', '-').replaceAll('/', '_').replaceAll('=', '')
  const describe = subscription => {
    if (!subscription) return null
    const { endpoint, expirationTime, options } = subscription
    const keys = { p256dh: encode(subscription.getKey('p256dh')), auth: encode(subscription.getKey('auth')) }
    const json = JSON.parse(JSON.stringify(subscription))
    return {
      endpoint, expirationTime, keys, visible: options.userVisibleOnly, applicationKey: encode(options.applicationServerKey),
      instance: subscription instanceof PushSubscription,
      json: json.endpoint === endpoint && json.expirationTime === expirationTime && json.keys.p256dh === keys.p256dh && json.keys.auth === keys.auth &&
        Object.keys(json).sort().join() === 'endpoint,expirationTime,keys' && Object.keys(json.keys).sort().join() === 'auth,p256dh'
    }
  }
  for (const name of ['one', 'two']) {
    const registration = await navigator.serviceWorker.register('/' + name + '/sw.js')
    const deadline = Date.now() + 6000
    while (registration.active?.state !== 'activated') {
      if (Date.now() >= deadline) throw Error('No active worker for ' + name)
      await new Promise(resolve => setTimeout(resolve, 30))
    }
    scopes[name] = registration
  }
  window.pushFixture = async (name, operation, key) => {
    const registration = scopes[name]
    const manager = registration.pushManager
    switch (operation) {
      case 'permission': return manager.permissionState({ userVisibleOnly: true })
      case 'subscribe': {
        const applicationServerKey = typeof key === 'string' ? key : Uint8Array.from(key)
        try {
          return describe(await manager.subscribe({ userVisibleOnly: true, applicationServerKey }))
        } catch (error) {
          return { failure: error.name }
        }
      }
      case 'current': return describe(await manager.getSubscription())
      case 'unsubscribe': {
        const subscription = await manager.getSubscription()
        const peer = await scopes[name === 'one' ? 'two' : 'one'].pushManager.getSubscription()
        const unsubscribe = peer?.unsubscribe ?? PushSubscription.prototype.unsubscribe
        return [await unsubscribe.call(subscription), await subscription.unsubscribe()]
      }
      case 'inspect': return inspectPush(registration)
      case 'unregister': return registration.unregister()
      case 'inspectInWorker':
      case 'unregisterInWorker': return new Promise((resolve, reject) => {
        const { port1, port2 } = new MessageChannel()
        const timer = setTimeout(() => {
          port1.close()
          reject(Error('Worker did not finish ' + operation))
        }, 12000)
        port1.onmessage = event => {
          clearTimeout(timer)
          port1.close()
          resolve(event.data)
        }
        registration.active.postMessage(operation === 'inspectInWorker' ? 'inspect' : 'unregister', [port2])
      })
      case 'notifications': return (await registration.getNotifications()).map(n => ({ tag: n.tag, scope: n.data?.scope, id: n.data?.id }))
      case 'dismiss': return (await registration.getNotifications()).forEach(n => n.close())
      default: throw Error('Unknown push fixture operation')
    }
  }
}

function applicationServer() {
  const { privateKey, publicKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' })
  const point = publicKey.export({ format: 'jwk' })
  const raw = Buffer.concat([Buffer.from([4]), Buffer.from(point.x, 'base64url'), Buffer.from(point.y, 'base64url')])
  const key = raw.toString('base64url')
  const encode = object => Buffer.from(JSON.stringify(object)).toString('base64url')
  const authorize = origin => {
    const payload = { aud: origin, exp: Math.floor(Date.now() / 1000) + 300, sub: 'https://example.invalid/contact' }
    const token = encode({ typ: 'JWT', alg: 'ES256' }) + '.' + encode(payload)
    const signature = crypto.sign('sha256', Buffer.from(token), { key: privateKey, dsaEncoding: 'ieee-p1363' })
    return 'vapid t=' + token + '.' + signature.toString('base64url') + ', k=' + key
  }
  return { key, authorize }
}

function validVapid(header, origin, expected) {
  const match = /^vapid t=([\w-]+)\.([\w-]+)\.([\w-]+), k=([\w-]+)$/.exec(header || '')
  if (!match || match[4] !== expected) return false
  const raw = Buffer.from(expected, 'base64url')
  const jwk = { kty: 'EC', crv: 'P-256', x: raw.subarray(1, 33).toString('base64url'), y: raw.subarray(33).toString('base64url') }
  const key = crypto.createPublicKey({ key: jwk, format: 'jwk' })
  const claims = JSON.parse(Buffer.from(match[2], 'base64url').toString())
  const now = Date.now() / 1000
  return JSON.parse(Buffer.from(match[1], 'base64url').toString()).alg === 'ES256' && claims.aud === origin && claims.exp > now && claims.exp <= now + 86400 &&
    crypto.verify('sha256', Buffer.from(match[1] + '.' + match[2]), { key, dsaEncoding: 'ieee-p1363' }, Buffer.from(match[3], 'base64url'))
}

// Only the fixture's own relay may be reached through this proxy. Match the
// upstream port to the accepted WebSocket, so resolveProxy alone cannot pass.
async function loopbackProxy(origin) {
  const { host, port } = new URL(origin)
  const tunnels = new Set()
  let offline = false
  const proxy = http.createServer((_request, response) => response.writeHead(403).end())
  proxy.on('connect', (request, client, head) => {
    if (offline || request.url !== host) return client.destroy()
    const upstream = net.connect(Number(port), '127.0.0.1', () => {
      client.write('HTTP/1.1 200 Connection Established\r\n\r\n')
      if (head.length) upstream.write(head)
      client.pipe(upstream).pipe(client)
    })
    tunnels.add(upstream)
    const stop = () => {
      tunnels.delete(upstream)
      client.destroy()
      upstream.destroy()
    }
    for (const socket of [client, upstream]) socket.on('error', stop).on('close', stop)
  })
  await new Promise((resolve, reject) => proxy.once('error', reject).listen(0, '127.0.0.1', resolve))
  return {
    address: '127.0.0.1:' + proxy.address().port,
    forwarded: socket => [...tunnels].some(tunnel => tunnel.localPort === socket.remotePort),
    connected: () => tunnels.size > 0,
    disconnect() {
      offline = true
      for (const socket of tunnels) socket.destroy()
    },
    resume() { offline = false },
    close() {
      proxy.close()
      proxy.closeAllConnections()
      for (const socket of tunnels) socket.destroy()
    }
  }
}

async function loopback(posted, autopushPort) {
  const { WebSocketServer } = require('ws')
  const { encrypt } = require('http_ece')
  const application = applicationServer()
  const channels = new Map()
  const receipts = []
  const acknowledgments = new Map()
  const uaid = crypto.randomUUID().replaceAll('-', '')
  let origin
  let peer
  const handshakes = []
  let proxy
  const server = http.createServer(async (request, response) => {
    const finish = status => response.writeHead(status).end()
    try {
      if ('http://' + request.headers.host !== origin) return finish(400)
      if (request.method === 'GET') {
        if (['/one/sw.js', '/two/sw.js'].includes(request.url)) {
          return response.writeHead(200, { 'Content-Type': 'application/javascript' }).end('(' + installWorker.toString() + ')(' + inspectPush.toString() + ')')
        }
        return response.writeHead(200, { 'Content-Type': 'text/html' }).end('<!doctype html><title>OpenArc push delivery</title>')
      }
      if (request.method !== 'POST') return finish(405)
      let body = Buffer.alloc(0)
      for await (const chunk of request) {
        body = Buffer.concat([body, chunk])
        if (body.length > 4096) return finish(413)
      }
      if (request.url === '/receipt') {
        receipts.push(JSON.parse(body.toString()))
        return finish(204)
      }
      const channel = channels.get(origin + request.url)
      if (!channel) return finish(410)
      if (!validVapid(request.headers.authorization, origin, channel.key)) return finish(403)
      if (!peer || peer.readyState !== 1) return finish(503)
      const version = crypto.randomUUID()
      const message = { messageType: 'notification', channelID: channel.id, version }
      if (body.length) {
        message.data = body.toString('base64url')
        message.headers = { encoding: request.headers['content-encoding'] }
      }
      peer.send(JSON.stringify(message))
      response.writeHead(201, { 'X-Fixture-Version': version }).end()
    } catch {
      finish(400)
    }
  })
  const sockets = new WebSocketServer({ server, path: '/connect', maxPayload: 16384 })
  sockets.on('headers', (headers, request) => {
    const name = request.url === '/connect?control' ? 'oaControl' : 'oaRelay'
    headers.push('Set-Cookie: ' + name + '=received; Path=/connect; HttpOnly; SameSite=Lax')
  })
  sockets.on('connection', (socket, request) => {
    const handshake = { forwarded: proxy?.forwarded(request.socket), cookie: request.headers.cookie, control: request.url === '/connect?control' }
    handshakes.push(handshake)
    socket.on('error', () => socket.terminate())
    if (handshake.control) return socket.close()
    socket.on('message', bytes => {
      const send = message => socket.send(JSON.stringify(message))
      try {
        const { messageType, channelID, key, updates, use_webpush, uaid: prior } = JSON.parse(bytes.toString())
        if (messageType === 'hello' && use_webpush) {
          handshake.resumed = prior === uaid
          peer = socket
          return send({ messageType, status: 200, uaid, use_webpush: true, broadcasts: {} })
        }
        if (socket !== peer) return socket.terminate()
        const pushEndpoint = origin + '/wpush/v2/' + channelID
        if (messageType === 'register') {
          channels.set(pushEndpoint, { id: channelID, key: key.replace(/=+$/, '') })
          send({ messageType, status: 200, channelID, pushEndpoint })
        } else if (messageType === 'unregister') {
          channels.delete(pushEndpoint)
          send({ messageType, status: 200, channelID })
        } else if (messageType === 'ack') {
          for (const ack of updates) acknowledgments.set(ack.version, { ...ack, posts: posted.length, receipts: receipts.length })
        } else send({})
      } catch {
        socket.terminate()
      }
    })
  })
  await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve))
  origin = 'http://127.0.0.1:' + server.address().port

  const send = async (subscription, payload, signer = application, { ttl = 60, topic, receiver, checkIdle } = {}) => {
    const target = new URL(subscription.endpoint)
    const service = autopushPort ? 'http://127.0.0.1:' + autopushPort : origin
    if (target.origin !== service || target.username || target.password || !target.pathname.startsWith('/wpush/v2/')) throw Error('Expected a loopback subscription endpoint')
    const headers = { TTL: String(ttl), Authorization: signer.authorize(service) }
    if (topic) headers.Topic = topic
    let body
    if (payload !== null) {
      const ephemeral = crypto.createECDH('prime256v1')
      ephemeral.generateKeys()
      body = Buffer.isBuffer(payload) ? payload : encrypt(Buffer.from(JSON.stringify(payload)), {
        version: 'aes128gcm', privateKey: ephemeral, salt: crypto.randomBytes(16),
        dh: subscription.keys.p256dh, authSecret: subscription.keys.auth
      })
      headers['Content-Encoding'] = 'aes128gcm'
    }
    let delivery
    if (receiver) {
      if (autopushPort || !body || !channels.has(subscription.endpoint)) throw Error('Expected an isolated public worker test')
      const { viaChrome } = await import('./chrome-receiver.mjs')
      const { bytes, route, version } = await viaChrome(receiver, body)
      checkIdle()
      delivery = { version, route, matched: bytes.equals(body) }
      body = bytes
    }
    const response = await fetch(target, { method: 'POST', headers, body, redirect: 'error', signal: AbortSignal.timeout(5000) })
    if (autopushPort) {
      await response.body?.cancel()
      return { status: response.status }
    }
    const version = response.headers.get('x-fixture-version')
    const ack = response.status === 201 ? await until(() => acknowledgments.get(version), 'push acknowledgment', 15000) : undefined
    return { status: response.status, ack, delivery }
  }
  return {
    url: origin.replace('http:', 'ws:') + '/connect', origin, channels, receipts, send, key: application.key,
    handshakes,
    async startProxy() {
      proxy = await loopbackProxy(origin)
      return proxy.address
    },
    close() {
      proxy?.close()
      for (const socket of sockets.clients) socket.close(4774)
      sockets.close()
      server.close()
      server.closeAllConnections()
    }
  }
}

module.exports = async (req, dir, autopushPort, firebaseSdk, site, receiver, googlePush) => {
  if (autopushPort !== undefined && (!Number.isInteger(autopushPort) || autopushPort < 1024 || autopushPort > 65535)) throw Error('Invalid Autopush loopback port')
  const { app, net: chromium, Notification, safeStorage, webContents } = req('electron')
  const posted = globalThis.__notifications
  if (app.isPackaged || !app.commandLine.hasSwitch('oa-isolated-test') || !app.commandLine.hasSwitch('use-mock-keychain') ||
      !dir || app.commandLine.getSwitchValue('user-data-dir') !== join(dir, 'profile') || process.env.OA_TEST_WINDOW !== 'desktop' ||
      process.env.OA_TEST_PUSH_URL !== undefined || process.env.OA_TEST_PUSH_ROUTE !== undefined || process.env.ECE_KEYLOG === '1' || globalThis.__systemAccess?.notifications !== 'granted' ||
      !Array.isArray(posted) || posted.length) throw Error('Requires a fresh isolated development instance with simulated notification access')
  const shell = webContents.getAllWebContents().find(wc => wc.getURL().includes('view=shell'))
  const invoke = (...args) => shell.executeJavaScript('window.openarc.invoke(...' + JSON.stringify(args) + ')')
  const state = await invoke('state.get')
  if (Object.keys(state.tabs).length || state.profiles.length !== 1) throw Error('Expected an empty profile')
  const vault = new Map()
  const storage = Object.fromEntries(['isEncryptionAvailable', 'encryptString', 'decryptString'].map(key => [key, safeStorage[key]]))
  const close = Notification.prototype.close
  if (site && (autopushPort || firebaseSdk || !Object.hasOwn(require('./push-sites.cjs').sites, site))) throw Error('Unexpected public test configuration')
  if (receiver && !require('./push-sites.cjs').sites[site]?.button) throw Error('Expected one public push demo')
  if (googlePush) require('./push-sites.cjs').validateGoogle([site], receiver, process.env, googlePush)
  const relay = googlePush ? undefined : await loopback(posted, autopushPort)
  let proxyChanged = false
  let upstream
  try {
    if (googlePush) process.env.OA_TEST_PUSH_ROUTE = 'google'
    else process.env.OA_TEST_PUSH_URL = autopushPort ? 'ws://127.0.0.1:' + autopushPort + '/' : relay.url
    Notification.prototype.close = () => {}
    safeStorage.isEncryptionAvailable = () => true
    safeStorage.encryptString = text => {
      const token = crypto.randomBytes(32)
      vault.set(token.toString('hex'), text)
      return token
    }
    safeStorage.decryptString = bytes => {
      const token = Buffer.from(bytes).toString('hex')
      if (!vault.has(token)) throw Error('Unexpected vault token')
      return vault.get(token)
    }
    const checks = {}
    if (site) return await require('./push-sites.cjs').run({ req, dir, site, relay, invoke, until, posted, receiver, googlePush })
    const testFirebase = () => firebaseSdk && require('./firebase-messaging.cjs').run({ req, directory: firebaseSdk, relay, invoke, until, posted, checks, autopushPort })
    const settingsId = await invoke('tab.new', { url: 'openarc://browser-settings/privacy/content/notifications' })
    checks.configuredSettings = await require('./wait-for-startup.cjs')('configured notification settings', async () => {
      const id = (await invoke('state.get')).tabs[settingsId]?.webContentsId
      const wc = id && webContents.fromId(id)
      return wc && wc.getURL().startsWith('openarc://browser-settings/') && !wc.isLoading() && wc.executeJavaScript('document.body.innerText.includes("Keep OpenArc running to receive notifications")')
    })
    await invoke('tab.close', { tabId: settingsId })
    let page
    let tabId
    const setup = '(' + installPage.toString() + ')(' + inspectPush.toString() + ')'
    const open = async () => {
      const url = relay.origin + '/one/'
      tabId = await invoke('tab.new', { url })
      page = await require('./wait-for-startup.cjs')('push delivery', async () => {
        const id = (await invoke('state.get')).tabs[tabId]?.webContentsId
        const wc = id && webContents.fromId(id)
        return wc && wc.getURL() === url && !wc.isLoading() && wc
      })
      await page.executeJavaScript(setup)
    }
    const run = (...args) => page.executeJavaScript('pushFixture(...' + JSON.stringify(args) + ')', true)
    const permission = async (setting, expected, phase = setting) => {
      await invoke('site.setPermission', { tabId, permission: 'notifications', setting })
      await until(async () => await page.executeJavaScript('Notification.permission') === expected, setting + ' notification permission')
      checks[phase + '.manager'] = await run('one', 'permission') === (expected === 'default' ? 'prompt' : expected)
    }
    const answer = async label => {
      const overlay = webContents.getAllWebContents().find(wc => wc.getURL().includes('view=overlay'))
      const attached = () => req('electron').BaseWindow.getAllWindows().some(w => w.contentView.children.some(view => view.webContents === overlay && view.getVisible()))
      await until(() => attached() && overlay.executeJavaScript(`[...document.querySelectorAll('button')].some(b => b.innerText.trim() === 'Not Now')`), 'push permission prompt')
      checks['prompt.' + label] = await until(() => attached() && overlay.executeJavaScript(`(() => {
        const item = [...document.querySelectorAll('[aria-labelledby="site-request"]:not([inert]) button:enabled')].find(b => b.innerText.trim() === ${JSON.stringify(label)})
        item?.click()
        return !!item
      })()`), 'enabled push prompt action ' + label)
      await until(() => !attached(), 'push prompt dismissed')
    }
    const grant = async name => {
      const pending = run(name, 'subscribe', relay.key)
      await answer('Allow')
      const approved = await pending
      checks.allowed = !!approved.endpoint && await run(name, 'permission') === 'granted'
      return approved
    }
    const subscribe = async (name, phase = name) => {
      const key = name === 'one' ? [...Buffer.from(relay.key, 'base64url')] : relay.key
      const result = await run(name, 'subscribe', key)
      if (!result?.endpoint || (!autopushPort && !relay.channels.has(result.endpoint))) throw Error('Could not register ' + name + ' with local relay (' + result?.failure + ')')
      checks[phase + '.subscription'] = result.instance && result.json && result.expirationTime === null && result.visible && result.applicationKey === relay.key
      checks[phase + '.keys'] = Buffer.from(result.keys.p256dh, 'base64url').length === 65 && Buffer.from(result.keys.auth, 'base64url').length === 16 && result.keys.p256dh !== relay.key
      if (!autopushPort) checks[phase + '.binding'] = relay.channels.get(result.endpoint).key === relay.key
      if (phase === name) {
        for (const operation of ['inspect', 'inspectInWorker']) {
          const report = await run(name, operation)
          if (!report || typeof report !== 'object') throw Error(operation + ' failed for ' + name + ' (' + report + ')')
          for (const [key, passed] of Object.entries(report)) checks[name + '.' + operation + '.' + key] = passed === true
        }
      }
      return result
    }
    const closeSite = async () => {
      await invoke('tab.close', { tabId })
      await until(() => page.isDestroyed(), 'closing site tab')
    }
    const deliver = async (subscription, name, payload) => {
      const id = payload?.id ?? 'empty'
      const count = posted.length
      const { ack } = await relay.send(subscription, payload)
      const receipt = relay.receipts.find(item => item.id === id)
      checks[id + '.delivered'] = ack?.code === 100 && ack.channelID === relay.channels.get(subscription.endpoint)?.id
      checks[id + '.waitUntil'] = ack?.receipts === count + 1 && ack.posts === count + 1 && receipt?.returned
      checks[id + '.worker'] = receipt?.scope === '/' + name + '/' && receipt.pushEvent && receipt.permission === 'granted' && receipt.endpoint === subscription.endpoint
      checks[id + '.data'] = payload === null ? receipt?.hasData === false : receipt?.hasData === true && receipt.text === true
      checks[id + '.display'] = posted.length === count + 1 && posted[count].body === (payload?.body ?? 'No payload')
    }

    const checkForwarding = async subscription => {
      const attached = (win, target) => win.contentView.children.some(view => view.webContents === target && view.getVisible())
      const owner = await until(() => req('electron').BaseWindow.getAllWindows().find(win => attached(win, page)), 'visible site tab')
      const visibility = globalThis.__testWindowVisibility(owner)
      await page.executeJavaScript(`navigator.serviceWorker.addEventListener('message', event => {
        if (event.isTrusted && event.data?.forward) window.forwarded = { id: event.data.id, script: event.source.scriptURL }
      })`)
      const forward = async (id, fallback, reject = false) => {
        const before = posted.length
        const { ack } = await relay.send(subscription, { id, forward: true, reject })
        checks[id + '.forwarded'] = ack?.code === 100 && ack.posts === before + Number(fallback)
        checks[id + '.fallback'] = fallback ? posted[before]?.body === 'This site has been updated in the background.' : posted.length === before
      }
      await forward('foreground', false)
      await forward('rejectedForeground', false, true)
      const message = await until(() => page.executeJavaScript("window.forwarded?.id === 'rejectedForeground' && window.forwarded"), 'foreground worker message')
      checks.foregroundClient = message.script === relay.origin + '/two/sw.js'
      visibility.covered = true
      await forward('existingNotice', false)
      await run('two', 'dismiss')
      await until(async () => !(await run('two', 'notifications')).length, 'dismiss existing alerts')
      const start = posted.length
      const race = await relay.send(subscription, { race: true, body: 'Still visible' })
      await until(() => posted.some(n => n.body === 'Still visible'), 'pending site alert')
      checks.noDoublePost = race.ack?.code === 100 && race.ack.posts === start + 1 && posted.length === start + 1 && posted[start].body === 'Still visible'
      await run('two', 'dismiss')
      await until(async () => !(await run('two', 'notifications')).length, 'dismiss site alert')
      await forward('covered', true, true)
      checks.fallbackHidden = !(await run('two', 'notifications')).length
      visibility.covered = false
      const sibling = http.createServer((_request, response) => response.end('<!doctype html><title>Different origin</title>'))
      await new Promise((resolve, reject) => sibling.once('error', reject).listen(0, '127.0.0.1', resolve))
      try {
        const url = 'http://127.0.0.1:' + sibling.address().port + '/'
        const id = await invoke('tab.new', { url })
        await until(async () => {
          const target = (await invoke('state.get')).tabs[id]?.webContentsId
          const wc = target && webContents.fromId(target)
          return wc && wc.getURL() === url && !wc.isLoading() && attached(owner, wc) && !attached(owner, page)
        }, 'other origin in front of subscribed tab')
        await forward('background', false)
        await invoke('tab.close', { tabId: id })
        await until(() => attached(owner, page), 'return to subscribed origin')
        await forward('restored', false)
      } finally {
        sibling.close()
        sibling.closeAllConnections()
      }
    }

    const stopSiteWorker = async () => {
      const workers = page.session.serviceWorkers
      const running = () => Object.entries(workers.getAllRunning()).find(([, info]) => info.scope === relay.origin + '/two/')
      if (!running()) await workers.startWorkerForScope(relay.origin + '/two/')
      const [versionId] = await until(running, 'second worker')
      page.debugger.attach('1.3')
      try {
        await page.debugger.sendCommand('ServiceWorker.enable')
        await page.debugger.sendCommand('ServiceWorker.stopWorker', { versionId })
        await until(() => !running(), 'second worker shutdown')
      } finally {
        page.debugger.detach()
      }
      await invoke('tab.new', { url: 'openarc://browser-settings/privacy/content/notifications' })
      await closeSite()
      checks.noSiteClients = !running() && !webContents.getAllWebContents().some(wc => wc.getURL().startsWith(relay.origin + '/'))
      return { running, versionId }
    }
    await open()
    const refused = run('one', 'subscribe', relay.key)
    await answer('Not Now')
    checks.refused = (await refused).failure === 'NotAllowedError' && await run('one', 'permission') === 'denied' && !relay.handshakes.length
    checks.denied = (await run('one', 'subscribe', relay.key)).failure === 'NotAllowedError' && !relay.handshakes.length
    await permission('ask', 'default')
    checks.emptyAtStart = (await run('one', 'notifications')).length === 0
    if (autopushPort) {
      // An explicitly supplied local upstream owns its own UAID, channels and delivery receipts.
      upstream = await loopbackProxy(process.env.OA_TEST_PUSH_URL)
      proxyChanged = true
      await page.session.setProxy({ mode: 'fixed_servers', proxyRules: 'http://' + upstream.address, proxyBypassRules: '<-loopback>;' + new URL(relay.origin).host })
      await page.session.closeAllConnections()
      const approved = await grant('two')
      const second = await subscribe('two')
      if (!upstream.connected()) throw Error('Upstream subscription bypassed the fixture tunnel')
      checks.sameSubscription = approved.endpoint === second.endpoint
      const submit = async (payload, id) => {
        const { status } = await relay.send(second, payload)
        if (status !== 201) throw Error('Local Autopush sender returned HTTP ' + status)
        const receipt = await until(() => relay.receipts.find(r => r.id === id), 'upstream delivery ' + id, 18000)
        checks[id + '.delivery'] = receipt.returned && receipt.scope === '/two/' && receipt.permission === 'granted' && receipt.endpoint === second.endpoint
        checks[id + '.contents'] = receipt.pushEvent && (payload ? receipt.hasData && receipt.text : !receipt.hasData) &&
          posted.some(n => n.body === (payload?.body ?? 'No payload'))
      }
      const { running, versionId } = await stopSiteWorker()
      await submit({ id: 'encrypted', body: 'OpenArc · नमस्ते · 你好' }, 'encrypted')
      checks.workerRestarted = running()?.[0] === versionId
      await open()
      checks.reopened = (await run('two', 'current'))?.endpoint === second.endpoint
      await submit(null, 'empty')
      checks.active = posted.length === 2 && (await run('two', 'notifications')).length === 2 && !(await run('one', 'notifications')).length
      // Cut only the browser's push socket. The sender can still reach the HTTP endpoint.
      upstream.disconnect()
      await until(() => !upstream.connected(), 'Autopush disconnect')
      await sleep(350)
      const queued = await relay.send(second, { id: 'queued', body: 'While disconnected' })
      const sendTopic = id => relay.send(second, { id, body: id }, undefined, { topic: 'unread' })
      const older = await sendTopic('earlier')
      const latest = await sendTopic('latest')
      const expired = await relay.send(second, { id: 'zero', body: 'Discard offline' }, undefined, { ttl: 0 })
      await sleep(250)
      checks.buffered = queued.status === 201 && relay.receipts.length === 2 && posted.length === 2
      upstream.resume()
      const receipt = await until(() => relay.receipts.find(r => r.id === 'queued'), 'stored push after reconnect', 18000)
      await until(() => relay.receipts.some(r => r.id === 'latest'), 'replaced topic after reconnect', 18000)
      checks.reconnected = upstream.connected() && receipt.scope === '/two/' && receipt.endpoint === second.endpoint && receipt.text
      await sleep(800)
      checks.topic = older.status === 201 && latest.status === 201 && !relay.receipts.some(r => r.id === 'earlier') && posted.some(n => n.body === 'latest')
      checks.expiredOffline = expired.status === 201 && !relay.receipts.some(r => r.id === 'zero')
      checks.singleReplay = posted.length === 4 && posted.some(n => n.body === 'While disconnected') && relay.receipts.length === 4 && (await run('two', 'current'))?.endpoint === second.endpoint
      const [removed, repeated] = await run('two', 'unsubscribe')
      checks.unsubscribed = removed && !repeated && await run('two', 'current') === null
      await sleep(500)
      checks.expired = [404, 410].includes((await relay.send(second, null)).status)
      // Restore Chromium's default loopback bypass for the two SDK sites, each on a fresh port.
      if (firebaseSdk) await page.session.setProxy({ mode: 'fixed_servers', proxyRules: 'http://' + upstream.address })
      const firebase = await testFirebase()
      return { checks, failed: Object.keys(checks).filter(name => !checks[name]), relay: 'local Autopush', notificationCenter: 'simulated', storage: 'in-memory tokens', firebase }
    }
    const session = page.session
    const url = relay.origin + '/connect'
    const hasCookie = async name => (await session.cookies.get({ url, name })).some(cookie => cookie.value === 'received')
    await session.cookies.set({ url, name: 'oaSite', value: 'fixture', path: '/connect', httpOnly: true, sameSite: 'lax' })
    const address = await relay.startProxy()
    proxyChanged = true
    await session.setProxy({ mode: 'fixed_servers', proxyRules: 'http://' + address, proxyBypassRules: '<-loopback>' })
    await session.closeAllConnections()
    checks.proxyRules = await session.resolveProxy(relay.url) === 'PROXY ' + address
    const control = new chromium.WebSocket(relay.url + '?control', { session, useSessionCookies: true })
    await until(() => control.readyState === chromium.WebSocket.CLOSED, 'cookie-enabled control WebSocket')
    checks.cookieControl = relay.handshakes.some(h => h.control && h.forwarded && h.cookie?.includes('oaSite=fixture')) && await hasCookie('oaControl')
    const approved = await grant('one')
    const first = await subscribe('one')
    checks.sameSubscription = approved.endpoint === first.endpoint
    const firstSockets = relay.handshakes.filter(h => !h.control)
    checks.proxyTunnel = firstSockets.length > 0 && firstSockets.every(h => h.forwarded)
    checks.cookieIsolation = firstSockets.every(h => h.cookie === undefined) && !await hasCookie('oaRelay')
    await invoke('settings.update', { proxy: { mode: 'direct', server: '' } })
    await until(() => relay.handshakes.some(h => h.resumed && !h.forwarded), 'direct relay reconnect after proxy change')
    const second = await subscribe('two')
    checks.reconnected = relay.handshakes.at(-1).resumed && !relay.handshakes.at(-1).forwarded && !relay.handshakes.at(-1).cookie && !await hasCookie('oaRelay')
    checks.independent = first.endpoint !== second.endpoint && first.keys.auth !== second.keys.auth && first.keys.p256dh !== second.keys.p256dh
    checks.sameKey = (await run('one', 'subscribe', relay.key)).endpoint === first.endpoint && relay.channels.size === 2
    const other = applicationServer()
    checks.differentKey = (await run('one', 'subscribe', other.key)).failure === 'InvalidStateError'
    const payload = { id: 'first', body: 'Novedad ☀️ · 你好 · नमस्ते', reject: true }
    checks.wrongSender = (await relay.send(first, payload, other)).status === 403 && posted.length === 0
    await deliver(first, 'one', payload)
    const rows = await run('one', 'notifications')
    checks.firstScope = rows.length === 1 && rows[0].scope === '/one/' && rows[0].id === 'first' && rows[0].tag === 'first'
    checks.otherScope = (await run('two', 'notifications')).length === 0
    const malformed = await relay.send(second, Buffer.from('not an encrypted Web Push record'))
    checks.rejectMalformed = malformed.ack?.code === 101 && posted.length === 1 && relay.receipts.length === 1
    const [removed, repeated] = await run('one', 'unsubscribe')
    checks.unsubscribe = removed === true && repeated === false && await run('one', 'current') === null
    await until(() => !relay.channels.has(first.endpoint), 'unsubscribe at relay')
    checks.expired = (await relay.send(first, payload)).status === 410
    checks.otherSubscription = (await run('two', 'current'))?.endpoint === second.endpoint
    checks.protectedStorage = vault.size > 0

    const { running, versionId } = await stopSiteWorker()
    await deliver(second, 'two', { id: 'background', body: 'While the tab is closed' })
    checks.workerRestarted = running()?.[0] === versionId
    await open()
    checks.reopened = (await run('two', 'current'))?.endpoint === second.endpoint
    await deliver(second, 'two', null)
    await checkForwarding(second)
    await permission('block', 'denied', 'revoke')
    await until(() => !relay.channels.has(second.endpoint), 'permission revocation at relay')
    checks.revoked = await run('two', 'current') === null && (await relay.send(second, payload)).status === 410
    await permission('allow', 'granted', 'regrant')
    const replacement = await subscribe('one', 'replacement')
    const workerOnly = await subscribe('two', 'workerOnly')
    checks.selfUnregistered = await run('two', 'unregisterInWorker') === true
    await until(() => !relay.channels.has(workerOnly.endpoint), 'worker self-unregistration at relay')
    checks.workerCleared = (await relay.send(workerOnly, null)).status === 410 && (await run('one', 'current'))?.endpoint === replacement.endpoint
    checks.newKeys = replacement.endpoint !== first.endpoint && replacement.keys.p256dh !== first.keys.p256dh
    checks.unregistered = await run('one', 'unregister') === true
    await until(() => !relay.channels.has(replacement.endpoint), 'unregistered worker removal at relay')
    checks.workerEndpointRemoved = (await relay.send(replacement, payload)).status === 410
    await page.executeJavaScript(setup)
    checks.freshAfterUnregister = await run('two', 'current') === null
    const final = await subscribe('two', 'beforeClear')
    await invoke('profile.clearData', { profileId: state.profiles[0].id, what: ['siteData'] })
    await until(() => !relay.channels.has(final.endpoint), 'site data removal at relay')
    checks.cleared = relay.channels.size === 0 && (await relay.send(final, payload)).status === 410
    await closeSite()
    await open()
    checks.freshRegistrations = await run('one', 'current') === null && await run('two', 'current') === null
    checks.noExtraNotification = posted.length === 5 && relay.receipts.length === 3
    const firebase = await testFirebase()
    return { checks, failed: Object.keys(checks).filter(key => checks[key] !== true), relay: 'loopback', notificationCenter: 'simulated', storage: 'in-memory tokens', firebase }
  } finally {
    delete process.env.OA_TEST_PUSH_URL
    delete process.env.OA_TEST_PUSH_ROUTE
    Object.assign(safeStorage, storage)
    Notification.prototype.close = close
    vault.clear()
    upstream?.close()
    relay?.close()
    if (proxyChanged) await invoke('settings.update', { proxy: state.settings.proxy })
  }
}
