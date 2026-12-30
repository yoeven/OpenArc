// node .agents/skills/openarc-browser-dev/scripts/extension-port-lifetime.cjs
// Real transferable Node ports between the user-script preload and the main handler. Frame and extension events are synthetic.
const assert = require('node:assert/strict')
const { EventEmitter, once } = require('node:events')
const { readFileSync } = require('node:fs')
const { test } = require('node:test')
const ts = require('typescript')

function load(path, imports, globals = {}) {
  const code = ts.transpileModule(readFileSync('src/' + path + '.ts', 'utf8'), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText
  const result = {}
  Function('exports', 'require', ...Object.keys(globals), code)(result, name => imports[name] || {}, ...Object.values(globals))
  return result
}

class MainPort extends EventEmitter {
  constructor(port) {
    super()
    this.port = structuredClone(port, { transfer: [port] })
    this.port.on('close', () => this.emit('close'))
  }
  start() { this.port.on('message', data => this.emit('message', { data })) }
  postMessage(data) { this.port.postMessage(data) }
  close() { this.port.close() }
}

const chromeObject = load('preload/chromeObject', {})

function fixture(t) {
  const invokes = {}
  const timers = new Set()
  const ipcMain = Object.assign(new EventEmitter(), { handle: (name, fn) => { invokes[name] = fn } })
  const { setupUserScripts } = load('main/extapi/userScripts', {
    electron: { ipcMain }, '../paths': { preloadPath: name => name }, './core': { matchesAny: patterns => !!patterns.length }
  }, {
    setTimeout(fn, ms) {
      assert.equal(ms, 5 * 60_000)
      timers.add(fn)
      return fn
    },
    clearTimeout: fn => timers.delete(fn)
  })
  const enabled = new Set(['a', 'b'])
  const extensions = Object.assign(new EventEmitter(), { getAllExtensions: () => [...enabled].map(id => ({ id })) })
  const preloads = new Set()
  const ses = { extensions, registerPreloadScript: item => preloads.add(item.id), unregisterPreloadScript: id => preloads.delete(id) }
  const sender = Object.assign(new EventEmitter(), { session: ses })
  const data = Object.fromEntries([...enabled].map(id => [id, {
    worlds: { '': { messaging: true } }, scripts: [{ allFrames: true, matches: ['<all_urls>'], runAt: 'document_start', js: [{ code: 'void 0' }] }]
  }]))
  const events = new EventEmitter()
  const handlers = {}
  const cleanup = new Set()
  const dispose = () => {
    for (const fn of cleanup) fn()
    cleanup.clear()
  }
  t.after(dispose)
  const connections = []
  const requests = []
  const lost = []
  events.on('runtime.onUserScriptConnect', (extension, id, name, from) => connections.push({ extension, id, name, from }))
  events.on('runtime.onUserScriptMessage', (extension, token, message) => requests.push({ extension, token, message }))
  events.on('userScripts.portDisconnected', (_extension, id) => lost.push(id))
  setupUserScripts({
    ses, file: () => ({ data, save() {} }), has: () => true, canAccess: () => true, extension: id => enabled.has(id) && { id },
    listening: () => [...enabled], send: (id, name, ...args) => events.emit(name, id, ...args),
    handle: (name, fn) => { handlers[name] = fn }, onForget() {}, onDispose: fn => cleanup.add(fn)
  }, { detailsFor: () => ({ id: 7 }) })
  const post = (id, message, extension = 'a') => handlers['userScripts.portPost']({ extension: { id: extension } }, id, message)
  const disconnect = (id, extension = 'a') => handlers['userScripts.portDisconnect']({ extension: { id: extension } }, id)
  const reply = (token, value, extension = 'a') => handlers['userScripts.reply']({ extension: { id: extension } }, token, value)
  const frame = (routingId = 0) => {
    const window = new EventEmitter()
    window.addEventListener = window.on
    window.removeEventListener = window.off
    const location = new URL('https://example.invalid/')
    const senderFrame = { processId: 1, routingId, frameTreeNodeId: routingId, parent: routingId ? {} : null, url: location.href }
    const worlds = {}
    const peers = new Set()
    const channels = []
    const destroy = () => { for (const port of peers) port.close() }
    t.after(destroy)
    class DocumentChannel extends MessageChannel {
      constructor() {
        super()
        peers.add(this.port1)
        this.port1.once('close', () => peers.delete(this.port1))
      }
    }
    const ipcRenderer = Object.assign(new EventEmitter(), {
      invoke: async (name, ...args) => invokes[name]({ sender, senderFrame }, ...args),
      sendSync(name, ...args) {
        const event = { sender, senderFrame }
        ipcMain.emit(name, event, ...args)
        return event.returnValue
      },
      postMessage(name, request, [port]) {
        const channel = new MainPort(port)
        channels.push(channel)
        ipcMain.emit(name, { sender, senderFrame, ports: [channel] }, request)
      }
    })
    const contextBridge = { exposeInIsolatedWorld: (id, key, value) => { worlds[id][key] = value } }
    const webFrame = {
      setIsolatedWorldInfo: id => { worlds[id] = {} },
      executeJavaScriptInIsolatedWorld: async (id, [script]) => Function('globalThis', script.code)(worlds[id])
    }
    load('preload/user-scripts', { electron: { ipcRenderer, webFrame, contextBridge }, './chromeObject': chromeObject }, {
      process: { isMainFrame: !routingId }, window, location, MessageChannel: DocumentChannel
    })
    const runtime = (id = 'a') => Object.values(worlds).find(world => world.chrome.runtime.id === id).chrome.runtime
    const connect = id => runtime(id).connect({ name: 'sample' })
    for (const world of Object.values(worlds)) assert.equal(typeof world.chrome.csi, 'function')
    return { window, connect, destroy, channels, runtime }
  }
  return { frame, sender, events, connections, lost, post, disconnect, enabled, extensions, preloads, dispose, requests, reply, timers }
}

const disconnected = port => new Promise(resolve => port.onDisconnect.addListener(() => resolve()))

test('Concurrent and repeated connections leave no tab or document listeners', { timeout: 5000 }, async t => {
  const f = fixture(t)
  const page = f.frame()
  const done = Promise.withResolvers()
  f.events.on('userScripts.portDisconnected', () => { if (f.lost.length === 100) done.resolve() })
  const many = Array.from({ length: 50 }, () => page.connect())
  assert.equal(page.window.listenerCount('pagehide'), 1)
  assert.equal(f.sender.listenerCount('destroyed'), 0)
  for (const port of many) port.disconnect()
  for (let i = 0; i < 50; i++) page.connect().disconnect()
  await done.promise
  assert.equal(new Set(f.lost).size, 100)
  assert.equal(page.window.listenerCount('pagehide'), 0)
  assert(page.channels.every(channel => !channel.eventNames().length))
  for (const id of f.lost) assert.throws(() => f.post(id, null), /disconnected/)
})

test('Messages sent just before disconnect arrive in order and only the peer receives a disconnect', { timeout: 5000 }, async t => {
  const f = fixture(t)
  const page = f.frame()
  const first = page.connect()
  const seen = []
  first.onDisconnect.addListener(() => seen.push('local'))
  f.events.on('userScripts.portMessage', (_extension, _id, value) => seen.push(value))
  const ended = once(f.events, 'userScripts.portDisconnected')
  first.postMessage(1)
  first.postMessage(null)
  first.disconnect()
  first.disconnect()
  await ended
  assert.deepEqual(seen, [1, null])
  const second = page.connect()
  const id = f.connections[1].id
  second.onMessage.addListener(value => seen.push(value))
  const closed = disconnected(second)
  f.post(id, 2)
  f.post(id, 3)
  f.disconnect(id)
  f.disconnect(id)
  await closed
  assert.deepEqual(seen, [1, null, 2, 3])
  assert.deepEqual(f.lost, [f.connections[0].id])
})

test('Navigation and abrupt frame loss close only that document, and a new document can reuse the routing ID', { timeout: 5000 }, async t => {
  const f = fixture(t)
  const top = f.frame()
  const child = f.frame(11)
  const live = top.connect()
  const old = child.connect()
  const [parent, nested] = f.connections
  assert.deepEqual([nested.extension, nested.name, nested.from.frameId], ['a', 'sample', 11])
  child.window.emit('pagehide', { isTrusted: false })
  assert.equal(child.window.listenerCount('pagehide'), 1)
  const left = once(f.events, 'userScripts.portDisconnected')
  child.window.emit('pagehide', { isTrusted: true, persisted: true })
  assert.deepEqual(await left, ['a', nested.id])
  assert.throws(() => old.postMessage(null), /disconnected/)
  const next = f.frame(11)
  next.connect()
  const gone = once(f.events, 'userScripts.portDisconnected')
  next.destroy()
  assert.deepEqual(await gone, ['a', f.connections.at(-1).id])
  assert.deepEqual(f.lost, [nested.id, f.connections.at(-1).id])
  const payload = { closed: true, n: 1 }
  const outbound = once(f.events, 'userScripts.portMessage')
  live.postMessage(payload)
  assert.deepEqual(await outbound, ['a', parent.id, payload])
  const inbound = new Promise(resolve => live.onMessage.addListener(resolve))
  f.post(parent.id, payload)
  assert.deepEqual(await inbound, payload)
  const closed = disconnected(live)
  f.disconnect(parent.id)
  await closed
  assert.equal(top.window.listenerCount('pagehide'), 0)
  assert.throws(() => live.postMessage(null), /disconnected/)
})

test('Extension unload, API disposal and refused connections clean up both ends', { timeout: 5000 }, async t => {
  const f = fixture(t)
  const page = f.frame()
  const a = page.connect()
  const b = page.connect('b')
  const [first, second] = f.connections
  f.disconnect(first.id, 'b')
  assert.throws(() => f.post(first.id, null, 'b'), /disconnected/)
  const removed = disconnected(a)
  f.enabled.delete('a')
  f.extensions.emit('extension-unloaded', {}, { id: 'a' })
  await removed
  await disconnected(page.connect('a'))
  assert.throws(() => f.post(first.id, null), /disconnected/)
  const reply = new Promise(resolve => b.onMessage.addListener(resolve))
  f.post(second.id, 'alive', 'b')
  assert.equal(await reply, 'alive')
  const retired = disconnected(b)
  f.dispose()
  await retired
  await disconnected(page.connect('b'))
  assert.throws(() => f.post(second.id, null, 'b'), /disconnected/)
  assert.equal(page.window.listenerCount('pagehide'), 0)
  assert(page.channels.every(channel => !channel.eventNames().length))
  assert.equal(f.preloads.size, 0)
  assert.equal(f.extensions.listenerCount('extension-unloaded'), 0)
  assert.equal(f.connections.length, 2)
})

test('One-shot replies belong to the receiving extension and settle on timeout, unload or disposal', { timeout: 5000 }, async t => {
  const f = fixture(t)
  const page = f.frame()
  const a = page.runtime()
  const b = page.runtime('b')
  const sent = a.sendMessage({ request: 1 })
  const { token } = f.requests[0]
  f.reply(token, 'wrong', 'b')
  assert.equal(f.timers.size, 1)
  f.reply(token, 'right')
  f.reply(token, 'late')
  assert.equal(await sent, 'right')
  assert.equal(f.timers.size, 0)
  const closed = /message port closed before a response was received/
  const waiting = a.sendMessage('timeout')
  for (const expire of f.timers) expire()
  await assert.rejects(waiting, closed)
  assert.equal(f.timers.size, 0)
  const removed = new Promise(resolve => a.sendMessage('unload', () => resolve(a.lastError?.message)))
  const pending = b.sendMessage('dispose')
  f.extensions.emit('extension-unloaded', {}, { id: 'a' })
  assert.match(await removed, closed)
  assert.equal(a.lastError, undefined)
  assert.equal(f.timers.size, 1)
  f.dispose()
  await assert.rejects(pending, closed)
  assert.equal(f.timers.size, 0)
})
