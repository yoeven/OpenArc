// Exercise the page bridge and the WebAuthn router with in-memory providers only.
const assert = require('node:assert/strict')
const { EventEmitter } = require('node:events')
const { readFileSync } = require('node:fs')
const ts = require('typescript')

function load(path, mocks, globals = {}) {
  const source = readFileSync('src/' + path + '.ts', 'utf8')
  const code = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText
  const exports = {}
  Function('exports', 'require', ...Object.keys(globals), code)(exports, id => mocks[id] ?? {}, ...Object.values(globals))
  return exports
}

async function check(flags, isolated) {
  const calls = []
  const handlers = {}
  const app = { commandLine: { hasSwitch: flag => flags.includes(flag) } }
  const ipcMain = { handle: (name, fn) => { handlers[name] = fn }, on() {} }
  const session = { extensions: new EventEmitter() }
  const frame = { url: 'https://example.test/', routingId: 7 }
  const sender = Object.assign(new EventEmitter(), { id: 1, session, mainFrame: frame })
  const extension = { id: 'a'.repeat(32) }
  const mocks = {
    electron: { app, ipcMain },
    'node:crypto': { randomInt: () => 42 },
    '../passkeys': {
      vaultAvailable: () => false,
      handlePasskeyGet: () => ({ ok: false, name: 'AbortError', message: 'Vault answered' })
    }
  }
  mocks['../vaultIsolation'] = load('main/vaultIsolation', mocks)
  const { setupWebAuthnProxy } = load('main/extapi/webAuthnProxy', mocks)
  const proxy = (op, details) => handlers['webAuthenticationProxy.' + op]({ extension }, details)
  setupWebAuthnProxy({
    ses: session, handle: ipcMain.handle, onDispose() {}, onListen() {},
    send(id, event, { requestId }) {
      assert.equal(id, extension.id)
      const kind = event.split('.on')[1]
      calls.push(kind)
      proxy('complete' + kind, kind === 'IsUvpaaRequest' ? { requestId, isUvpaa: true } : { requestId, error: { name: 'AbortError', message: 'Proxy answered' } })
    }
  })
  const native = ({ signal }) => {
    if (signal?.aborted) throw signal.reason
    calls.push('native')
    return 'native'
  }
  const credentials = Object.create({ create: native, get: native })
  class PublicKeyCredential {
    static isUserVerifyingPlatformAuthenticatorAvailable() { return true }
    static isConditionalMediationAvailable() { return true }
    static getClientCapabilities() { return { native: true } }
  }
  mocks.electron.contextBridge = { executeInMainWorld: ({ func, args }) => func(...args) }
  mocks.electron.ipcRenderer = { invoke: (name, ...args) => handlers[name]({ sender, senderFrame: frame }, ...args) }
  mocks['./tabInit'] = { tabInit: () => ({ passkeysEnabled: true }) }
  load('preload/passkeys', mocks, {
    navigator: { credentials }, window: new EventTarget(), location: new URL(frame.url), PublicKeyCredential
  }).providePasskeys()
  const challenge = new Uint8Array([1])
  const create = () => credentials.create({ publicKey: { challenge, rp: { name: 'Fixture' }, user: { id: challenge, name: 'test', displayName: 'Test' }, pubKeyCredParams: [] } })
  const get = () => credentials.get({ publicKey: { challenge } })
  assert.equal(await PublicKeyCredential.isUserVerifyingPlatformAuthenticatorAvailable(), !isolated)
  assert.equal(await PublicKeyCredential.isConditionalMediationAvailable(), !isolated)
  assert.deepEqual(await PublicKeyCredential.getClientCapabilities(), isolated ? {} : { native: true })
  if (!isolated) {
    assert.equal(await create(), 'native')
    assert.equal(await get(), 'native')
    mocks['../passkeys'].vaultAvailable = () => true
    await assert.rejects(get(), { name: 'AbortError', message: 'Vault answered' })
    return
  }
  for (const request of [create, get]) await assert.rejects(request(), { name: 'NotAllowedError' })
  proxy('attach')
  assert.equal(await PublicKeyCredential.isUserVerifyingPlatformAuthenticatorAvailable(), true)
  for (const request of [create, get]) await assert.rejects(request(), { name: 'AbortError', message: 'Proxy answered' })
  proxy('detach')
  mocks['../passkeys'].vaultAvailable = () => true
  await assert.rejects(get(), { name: 'NotAllowedError' })
  assert.deepEqual(calls, ['IsUvpaaRequest', 'CreateRequest', 'GetRequest'])
}

async function checkCancellation() {
  const handlers = {}
  const register = (name, fn) => { handlers[name] = fn }
  const session = {
    extensions: new EventEmitter(),
    // The site picks this host, so the request must take the page's proxy.
    fetch: (url, { signal }) => new Promise(resolve => {
      assert.equal(url, 'https://related.test/.well-known/webauthn')
      // Simulate a response already in flight when the caller aborts.
      lookup = { signal, release: () => resolve(Response.json({ origins: ['https://example.test'] })) }
    })
  }
  const frame = { url: 'https://example.test/', routingId: 7 }
  const sender = Object.assign(new EventEmitter(), { id: 1, session, mainFrame: frame })
  const event = { sender, senderFrame: frame }
  const extension = { id: 'a'.repeat(32) }
  const calls = []
  let sequence = 0
  let lookup
  let dispose
  const { setupWebAuthnProxy } = load('main/extapi/webAuthnProxy', {
    '../vaultIsolation': { isolatedTestVault: true },
    '../passkeys': { abortPasskeyRequest() {} },
    '@shared/domains': { registrableDomain: url => new URL(url).hostname },
    'node:crypto': { randomInt: () => ++sequence },
    electron: {
      ipcMain: { handle: register, on: register },
      net: { fetch: () => assert.fail('The default session has no proxy') }
    }
  })
  setupWebAuthnProxy({
    ses: session, handle: register, onDispose(fn) { dispose = fn }, onListen() {},
    send(id, name, value) {
      assert.equal(id, extension.id)
      calls.push([name.split('.on')[1], value.requestId ?? value])
    }
  })
  const proxy = (op, details) => handlers['webAuthenticationProxy.' + op]({ extension }, details)
  const request = (token, rpId = 'example.test') => handlers['webauthn-op'](event, 'get', {
    token, rpId, challenge: 'AQ', allowCredentials: [], hints: [], ext: {}
  })
  const complete = requestId => proxy('completeGetRequest', { requestId, error: { name: 'NotAllowedError', message: 'Fixture answered' } })
  const abort = token => handlers['webauthn-abort'](event, token)
  const navigate = routingId => sender.emit('did-frame-navigate', {}, frame.url, 200, 'OK', true, 2, routingId)
  const turn = () => new Promise(resolve => setImmediate(resolve))
  proxy('attach')
  const related = request('related', 'related.test')
  sender.emit('did-frame-navigate', {}, frame.url, 200, 'OK', false, 3, frame.routingId)
  handlers['webauthn-abort']({ sender: { id: 2, session, mainFrame: frame }, senderFrame: frame }, 'related')
  lookup.release()
  await turn()
  assert.deepEqual(calls, [['GetRequest', 1]])
  complete(calls.pop()[1])
  assert.equal((await related).message, 'Fixture answered')

  for (const cancel of [
    () => abort('old'),
    () => navigate(8),
    () => sender.emit('render-process-gone'),
    () => {
      proxy('detach')
      proxy('attach')
    }
  ]) {
    const old = request('old', 'related.test')
    cancel()
    const retry = request('retry')
    await turn()
    assert.deepEqual(calls, [['GetRequest', sequence]])
    assert.equal(lookup.signal.aborted, true)
    assert.equal((await old).name, 'AbortError')
    lookup.release()
    await turn()
    assert.deepEqual(calls, [['GetRequest', sequence]])
    assert.equal((await request('third')).name, 'OperationError')
    complete(calls.pop()[1])
    assert.equal((await retry).message, 'Fixture answered')
  }
  // Chrome accepts the old extension reply after navigation. It cannot release the next document's request.
  const previous = request('previous')
  await turn()
  const previousId = calls.pop()[1]
  navigate(frame.routingId)
  const next = request('next')
  await turn()
  const nextId = calls.pop()[1]
  complete(previousId)
  assert.equal((await previous).name, 'AbortError')
  assert.equal((await request('third')).name, 'OperationError')
  abort('next')
  assert.equal((await next).name, 'AbortError')
  assert.deepEqual(calls, [['RequestCanceled', nextId]])
  assert.throws(() => complete(nextId), /Invalid requestId/)
  const last = request('last', 'related.test')
  dispose()
  assert.equal(session.extensions.listenerCount('extension-unloaded'), 0)
  assert.equal((await last).name, 'AbortError')
  assert.equal(lookup.signal.aborted, true)
  lookup.release()
  await turn()
  assert.equal(calls.length, 1)
}

async function run() {
  const flags = ['user-data-dir', 'use-mock-keychain', 'oa-isolated-test']
  await check(flags, true)
  await check([], false)
  for (const skip of flags) await check(flags.filter(flag => flag !== skip), false)
  await checkCancellation()
  console.log('WebAuthn proxy routing, cancellation, retry, detached fallback, isolated capabilities and ordinary launch checks passed')
}

const timeout = setTimeout(() => assert.fail('WebAuthn fixture left a pending request'), 10000)
run().finally(() => clearTimeout(timeout)).catch(error => {
  console.error(error)
  process.exitCode = 1
})
