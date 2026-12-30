// Explicit live fixture only. Chrome owns the outer subscription and its encryption keys.
// The inner payload stays encrypted until it reaches OpenArc's own test subscription.
import { execFile, spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir, userInfo } from 'node:os'
import { join } from 'node:path'
import { setTimeout as wait } from 'node:timers/promises'
import { promisify } from 'node:util'
import { assertChromeHome, chromeBinary, chromeProfile } from './ext-conformance/fixture.mjs'
import { commandChannel } from './ext-conformance/debugger.mjs'
import { assertTestProfile } from './test-profile.mjs'
import sender from './push-reference.cjs'

export function receiverOptions(kind, names, env) {
  if (names.length !== 1 || !['push-signops', 'push-playground', 'push-magicbell'].includes(names[0]) ||
      !['stable', 'testing'].includes(kind) || env.OA_CHROME_NOTIFICATIONS !== '1' || env.CI ||
      env.SSLKEYLOGFILE || env.NODE_DEBUG || env.NODE_TLS_REJECT_UNAUTHORIZED === '0' || env.ECE_KEYLOG) {
    throw Error('Live receiving requires one public push demo, a safe local environment and OA_CHROME_NOTIFICATIONS=1')
  }
  return kind === 'testing' ? { kind, binary: chromeBinary(env.CFT) } : { kind }
}

async function executable(options) {
  if (options.kind === 'testing') return chromeBinary(options.binary)
  if (options.kind !== 'stable' || process.platform !== 'darwin' || options.binary) throw Error('Expected installed Chrome')
  assertChromeHome(process.env.HOME, userInfo().homedir)
  const app = '/Applications/Google Chrome.app'
  const binary = join(app, 'Contents/MacOS/Google Chrome')
  if (realpathSync(binary) !== binary) throw Error('Expected a standard Chrome installation')
  const requirement = '=identifier "com.google.Chrome" and anchor apple generic and certificate leaf[subject.OU] = "EQHXZ8M8AV"'
  const verify = promisify(execFile)
  await verify('/usr/bin/codesign', ['--verify', '--deep', '-R', requirement, app], { timeout: 20000 })
  await verify('/usr/sbin/spctl', ['--assess', '--type', 'execute', app], { timeout: 20000 })
  return binary
}

function receive(token) {
  self.addEventListener('push', event => {
    if (!event.isTrusted) return
    event.waitUntil((async () => {
      const clients = await self.clients.matchAll({ type: 'window', includeUncontrolled: true })
      await self.registration.showNotification('OpenArc delivery test', { tag: 'openarc-test', silent: true })
      for (const notification of await self.registration.getNotifications({ tag: 'openarc-test' })) notification.close()
      const response = await fetch(new URL('received', self.registration.scope), {
        method: 'POST', credentials: 'omit', redirect: 'error', cache: 'no-store',
        headers: { 'X-Test-Receiver': token, 'X-Test-Clients': String(clients.length) },
        body: event.data?.arrayBuffer()
      })
      if (!response.ok) throw Error('Delivery failed')
    })())
  })
}

async function subscribe(scope, key) {
  if (Notification.permission !== 'granted' || (await navigator.serviceWorker.getRegistrations()).length) throw Error()
  const reg = await navigator.serviceWorker.register(scope + 'worker.js', { scope })
  if (reg.scope !== new URL(scope, location.origin).href || await reg.pushManager.getSubscription()) throw Error()
  const start = Date.now()
  while (reg.active?.state !== 'activated') {
    if (Date.now() - start > 10000) throw Error()
    await new Promise(resolve => setTimeout(resolve, 50))
  }
  const applicationServerKey = Uint8Array.from(atob(key.replaceAll('-', '+').replaceAll('_', '/')), char => char.charCodeAt(0))
  const sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey })
  const bound = new Uint8Array(sub.options.applicationServerKey)
  if ((await reg.pushManager.getSubscription())?.endpoint !== sub.endpoint || bound.length !== applicationServerKey.length ||
      bound.some((byte, i) => byte !== applicationServerKey[i])) throw Error()
  return sub.toJSON()
}

async function remove(scope) {
  const reg = await navigator.serviceWorker.getRegistration(scope)
  if (reg?.scope !== new URL(scope, location.origin).href) return false
  const sub = await reg.pushManager.getSubscription()
  if (sub && (!await sub.unsubscribe() || await reg.pushManager.getSubscription())) return false
  return reg.unregister()
}

function chrome(binary, profile) {
  assertTestProfile(profile)
  const child = spawn(binary, [
    '--headless=new', '--use-mock-keychain', '--password-store=basic', '--oa-isolated-test', '--user-data-dir=' + profile,
    '--remote-debugging-pipe', '--no-first-run', '--no-default-browser-check', '--mute-audio', 'about:blank'
  ], { stdio: ['ignore', 'ignore', 'ignore', 'pipe', 'pipe'] })
  const commands = commandChannel(text => child.stdio[3].write(text + '\0'))
  const terminate = () => { if (child.exitCode === null && child.signalCode === null) child.kill() }
  process.once('exit', terminate)
  const exited = new Promise(resolve => child.once('close', () => {
    process.off('exit', terminate)
    resolve()
  }))
  child.once('error', commands.close)
  child.once('exit', commands.close)
  child.stdio[3].on('error', commands.close)
  child.stdio[4].on('error', commands.close)
  let buffered = ''
  child.stdio[4].setEncoding('utf8')
  child.stdio[4].on('data', chunk => {
    buffered += chunk
    for (let i = buffered.indexOf('\0'); i >= 0; i = buffered.indexOf('\0')) {
      commands.got(buffered.slice(0, i))
      buffered = buffered.slice(i + 1)
    }
  })
  return {
    send: commands.send,
    async close() {
      await commands.send('Browser.resetPermissions', {}, undefined, 2000).catch(() => {})
      await commands.send('Browser.close', {}, undefined, 2000).catch(() => {})
      const stop = setTimeout(terminate, 4000)
      try { await exited } finally { clearTimeout(stop) }
    }
  }
}

async function controller(send, url) {
  const { targetId } = await send('Target.createTarget', { url: 'about:blank' })
  const target = (await send('Target.attachToTarget', { targetId, flatten: true })).sessionId
  const call = async (fn, ...args) => {
    const result = await send('Runtime.evaluate', {
      expression: '(async()=>{if(location.href!==' + JSON.stringify(url) + ')throw Error();return (' + fn.toString() + ')(...' + JSON.stringify(args) + ')})()',
      userGesture: true, returnByValue: true, awaitPromise: true
    }, target, 65000)
    if (result.exceptionDetails) throw Error('Chrome receiver failed at ' + fn.name)
    return result.result.value
  }
  await send('Page.navigate', { url }, target)
  const deadline = Date.now() + 10000
  while (!await call(() => document.readyState === 'complete').catch(() => false)) {
    if (Date.now() > deadline) throw Error('Chrome test page did not start')
    await wait(80)
  }
  return { call, close: () => send('Target.closeTarget', { targetId }) }
}

// Accept one exact body, once, from the test worker after its last page has closed.
export function envelope(bytes) {
  if (!Buffer.isBuffer(bytes) || bytes.length < 103 || bytes.length > 2800) throw Error('Expected bounded encrypted test data')
  const challenge = Buffer.from(JSON.stringify({ nonce: randomBytes(24).toString('base64url'), data: bytes.toString('base64url') }))
  let sent = false
  let received
  let count = 0
  return {
    challenge,
    start() {
      if (sent) throw Error('Already sent')
      sent = true
    },
    accept(body, clients) {
      if (!sent || clients !== '0' || !challenge.equals(body)) return false
      if (++count !== 1) return false
      received = Buffer.from(JSON.parse(body.toString()).data, 'base64url')
      return true
    },
    get count() { return count },
    get received() { return received }
  }
}

export async function viaChrome(options, bytes) {
  if (!process.versions.electron || process.env.OA_TEST_WINDOW !== 'desktop' ||
      !/^ws:\/\/127\.0\.0\.1:\d+\/connect$/.test(process.env.OA_TEST_PUSH_URL)) throw Error('Requires the isolated OpenArc test relay')
  if (process.env.SSLKEYLOGFILE || process.env.NODE_DEBUG || process.env.NODE_TLS_REJECT_UNAUTHORIZED === '0') throw Error('Disable diagnostic logging and insecure TLS')
  const proof = envelope(bytes)
  const binary = await executable(options)
  const test = sender.fixture()
  test.challenge = proof.challenge
  const path = test.scope
  const scope = path + 'receive/'
  let origin, browser, deliveryError, route, version, controllerPage, subscribed, removed = false
  const server = createServer({ headersTimeout: 5000, requestTimeout: 10000, keepAliveTimeout: 2000 }, async (req, res) => {
    const finish = (code, type, body) => {
      res.writeHead(code, {
        'Cache-Control': 'no-store', 'Content-Type': type || 'text/plain', 'X-Content-Type-Options': 'nosniff',
        'Content-Security-Policy': "default-src 'none'; connect-src 'self'; worker-src 'self'; script-src 'self'; frame-ancestors 'none'"
      })
      res.end(body)
    }
    if ('http://' + req.headers.host !== origin) return finish(404)
    if (req.url === path && req.method === 'GET') return finish(200, 'text/html', '<!doctype html><title>Isolated push receiver</title>')
    if (req.url === scope + 'worker.js' && req.method === 'GET' && req.headers['sec-fetch-dest'] === 'serviceworker') {
      return finish(200, 'application/javascript', '(' + receive.toString() + ')(' + JSON.stringify(test.csrf) + ')')
    }
    if (req.url !== scope + 'received' || req.method !== 'POST' || req.headers.origin !== origin || req.headers['x-test-receiver'] !== test.csrf) return finish(403)
    try {
      let body = Buffer.alloc(0)
      for await (const chunk of req) {
        if (body.length + chunk.length > 4096) throw Error()
        body = Buffer.concat([body, chunk])
      }
      if (!proof.accept(body, req.headers['x-test-clients'])) throw Error()
      return finish(204)
    } catch {
      deliveryError = true
      return finish(400)
    }
  })
  const root = mkdtempSync(join(tmpdir(), 'oa-chrome-push-'))
  try {
    await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve))
    origin = 'http://127.0.0.1:' + server.address().port
    browser = chrome(binary, chromeProfile(join(root, 'profile')))
    const { send } = browser
    version = (await send('Browser.getVersion')).product
    await send('Browser.setDownloadBehavior', { behavior: 'deny' })
    await send('Browser.setPermission', { origin, permission: { name: 'notifications' }, setting: 'granted' })
    controllerPage = await controller(send, origin + path)
    try {
      const subscription = await controllerPage.call(subscribe, scope, test.key)
      subscribed = true
      route = sender.pushRoute(subscription.endpoint)
      if (!route || options.kind === 'stable' && route !== 'production') throw Error('Expected a verified Google route')
      const request = sender.prepare(test, subscription)
      await controllerPage.close()
      controllerPage = undefined
      proof.start()
      const status = await sender.send(request, fetch).catch(() => { throw Error('Google test send failed') })
      if (status !== 201) throw Error('Google sender HTTP ' + status)
      const deadline = Date.now() + 40000
      while (!deliveryError && !proof.received && Date.now() < deadline) await wait(80)
      if (deliveryError || !proof.received?.equals(bytes)) throw Error('Google accepted but the worker did not verify the message with zero clients')
    } finally {
      if (subscribed) {
        controllerPage ||= await controller(send, origin + path)
        removed = await controllerPage.call(remove, scope)
      }
    }
  } finally {
    try { await browser?.close() } finally {
      server.close()
      server.closeAllConnections()
      rmSync(root, { recursive: true, force: true, maxRetries: 4 })
    }
  }
  if (!removed || deliveryError || proof.count !== 1) throw Error('Chrome cleanup or single delivery check failed')
  return { bytes: proof.received, route, version }
}
