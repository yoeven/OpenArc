// Run with Node from the repository root. No profile, network, Electron or Keychain access.
const assert = require('node:assert/strict')
const { EventEmitter } = require('node:events')
const fs = require('node:fs')
const ts = require('node:module').createRequire(process.cwd() + '/package.json')('typescript')

const app = new EventEmitter()
const ipcMain = new EventEmitter()
const settings = { httpsFirst: true, autofillAddresses: true, translateTarget: 'en' }
const tab = { id: 'one', profileId: 'test' }
const sent = []
const wc = Object.assign(new EventEmitter(), {
  id: 42,
  isDestroyed: () => false,
  getURL: () => 'https://service.example/',
  send: (channel, payload) => sent.push({ channel, payload })
})
let overlay
const win = {
  win: { isDestroyed: () => false },
  isShowing: (id) => id === tab.id,
  canPromptFor: (id) => win.isShowing(id),
  showingRequest: (kind, id) => overlay?.kind === kind && overlay?.[kind]?.requestId === id,
  openOverlay: (next) => { overlay = next },
  closeOverlay: () => { overlay = null },
  overlayKind: () => overlay?.kind
}
const stages = {}
let sequence = 0
const mocks = {
  electron: { app, ipcMain },
  './store': { store: { state: { settings } }, uid: () => String(++sequence) },
  './tabs': { tabs: { tabForWebContents: () => tab, view: () => ({ webContents: wc }), get: () => tab, patch: (_, patch) => Object.assign(tab, patch) } },
  './windows': { windows: { forTab: () => win } },
  './secrets': require('./secrets-fixture.cjs')({ isEncryptionAvailable: () => true, encryptString: text => Buffer.from(text), decryptString: bytes => bytes.toString() }),
  './requestHub': { requestHub: () => ({ set: (name, _, stage) => { stages[name] = stage } }) }
}
function load(file, extra = '') {
  const source = fs.readFileSync('src/' + file + '.ts', 'utf8') + '\n' + extra
  const code = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText
  const result = {}
  Function('exports', 'require', code)(result, (name) => mocks[name] ?? (name.startsWith('node:') ? require(name) : {}))
  return result
}

async function extensionServices() {
  mocks.electron.screen = new EventEmitter()
  const commands = []
  const speechView = Object.assign(new EventEmitter(), {
    isDestroyed: () => false,
    loadURL: async () => {},
    executeJavaScript: async code => {
      if (code === 'oaNext()') return new Promise(() => {})
      commands.push(code)
    }
  })
  mocks.electron.WebContentsView = class { webContents = speechView }
  mocks['../browserSettings'] = { cookiePreferenceListeners: new WeakMap(), cookieBlockingAtLaunch: () => false, setSessionOverrides: async () => {} }
  mocks['../requestHub'] = { requestHub: () => ({ set() {} }) }
  mocks['../siteContent'] = { setContentRules() {} }
  const profiles = mocks['../profiles'] = load('main/profiles', 'export { sessions }')
  const network = mocks['../pushNetwork'] = load('main/pushNetwork')
  let target
  mocks['../tabs'] = { tabs: { view: () => ({ webContents: target }) } }
  mocks['./core'] = { wasInvoked: (_id, wc) => wc.invoked }
  const { setupSystem, SPEECH_PAGE } = load('main/extapi/system', 'export { SPEECH_PAGE }')
  const engine = { id: 'engine', manifest: { tts_engine: { voices: [{ voice_name: 'local' }] } } }
  const caller = { id: 'caller', manifest: {} }
  const profile = (controls = {}) => {
    const handlers = {}
    const events = []
    const cleanup = []
    const extensions = Object.assign(new EventEmitter(), { getAllExtensions: () => [engine, caller] })
    const api = {
      ses: Object.assign(new EventEmitter(), { extensions }),
      extension: id => extensions.getAllExtensions().find(ext => ext.id === id),
      file: (name, data) => ({ data: name === 'extension-settings.json' ? controls : data, save() {} }),
      send: (id, event, ...args) => events.push({ id, event, args }),
      handle: (name, fn) => { handlers[name] = fn },
      onDispose: fn => cleanup.push(fn),
      track(set, value) { set.add(value); cleanup.push(() => set.delete(value)) },
      handleUnder() {}, onAccessChanged() {}, onForget() {}, onListen() {}
    }
    setupSystem(api, { activeIn: () => tab, detailsFor: () => ({ id: 7 }) })
    return {
      session: api.ses,
      capture: (extension = caller) => handlers['tabCapture.getMediaStreamId']({ extension, type: 'frame', sender: { session: api.ses, isDestroyed: () => false } }),
      captured: (extension = caller) => handlers['tabCapture.getCapturedTabs']({ extension }),
      speak: text => handlers['tts.speak']({ extension: caller }, text, { extensionId: engine.id, enqueue: true }, text),
      native: text => handlers['tts.speak']({ extension: caller }, text),
      finish: id => handlers['ttsEngine.sendTtsEvent']({ extension: engine }, id, { type: 'end' }),
      speaking: handlers['tts.isSpeaking'],
      unload: extension => extensions.emit('extension-unloaded', {}, extension),
      dispose() { api.disposed = true; for (const release of cleanup) release() },
      events
    }
  }
  const requests = []
  const prediction = 'privacy.network.networkPredictionEnabled'
  const startup = {
    normal: profile(),
    controlled: profile({ 'proxy.settings': [{ extensionId: 'proxy', value: { mode: 'direct' } }] }),
    blocked: profile({ [prediction]: [{ extensionId: 'privacy', value: false }] }),
    enabled: profile({ [prediction]: [{ extensionId: 'privacy', value: true }] })
  }
  for (const [id, { session }] of Object.entries(startup)) {
    profiles.sessions.set(id, session)
    session.preconnect = options => requests.push([id, options.url, options.numSockets])
  }
  const store = mocks['./store'].store
  const original = store.state
  const tabs = Object.fromEntries(Object.keys(startup).map(id => [id, { profileId: id, url: 'https://' + id + '.example/path', splitId: 'split' }]))
  tabs.peer = { profileId: 'normal', url: 'https://normal.example/other' }
  const defaults = { proxy: { mode: 'system' }, secureDns: { enabled: true, server: '' } }
  store.state = {
    lastSession: { activeSpaceId: 'one', activeTabBySpace: { one: 'controlled' } }, spaces: [{ id: 'one' }],
    tabs, splits: { split: { tabIds: Object.keys(tabs) } }, settings: defaults
  }
  profiles.preconnectRestoredTabs()
  assert.deepEqual(requests.splice(0), [['normal', 'https://normal.example', 2], ['enabled', 'https://enabled.example', 2]])
  for (const change of [{ proxy: { mode: 'manual' } }, { secureDns: { enabled: true, server: 'https://example.test/dns-query' } }]) {
    store.state.settings = { ...defaults, ...change }
    profiles.preconnectRestoredTabs()
    assert.deepEqual(requests, [])
  }
  store.state = original
  const session = startup.normal.session
  const hint = () => session.emit('preconnect', {}, 'https://hint.example/')
  hint()
  network.setPushProxyReady(session, true)
  hint()
  network.setPushNetworkAvailable(false)
  hint()
  network.setPushNetworkAvailable(true)
  network.setPushProxyReady(session, false)
  hint()
  assert.deepEqual(requests, [['normal', 'https://hint.example/', 1]])
  for (const item of Object.values(startup)) {
    item.dispose()
    assert.equal(item.session.listenerCount('preconnect'), 0)
    assert(!profiles.restorePreconnectBlocked.has(item.session))
  }
  profiles.sessions.clear()

  const stream = profile()
  let active = false
  let issued = 0
  target = Object.assign(new EventEmitter(), {
    session: stream.session, isDestroyed: () => false, getURL: () => 'https://media.example/',
    isBeingCaptured: () => active, getMediaSourceId: () => ++issued
  })
  assert.throws(() => stream.capture(), /not been invoked/)
  target.invoked = true
  assert.equal(stream.capture(), 1)
  target.emit('enter-html-full-screen')
  assert.throws(() => stream.capture(engine), /active stream/)
  assert.equal(stream.events.length, 1, 'Fullscreen while pending must not dispatch a second event')
  active = true
  assert.throws(() => stream.capture(engine), /active stream/)
  assert.equal(issued, 1)
  assert.deepEqual(stream.captured(engine), [])
  assert.deepEqual(stream.captured(), [{ tabId: 7, status: 'active', fullscreen: true }])
  target.emit('leave-html-full-screen')
  target.emit('leave-html-full-screen')
  target.emit('enter-html-full-screen')
  active = false
  assert.equal(stream.capture(), 2)
  assert.deepEqual(stream.events.map(({ id, event, args: [info] }) => {
    assert.equal(id, caller.id)
    assert.equal(event, 'tabCapture.onStatusChanged')
    return [info.status, info.fullscreen]
  }), [['pending', false], ['active', true], ['active', false], ['active', true], ['stopped', true], ['pending', false]])
  for (const name of ['did-navigate', 'destroyed']) {
    target.emit(name)
    assert.deepEqual(stream.captured(), [])
    assert.deepEqual(target.eventNames(), [])
    stream.capture()
  }
  stream.unload(caller)
  assert.deepEqual(stream.captured(), [])
  assert.deepEqual(target.eventNames(), [])
  stream.capture(engine)
  stream.dispose()
  assert.deepEqual(target.eventNames(), [])

  const a = profile()
  const b = profile()
  a.speak('active')
  b.speak('keep')
  a.speak('discard')
  b.finish(a.events[0].args[0])
  assert.equal(a.events.length, 1, 'The same engine ID in another profile cannot finish a request')
  a.dispose()
  assert.equal(b.events[0].args[1], 'keep')
  b.finish(b.events[0].args[0])
  assert(!b.speaking(), 'Queued text from a deleted profile survived')
  b.speak('current')
  b.speak('queued')
  b.unload(caller)
  assert.equal(b.events.at(-1).event, 'ttsEngine.onStop')
  assert(!b.speaking())
  b.dispose()

  const pending = profile()
  pending.native('cancel before load')
  pending.dispose()
  await new Promise(setImmediate)
  assert(!commands.some(code => code.startsWith('oaSpeak(')))
  const c = profile()
  c.speak('current')
  c.speak('queued')
  speechView.emit('render-process-gone')
  assert(c.speaking() && c.events.length === 1, 'Losing the system voice page discarded an extension engine')
  c.unload(engine)
  assert(!c.speaking())
  assert.equal(c.events.filter(e => e.event === 'tts.onEvent' && e.args[1].type === 'error').length, 2)
  c.dispose()

  const page = {}
  const synth = new EventEmitter()
  synth.getVoices = () => []
  synth.addEventListener = (name, fn, opts) => opts?.once ? synth.once(name, fn) : synth.on(name, fn)
  synth.removeEventListener = synth.off
  const timers = new Set()
  Function('window', 'speechSynthesis', 'setTimeout', 'clearTimeout', SPEECH_PAGE)(page, synth, fn => { timers.add(fn); return fn }, fn => timers.delete(fn))
  const initial = synth.listenerCount('voiceschanged')
  for (let i = 0; i < 20; i++) {
    const pending = page.oaVoices()
    if (i % 2) synth.emit('voiceschanged')
    else for (const fn of timers) fn()
    assert.deepEqual(await pending, [])
    assert.equal(synth.listenerCount('voiceschanged'), initial)
    assert.equal(timers.size, 0)
  }
}

async function run() {
  mocks['@shared/autofill'] = load('shared/autofill')
  mocks['@shared/translate'] = load('shared/translate')
  const policy = mocks['./httpsFirst'] = load('main/httpsFirst')
  mocks['./browserSettings'] = load('main/browserSettings')
  policy.installHttpsFirst({}, true)
  const loads = []
  const page = { loadURL: async (url) => { loads.push(url) } }
  const http = (id) => ({ id, url: 'http://site' + id + '.example/', method: 'GET', resourceType: 'mainFrame', webContents: page })
  for (let i = 0; i < 500; i++) {
    const { redirectURL } = stages.beforeRequest(http(i))
    stages.errorOccurred({ ...http(i), url: redirectURL, error: 'net::ERR_CONNECTION_REFUSED' })
  }
  assert.deepEqual(loads, [])
  const request = http(499)
  const tls = request.url.replace('http:', 'https:')
  const proceed = policy.takeHttpFallback(page, tls, 'ERR_CONNECTION_REFUSED')
  assert.equal(policy.takeHttpFallback(page, tls, 'ERR_CONNECTION_REFUSED'), undefined)
  proceed()
  assert.deepEqual(loads, [request.url])
  assert.equal(stages.beforeRequest({ ...request, id: 500 }), undefined)
  assert.equal(stages.beforeRequest({ ...request, id: 501 }).redirectURL, tls)
  assert.equal(stages.beforeRequest({ ...request, id: 502, webContents: {} }).redirectURL, tls)
  for (const error of ['ERR_CERT_AUTHORITY_INVALID', 'ERR_CERT_DATE_INVALID', 'ERR_ABORTED', 'ERR_BLOCKED_BY_CLIENT', 'ERR_NAME_NOT_RESOLVED']) {
    assert.equal(stages.beforeRequest(request).redirectURL, tls)
    stages.errorOccurred({ ...request, url: tls, error: 'net::' + error })
    assert.equal(policy.takeHttpFallback(page, tls, error), undefined)
  }
  stages.errorOccurred({ ...request, url: tls, error: 'net::ERR_SSL_PROTOCOL_ERROR' })
  assert.equal(policy.takeHttpFallback(page, tls, 'ERR_SSL_PROTOCOL_ERROR'), undefined)
  assert.equal(stages.beforeRequest(request).redirectURL, tls)
  assert.deepEqual(stages.beforeRequest(request), { cancel: true })
  stages.errorOccurred({ ...request, error: 'net::ERR_BLOCKED_BY_CLIENT' })
  assert.equal(typeof policy.takeHttpFallback(page, request.url, 'ERR_BLOCKED_BY_CLIENT'), 'function')
  assert.equal(stages.beforeRequest({ ...request, method: 'POST' }), undefined)
  assert.equal(stages.beforeRequest({ ...request, resourceType: 'subFrame' }), undefined)
  for (const url of ['http://localhost/', 'http://127.0.0.1/', 'http://[::1]/', 'http://example.org:8080/', 'http://device.local/']) {
    assert.equal(stages.beforeRequest({ ...request, url }), undefined)
  }
  policy.installHttpsFirst({}, false)
  assert.deepEqual(stages, { beforeRequest: null, responseStarted: null, errorOccurred: null })

  const errors = load('main/errorPages', 'export { certExplanation, certPage, netError }')
  const leaf = { subject: { commonName: '*.gateway.example' }, subjectName: '*.gateway.example', issuerName: '<issuer>', validExpiry: 1777777777, data: 'leaf', issuerCert: { data: 'issuer' } }
  const mismatch = errors.certPage('test', 'airport.example', 'ERR_CERT_COMMON_NAME_INVALID', true, leaf)
  const advanced = mismatch.slice(mismatch.indexOf('<div id="details"'))
  assert.match(advanced, /NET::ERR_CERT_COMMON_NAME_INVALID/)
  assert.ok(advanced.includes('&lt;issuer&gt;') && advanced.includes('<pre>leaf\nissuer</pre>'))
  assert.ok(advanced.includes('it is <strong>airport.example</strong>') && advanced.includes('from <strong>*.gateway.example</strong>'))
  for (const action of ['wifi', 'retry', 'certificate']) assert.ok(advanced.includes(`class="link" data-action="${action}"`))
  const missing = errors.certPage('test', 'airport.example', 'ERR_CERT_AUTHORITY_INVALID', false)
  assert.ok(missing.includes('NET::ERR_CERT_AUTHORITY_INVALID') && !missing.includes('View Certificate') && !missing.includes('<summary'))
  assert.equal(errors.netError(-105, 'ERR_NAME_NOT_RESOLVED', 'abc.example').code, 'ERR_NAME_NOT_RESOLVED')
  assert.equal(errors.netError(-803, 'ERR_DNS_TIMED_OUT', 'abc.example').code, 'ERR_DNS_TIMED_OUT')
  const validExpiry = Date.now() / 1000 - 60
  assert.match(errors.certExplanation('ERR_CERT_DATE_INVALID', 'abc.example', { validExpiry }), /expired less than a day ago/)
  assert.match(errors.certExplanation('ERR_CERT_DATE_INVALID', 'abc.example', { validExpiry: validExpiry + 300 }), /not yet valid/)

  const auto = load('main/autofill', 'cache = { addresses: [], cards: [] }; export { saves }')
  const translate = load('main/translate', "cached = { text: 'dummy', at: Date.now() }; export { waiting, generations }")
  auto.setupAutofill()
  translate.setupTranslate()
  app.emit('web-contents-created', {}, wc)
  const submit = () => ipcMain.emit('autofill-submit', { sender: wc }, [{ 'street-address': 'Synthetic St', 'address-level2': 'Test' }])
  submit()
  const visible = overlay
  for (let i = 0; i < 500; i++) submit()
  wc.emit('did-navigate')
  assert.equal(overlay, visible)
  assert.equal(auto.saves.size, 1)
  assert.equal(auto.saves.get(win).length, 7)
  assert.equal(auto.saves.get(win)[0].offer.requestId, visible.autofillSave.requestId)
  wc.emit('render-process-gone')
  assert.equal(auto.saves.size, 0)
  assert.equal(overlay, null)

  const navigating = translate.translatePage(tab.id, 'fr')
  wc.emit('did-navigate')
  await navigating
  assert.equal(sent.length, 0)
  const pending = []
  for (let i = 0; i < 100; i++) {
    pending.push(translate.translatePage(tab.id, i % 2 ? 'fr' : 'de'))
    await Promise.resolve()
    assert.equal(translate.waiting.size, 1)
  }
  ipcMain.emit('translate-result', { sender: wc }, sent[0].payload.id, { ok: true })
  assert.equal(translate.waiting.size, 1)
  ipcMain.emit('translate-result', { sender: wc }, sent.at(-1).payload.id, { ok: true })
  await Promise.all(pending)
  assert.equal(tab.translate.state, 'translated')
  const reverting = translate.translatePage(tab.id, 'de')
  await Promise.resolve()
  translate.revertTranslation(tab.id)
  assert.equal(translate.waiting.size, 0)
  await reverting
  submit()
  const closing = translate.translatePage(tab.id, 'fr')
  await Promise.resolve()
  wc.emit('destroyed')
  assert.equal(translate.waiting.size, 0)
  assert.equal(translate.generations.size, 0)
  assert.equal(auto.saves.size, 0)
  assert.equal(overlay, null)
  await closing
  await extensionServices()
  console.log('Synthetic HTTPS fallback, preconnect, autofill, translation, speech and tab capture lifetime checks passed')
}
const timeout = setTimeout(() => { throw new Error('Unsettled service promise') }, 5000)
run().finally(() => clearTimeout(timeout))
