// Electron keeps Session objects alive until shutdown. Their retired request handlers should be collectible.
const assert = require('node:assert/strict')
const { readFileSync } = require('node:fs')
const ts = require('typescript')
const code = readFileSync('src/main/requestHub.ts', 'utf8')
const { outputText } = ts.transpileModule(code, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } })
const api = {}
Function('exports', outputText)(api)
const { requestHub } = api
const tick = () => new Promise(resolve => setImmediate(resolve))

function retire(cancel) {
  const installed = {}
  const session = { webRequest: {
    onBeforeRequest: (...args) => { installed.before = args.at(-1) },
    onBeforeSendHeaders: (...args) => { installed.send = args.at(-1) },
    onHeadersReceived: (...args) => { installed.receive = args.at(-1) },
    onCompleted: (...args) => { installed.completed = args.at(-1) }
  } }
  const hub = requestHub(session)
  const stage = () => ({ cancel: true })
  hub.set('beforeRequest', 'test', stage)
  hub.set('completed', 'test', stage)
  assert.equal(typeof installed.before, 'function')
  assert.equal(typeof installed.completed, 'function')
  hub.dispose(cancel ? 'cancel' : 'detach')
  hub.dispose()
  hub.set('beforeRequest', 'late', stage)
  assert.equal(installed.completed, null)
  if (cancel) {
    assert.equal(installed.send, installed.before)
    assert.equal(installed.receive, installed.before)
    const replies = []
    installed.before({}, reply => replies.push(reply))
    assert.deepEqual(replies, [{ cancel: true }])
  } else assert.equal(installed.before, null)
  return { session, installed, hub: new WeakRef(hub), stage: new WeakRef(stage) }
}

async function pendingRequest(event, method, synchronous = false) {
  const installed = {}
  const session = { webRequest: {
    onBeforeRequest: fn => { installed.before = fn },
    onBeforeSendHeaders: fn => { installed.send = fn },
    onHeadersReceived: fn => { installed.receive = fn },
    [method]: fn => { installed.pending = fn }
  } }
  const hub = requestHub(session)
  const replies = []
  const pending = Promise.withResolvers()
  let ran = false
  hub.set(event, 'pending', () => {
    if (!synchronous) return pending.promise
    hub.dispose('cancel')
    return { redirectURL: 'https://ignored.test/' }
  })
  hub.set(event, 'late', () => { ran = true })
  const invoke = installed.pending
  invoke({}, reply => replies.push(reply))
  hub.dispose('cancel')
  pending.resolve({ redirectURL: 'https://ignored.test/' })
  await tick()
  assert.deepEqual(replies, [{ cancel: true }], event)
  assert.equal(ran, false)
  invoke({}, reply => replies.push(reply))
  assert.deepEqual(replies, [{ cancel: true }, { cancel: true }], event)
}

async function run() {
  assert.equal(typeof global.gc, 'function', 'Run with node --expose-gc')
  for (const [event, method] of [['beforeRequest', 'onBeforeRequest'], ['beforeSendHeaders', 'onBeforeSendHeaders'], ['headersReceived', 'onHeadersReceived']]) {
    await pendingRequest(event, method)
    await pendingRequest(event, method, true)
  }
  const retired = Array.from({ length: 128 }, (_, i) => retire(i % 2))
  assert.equal(new Set(retired.map(entry => entry.installed.before)).size, 2, 'Retired private partitions must share one stateless handler')
  for (let i = 0; i < 3; i++) {
    await tick()
    global.gc()
  }
  const remaining = name => retired.filter(sample => sample[name].deref()).length
  assert.equal(remaining('stage'), 0, 'Detached stage retained')
  assert.equal(remaining('hub'), 0, 'Disposed request hub retained by pinned session')
  for (const { session, installed } of retired) {
    requestHub(session).set('completed', 'late', () => {})
    assert.equal(installed.completed, null)
  }
  console.log(retired.length + ' retained sessions released their request hubs and rejected late registrations')
}
run().catch(error => { console.error(error); process.exitCode = 1 })
