// Only synthetic identities and events. Never enumerate a certificate store to test this.
const assert = require('node:assert/strict')
const { EventEmitter } = require('node:events')
const { readFileSync } = require('node:fs')
const { resolve } = require('node:path')
const ts = require('typescript')

const source = readFileSync(resolve(__dirname, '../../../../src/main/clientCertificates.ts'), 'utf8')
const run = new Function('exports', 'require', ts.transpileModule(source, {
  compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS }
}).outputText)
const choices = ['one\n\u202etwo', 'another'].map((subjectName, id) => ({
  subjectName, issuerName: 'Demo issuer', validExpiry: 1969000000, serialNumber: String(id), data: 'do not show'
}))

function fixture(isolatedTestVault) {
  const app = new EventEmitter()
  const changes = new EventEmitter()
  const win = Object.assign(new EventEmitter(), { isDestroyed: () => false, isVisible: () => true, isMinimized: () => false })
  const wc = Object.assign(new EventEmitter(), { getURL: () => 'https://intranet.test/', isDestroyed: () => false })
  const displayed = []
  let cancelled = 0
  const native = {
    showClientCertificate(id, host, labels, done) {
      displayed.push({ id, host, labels, done })
      return true
    },
    cancelPrompt(id) {
      assert.equal(id, 77)
      cancelled++
    }
  }
  const deps = {
    electron: { app },
    './nativeWindows': { nativeWindowId: () => 77, nativeWindows: () => native },
    './store': { store: { onChange(fn) {
      changes.on('change', fn)
      return () => changes.off('change', fn)
    } } },
    './vaultIsolation': { isolatedTestVault }
  }
  const mod = {}
  run(mod, id => deps[id])
  mod.setupClientCertificates()
  const request = (target = wc, host = 'intranet.test:443', certs = choices, prevented = false) => {
    const replies = []
    const event = { defaultPrevented: prevented, preventDefault() { this.defaultPrevented = true } }
    assert(app.emit('select-client-certificate', event, target, host, certs, (...args) => replies.push(args)))
    assert(event.defaultPrevented)
    return replies
  }
  assert.deepEqual(request(), [[]])
  assert.deepEqual(request(null), [[]])
  assert.deepEqual(request(wc, undefined, undefined, true), [])
  let owner = win
  mod.trackClientCertificates(wc, () => owner)
  const clean = () => {
    assert.equal(changes.listenerCount('change'), 0)
    for (const name of ['minimize', 'close']) assert.equal(win.listenerCount(name), 0)
    for (const name of ['destroyed', 'render-process-gone']) assert.equal(wc.listenerCount(name), 0)
  }
  if (isolatedTestVault) {
    assert.deepEqual(request(), [[]])
    assert.deepEqual(displayed, [])
    return clean()
  }
  for (const host of ['other.test:443', 'intranet.test:8443', 'intranet.test:443/', 'intranet.test:443\n']) assert.deepEqual(request(wc, host), [[]])
  assert.deepEqual(request(wc, undefined, []), [[]])
  owner = undefined
  assert.deepEqual(request(), [[]])
  owner = win
  assert.equal(displayed.length, 0)
  const accepted = request()
  const current = displayed[0]
  assert.equal(current.host, 'intranet.test:443')
  assert(!/[\n\u202e]|do not show/.test(current.labels.join('')))
  assert(current.labels[1].includes('another'))
  assert.deepEqual(request(), [[]])
  wc.emit('did-start-navigation', { isMainFrame: false })
  wc.emit('did-start-navigation', { isMainFrame: true, isSameDocument: true })
  assert.deepEqual(accepted, [])
  current.done('1')
  assert.equal(accepted[0][0], choices[1])
  current.done('0')
  assert.equal(accepted.length, 1)
  clean()
  for (const index of [null, '-1', '2', '01', '', '1.0']) {
    const rejected = request()
    displayed.at(-1).done(index)
    assert.deepEqual(rejected, [[]])
    clean()
  }
  for (const cancel of [
    () => wc.emit('destroyed'),
    () => wc.emit('render-process-gone'),
    () => win.emit('minimize'),
    () => win.emit('close'),
    () => { owner = undefined; changes.emit('change') },
    () => wc.emit('did-start-navigation', { isMainFrame: true, url: 'https://elsewhere.test/' })
  ]) {
    const denied = request()
    const before = cancelled
    cancel()
    assert.equal(cancelled, before + 1)
    displayed.at(-1).done('1')
    assert.deepEqual(denied, [[]])
    owner = win
    clean()
  }
  assert.deepEqual(request(), [[]])
  const pending = request(wc, 'elsewhere.test:443')
  wc.emit('did-redirect-navigation', { isMainFrame: true, url: 'https://final.test:7443/' })
  assert.deepEqual(pending, [[]])
  const redirect = request(wc, 'final.test:7443')
  wc.emit('did-stop-loading')
  assert.deepEqual(redirect, [[]])
  const recheck = request()
  owner = undefined
  displayed.at(-1).done('0')
  assert.deepEqual(recheck, [[]])
  owner = win
  native.showClientCertificate = () => false
  assert.deepEqual(request(), [[]])
  clean()
}

fixture(true)
fixture(false)
console.log('Client certificate isolation, origin, selection, redirect, owner, cancellation and cleanup passed')
