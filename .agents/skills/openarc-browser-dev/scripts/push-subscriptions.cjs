// Real Web Push messages and disposable keys, with no sockets, browser, or system credentials.
const assert = require('node:assert/strict')
const { createECDH, randomBytes, randomUUID } = require('node:crypto')
const { EventEmitter } = require('node:events')
const { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } = require('node:fs')
const { tmpdir } = require('node:os')
const { join } = require('node:path')
const ts = require('typescript')
delete process.env.ECE_KEYLOG
const { encrypt } = require('http_ece')
const google = require('./chromium-push-fixture.cjs')
const secretsOver = require('./secrets-fixture.cjs')
const { settle } = secretsOver
const compiled = ts.transpileModule(readFileSync('src/main/webPushSubscriptions.ts', 'utf8'), {
  compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS }
}).outputText
const provider = { relay: 'wss://push.example.test/ws', origin: 'https://endpoint.example.test' }
const scope = 'https://site.example.test/first/'
const second = 'https://site.example.test/second/'
const third = 'https://other.example.test/'
const serverKey = () => createECDH('prime256v1').generateKeys('base64url')
const key = serverKey()
const vault = new Map()

async function harness(file, { isolated = false, packaged = false, config = provider, env = {}, denied = new Set(), locked = false, start = true, holdRemoval = false, relay } = {}) {
  const session = relay?.session ?? {}
  const calls = []
  const instances = []
  const messages = []
  const safeStorage = {
    isEncryptionAvailable: () => !locked,
    encryptString(value) {
      assert(!locked)
      const bytes = randomBytes(32)
      vault.set(bytes.toString('hex'), value)
      return bytes
    },
    decryptString(bytes) {
      assert(!locked)
      const value = vault.get(bytes.toString('hex'))
      assert(value)
      return value
    }
  }
  class PushTransport {
    closed = false
    removed = []
    constructor(url, identity, onIdentity, deliver, profile) {
      assert.equal(profile, session)
      Object.assign(this, { url, identity, onIdentity, deliver })
      instances.push(this)
    }
    start() {
      if (this.identity) return
      this.identity = randomUUID()
      this.onIdentity(this.identity, false)
    }
    register(channel, applicationServerKey) {
      this.start()
      return new Promise((resolve, reject) => {
        calls.push({ channel, key: applicationServerKey, accept: (endpoint = provider.origin + '/' + channel) => resolve(endpoint), reject })
      })
    }
    unregister(channel) { this.removed.push(channel) }
    drain(done) {
      this.drained = done
      if (!holdRemoval) this.close()
    }
    close() {
      this.closed = true
      this.drained?.()
      this.drained = undefined
    }
  }
  const api = {}
  const imports = {
    electron: { app: { isPackaged: packaged } }, './secrets': secretsOver(safeStorage), './webPushTransport': { PushTransport: relay?.PushTransport ?? PushTransport },
    './vaultIsolation': { isolatedTestVault: isolated }, './chromiumPushProtocol': google.protocol,
    './chromiumPushTransport': { ChromiumPushTransport: relay?.ChromiumPushTransport }
  }
  // The receiver needs only its own profile, encryption and transport. Never fall
  // through to a process launcher or a reference browser fixture in these tests.
  const load = id => {
    if (Object.hasOwn(imports, id)) return imports[id]
    assert(['node:crypto', 'node:fs', 'node:path', 'http_ece'].includes(id), 'Unexpected push dependency ' + id)
    return require(id)
  }
  Function('exports', 'require', 'process', '__OPENARC_PUSH__', compiled)(api, load, { env }, config)
  assert.equal(api.webPushBuiltIn, !!config)
  if (packaged) assert.equal(api.webPushConfigured(), !isolated && !!config)
  const dispatch = async (scope, event, signal) => {
    messages.push({ scope, event })
    if (signal && h.hold) return h.hold(signal)
    return !h.drop
  }
  const store = new api.PushSubscriptions(file, origin => denied.has(origin) ? 'denied' : 'granted', dispatch, session)
  const h = {
    store, calls, instances, messages, denied, safeStorage, session, PushSubscriptions: api.PushSubscriptions,
    lock: () => { locked = true }, unlock: () => { locked = false },
    get client() { return instances.at(-1) },
    sub: (name = scope, appKey = key) => store.request(name, { scope: name, op: 'subscribe', key: appKey }),
    get: (name = scope) => store.request(name, { scope: name, op: 'get' }),
    unsubscribe: (name, endpoint) => store.request(name, { scope: name, op: 'unsubscribe', endpoint })
  }
  if (start) void store.start()
  await settle()
  return h
}

function seal(subscription, message, version = 'aes128gcm') {
  const privateKey = createECDH('prime256v1')
  const dh = privateKey.generateKeys('base64url')
  const headers = { encoding: version }
  const salt = randomBytes(16).toString('base64url')
  if (version === 'aesgcm') {
    headers.crypto_key = 'keyid=sender;dh=' + dh
    headers.encryption = 'keyid=sender;salt=' + salt + ';rs=4096'
  }
  const body = encrypt(message, { version, privateKey, salt, dh: subscription.p256dh, authSecret: subscription.auth })
  return [body.toString('base64url'), headers]
}

async function checkStandaloneReceiver(file) {
  const { server } = require('./push-transport.cjs')
  const uaid = randomUUID().replaceAll('-', '')
  const env = { OA_CHROME_NOTIFICATIONS: '1', CFT: '/nonexistent', OA_TEST_WINDOW: 'desktop', OA_TEST_PUSH_URL: 'ws://127.0.0.1:31500/connect' }
  const first = server({ url: provider.relay })
  const active = await harness(file, { packaged: true, env, relay: first })
  const pending = active.sub()
  await settle()
  first.ws.hello(uaid)
  const { channelID, messageType } = first.ws.sent.at(-1)
  assert.equal(messageType, 'register')
  const endpoint = provider.origin + '/wpush/v2/standalone'
  first.ws.receive({ messageType, status: 200, channelID, pushEndpoint: endpoint })
  const { subscription } = await pending
  assert.equal(subscription.endpoint, endpoint)
  active.store.dispose()
  first.checkClosed()

  // A build with no configured service must leave the saved registration alone.
  const disabled = await harness(file, { packaged: true, env, config: null })
  assert.deepEqual(await disabled.sub(), { error: 'NotSupportedError' })
  assert.equal(disabled.instances.length, 0)
  disabled.store.dispose()

  const relay = server({ url: provider.relay })
  const restored = await harness(file, { packaged: true, env, relay })
  relay.ws.hello(uaid)
  assert.deepEqual(relay.ws.sent, [{ messageType: 'hello', use_webpush: true, uaid }])
  assert.deepEqual(await restored.get(), { subscription })
  const bytes = randomBytes(64)
  const [data, headers] = seal(subscription, bytes)
  const message = { messageType: 'notification', channelID, version: 'after-restart', data, headers }
  relay.ws.receive(message)
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(restored.messages.map(({ scope, event }) => ({ scope, event })), [{ scope, event: { type: 'push', payload: bytes.toString('base64') } }])
  assert.deepEqual(relay.ws.sent.at(-1), { messageType: 'ack', updates: [{ channelID, version: message.version, code: 100 }] })
  restored.store.dispose()
  relay.checkClosed()
}

async function checkGoogle(file) {
  const { config, tick, packet } = google
  const env = { OA_TEST_WINDOW: 'desktop', OA_TEST_PUSH_ROUTE: 'google' }
  const isolated = await harness(file, { isolated: true, packaged: true, config, env })
  assert.deepEqual(await isolated.sub(), { error: 'NotSupportedError' })
  isolated.store.dispose()
  const relay = google.provider()
  const h = await harness(file, { packaged: true, config, relay })
  relay.ready(true)
  assert.equal(relay.checks, 0)
  relay.ready(false)
  const pending = h.sub()
  await settle()
  const duplicate = h.sub()
  await settle()
  await tick()
  assert.equal(relay.checks, 0)
  relay.faults.push('Error=PHONE_REGISTRATION_ERROR')
  relay.ready(true)
  const { subscription } = await pending
  assert.deepEqual(await duplicate, { subscription })
  assert.equal(relay.checks, 1)
  assert.equal(relay.operations.length, 2)
  const first = relay.operations[0]
  assert.equal(first.toString(), relay.operations[1].toString())
  assert.equal(first.get('app'), 'com.openarc.browser')
  assert.equal(first.get('gmsv'), '156')
  assert.equal(first.get('scope'), 'GCM')
  assert.equal(first.get('sender'), key)
  assert.match(first.get('X-subtype'), /^wp:https:\/\/site\.example\.test\/#[-A-F0-9]{33}-V2$/)
  assert.match(first.get('appid'), /^[a-zA-Z0-9_-]{11}$/)
  assert(!first.toString().includes('first'))
  assert.match(subscription.endpoint, /^https:\/\/fcm\.googleapis\.com\/wp\//)
  assert.deepEqual(Object.keys(subscription).sort(), ['auth', 'endpoint', 'key', 'p256dh'])
  const { subscription: other } = await h.sub(second)
  assert.notEqual(first.get('appid'), relay.operations[2].get('appid'))
  assert.notEqual(first.get('X-subtype'), relay.operations[2].get('X-subtype'))
  const initial = readFileSync(file)
  h.store.dispose()
  relay.closed()

  const disabled = await harness(file, { config: null, env })
  assert.deepEqual(await disabled.sub(), { error: 'NotSupportedError' })
  disabled.store.dispose()
  assert.deepEqual(readFileSync(file), initial)
  const empty = await harness(file, { config: provider, env })
  assert.deepEqual(await empty.get(), {})
  empty.store.dispose()
  assert.deepEqual(readFileSync(file), initial)

  const next = google.provider()
  next.ready(true)
  const restored = await harness(file, { packaged: true, config, relay: next })
  assert.deepEqual(await restored.get(), { subscription })
  await tick()
  assert.equal(next.operations.length, 0)
  assert.deepEqual(next.logins, relay.logins)
  const message = randomBytes(710)
  const [cipher] = seal(subscription, message)
  const incoming = packet(first, 'entry', cipher)
  const otherPacket = packet(relay.operations[2], 'entry2', seal(other, message)[0])
  const receive = data => next.socket.emit('data', data)
  const original = next.socket
  receive(google.frame(8, Buffer.from([10, 255])))
  assert(!original.destroyed)
  for (const byte of incoming) receive(Buffer.from([byte]))
  receive(Buffer.concat([incoming, otherPacket]))
  await tick()
  assert.deepEqual(restored.messages.map(m => m.scope), [scope, second])
  assert(restored.messages.every(m => m.event.payload === message.toString('base64')))
  assert.equal(next.socket.sent.at(-1)[0], 7)
  receive(google.frame(0, Buffer.alloc(0)))
  assert.equal(next.socket.sent.at(-1)[0], 1)
  const bad = new URLSearchParams(first)
  bad.set('sender', serverKey())
  receive(packet(bad, 'wrong-sender', cipher))
  bad.set('sender', key)
  bad.set('X-subtype', first.get('X-subtype').replace('site.', 'other.'))
  receive(packet(bad, 'wrong-origin', cipher))
  receive(packet(first, 'wrong-product', cipher, 'aes128gcm', 'com.other.test'))
  receive(packet(first, 'other-payload', seal(other, message)[0]))
  await tick()
  assert.equal(restored.messages.length, 2)
  const socket = next.socket
  next.ready(false)
  assert(socket.destroyed)
  next.ready(true)
  await tick()
  assert.notEqual(next.socket, socket)
  assert.equal(next.checks, 1)
  receive(incoming)
  await tick()
  assert.equal(restored.messages.length, 2)
  let release, firstSignal
  restored.hold = signal => new Promise(resolve => {
    if (!release) {
      firstSignal = signal
      release = () => resolve(!signal.aborted)
    }
    else resolve(true)
  })
  receive(packet(first, 'first', cipher))
  receive(packet(first, 'second', cipher))
  receive(packet(relay.operations[2], 'parallel', seal(other, message)[0]))
  await tick()
  assert.deepEqual(restored.messages.slice(2).map(m => m.scope), [scope, second])
  assert.deepEqual(await restored.unsubscribe(scope, subscription.endpoint), { success: true })
  assert(firstSignal.aborted)
  release()
  await tick()
  assert.equal(restored.messages.length, 4)
  assert.equal(next.operations[0].get('delete'), 'true')
  assert.equal(next.operations[0].get('appid'), first.get('appid'))
  assert.deepEqual(await restored.get(second), { subscription: other })
  next.fire(15 * 60000)
  assert.equal(next.socket.sent.at(-1)[0], 0)
  next.fire(15000)
  assert(next.socket.destroyed)
  next.fire(1500, 2000)
  await tick()
  assert(!next.socket.destroyed)
  next.reset = true
  next.fire(47 * 3600000, 48 * 3600000)
  await tick()
  assert.equal(restored.messages.at(-1).event.type, 'pushsubscriptionchange')
  assert.deepEqual(await restored.get(second), {})
  restored.store.dispose()
  next.closed()

  // A server that accepts each login and hangs up must not be retried at full speed.
  const flaky = google.provider()
  flaky.ready(true)
  const patient = await harness(file, { config, relay: flaky })
  await patient.sub()
  for (const step of [1, 2, 4, 8, 16, 32, 64, 64]) {
    assert(!flaky.socket.destroyed)
    flaky.socket.destroy()
    const longest = Math.min(120000, 2000 * step)
    flaky.fire(longest * 0.75, longest)
    await tick()
  }
  // One that held for a while starts over.
  flaky.fire(15 * 60000)
  flaky.socket.destroy()
  flaky.fire(1500, 2000)
  await tick()
  assert(!flaky.socket.destroyed)
  await patient.store.clear()
  patient.store.dispose()
  flaky.closed()

  const late = google.provider()
  late.ready(true)
  late.hold = new Promise(resolve => { release = resolve })
  const fresh = await harness(file, { config, relay: late })
  const cancelled = fresh.sub()
  await settle()
  await tick()
  assert.equal(late.operations.length, 1)
  await fresh.store.clear()
  assert.deepEqual(await cancelled, { error: 'AbortError' })
  release()
  await tick()
  assert.equal(late.operations[1].get('delete'), 'true')
  assert.equal(late.operations[1].get('appid'), late.operations[0].get('appid'))
  assert(!existsSync(file))
  fresh.store.dispose()
  late.closed()
}

async function checkRegistrationCleanup(file) {
  const relay = require('./push-transport.cjs').server({ url: provider.relay })
  const h = await harness(file, { relay })
  const reply = (endpoint, status = 200) => {
    const { messageType, channelID } = relay.ws.sent.at(-1)
    assert.equal(messageType, 'register')
    relay.ws.receive({ messageType, channelID, status, pushEndpoint: endpoint })
    return channelID
  }
  const initial = h.sub()
  await settle()
  relay.ws.hello()
  reply(provider.origin + '/first')
  const { subscription } = await initial
  assert(subscription)

  const interrupted = h.sub(second)
  await settle()
  relay.ws.onclose({ code: 4774 })
  assert.deepEqual(await interrupted, { error: 'AbortError' })
  relay.proxyReady(false)
  relay.proxyReady(true)
  assert.equal(relay.sockets.length, 1)
  relay.checkClosed()
  assert.deepEqual(await h.get(), { subscription })
  assert.equal(relay.sockets.length, 2)
  relay.ws.hello()
  assert.deepEqual(relay.ws.sent.map(m => m.messageType), ['hello'])

  const rejected = h.sub(second)
  await settle()
  const retryChannel = reply(undefined, 500)
  for (const delay of [500, 1500]) {
    relay.fire(delay)
    assert.equal(reply(undefined, 503), retryChannel)
  }
  assert.deepEqual(await rejected, { error: 'AbortError' })
  assert.equal(relay.ws.sent.at(-1).messageType, 'register')
  for (const endpoint of ['invalid', 'https://wrong.example.test/second', provider.origin + '/cancelled']) {
    const pending = h.sub(second)
    await settle()
    const count = relay.ws.sent.length
    const channelID = reply(endpoint)
    if (endpoint.endsWith('/cancelled')) await h.store.clear(s => s === second)
    assert.deepEqual(await pending, { error: 'AbortError' })
    assert.deepEqual(relay.ws.sent.slice(count), [{ messageType: 'unregister', channelID, code: 200 }])
    relay.ws.receive({ messageType: 'unregister', channelID, status: 200 })
  }
  assert.deepEqual(await h.get(), { subscription })
  assert.deepEqual(await h.get(second), {})
  h.store.dispose()
  relay.checkClosed()
}

async function checkTargetedClearWithoutProvider(file) {
  const keep = 'https://unrelated.test/'
  const site = new URL(scope).origin
  const initial = await harness(file)
  const pending = [scope, second, keep].map(name => initial.sub(name))
  await settle()
  initial.calls.forEach(call => call.accept())
  const saved = await Promise.all(pending)
  assert(saved.every(reply => reply.subscription))
  const identity = initial.client.identity
  initial.store.dispose()
  const snapshot = readFileSync(file)
  const remove = target => new URL(target).origin === site
  for (const config of [null, { ...provider, relay: 'wss://different.example.test' }, provider]) {
    for (const start of [false, true]) {
      for (const locked of [false, true]) {
        if (config === provider && !locked) continue
        writeFileSync(file, snapshot)
        const offline = await harness(file, { config, locked, start })
        if (start) assert.deepEqual(await offline.get(), {})
        await offline.store.clear(() => true, 'refresh')
        assert.deepEqual(readFileSync(file), snapshot)
        if (locked) {
          assert.equal(await offline.store.clear(remove), false, 'A locked vault must report an incomplete deletion')
          assert.deepEqual(readFileSync(file), snapshot, 'Do not remove unrelated subscriptions')
          offline.unlock()
        }
        assert.equal(await offline.store.clear(remove), true, 'Explicit deletion should succeed with a readable store')
        assert.equal(offline.instances.length, 0)
        offline.store.dispose()
        const restored = await harness(file)
        assert.deepEqual(await restored.store.scopes(), [keep], 'Deleted site subscriptions restored after switching builds')
        assert.deepEqual(await restored.get(keep), saved[2])
        assert.equal(restored.client.identity, identity)
        restored.store.dispose()
      }
    }
  }
  writeFileSync(file, snapshot)
  const switched = await harness(file, { config: { ...provider, relay: 'wss://replacement.example.test' } })
  switched.lock()
  assert.equal(await switched.store.clear(remove), false)
  switched.unlock()
  assert.equal(await switched.store.clear(remove), true)
  const fresh = switched.sub()
  await settle()
  assert.equal(switched.calls.length, 1, 'A successful retry must leave the active provider usable')
  switched.calls[0].accept()
  assert.ok((await fresh).subscription)
  switched.store.dispose()

  // A transport reset while a replacement relay is starting must not erase the old relay's data.
  writeFileSync(file, snapshot)
  const replacement = await harness(file, { config: { ...provider, relay: 'wss://replacement.example.test' } })
  const registering = replacement.sub()
  await settle()
  replacement.client.onIdentity(randomUUID(), true)
  replacement.calls[0].accept()
  assert.deepEqual(await registering, { error: 'AbortError' })
  assert.deepEqual(readFileSync(file), snapshot)
  replacement.store.dispose()

  for (const retry of ['clear', 'unsubscribe', 'dispose', 'replacement']) {
    writeFileSync(file, snapshot)
    const active = await harness(file)
    const endpoint = saved[0].subscription.endpoint
    active.lock()
    assert.deepEqual(await active.unsubscribe(scope, endpoint), { error: 'AbortError' })
    assert.deepEqual(readFileSync(file), snapshot)
    assert.deepEqual(await active.get(), {})
    assert.deepEqual(await active.get(second), saved[1])
    active.unlock()
    let renewed
    if (retry === 'clear') assert.equal(await active.store.clear(name => name === scope), true)
    if (retry === 'unsubscribe' || retry === 'replacement') {
      const renewal = retry === 'replacement' && active.sub()
      await settle()
      assert.deepEqual(await active.unsubscribe(scope, 'different'), { success: false })
      assert.deepEqual(await active.unsubscribe(scope, endpoint), { success: true })
      if (renewal) {
        const call = active.calls[0]
        assert(!active.client.removed.includes(call.channel), 'Retrying an old removal cancelled the pending replacement')
        call.accept()
        renewed = await renewal
        assert(renewed.subscription && renewed.subscription.endpoint !== endpoint)
        assert.deepEqual(await active.unsubscribe(scope, endpoint), { success: false })
      }
    }
    // A quit tries once more, waits for the save, and only then closes the registry.
    if (retry === 'dispose') active.store.retrySave()
    await settle()
    active.store.dispose()
    const reloaded = await harness(file)
    assert.deepEqual(await reloaded.store.scopes(), renewed ? [second, keep, scope] : [second, keep])
    if (renewed) assert.deepEqual(await reloaded.get(), renewed)
    assert.equal(reloaded.client.identity, identity)
    reloaded.store.dispose()
  }
  writeFileSync(file, snapshot)
  const disabled = await harness(file, { config: null })
  await disabled.store.clear(name => name === keep, 'revoke')
  assert.deepEqual(await disabled.get(), {})
  assert.equal(disabled.instances.length, 0)
  disabled.store.dispose()
  const afterRevoke = await harness(file)
  assert.deepEqual(await afterRevoke.store.scopes(), [scope, second])
  afterRevoke.store.dispose()
}

async function checkLockedPermissionReset(dir) {
  const profile = 'reset'
  const directory = join(dir, 'Profiles', profile)
  const file = join(directory, 'push.bin')
  const h = await harness(file, { packaged: true })
  const pending = [h.sub(scope), h.sub(third)]
  await settle()
  h.calls.forEach(call => call.accept())
  const [removed, retained] = await Promise.all(pending)
  assert(removed.subscription && retained.subscription)
  const identity = h.client.identity
  h.store.dispose()
  const snapshot = readFileSync(file)
  const source = ts.transpileModule(readFileSync('src/main/webNotifications.ts', 'utf8'), {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS }
  }).outputText
  const boot = async () => {
    const app = Object.assign(new EventEmitter(), { isPackaged: true, getPath: () => dir })
    const session = Object.assign(h.session, {
      isPersistent: () => true,
      serviceWorkers: Object.assign(new EventEmitter(), { getAllRunning: () => ({}) })
    })
    let request
    const secrets = secretsOver(h.safeStorage)
    const ipcMain = { handle(name, callback) {
      assert.equal(name, 'openarc-web-notifications')
      request = callback
    } }
    const imports = {
      electron: { app, ipcMain }, './secrets': secrets,
      './vaultIsolation': { isolatedTestVault: false },
      './webPushSubscriptions': { PushSubscriptions: h.PushSubscriptions }
    }
    const api = {}
    Function('exports', 'require', 'process', source)(api, id => imports[id] ?? (id.startsWith('node:') ? require(id) : assert.fail('Unexpected dependency ' + id)), { platform: 'darwin' })
    api.registerWebNotifications()
    api.setupWebNotifications(session, profile, { permission: origin => h.denied.has(origin) ? 'denied' : 'granted' })
    const refresh = revoked => api.refreshWebNotifications(session, 'ready', revoked)
    const get = scope => {
      const frame = { isDestroyed: () => false, origin: new URL(scope).origin }
      frame.top = frame
      const sender = { isDestroyed: () => false, session, mainFrame: frame }
      return request({ sender, senderFrame: frame }, { op: 'get', scope })
    }
    void refresh()
    await settle()
    const quit = async () => {
      api.retryNotificationSaves()
      await secrets.unfinishedSaves()
      app.emit('will-quit')
    }
    return { refresh, get, quit }
  }
  h.lock()
  const locked = await boot()
  const site = new URL(scope).origin
  h.denied.add(site)
  await locked.refresh([site])
  h.denied.clear()
  await locked.refresh()
  assert.deepEqual(await locked.get(scope), {})
  await locked.quit()
  assert.equal(h.instances.length, 1)
  assert.deepEqual(readFileSync(file), snapshot)
  const markers = readdirSync(directory).filter(name => name !== 'push.bin')
  assert.equal(markers.length, 1)
  assert.match(markers[0], /^notification-reset-[a-f0-9]{64}$/)
  assert.equal(statSync(join(directory, markers[0])).size, 0)
  h.unlock()
  for (let i = 0; i < 2; i++) {
    const restored = await boot()
    assert.deepEqual(await restored.get(scope), {})
    assert.deepEqual(await restored.get(third), retained)
    assert.equal(h.instances.length, i + 2)
    assert.equal(h.client.identity, identity)
    const ledger = JSON.parse(h.safeStorage.decryptString(readFileSync(file)))
    assert.deepEqual(ledger.entries.map(entry => entry.channel), [h.calls[1].channel])
    assert.deepEqual(readdirSync(directory), ['push.bin'])
    await restored.quit()
    assert(h.client.closed)
  }

  // There is no reset marker on this boot. Only an explicit Allow can retry the locked registry.
  h.lock()
  const unavailable = await boot()
  h.unlock()
  await unavailable.refresh()
  assert.equal(h.instances.length, 3)
  await unavailable.refresh('grant')
  assert.deepEqual(await unavailable.get(third), retained)
  assert.equal(h.instances.length, 4)
  assert.equal(h.client.identity, identity)
  await unavailable.refresh('grant')
  assert.equal(h.instances.length, 4)
  await unavailable.quit()
  assert(h.client.closed)
}

async function run(dir) {
  await checkGoogle(join(dir, 'browser', 'push.bin'))
  await checkStandaloneReceiver(join(dir, 'standalone', 'push.bin'))
  await checkLockedPermissionReset(dir)
  await checkTargetedClearWithoutProvider(join(dir, 'no-provider', 'push.bin'))
  await checkRegistrationCleanup(join(dir, 'backoff', 'push.bin'))
  const file = join(dir, 'profile-one', 'push.bin')
  const site = new URL(scope).origin
  const env = { OA_TEST_WINDOW: 'desktop', OA_TEST_PUSH_URL: 'ws://127.0.0.1:31500/connect' }
  for (const setup of [
    { config: null, env }, { isolated: true, packaged: true, env }, { isolated: true, env: { OA_TEST_PUSH_URL: env.OA_TEST_PUSH_URL } },
    ...['wss://service.invalid', 'ws://127.0.0.1.invalid:31500/', 'ws://127.0.0.1:31500/?query'].map(value => ({ isolated: true, env: { ...env, OA_TEST_PUSH_URL: value } }))
  ]) {
    const unavailable = await harness(file, setup)
    assert.deepEqual(await unavailable.sub(), { error: 'NotSupportedError' })
    assert.deepEqual(await unavailable.get(), {})
    assert.equal(unavailable.instances.length, 0)
  }
  const mockEnv = { OA_TEST_WINDOW: 'desktop' }
  const test = await harness(file, { isolated: true, env: mockEnv })
  assert.deepEqual(await test.sub(), { error: 'NotSupportedError' })
  Object.assign(mockEnv, env)
  const isolated = test.sub()
  await settle()
  assert.equal(test.client.url, env.OA_TEST_PUSH_URL)
  test.calls[0].accept('http://127.0.0.1:31500/' + randomUUID())
  assert((await isolated).subscription)
  await test.store.clear(() => true)
  assert(test.client.closed)
  assert(!existsSync(file))

  const h = await harness(file)
  h.safeStorage.isEncryptionAvailable = () => { throw Error('Locked') }
  assert.deepEqual(await h.sub(), { error: 'AbortError' })
  h.safeStorage.isEncryptionAvailable = () => true
  for (const bad of ['http://example.test/', 'file:///local', 'openarc://ui/', 'https://site.example.test/#fragment']) {
    assert.deepEqual(await h.sub(bad), { error: 'InvalidStateError' })
  }
  assert.deepEqual(await h.store.request(scope, { scope: second, op: 'subscribe', key }), { error: 'InvalidStateError' })
  for (const invalid of ['', key.slice(1), Buffer.alloc(65, 4).toString('base64url')]) {
    assert.deepEqual(await h.sub(scope, invalid), { error: 'InvalidAccessError' })
  }
  h.denied.add(site)
  assert.deepEqual(await h.sub(), { error: 'NotAllowedError' })
  h.denied.clear()
  assert.deepEqual(await (await harness(file, { locked: true })).sub(), { error: 'AbortError' })
  assert.equal(h.instances.length, 0)

  const first = h.sub()
  await settle()
  const concurrent = h.sub()
  await settle()
  assert.deepEqual(await h.sub(scope, serverKey()), { error: 'InvalidStateError' })
  assert.equal(h.calls.length, 1)
  assert.equal(h.calls[0].key, key)
  h.calls[0].accept()
  const { subscription } = await first
  assert.deepEqual(Object.keys(subscription).sort(), ['auth', 'endpoint', 'key', 'p256dh'])
  assert.deepEqual(await concurrent, { subscription })
  assert.deepEqual(await h.sub(), { subscription })
  assert.deepEqual(await h.sub(scope, serverKey()), { error: 'InvalidStateError' })
  assert.deepEqual(await h.get(second), {})
  assert.equal(h.calls.length, 1)
  assert.equal(statSync(file).mode & 0o777, 0o600)
  assert(vault.has(readFileSync(file).toString('hex')))
  assert.equal(h.client.url, provider.relay)

  const originMismatch = h.sub(second)
  await settle()
  h.calls.at(-1).accept('https://wrong.example.test/' + randomUUID())
  assert.deepEqual(await originMismatch, { error: 'AbortError' })
  assert(h.client.removed.includes(h.calls.at(-1).channel))
  const duplicateEndpoint = h.sub(second)
  await settle()
  h.calls.at(-1).accept(subscription.endpoint)
  assert.deepEqual(await duplicateEndpoint, { error: 'AbortError' })
  const pending = h.sub(second)
  await settle()
  const late = h.calls.at(-1)
  await h.store.clear(s => s === second)
  assert(h.client.removed.includes(late.channel))
  const current = h.sub(second)
  await settle()
  h.calls.at(-1).accept()
  const two = (await current).subscription
  assert(two && two.p256dh !== subscription.p256dh && two.auth !== subscription.auth)
  late.accept()
  assert.deepEqual(await pending, { error: 'AbortError' })
  assert.deepEqual(await h.get(second), { subscription: two })
  assert.deepEqual(await h.unsubscribe(second, subscription.endpoint), { success: false })
  const denied = h.sub(third)
  await settle()
  h.denied.add(new URL(third).origin)
  h.calls.at(-1).accept()
  assert.deepEqual(await denied, { error: 'NotAllowedError' })
  assert(h.client.removed.includes(h.calls.at(-1).channel))
  const channel = h.calls[0].channel
  const encrypted = seal(subscription, Buffer.from('Message after relaunch 🎈'))
  const identity = h.client.identity
  const copy = readFileSync(file)
  const stopped = h.sub('https://new.example.test/')
  await settle()
  h.store.dispose()
  assert.equal(await h.store.clear(s => s === scope), false)
  assert.equal(await h.store.clear(), false)
  h.calls.at(-1).accept()
  assert.deepEqual(await stopped, { error: 'AbortError' })
  assert(h.client.closed)
  assert.equal(await h.client.deliver(channel, ...encrypted), 102)
  assert.deepEqual(readFileSync(file), copy)
  const wrongProfile = join(dir, 'profile-two', 'push.bin')
  mkdirSync(join(dir, 'profile-two'))
  writeFileSync(wrongProfile, copy)
  symlinkSync(join(dir, 'profile-one'), join(dir, 'linked-profile'))
  symlinkSync(file, join(dir, 'profile-one', 'linked-file'))
  for (const failed of [
    await harness(wrongProfile), await harness(file, { config: { ...provider, relay: 'wss://different.example.test' } }),
    await harness(file, { locked: true }), await harness(file, { isolated: true, packaged: true, env }),
    await harness(join(dir, 'linked-profile', 'push.bin')), await harness(join(dir, 'profile-one', 'linked-file'))
  ]) {
    assert.deepEqual(await failed.get(), {})
    assert.equal(failed.instances.length, 0)
    failed.store.dispose()
  }
  assert.deepEqual(readFileSync(file), copy)
  const early = await harness(file, { start: false })
  await early.store.clear(s => s === second)
  assert.deepEqual(await early.store.scopes(), [scope])
  assert.equal(early.instances.length, 0)
  early.store.dispose()
  const afterClear = await harness(file)
  assert.deepEqual(await afterClear.store.scopes(), [scope])
  assert.deepEqual(await afterClear.get(second), {})
  afterClear.store.dispose()
  writeFileSync(file, copy)
  const restored = await harness(file)
  assert.equal(restored.client.identity, identity)
  assert.deepEqual(await restored.get(), { subscription })
  assert.deepEqual(await restored.get(second), { subscription: two })
  assert.equal(await restored.client.deliver(channel, ...encrypted), 100)
  assert.equal(Buffer.from(restored.messages[0].event.payload, 'base64').toString(), 'Message after relaunch 🎈')
  for (const encoding of ['aes128gcm', 'aesgcm']) {
    const bytes = randomBytes(256)
    const record = seal(subscription, bytes, encoding)
    assert.equal(await restored.client.deliver(channel, ...record), 100)
    assert.deepEqual(restored.messages.at(-1), { scope, event: { type: 'push', payload: bytes.toString('base64') } })
    assert.equal(await restored.client.deliver(channel, ...seal(two, bytes, encoding)), 101)
    const damaged = Buffer.from(record[0], 'base64url')
    damaged[damaged.length - 1] ^= 1
    assert.equal(await restored.client.deliver(channel, damaged.toString('base64url'), record[1]), 101)
    assert.equal(await restored.client.deliver(channel, record[0], {}), 101)
  }
  assert.equal(await restored.client.deliver(channel, 'bad', { encoding: 'aes128gcm' }), 101)
  assert.equal(await restored.client.deliver(channel, undefined, { encoding: 'aes128gcm' }), 101)
  assert.equal(await restored.client.deliver(randomUUID(), ...encrypted), 102)
  assert.equal(restored.messages.length, 3)
  assert.equal(await restored.client.deliver(channel), 100)
  assert.deepEqual(restored.messages.at(-1), { scope, event: { type: 'push' } })
  restored.drop = true
  assert.equal(await restored.client.deliver(channel, ...encrypted), 102)
  restored.denied.add(site)
  assert.equal(await restored.client.deliver(channel, ...encrypted), 102)
  assert.deepEqual(await restored.get(), {})
  assert.equal(restored.messages.length, 5)
  restored.denied.clear()
  assert.deepEqual(await restored.unsubscribe(scope, subscription.endpoint), { success: true })
  assert.deepEqual(await restored.unsubscribe(scope, subscription.endpoint), { success: false })
  assert.equal(await restored.client.deliver(channel, ...encrypted), 102)
  assert.equal(restored.client.closed, false)
  restored.client.onIdentity(randomUUID(), true)
  assert.deepEqual(await restored.store.scopes(), [])
  assert(restored.client.closed)
  assert(!existsSync(file))
  assert.deepEqual(restored.messages.at(-1), { scope: second, event: { type: 'pushsubscriptionchange', oldSubscription: two } })

  const failure = await harness(file)
  failure.safeStorage.encryptString = () => { throw Error('Locked') }
  const failed = failure.sub()
  await settle()
  failure.calls[0].accept()
  assert.deepEqual(await failed, { error: 'AbortError' })
  assert.deepEqual(await failure.store.scopes(), [])
  assert(failure.client.closed && failure.client.removed.includes(failure.calls[0].channel))
  assert(!existsSync(file))
  writeFileSync(file, copy)
  const revoked = await harness(file, { denied: new Set([site]) })
  assert(!existsSync(file))
  assert.deepEqual(await revoked.store.scopes(), [])
  assert.equal(revoked.instances.length, 0)
  {
    const h = await harness(file)
    const first = h.sub()
    await settle()
    const sibling = h.sub(second)
    await settle()
    h.calls.forEach(call => call.accept())
    const { subscription } = await first
    await sibling
    const held = []
    h.hold = signal => new Promise(resolve => held.push({ signal, resolve }))
    const cancelled = h.client.deliver(h.calls[0].channel)
    const unaffected = h.client.deliver(h.calls[1].channel)
    assert.deepEqual(await h.unsubscribe(scope, subscription.endpoint), { success: true })
    assert(held[0].signal.aborted && !held[1].signal.aborted)
    const replacement = h.sub()
    await settle()
    h.calls[2].accept()
    await replacement
    const current = h.client.deliver(h.calls[2].channel)
    assert.deepEqual(await h.unsubscribe(scope, subscription.endpoint), { success: false })
    assert(!held[2].signal.aborted)
    held[0].resolve(true)
    held[1].resolve(true)
    assert.equal(await cancelled, 102)
    assert.equal(await unaffected, 100)
    h.store.dispose()
    assert(held[2].signal.aborted && !held[1].signal.aborted)
    held[2].resolve(true)
    assert.equal(await current, 102)
    rmSync(file, { force: true })
  }
  for (const end of ['dispose', 'reset', 'replaced', 'complete']) {
    const h = await harness(file, { holdRemoval: true })
    const first = h.sub()
    await settle()
    h.calls[0].accept()
    const { subscription } = await first
    const retired = h.client
    assert.deepEqual(await h.unsubscribe(scope, subscription.endpoint), { success: true })
    assert.deepEqual(await h.get(), {})
    assert(!existsSync(file))
    assert(!retired.closed && retired.drained)
    assert.deepEqual(retired.removed, [h.calls[0].channel])
    assert.equal(await retired.deliver(h.calls[0].channel), 102)
    const next = h.sub()
    await settle()
    h.calls[1].accept()
    const replacement = (await next).subscription
    assert.notEqual(replacement.endpoint, subscription.endpoint)
    assert.notEqual(h.client.identity, retired.identity)
    retired.onIdentity(randomUUID(), true)
    assert.deepEqual(await h.get(), { subscription: replacement })
    assert.deepEqual(h.messages, [])
    if (end === 'dispose') h.store.dispose()
    if (end === 'reset') h.client.onIdentity(randomUUID(), true)
    if (end === 'replaced') {
      assert.deepEqual(await h.unsubscribe(scope, replacement.endpoint), { success: true })
      assert(!h.client.closed && h.client.drained)
    }
    if (end === 'complete') {
      retired.close()
      assert(!h.client.closed)
      assert.deepEqual(await h.get(), { subscription: replacement })
    }
    assert(retired.closed && !retired.drained)
    h.store.dispose()
    assert(h.instances.every(instance => instance.closed && !instance.drained))
    rmSync(file, { force: true })
  }
  for (const setup of [{ locked: true }, { config: null }, { start: false }]) {
    writeFileSync(file, copy)
    const reset = await harness(file, setup)
    await reset.store.clear()
    assert(!existsSync(file))
    assert.equal(reset.instances.length, 0)
  }
}

const dir = mkdtempSync(join(tmpdir(), 'oa-push-subscriptions-'))
run(dir).then(() => console.log('Web Push subscriptions passed permission, isolation, encryption, restart, relay invalidation and cancellation checks'))
  .finally(() => { vault.clear(); rmSync(dir, { recursive: true, force: true }) })
