// Run the production client against an in-memory Autopush server and a deterministic clock.
const assert = require('node:assert/strict')
const { randomUUID } = require('node:crypto')
const { readFileSync } = require('node:fs')
const ts = require('typescript')
const compile = name => ts.transpileModule(readFileSync('src/main/' + name + '.ts', 'utf8'), {
  compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS }
}).outputText
const js = compile('webPushTransport')
const networkJs = compile('pushNetwork')
const tick = () => new Promise(resolve => setImmediate(resolve))
const relay = 'wss://push.example.test/'
const endpoint = 'https://updates.example.test/wpush/v2/sample'
const channelID = randomUUID()
const identity = randomUUID().replaceAll('-', '')
const key = Buffer.alloc(65, 4).toString('base64url')
const registration = { messageType: 'register', channelID, key: key + '=' }
const registered = { messageType: 'register', status: 200, channelID, pushEndpoint: endpoint }
const notification = { messageType: 'notification', channelID, version: 'opaque', data: 'AQID', headers: { encoding: 'aes128gcm' } }
const ack = (version, code, channel = channelID) => ({ messageType: 'ack', updates: [{ channelID: channel, version, code }] })
const channels = Array.from({ length: 161 }, () => randomUUID())
const packet = (i, channel = channels[i]) => ({ ...notification, channelID: channel, version: String(i), data: String(i) })

function server({ url = relay, configured = true } = {}) {
  const session = {}
  const network = {}
  Function('exports', networkJs + '\nexports.observers = () => listeners.size')(network)
  const proxyReady = value => network.setPushProxyReady(session, value)
  proxyReady(configured)
  const timers = new Set()
  const sockets = []
  function schedule(fn, delay) {
    const entry = { fn, delay, unref() { return entry } }
    timers.add(entry)
    return entry
  }
  class Socket {
    static OPEN = 1
    readyState = 0
    bufferedAmount = 0
    sent = []
    constructor(address, options) {
      assert.equal(address, url)
      assert.equal(options.session, session)
      assert.equal(options.useSessionCookies, false)
      assert(network.pushNetworkReady(session))
      sockets.push(this)
    }
    open() {
      this.readyState = Socket.OPEN
      this.onopen()
    }
    send(message) { this.sent.push(JSON.parse(message)) }
    receive(data) { this.onmessage({ data: typeof data === 'string' ? data : JSON.stringify(data) }) }
    hello(value = identity) {
      this.open()
      this.receive({ messageType: 'hello', uaid: value, use_webpush: true, status: 200 })
    }
    close() { this.readyState = 3 }
  }
  const api = {}
  const imports = { electron: { net: { WebSocket: Socket } }, './pushNetwork': network }
  Function('exports', 'require', 'WebSocket', 'setTimeout', 'clearTimeout', 'Math', js)(api, id => imports[id], undefined, schedule, entry => timers.delete(entry), Object.assign(Object.create(Math), { random: () => 0 }))
  return {
    session, PushTransport: api.PushTransport, sockets, timers, proxyReady, network,
    get ws() { return sockets.at(-1) },
    fire(delay) {
      const timer = [...timers].find(t => t.delay === delay)
      assert(timer, 'Missing timer for ' + delay)
      timers.delete(timer)
      timer.fn()
    },
    checkClosed() {
      assert.equal(timers.size, 0)
      assert.equal(network.observers(), 0)
      for (const ws of sockets) {
        assert.equal(ws.readyState, 3)
        for (const handler of ['onopen', 'onmessage', 'onerror', 'onclose']) assert.equal(ws[handler], null)
      }
    }
  }
}

function harness({ uaid, deliver = async () => 100, onIdentity, url = relay, configured = true } = {}) {
  const h = server({ url, configured })
  const messages = []
  const identities = []
  const client = new h.PushTransport(url, uaid, (id, changed) => {
    identities.push({ id, changed })
    onIdentity?.(client)
  }, (...args) => {
    messages.push(args)
    return deliver(...args)
  }, h.session)
  return Object.assign(h, {
    client, messages, identities,
    stop() {
      client.close()
      client.close()
      h.checkClosed()
    }
  })
}

async function main() {
  for (const url of ['http://127.0.0.1', 'ws://bad.example.test/', 'wss://secret@push.example.test/', relay + '#fragment']) assert.throws(() => harness({ url }))
  {
    const h = harness({ configured: false, uaid: identity })
    h.client.start()
    const pending = h.client.register(channelID, key)
    h.network.setPushProxyReady({}, true)
    assert.equal(h.sockets.length, 0)
    h.proxyReady(true)
    h.ws.hello()
    h.network.setPushNetworkAvailable(false)
    assert.equal(h.ws.readyState, 3)
    h.proxyReady(false)
    h.proxyReady(true)
    h.proxyReady(false)
    h.network.setPushNetworkAvailable(true)
    h.client.start()
    assert.equal(h.sockets.length, 1)
    assert.equal(h.timers.size, 1)
    h.proxyReady(true)
    h.ws.hello()
    assert.deepEqual(h.ws.sent, [{ messageType: 'hello', use_webpush: true, uaid: identity }, registration])
    h.ws.receive(registered)
    assert.equal(await pending, endpoint)
    h.ws.onerror()
    h.proxyReady(false)
    assert.equal(h.timers.size, 0)
    h.proxyReady(true)
    assert.equal(h.sockets.length, 3)
    h.stop()
    h.proxyReady(false)
    h.proxyReady(true)
    assert.equal(h.sockets.length, 3)
  }
  {
    const h = harness({ configured: false })
    const pending = h.client.register(channelID, key)
    h.fire(30000)
    await assert.rejects(pending)
    assert.equal(h.sockets.length, 0)
    h.stop()
  }
  {
    const h = harness()
    await assert.rejects(h.client.register(channelID, 'invalid'))
    await assert.rejects(h.client.register('invalid', key))
    assert.equal(h.sockets.length, 0)
    const pending = h.client.register(channelID, key)
    h.client.start()
    assert.equal(h.sockets.length, 1)
    assert.deepEqual(h.ws.sent, [])
    h.ws.hello()
    assert.deepEqual(h.ws.sent, [{ messageType: 'hello', use_webpush: true }, registration])
    assert.deepEqual(h.identities, [{ id: identity, changed: false }])
    h.ws.receive({ ...registered, channelID: randomUUID() })
    h.ws.receive({ ...registered, messageType: 'unregister' })
    await assert.rejects(h.client.register(channelID, key))
    h.ws.receive(registered)
    assert.equal(await pending, endpoint)
    h.ws.receive(notification)
    h.ws.receive(notification)
    assert.equal(h.messages.length, 1)
    assert.equal(h.ws.sent.length, 2)
    await tick()
    assert.deepEqual(h.messages, [[channelID, notification.data, notification.headers]])
    assert.deepEqual(h.ws.sent.at(-1), ack('opaque', 100))
    h.ws.receive(notification)
    assert.equal(h.messages.length, 1)
    assert.equal(h.ws.sent.length, 4)
    h.ws.receive({ messageType: 'notification', channelID, version: 'no-body' })
    await tick()
    assert.deepEqual(h.messages.at(-1), [channelID, undefined, {}])
    h.client.unregister(channelID)
    assert.deepEqual(h.ws.sent.at(-1), { messageType: 'unregister', code: 200, channelID })
    h.ws.receive({ ...notification, version: 'expired' })
    assert.deepEqual(h.ws.sent.at(-1), ack('expired', 102))
    h.ws.receive({ messageType: 'unregister', channelID, status: 200 })
    assert.equal(h.timers.size, 1)
    h.stop()
    await assert.rejects(h.client.register(channelID, key))
    h.client.start()
    assert.equal(h.sockets.length, 1)
  }
  for (const response of [{ status: 400 }, { status: 429 }, { status: 501 }, { pushEndpoint: 'javascript:alert(1)' }, { pushEndpoint: 'https://key@updates.example.test/' }, { pushEndpoint: 'http://127.0.0.1/send' }]) {
    const h = harness()
    const pending = h.client.register(channelID, key)
    h.ws.hello()
    h.ws.receive({ ...registered, ...response })
    await assert.rejects(pending)
    h.stop()
  }
  for (const end of ['success', 'limit', 'cancelled', 'deadline', 'offline', 'reset', 'backoff', 'disposed']) {
    const h = harness({ uaid: identity })
    const pending = h.client.register(channelID, key)
    h.ws.hello()
    const temporary = { messageType: 'register', channelID, status: 500 }
    h.ws.receive(temporary)
    h.ws.receive(temporary)
    assert.equal(h.timers.size, 3)
    assert.deepEqual(h.ws.sent.slice(1), [registration])
    if (end === 'cancelled' || end === 'deadline') {
      if (end === 'cancelled') h.client.unregister(channelID)
      else h.fire(30000)
      assert.equal(h.ws.sent.at(-1).messageType, 'unregister')
      h.ws.receive({ messageType: 'unregister', channelID, status: 200 })
      assert.equal(h.timers.size, 1)
    } else if (end === 'disposed') h.client.close()
    else if (end === 'backoff') h.ws.onclose({ code: 4774 })
    else if (end === 'reset') {
      h.proxyReady(false)
      h.proxyReady(true)
      h.ws.hello(randomUUID().replaceAll('-', ''))
      assert.equal(h.ws.sent.length, 1)
    } else {
      if (end === 'offline') h.proxyReady(false)
      h.fire(500)
      if (end === 'offline') {
        h.proxyReady(true)
        h.ws.hello()
        assert.deepEqual(h.ws.sent.slice(1), [registration])
      }
      assert.deepEqual(h.ws.sent.at(-1), registration)
      h.ws.receive({ ...temporary, status: 503 })
      h.fire(1500)
      assert.deepEqual(h.ws.sent.at(-1), registration)
      h.ws.receive(end === 'limit' ? temporary : registered)
    }
    if (end === 'success' || end === 'offline') assert.equal(await pending, endpoint)
    else await assert.rejects(pending)
    h.stop()
  }
  {
    const h = harness({ uaid: identity })
    const pending = h.client.register(channelID, key)
    h.fire(15000)
    h.fire(1000)
    h.ws.onerror()
    h.fire(2000)
    h.ws.hello()
    assert.deepEqual(h.ws.sent, [{ messageType: 'hello', use_webpush: true, uaid: identity }, registration])
    h.ws.onclose({ code: 1006 })
    h.fire(4000)
    h.ws.hello()
    assert.deepEqual(h.ws.sent.at(-1), registration)
    h.ws.receive(registered)
    assert.equal(await pending, endpoint)
    h.fire(180000)
    assert.deepEqual(h.ws.sent.at(-1), {})
    h.ws.receive({})
    assert.equal(h.timers.size, 1)
    h.fire(180000)
    h.fire(15000)
    h.fire(1000)
    h.ws.hello()
    const refused = h.client.register(randomUUID(), key)
    h.ws.onclose({ code: 4774 })
    await assert.rejects(refused)
    const count = h.sockets.length
    h.proxyReady(false)
    h.proxyReady(true)
    assert.equal(h.sockets.length, count)
    assert.equal(h.timers.size, 0)
    const retry = h.client.register(channelID, key)
    h.ws.hello()
    h.ws.receive(registered)
    assert.equal(await retry, endpoint)
    h.stop()
  }
  {
    const h = harness()
    const pending = h.client.register(channelID, key)
    h.ws.hello()
    h.fire(30000)
    await assert.rejects(pending)
    assert.equal(h.ws.sent.at(-1).messageType, 'unregister')
    h.fire(30000)
    const second = h.client.register(channelID, key)
    h.stop()
    await assert.rejects(second)
  }
  {
    const h = harness({ uaid: identity })
    h.client.start()
    h.ws.hello()
    h.client.unregister(channelID)
    const other = randomUUID()
    h.client.unregister(other)
    let closed = 0
    h.client.drain(() => closed++)
    h.client.drain(() => closed++)
    h.ws.receive(notification)
    assert.deepEqual(h.messages, [])
    await assert.rejects(h.client.register(randomUUID(), key))
    const reply = { messageType: 'unregister', channelID, status: 500 }
    h.ws.receive(reply)
    h.ws.receive(reply)
    h.fire(500)
    assert.deepEqual(h.ws.sent.at(-1), { messageType: 'unregister', code: 200, channelID })
    assert.equal(h.ws.sent.length, 4)
    h.ws.receive({ ...reply, status: 503 })
    h.fire(1500)
    assert.equal(h.ws.sent.length, 5)
    h.ws.receive({ ...reply, status: 200 })
    assert.equal(closed, 0)
    h.ws.receive({ ...reply, channelID: other, status: 410 })
    assert.equal(closed, 1)
    assert.equal(h.ws.readyState, 3)
    assert.equal(h.timers.size, 0)
    h.proxyReady(false)
    h.proxyReady(true)
    assert.equal(h.sockets.length, 1)
    h.stop()
    assert.equal(closed, 1)
  }
  {
    const h = harness({ uaid: identity })
    h.client.start()
    h.ws.hello()
    h.client.unregister(channelID)
    const reply = { messageType: 'unregister', channelID, status: 500 }
    h.ws.receive(reply)
    h.proxyReady(false)
    h.proxyReady(true)
    h.ws.hello()
    assert.equal(h.ws.sent.length, 1)
    h.fire(500)
    assert.equal(h.ws.sent.at(-1).messageType, 'unregister')
    h.ws.receive({ ...reply, status: 200 })
    assert.equal(h.ws.readyState, 1)
    assert.equal(h.timers.size, 1)
    h.stop()
  }
  for (const end of ['success', 'limit', 'deadline', 'offline', 'reset', 'backoff', 'disposed']) {
    const h = harness({ uaid: identity })
    h.client.start()
    h.ws.hello()
    h.ws.onerror()
    h.client.unregister(channelID)
    let closed = 0
    h.client.drain(() => closed++)
    assert.equal(closed, 0)
    h.fire(1000)
    h.ws.hello(end === 'reset' ? randomUUID() : identity)
    if (end === 'reset') {
      assert.equal(h.ws.sent.length, 1)
      assert.equal(h.identities.length, 1)
    } else {
      assert.deepEqual(h.ws.sent.at(-1), { messageType: 'unregister', code: 200, channelID })
      const failure = { messageType: 'unregister', channelID, status: 500 }
      h.ws.receive(failure)
      if (end === 'disposed') h.client.close()
      else if (end === 'deadline') h.fire(5000)
      else if (end === 'backoff') h.ws.onclose({ code: 4774 })
      else if (end === 'offline') {
        h.proxyReady(false)
        h.fire(500)
        assert.equal(h.sockets.length, 2)
        h.fire(5000)
        h.proxyReady(true)
        assert.equal(h.sockets.length, 2)
      } else {
        h.fire(500)
        if (end === 'limit') {
          h.ws.receive(failure)
          h.fire(1500)
          h.ws.receive(failure)
        } else h.ws.receive({ ...failure, status: 200 })
      }
    }
    assert.equal(closed, 1, end)
    assert.equal(h.timers.size, 0, end)
    assert.equal(h.ws.readyState, 3, end)
    h.stop()
  }
  {
    const h = harness({ uaid: identity, onIdentity: client => client.close() })
    const pending = h.client.register(channelID, key)
    const next = randomUUID().replaceAll('-', '')
    h.ws.hello(next)
    assert.deepEqual(h.identities, [{ id: next, changed: true }])
    await assert.rejects(pending)
    assert.equal(h.ws.sent.length, 1)
    h.stop()
  }
  {
    const h = harness({ deliver: () => { throw Error('Worker lost') } })
    h.client.start()
    h.ws.hello()
    h.ws.receive(notification)
    assert.deepEqual(h.ws.sent.at(-1), ack('opaque', 102))
    h.ws.receive({ ...notification, version: 'bad', headers: { encoding: 23 } })
    assert.deepEqual(h.ws.sent.at(-1), ack('bad', 101))
    h.ws.receive({ ...notification, version: 'bad-body', data: [] })
    assert.deepEqual(h.ws.sent.at(-1), ack('bad-body', 101))
    assert.equal(h.messages.length, 1)
    h.stop()
  }
  for (const replay of [false, true]) {
    let done
    const h = harness({ deliver: () => new Promise(resolve => { done = resolve }) })
    h.client.start()
    h.ws.hello()
    h.ws.receive(notification)
    h.ws.onclose({ code: 1006 })
    h.fire(1000)
    h.ws.hello()
    if (replay) h.ws.receive(notification)
    done(101)
    await tick()
    if (!replay) {
      assert.equal(h.ws.sent.length, 1)
      h.ws.receive(notification)
    }
    assert.equal(h.messages.length, 1)
    assert.deepEqual(h.ws.sent.at(-1), ack('opaque', 101))
    h.stop()
  }
  {
    let done
    const h = harness({ deliver: () => new Promise(resolve => { done = resolve }) })
    h.client.start()
    h.ws.hello()
    h.ws.receive(notification)
    h.ws.onerror()
    h.fire(1000)
    h.ws.hello(randomUUID().replaceAll('-', ''))
    done(100)
    await tick()
    assert.equal(h.ws.sent.length, 1)
    h.ws.receive(notification)
    assert.equal(h.messages.length, 2)
    h.stop()
    done(100)
    await tick()
    assert.equal(h.ws.sent.length, 1)
  }
  {
    const h = harness({ deliver: async () => { throw Error('Worker lost') } })
    h.client.start()
    h.ws.hello()
    h.ws.receive(notification)
    await tick()
    assert.deepEqual(h.ws.sent.at(-1), ack('opaque', 102))
    h.ws.bufferedAmount = 70000
    h.ws.receive(notification)
    assert.equal(h.ws.readyState, 3)
    h.stop()
  }
  for (const invalid of ['{', ' '.repeat(17000), [], notification, { messageType: 'hello', status: 200, uaid: identity, use_webpush: false }]) {
    const h = harness()
    h.client.start()
    h.ws.open()
    h.ws.receive(invalid)
    assert.deepEqual(h.identities, [])
    assert.deepEqual(h.messages, [])
    assert.equal(h.ws.readyState, 3)
    h.stop()
  }
  for (const outcome of ['resolve', 'timeout', 'unregister']) {
    const workers = []
    const h = harness({ deliver: (_, data) => new Promise(resolve => { workers[Number(data)] = resolve }) })
    h.client.start()
    h.ws.hello()
    for (const i of [0, 1, 1, 2]) h.ws.receive(packet(i, channelID))
    h.ws.receive(packet(3))
    const order = () => h.messages.map(([, data]) => data)
    assert.deepEqual(order(), ['0', '3'], 'a busy worker must not block another registration')
    if (outcome === 'unregister') h.client.unregister(channelID)
    if (outcome === 'timeout') h.fire(45000)
    workers[0](100)
    await tick()
    if (outcome === 'unregister') {
      assert.deepEqual(order(), ['0', '3'])
      assert.deepEqual(h.ws.sent.slice(1, 3), [ack('1', 102), ack('2', 102)])
    } else {
      assert.deepEqual(order(), ['0', '3', '1'])
      assert.deepEqual(h.ws.sent.slice(1), [ack('0', outcome === 'timeout' ? 102 : 100)])
      workers[1](101)
      await tick()
      assert.deepEqual(order(), ['0', '3', '1', '2'])
    }
    h.stop()
  }
  {
    const workers = []
    const h = harness({ deliver: () => new Promise(resolve => workers.push(resolve)) })
    h.client.start()
    h.ws.hello()
    for (let i = 0; i < 150; i++) {
      h.ws.receive(packet(i))
      h.ws.receive(packet(i))
    }
    assert.equal(h.messages.length, 32)
    assert.equal(h.ws.sent.length, 1)
    assert.equal(h.timers.size, 33)
    for (let i = 0; i < 150; i++) {
      const code = [100, 101, 102][i % 3]
      workers[i](code)
      await tick()
      assert.deepEqual(h.ws.sent.at(-1), ack(String(i), code, channels[i]))
      assert.equal(h.messages.length, Math.min(i + 33, 150))
    }
    assert.equal(h.ws.sent.length, 151)
    assert.deepEqual(h.messages.map(([, data]) => data), Array.from({ length: 150 }, (_, i) => String(i)))
    h.ws.receive(packet(32))
    assert.deepEqual(h.ws.sent.at(-1), ack('32', 102, channels[32]))
    assert.equal(workers.length, 150)
    assert.equal(h.timers.size, 1)
    h.stop()
  }
  {
    const h = harness({ deliver: (_, data) => {
      if (Number(data) >= 32) throw Error('Worker unavailable')
      return new Promise(() => {})
    } })
    h.client.start()
    h.ws.hello()
    for (let i = 0; i < 40; i++) h.ws.receive(packet(i))
    assert.equal(h.messages.length, 32)
    assert.equal(h.ws.sent.length, 1)
    h.fire(45000)
    assert.deepEqual(h.ws.sent.slice(1), [0, 32, 33, 34, 35, 36, 37, 38, 39].map(i => ack(String(i), 102, channels[i])))
    assert.equal(h.messages.length, 40)
    h.stop()
  }
  for (const mode of ['replay', 'late', 'reset', 'closed']) {
    const workers = []
    const h = harness({ deliver: () => new Promise(resolve => workers.push(resolve)) })
    h.client.start()
    h.ws.hello()
    for (let i = 0; i < 33; i++) h.ws.receive(packet(i))
    h.ws.onerror()
    h.fire(1000)
    h.ws.hello(mode === 'reset' ? randomUUID() : identity)
    if (mode === 'closed') h.client.close()
    if (mode === 'replay') h.ws.receive(packet(32))
    workers[13](100)
    await tick()
    assert.equal(h.ws.sent.length, 1)
    if (mode === 'closed' || mode === 'reset') {
      assert.equal(workers.length, 32)
      if (mode === 'reset') {
        h.ws.receive(packet(32))
        assert.equal(workers.length, 33)
      }
    } else {
      assert.equal(workers.length, 33)
      workers[32](100)
      await tick()
      if (mode === 'late') {
        assert.equal(h.ws.sent.length, 1)
        h.ws.receive(packet(32))
      }
      assert.equal(h.ws.sent.length, 2)
      assert.deepEqual(h.ws.sent.at(-1), ack('32', 100, channels[32]))
      assert.equal(workers.length, 33)
    }
    h.stop()
  }
  {
    const workers = []
    const h = harness({ deliver: () => new Promise(resolve => workers.push(resolve)) })
    h.client.start()
    h.ws.hello()
    for (let i = 0; i < 160; i++) h.ws.receive(packet(i))
    h.ws.receive(packet(140))
    assert.equal(h.ws.readyState, 1)
    h.ws.receive(packet(160))
    assert.equal(workers.length, 32)
    assert.equal(h.ws.readyState, 3)
    assert.equal(h.ws.sent.length, 1)
    h.fire(1000)
    h.client.start()
    assert.equal(h.sockets.length, 1)
    assert.equal(h.timers.size, 32)
    workers[0](100)
    await tick()
    assert.equal(h.sockets.length, 2)
    h.ws.hello()
    h.ws.receive(packet(160))
    h.ws.receive(packet(0))
    assert.deepEqual(h.ws.sent.at(-1), ack('0', 100, channels[0]))
    for (let i = 1; i < 161; i++) {
      workers[i](100)
      await tick()
    }
    assert.equal(workers.length, 161)
    assert.equal(h.ws.sent.length, 3)
    assert.deepEqual(h.ws.sent.at(-1), ack('160', 100, channels[160]))
    h.stop()
  }
  {
    const workers = []
    const h = harness({ deliver: () => new Promise(resolve => workers.push(resolve)) })
    h.client.start()
    h.ws.hello()
    const other = randomUUID()
    for (let i = 0; i < 33; i++) h.ws.receive(packet(i))
    h.ws.receive(packet(33, other))
    h.client.unregister(channels[32])
    assert.deepEqual(h.ws.sent[1], ack('32', 102, channels[32]))
    workers[0](102)
    await tick()
    assert.equal(workers.length, 33)
    assert.equal(h.messages.at(-1)[0], other)
    h.ws.receive(packet(34, other))
    h.client.unregister(other)
    h.client.drain(() => {})
    const sent = h.ws.sent.length
    for (const finish of workers) finish(100)
    await tick()
    assert.equal(h.ws.sent.length, sent)
    assert.equal(workers.length, 33)
    h.stop()
  }
  {
    const h = harness({ deliver: () => new Promise(() => {}) })
    h.client.start()
    h.ws.hello()
    for (let i = 0; i < 161; i++) h.ws.receive(packet(i))
    const pending = h.client.register(randomUUID(), key)
    h.stop()
    await assert.rejects(pending)
  }
  {
    const h = harness()
    const pending = Promise.allSettled(Array.from({ length: 64 }, () => h.client.register(randomUUID(), key)))
    await assert.rejects(h.client.register(randomUUID(), key))
    h.stop()
    assert((await pending).every(result => result.status === 'rejected'))
  }
  console.log('Offline Autopush checks passed registration, ACKs, deduplication, resume, timeout, backoff, identity reset, bounds and shutdown')
}

module.exports = { server }

if (require.main === module) {
  const watchdog = setTimeout(() => { throw Error('Push transport fixture stalled') }, 5000)
  main().catch(error => {
    console.error(error)
    process.exitCode = 1
  }).finally(() => clearTimeout(watchdog))
}
