// Compile the real receiver with an in-memory provider. No credentials, network
// or live profile. Use independent protobuf encodings for the provider's packets.
const assert = require('node:assert/strict')
const { EventEmitter } = require('node:events')
const { readFileSync } = require('node:fs')
const { default: Pbf } = require('pbf')
const ts = require('typescript')
const cache = new Map()

function compile(name, imports = {}, timers = {}) {
  if (!cache.has(name)) cache.set(name, ts.transpileModule(readFileSync('src/main/' + name + '.ts', 'utf8'), {
    compilerOptions: { target: ts.ScriptTarget.ES2023, module: ts.ModuleKind.CommonJS }
  }).outputText)
  const result = {}
  const load = id => {
    if (id === 'node:crypto') return require(id)
    if (!Object.hasOwn(imports, id)) throw Error('Unexpected browser push dependency ' + id)
    return imports[id]
  }
  Function('exports', 'require', 'process', ...Object.keys(timers), cache.get(name))(result, load, { versions: { chrome: '156.0.1.2' } }, ...Object.values(timers))
  return result
}

const protocol = compile('chromiumPushProtocol')
const config = require('../../../../build/push-config.cjs').pushConfig({ OPENARC_PUSH_PROVIDER: 'google' })
const tick = () => new Promise(resolve => setImmediate(resolve))

function frame(tag, bytes) {
  const wire = new Pbf()
  wire.writeVarint(tag)
  wire.writeBytes(bytes)
  return Buffer.from(wire.finish())
}

function packet(registration, id, data, encoding = 'aes128gcm', category = protocol.product) {
  const message = new Pbf()
  message.writeStringField(3, registration.get('sender'))
  message.writeStringField(5, category)
  const entries = [['subtype', registration.get('X-subtype')], ['message_type', 'gcm']]
  if (encoding) entries.push(['content-encoding', encoding])
  for (const entry of entries) {
    message.writeMessage(7, ([key, value], field) => {
      field.writeStringField(1, key)
      field.writeStringField(2, value)
    }, entry)
  }
  message.writeStringField(9, id)
  if (data) message.writeBytesField(21, Buffer.from(data, 'base64url'))
  return frame(8, message.finish())
}

// Both values deliberately exceed Number.MAX_SAFE_INTEGER.
const id = 0x6123456789abcdefn
const token = 0xfedcba9876543210n
const checkinReply = Buffer.from('080139efcdab8967452361411032547698badcfe', 'hex')
const configReply = Buffer.from([41, 3, 2, 10, 0])

function provider() {
  const session = {}
  const network = compile('pushNetwork')
  const timers = new Set()
  const schedule = (fn, ms) => {
    const item = { fn, ms, unref: () => item }
    timers.add(item)
    return item
  }
  let now = Date.now()
  const options = { setTimeout: schedule, clearTimeout: item => timers.delete(item), Date: { now: () => now } }
  const sockets = []
  const operations = []
  const logins = []
  const faults = []
  let deviceChecks = 0
  const ready = enabled => network.setPushProxyReady(session, enabled)
  const service = {
    PushResponseError: class extends Error {},
    async post(owner, version, signal, body, authorization) {
      assert.equal(owner, session)
      assert.equal(version, '156.0.1.2')
      signal.throwIfAborted()
      if (!authorization) {
        deviceChecks++
        if (mock.reset) return Buffer.from('080139efcdab8967452361411032547698badcff', 'hex')
        return checkinReply
      }
      assert.equal(authorization, 'AidLogin ' + id + ':' + token)
      const form = new URLSearchParams(body.toString())
      operations.push(form)
      if (form.get('delete')) return Buffer.from('token=')
      if (mock.hold) await mock.hold
      signal.throwIfAborted()
      return Buffer.from(faults.shift() ?? 'token=test-registration-' + operations.length)
    },
    async messagingSocket(owner, signal) {
      assert.equal(owner, session)
      signal.throwIfAborted()
      const socket = Object.assign(new EventEmitter(), {
        writableLength: 0, destroyed: false, sent: [],
        write(bytes) {
          assert(!this.destroyed)
          if (!this.sent.length) {
            logins.push(bytes)
            queueMicrotask(() => {
              if (!this.destroyed) this.emit('data', configReply)
            })
          }
          this.sent.push(bytes)
        },
        destroy() {
          if (this.destroyed) return
          this.destroyed = true
          this.emit('close')
        }
      })
      sockets.push(socket)
      return socket
    }
  }
  const { ChromiumPushTransport } = compile('chromiumPushTransport', {
    './pushNetwork': network, './chromiumPushProtocol': protocol, './chromiumPushNetwork': service,
    'node:timers/promises': { setTimeout: async (_, value, { signal }) => { signal.throwIfAborted(); return value } }
  }, options)
  const mock = {
    session, ready, network, operations, faults, logins, ChromiumPushTransport,
    get checks() { return deviceChecks },
    get socket() { return sockets.at(-1) },
    fire(min, max = min) {
      const timer = [...timers].find(t => t.ms >= min && t.ms <= max)
      assert(timer, 'Missing browser push timer ' + min)
      timers.delete(timer)
      now += timer.ms
      timer.fn()
    },
    closed() {
      assert(sockets.every(s => s.destroyed))
      assert.equal(timers.size, 0)
      const count = sockets.length
      ready(false)
      ready(true)
      assert.equal(sockets.length, count)
    }
  }
  return mock
}

module.exports = { provider, protocol, compile, config, tick, frame, packet, checkinReply, configReply }
