// Optional website integration with the unmodified Firebase Web SDK. No Firebase credentials or live registration.
const { createHash, randomBytes } = require('node:crypto')
const { lstatSync, readFileSync } = require('node:fs')
const { createServer } = require('node:http')
const { join } = require('node:path')

const version = '13.5.1'
const sha256 = {
  'firebase-app.js': '5e91c45ba27eba8764731a071d7892413bd3aede7d5ea3ad718bbb82c61b9115',
  'firebase-messaging.js': 'b66f2866c730df1789eeb6ac4f8034d8942f0e95d766725e9522d3068640b62a',
  'firebase-app-compat.js': 'b25844a79541101c28cdff8c66d5e1c8ea238c2c479f3558508320d44cd272d5',
  'firebase-messaging-compat.js': '6a3e29779a0e72c6b718f39e350e8765d0eead3c74dc3f31f148a5286caf7046'
}

function loadSdk(directory) {
  const scripts = new Map()
  for (const [name, pin] of Object.entries(sha256)) {
    const path = join(directory, name)
    const info = lstatSync(path)
    if (!info.isFile() || info.size > 200000) throw Error('Expected a local SDK script for ' + name)
    const bytes = readFileSync(path)
    if (createHash('sha256').update(bytes).digest('hex') !== pin) throw Error('Expected Firebase ' + version + ' for ' + name)
    scripts.set('/' + name, bytes)
  }
  return scripts
}

function installPage(app, sdk, config, method, vapidKey) {
  const probe = { version: app.SDK_VERSION, installations: 0, registrations: 0, unexpected: 0, messages: [] }
  window.probe = probe
  // Never forward a request. Only the installation gets a synthetic local response.
  // Refuse the registration after inspecting what the SDK would have submitted.
  window.fetch = async (input, options) => {
    const request = new Request(input, options)
    const origin = new URL(request.url).origin
    if (request.method === 'POST' && origin === 'https://firebaseinstallations.googleapis.com') {
      probe.installations++
      const { fid } = await request.json()
      return Response.json({ fid, refreshToken: 'local-only', authToken: { token: 'local-only', expiresIn: '7200s' } })
    }
    if (request.method === 'POST' && origin === 'https://fcmregistrations.googleapis.com') {
      probe.registrations++
      probe.web = (await request.json()).web
      return Response.json({ error: { message: 'offline fixture' } }, { status: 403 })
    }
    probe.unexpected++
    throw Error('Unexpected SDK request')
  }
  window.subscribe = async () => {
    probe.supported = await sdk.isSupported()
    const messaging = sdk.getMessaging(app.initializeApp(config))
    sdk.onMessage(messaging, payload => probe.messages.push(payload))
    if (method === 'register') sdk.onRegistered(messaging, () => { probe.registered = true })
    try {
      await sdk[method](messaging, { vapidKey })
      probe.registered = true
    } catch (error) {
      if (!error.message.includes('offline fixture')) throw error
      probe.failure = error.code
    }
    const registration = await navigator.serviceWorker.getRegistration('/firebase-cloud-messaging-push-scope')
    probe.scope = registration?.scope
    probe.subscription = (await registration?.pushManager.getSubscription())?.toJSON()
    return probe
  }
}

function installWorker(config) {
  importScripts('/firebase-app-compat.js', '/firebase-messaging-compat.js')
  firebase.initializeApp(config)
  firebase.messaging().onBackgroundMessage(async payload => {
    if (payload.data?.id !== 'background' || payload.notification?.title !== 'Local Firebase fixture') throw Error('Wrong SDK callback payload')
    const result = await fetch('/background', { method: 'POST' })
    if (!result.ok) throw Error('Missing loopback receipt')
  })
}

async function run({ req, directory, relay, invoke, until, posted, checks, autopushPort }) {
  // The local upstream service exposes HTTP acceptance. Only the simulated peer exposes the browser's protocol acknowledgment.
  const accepted = result => result.status === 201 && (autopushPort !== undefined || result.ack?.code === 100)
  const { BaseWindow, webContents } = req('electron')
  const scripts = loadSdk(directory)
  const config = { apiKey: 'local-only', projectId: 'openarc-fixture', messagingSenderId: '000000000001', appId: '1:000000000001:web:local-only' }
  const nonce = randomBytes(18).toString('base64')
  const map = { imports: { ['https://www.gstatic.com/firebasejs/' + version + '/firebase-app.js']: '/firebase-app.js' } }
  const html = '<!doctype html><title>OpenArc offline Firebase fixture</title><script type="importmap" nonce="' + nonce + '">' +
    JSON.stringify(map) + '</script><script type="module" src="/page.js"></script>'
  scripts.set('/firebase-messaging-sw.js', '(' + installWorker.toString() + ')(' + JSON.stringify(config) + ')')
  // Firebase recommends keeping these two registration flows separate. Each gets its own origin and IndexedDB.
  for (const method of ['register', 'getToken']) {
    const prefix = 'firebase.' + method + '.'
    const args = [config, method, relay.key].map(value => JSON.stringify(value)).join(', ')
    scripts.set('/page.js', "import * as app from '/firebase-app.js'\nimport * as sdk from '/firebase-messaging.js'\n(" + installPage.toString() + ')(app, sdk, ' + args + ')')
    let origin
    let receipts = 0
    const server = createServer((request, response) => {
      if ('http://' + request.headers.host !== origin) return response.writeHead(400).end()
      response.setHeader('Content-Security-Policy', "default-src 'none'; script-src 'self' 'nonce-" + nonce + "'; worker-src 'self'; connect-src 'self'")
      if (request.method === 'POST' && request.url === '/background') {
        receipts++
        return response.writeHead(204).end()
      }
      if (request.method === 'GET') {
        if (request.url === '/') return response.writeHead(200, { 'Content-Type': 'text/html' }).end(html)
        if (scripts.has(request.url)) return response.writeHead(200, { 'Content-Type': 'application/javascript' }).end(scripts.get(request.url))
      }
      response.writeHead(404).end()
    })
    await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve))
    try {
      origin = 'http://127.0.0.1:' + server.address().port
      const tabId = await invoke('tab.new', { url: origin + '/' })
      const page = await until(async () => {
        const id = (await invoke('state.get')).tabs[tabId]?.webContentsId
        const wc = id && webContents.fromId(id)
        return wc && wc.getURL() === origin + '/' && !wc.isLoading() && wc
      }, 'local Firebase site')
      const win = await until(() => BaseWindow.getAllWindows().find(w => w.contentView.children.some(view => view.webContents === page && view.getVisible())), 'active Firebase site')
      globalThis.__testWindowVisibility(win)
      page.setBackgroundThrottling(false)
      await invoke('site.setPermission', { tabId, permission: 'notifications', setting: 'allow' })
      await until(() => page.executeJavaScript('Notification.permission === "granted" && document.visibilityState === "visible"'), 'visible granted site')
      const report = await page.executeJavaScript('window.subscribe()', true)
      const { web, subscription } = report
      checks[prefix + 'supported'] = report.version === version && report.supported === true
      checks[prefix + 'offline'] = report.installations === 1 && report.registrations === 1 && !report.unexpected && !report.registered &&
        report.failure === (method === 'register' ? 'messaging/fid-registration-failed' : 'messaging/token-subscribe-failed')
      checks[prefix + 'subscription'] = report.scope === origin + '/firebase-cloud-messaging-push-scope' && web?.origin === new URL(origin).host &&
        web?.applicationPubKey === relay.key && web?.endpoint === subscription?.endpoint && web?.auth === subscription?.keys.auth &&
        web?.p256dh === subscription?.keys.p256dh && (autopushPort
          ? web?.endpoint?.startsWith('http://127.0.0.1:' + autopushPort + '/wpush/v2/')
          : relay.channels.get(web?.endpoint)?.key === relay.key)
      if (!checks[prefix + 'subscription']) throw Error('SDK registration does not match the loopback subscription')
      const before = posted.length
      const send = id => relay.send(subscription, { from: config.messagingSenderId, data: { id }, notification: { title: 'Local Firebase fixture', body: id } })
      const foreground = await send('foreground')
      await until(() => page.executeJavaScript('probe.messages.length'), 'Firebase onMessage')
      const messages = await page.executeJavaScript('probe.messages')
      checks[prefix + 'foreground'] = accepted(foreground) && messages.length === 1 && messages[0].data?.id === 'foreground' &&
        messages[0].notification?.body === 'foreground' && !receipts && posted.length === before
      const workers = page.session.serviceWorkers
      const running = () => Object.entries(workers.getAllRunning()).find(([, info]) => info.scope === report.scope)
      const [versionId] = await until(running, 'Firebase worker after foreground delivery')
      page.debugger.attach('1.3')
      try {
        await page.debugger.sendCommand('ServiceWorker.enable')
        await page.debugger.sendCommand('ServiceWorker.stopWorker', { versionId })
        await until(() => !running(), 'Firebase worker shutdown')
      } finally {
        page.debugger.detach()
      }
      await invoke('tab.close', { tabId })
      await until(() => page.isDestroyed(), 'closing Firebase site')
      const noSiteClients = () => !webContents.getAllWebContents().some(wc => wc.getURL().startsWith(origin + '/'))
      checks[prefix + 'workerStopped'] = !running() && noSiteClients()
      if (!checks[prefix + 'workerStopped']) throw Error('Expected a stopped Firebase worker and no open site tabs')
      const background = await send('background')
      await until(() => receipts && posted.length > before, 'Firebase onBackgroundMessage and banner')
      checks[prefix + 'workerRestarted'] = running()?.[0] === versionId && noSiteClients()
      checks[prefix + 'background'] = accepted(background) && receipts === 1 && posted.length === before + 1 &&
        posted[before].title === 'Local Firebase fixture' && posted[before].body === 'background'
    } finally {
      server.close()
      server.closeAllConnections()
    }
  }
  return { version, registration: 'intercepted and rejected locally', delivery: 'encrypted loopback only', visibility: 'simulated' }
}

module.exports = { loadSdk, run }
