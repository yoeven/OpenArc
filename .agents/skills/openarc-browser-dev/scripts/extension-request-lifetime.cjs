// Synthetic WebContents, worker registrations and timers. Use the real request hub and extension handlers.
const assert = require('node:assert/strict')
const { EventEmitter } = require('node:events')
const { readFileSync } = require('node:fs')
const { test } = require('node:test')
const ts = require('typescript')

function compile(name) {
  const source = readFileSync('src/main/' + name + '.ts', 'utf8')
  const { outputText } = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } })
  return Function('exports', 'require', 'setTimeout', 'clearTimeout', outputText)
}

const loadNet = compile('extapi/net')
const hub = {}
compile('requestHub')(hub)
const tick = () => new Promise(resolve => setImmediate(resolve))
const url = 'https://fixture.invalid/request'
const before = 'onBeforeRequest'
const auth = 'onAuthRequired'
const terminals = ['onCompleted', 'onErrorOccurred']
const allowed = address => address === 'https://fixture.invalid' || address.startsWith('https://fixture.invalid/')

function profile(readFile, disk = {}) {
  const app = new EventEmitter()
  const timers = new Map()
  const net = {}
  const mocks = {
    electron: { app },
    'node:fs/promises': { readFile },
    'node:path': require('node:path'),
    '@shared/domains': { registrableDomain: site => site.hostname },
    '../requestHub': hub,
    '../tabs': { tabs: { tabForWebContents: wc => wc, allWebContents: () => [] } },
    '../webPrompt': { requestLogin: (_wc, _details, _info, callback, answer) => Promise.resolve(answer).then(callback) },
    './core': { patternTest: () => allowed }
  }
  loadNet(net, id => mocks[id] ?? {}, (fn, ms) => { timers.set(fn, ms); return fn }, timer => timers.delete(timer))
  const active = new Map()
  const extensions = Object.assign(new EventEmitter(), {
    getAllExtensions: () => [...active.values()],
    getExtension: id => active.get(id)
  })
  const routes = {}
  const filters = {}
  const events = [before, 'onBeforeSendHeaders', 'onSendHeaders', 'onHeadersReceived', 'onBeforeRedirect', 'onResponseStarted', ...terminals]
  const webRequest = Object.fromEntries(events.map(name => [name, (...args) => {
    routes[name] = args.at(-1)
    filters[name] = args.length > 1 ? args[0] : undefined
  }]))
  const ses = { extensions, webRequest }
  const handlers = {}
  const cleanup = []
  const sent = []
  const changed = []
  const granted = new Set()
  const badges = []
  const api = {
    ses, disposed: false,
    handle: (name, fn) => { handlers[name] = fn },
    file: (key, data) => ({ data: disk[key] ? JSON.parse(disk[key]) : data, save() { disk[key] = JSON.stringify(this.data) } }),
    handlerFor: name => name === 'action.setBadgeText' ? (_event, { text }) => badges.push(text) : undefined,
    listening: () => [...active.keys()],
    extension: id => active.get(id),
    has: (ext, permission) => ext.manifest.permissions.includes(permission) || granted.has(permission),
    canAccess: (ext, address) => active.has(ext.id) && allowed(address),
    send: (id, name, keys, details, token) => sent.push({ id, name, keys, details, token }),
    onForget() {}, onAccessChanged: fn => changed.push(fn),
    onDispose: fn => cleanup.push(fn)
  }
  net.setupNet(api)
  let serial = 0
  const host = () => Object.assign(new EventEmitter(), {
    session: ses, id: ++serial,
    isDestroyed() { return !!this.closed },
    close() { this.closed = true; this.emit('destroyed') }
  })
  const tab = host()
  const load = (letter, version, permissions, extra = {}) => {
    const id = letter.repeat(32)
    if (!active.has(id)) {
      const manifest = { manifest_version: version, permissions, ...extra }
      const extension = { id, manifest, version: extra.version, path: '/fixture/' + id, url: 'chrome-extension://' + id + '/' }
      active.set(id, extension)
      extensions.emit('extension-loaded', {}, extension)
    }
    return active.get(id)
  }
  const unload = extension => {
    active.delete(extension.id)
    extensions.emit('extension-unloaded', {}, extension)
  }
  const rules = (letter, action) => {
    const extension = load(letter, 3, ['declarativeNetRequest'])
    const rule = { id: 1, action, condition: { urlFilter: '/request', resourceTypes: ['xmlhttprequest'] } }
    handlers['declarativeNetRequest.updateSessionRules']({ extension }, { addRules: [rule] })
    return () => unload(extension)
  }
  const staticRules = letter => {
    const resources = [{ id: 'static', path: 'rules.json', enabled: true }]
    const extension = load(letter, 3, ['declarativeNetRequest'], { declarative_net_request: { rule_resources: resources } })
    return () => unload(extension)
  }
  const listen = (letter, event = before, worker = false, spec = event === auth ? ['asyncBlocking'] : event === before ? ['blocking'] : []) => {
    const extension = load(letter, worker ? 3 : 2, ['webRequest', worker ? 'webRequestAuthProvider' : 'webRequestBlocking'])
    const sender = host()
    const owner = { sender, extension, type: worker ? 'service-worker' : 'frame' }
    const key = (worker ? 'worker' : 'page' + sender.id) + ':' + event + ':1'
    handlers['webRequest.addListener'](owner, event, key, { urls: ['https://fixture.invalid/*'] }, spec)
    return {
      id: extension.id, key,
      close: () => sender.close(),
      crash: () => sender.emit('render-process-gone'),
      navigate: () => sender.emit('did-navigate'),
      unload: () => unload(extension),
      remove: () => handlers['webRequest.removeListener'](owner, event, key),
      reply: (packet, answer) => handlers['webRequest.reply'](owner, packet.token, key, answer)
    }
  }
  const raw = (changes = {}) => ({ id: ++serial, url, webContents: tab, resourceType: 'xhr', method: 'GET', ...changes })
  const request = (event = before, details = raw({ resourceType: 'mainFrame' })) => {
    const results = []
    const done = response => results.push(response)
    if (event === auth) {
      app.emit('login', { preventDefault() {} }, details.webContents, { url }, { host: 'fixture.invalid', port: 443, scheme: 'basic', isProxy: false }, done)
    } else {
      routes[event](details, done)
    }
    return results
  }
  const dispose = () => {
    api.disposed = true
    for (const fn of cleanup) fn()
    hub.requestHub(ses).dispose()
  }
  const revoke = id => { for (const callback of changed) callback(id) }
  const change = (id, permission, on) => {
    if (on) granted.add(permission)
    else granted.delete(permission)
    revoke(id)
  }
  return { change, badges, handlers, load, unload, revoke, listen, request, sent, timers, dispose, routes, filters, raw, rules, staticRules, tab, host, requestHub: hub.requestHub(ses) }
}

for (const action of ['remove', 'close', 'crash', 'navigate', 'unload']) {
  test(action + ' settles simultaneous blocking requests without waiting for timeouts', async () => {
    const { listen, request, sent, timers } = profile()
    const owner = listen('a')
    const first = request()
    const next = request()
    assert.equal(sent.length, 2)
    assert.equal(timers.size, 2)
    owner[action]()
    await tick()
    assert.deepEqual(first, [{}])
    assert.deepEqual(next, [{}])
    assert.equal(timers.size, 0)
    owner.reply(sent[0], { cancel: true })
    await tick()
    assert.deepEqual(first, [{}])
  })
}

test('closing one listener host preserves other pending listeners and prior answers', async () => {
  const { listen, request, sent, timers } = profile()
  const answered = listen('a')
  const gone = listen('a')
  const remaining = listen('a')
  const results = request()
  assert.equal(sent.length, 1)
  answered.reply(sent[0], { cancel: true })
  gone.close()
  await tick()
  assert.deepEqual(results, [])
  remaining.reply(sent[0], null)
  await tick()
  assert.deepEqual(results, [{ cancel: true }])
  assert.equal(timers.size, 0)
})

test('unloading an auth provider promptly defers to the browser', async () => {
  const { listen, request, sent, timers } = profile()
  const provider = listen('a', auth, true)
  const results = request(auth)
  assert.equal(sent.length, 1)
  provider.unload()
  await tick()
  assert.deepEqual(results, [undefined])
  assert.equal(timers.size, 0)
})

test('worker keys shared by two extensions have independent replies and removal', async () => {
  const { listen, request, sent, timers } = profile()
  const first = listen('a', auth, true)
  const second = listen('b', auth, true)
  assert.equal(first.key, second.key)
  const results = request(auth)
  assert.deepEqual(sent.map(packet => packet.id).sort(), [first.id, second.id])
  const packet = sent.find(packet => packet.id === second.id)
  first.reply(packet, { cancel: true })
  first.remove()
  await tick()
  assert.deepEqual(results, [])
  second.reply(packet, null)
  await tick()
  assert.deepEqual(results, [undefined])
  const next = request(auth)
  assert.equal(sent.length, 3)
  assert.equal(sent.at(-1).id, second.id)
  second.reply(sent.at(-1), { cancel: true })
  await tick()
  assert.deepEqual(next, [null])
  assert.equal(timers.size, 0)
})

test('profile disposal releases both request and auth waits exactly once', async () => {
  const { listen, request, sent, timers, dispose } = profile()
  const page = listen('a')
  const worker = listen('b', auth, true)
  const results = request()
  const challenge = request(auth)
  assert.equal(timers.size, 2)
  dispose()
  await tick()
  assert.equal(results.length, 1)
  assert.equal(challenge.length, 1)
  assert.equal(timers.size, 0)
  page.reply(sent[0], { cancel: true })
  worker.reply(sent[1], { cancel: true })
  await tick()
  assert.equal(results.length, 1)
  assert.equal(challenge.length, 1)
})

test('destroying the requesting tab releases only its own requests and auth prompts', async () => {
  const { tab, host, listen, raw, request, sent, timers } = profile()
  const page = listen('a')
  const worker = listen('b', auth, true)
  const first = request()
  const challenge = request(auth)
  const survivor = request(before, raw({ webContents: host() }))
  assert.equal(timers.size, 3)
  assert.equal(tab.listenerCount('destroyed'), 1)
  tab.close()
  await tick()
  assert.deepEqual(first, [{}])
  assert.deepEqual(challenge, [null])
  assert.deepEqual(survivor, [])
  assert.equal(timers.size, 1)
  page.reply(sent[0], { cancel: true })
  worker.reply(sent[1], { authCredentials: { username: 'fixture', password: 'ignored' } })
  page.reply(sent[2], { cancel: true })
  await tick()
  assert.deepEqual(first, [{}])
  assert.deepEqual(challenge, [null])
  assert.deepEqual(survivor, [{ cancel: true }])
  assert.equal(timers.size, 0)
})

test('idle and auth-only profiles keep only the extension resource filter', () => {
  const { routes, filters, listen } = profile()
  const check = () => {
    assert.deepEqual(Object.keys(routes).filter(name => routes[name]), [before])
    assert.deepEqual(filters[before], { urls: ['chrome-extension://*/*'] })
  }
  check()
  listen('a', auth, true)
  check()
  const page = listen('b')
  assert.ok(routes.onCompleted && routes.onErrorOccurred)
  page.crash()
  check()
})

test('page listeners detach after the last request or authentication reply', async () => {
  const { listen, request, routes, tab, raw, sent, dispose } = profile()
  const listener = listen('a', before, false, [])
  const worker = listen('b', auth, true)
  const requests = [raw(), raw()]
  for (const data of requests) request(before, data)
  const answer = request(auth)
  assert.equal(tab.listenerCount('destroyed'), 1)
  routes.onCompleted(requests[0])
  routes.onErrorOccurred(requests[1])
  assert.equal(tab.listenerCount('destroyed'), 1)
  worker.reply(sent.at(-1), { cancel: true })
  await tick()
  assert.deepEqual(answer, [null])
  assert.equal(tab.listenerCount('destroyed'), 0)
  request()
  listener.remove()
  assert.equal(tab.listenerCount('destroyed'), 0)
  request(auth)
  dispose()
  assert.equal(tab.listenerCount('destroyed'), 0)
})

for (const event of terminals) {
  test(event + ' releases beforeRequest views without terminal subscribers', () => {
    const { routes, tab, listen, raw, request, sent } = profile()
    listen('a', before, false, [])
    const first = raw({ initiatorOrigin: 'https://fixture.invalid' })
    assert.deepEqual(request(before, first), [{}])
    assert.equal(sent[0].details.tabId, tab.id)
    assert.equal(tab.listenerCount('destroyed'), 1)
    routes[event]({ id: first.id })
    assert.equal(tab.listenerCount('destroyed'), 0)
    assert.equal(sent.length, 1)
    // Reuse the numeric ID to detect stale metadata without exposing private maps.
    const worker = raw({ id: first.id, webContents: undefined, initiatorOrigin: 'null' })
    request(before, worker)
    assert.equal(sent[1].details.tabId, -1)
    assert.equal(sent[1].details.initiator, undefined)
    routes[event](worker)
    let reads = 0
    routes[event]({
      id: -1,
      get webContents() {
        reads++
        return tab
      }
    })
    assert.equal(reads, 0, 'cleanup-only callback should not construct a View')
  })

  test(event + ' observes current subscriptions and ignores callbacks after disposal', () => {
    const { routes, listen, raw, request, sent, tab, dispose } = profile()
    const page = listen('a', before, false, [])
    const first = raw()
    request(before, first)
    const finish = routes[event]
    const terminal = listen('b', event)
    finish({ ...first, webContents: undefined, error: 'net::ERR_ABORTED' })
    assert.equal(sent.length, 2)
    assert.equal(sent[1].id, terminal.id)
    assert.equal(sent[1].details.tabId, tab.id)
    if (event === 'onErrorOccurred') assert.equal(sent[1].details.error, 'net::ERR_ABORTED')
    terminal.remove()
    finish(raw())
    assert.equal(sent.length, 2)
    const pending = raw()
    request(before, pending)
    page.remove()
    assert.ok(!routes.onCompleted && !routes.onErrorOccurred)
    const replacement = listen('c', event)
    assert.ok(!routes[terminals.find(name => name !== event)])
    routes[event]({ ...pending, webContents: undefined, initiatorOrigin: 'null' })
    assert.equal(sent.length, 4)
    assert.equal(sent[3].id, replacement.id)
    assert.equal(sent[3].details.tabId, -1, 'last subscriber removal should clear abandoned views')
    const stale = routes[event]
    dispose()
    stale(raw())
    assert.equal(sent.length, 4)
  })
}

test('An allowed resource does not reveal a web request from a withheld site', () => {
  const { listen, raw, request, sent } = profile()
  listen('a', before, false, [])
  const origin = 'https://withheld.invalid'
  assert.deepEqual(request(before, raw({ initiatorOrigin: origin })), [{}])
  assert.equal(sent.length, 0)
  request(before, raw({ initiatorOrigin: 'https://fixture.invalid' }))
  assert.equal(sent.length, 1)
})

test('Extensions never see or change what the browser asks for itself', () => {
  const { rules, listen, raw, request, sent, load, tab } = profile()
  rules('a', { type: 'block' })
  listen('b')
  listen('c', 'onCompleted')
  const origin = 'https://fixture.invalid'
  const seen = changes => {
    sent.length = 0
    const first = raw(changes)
    const blocked = request(before, first)
    return { packets: sent.length, blocked: !!blocked[0]?.cancel }
  }
  const own = { webContents: undefined }
  assert.deepEqual(seen(own), { packets: 0, blocked: false }, 'Suggestions, Translate and update checks have no page')
  assert.deepEqual(seen({ ...own, resourceType: 'other' }), { packets: 0, blocked: false })
  sent.length = 0
  request('onCompleted', { ...raw(own), statusCode: 200 })
  assert.equal(sent.length, 0)
  // Workers and pages with an opaque origin name what asked. A page, its favicon and its downloads bring their tab.
  for (const initiatorOrigin of [origin, 'null']) assert.equal(seen({ ...own, initiatorOrigin }).blocked, true, initiatorOrigin)
  assert.equal(seen({ webContents: tab }).blocked, true)
  assert.equal(seen({ webContents: { ...tab, isDestroyed: () => true } }).blocked, true, 'A page that closed still made its request')
  for (const resourceType of ['mainFrame', 'subFrame']) assert.equal(seen({ ...own, resourceType }).packets, 1, resourceType)
  const extension = load('a', 3, [])
  assert.equal(seen({ ...own, initiatorOrigin: 'chrome-extension://' + extension.id }).blocked, true, 'An extension’s own background')
})

test('redirect hops preserve tab, frame and initiator while updating URL and method', () => {
  const { routes, tab, listen, raw, request, sent } = profile()
  listen('a', before, false, [])
  listen('a', 'onBeforeRedirect')
  listen('a', 'onCompleted')
  const first = raw({ method: 'POST', frame: { frameTreeNodeId: 21, parent: { frameTreeNodeId: 7 } }, initiatorOrigin: 'https://fixture.invalid' })
  request(before, first)
  const next = raw({ id: first.id, url: url + '/second', webContents: undefined })
  const last = { ...next, url: url + '/final' }
  routes.onBeforeRedirect({ ...first, redirectURL: next.url, statusCode: 302 })
  request(before, next)
  routes.onBeforeRedirect({ ...next, redirectURL: last.url, statusCode: 301 })
  request(before, last)
  routes.onCompleted({ ...last, statusCode: 200 })
  assert.deepEqual(sent.map(packet => packet.details.url), [url, url, next.url, next.url, last.url, last.url])
  assert.deepEqual(sent.map(packet => packet.details.method), ['POST', 'POST', 'GET', 'GET', 'GET', 'GET'])
  assert.equal(sent[1].details.redirectUrl, next.url)
  assert.equal(sent[3].details.redirectUrl, last.url)
  for (const { details } of sent) {
    assert.equal(details.requestId, String(first.id))
    assert.equal(details.tabId, tab.id)
    assert.equal(details.frameId, 21)
    assert.equal(details.parentFrameId, 0)
    assert.equal(details.initiator, first.initiatorOrigin)
  }
})

const setHeader = header => [{ header, operation: 'set', value: 'yes' }]
const modify = (letter, response = false) => ({
  type: 'modifyHeaders',
  requestHeaders: setHeader('x-' + letter),
  ...(response ? { responseHeaders: setHeader('x-reply-' + letter) } : {})
})
const outgoing = (request, details) => request('onBeforeSendHeaders', { ...details, requestHeaders: {} })
const incoming = (request, details) => request('onHeadersReceived', { ...details, responseHeaders: {} })

for (const event of terminals) {
  test(event + ' clears request-only DNR state without webRequest listeners', () => {
    const { rules, raw, routes, request, requestHub, sent } = profile()
    const unload = rules('a', modify('a'))
    assert.ok(!routes.onHeadersReceived)
    const first = raw()
    request(before, first)
    assert.deepEqual(outgoing(request, first), [{ requestHeaders: { 'x-a': 'yes' } }])
    const pending = raw()
    if (event === 'onErrorOccurred') requestHub.set('beforeRequest', 'fixture', () => ({ cancel: true }))
    assert.deepEqual(request(before, pending), [event === 'onErrorOccurred' ? { cancel: true } : {}])
    routes[event](first)
    routes[event](pending)
    assert.deepEqual(outgoing(request, first), [{}])
    assert.deepEqual(outgoing(request, pending), [{}])
    assert.equal(sent.length, 0)
    unload()
    assert.ok(!routes.onCompleted && !routes.onErrorOccurred)
  })
}

test('only the current static rules are parsed after an extension reload or profile disposal', async () => {
  const reads = []
  const { staticRules, routes, raw, request, dispose } = profile(() => new Promise(resolve => reads.push(resolve)))
  let parsed = 0
  const text = {
    toString() {
      parsed++
      return JSON.stringify([{ id: 1, action: { type: 'block' }, condition: { urlFilter: '/request' } }])
    }
  }
  const unload = staticRules('a')
  unload()
  staticRules('a')
  reads[0](text)
  await tick()
  assert.equal(parsed, 0)
  assert.ok(!routes.onCompleted && !routes.onErrorOccurred)
  reads[1](text)
  await tick()
  assert.equal(parsed, 1)
  const blocked = raw()
  assert.deepEqual(request(before, blocked), [{ cancel: true }])
  assert.ok(!routes.onBeforeSendHeaders && !routes.onHeadersReceived)
  routes.onErrorOccurred?.(blocked)
  staticRules('b')
  dispose()
  reads[2](text)
  await tick()
  assert.equal(parsed, 1)
  assert.ok(!Object.values(routes).some(Boolean))
})

test('Changing site access drops pending header changes and blocking replies for just that extension', async () => {
  const { rules, raw, routes, request, revoke, listen, sent, timers } = profile()
  rules('a', modify('a', true))
  rules('b', modify('b', true))
  const first = raw()
  request(before, first)
  revoke('a'.repeat(32))
  assert.deepEqual(outgoing(request, first), [{ requestHeaders: { 'x-b': 'yes' } }])
  assert.deepEqual(incoming(request, first), [{ responseHeaders: { 'x-reply-b': ['yes'] } }])
  routes.onCompleted(first)
  const owner = listen('c')
  const waiting = request()
  const packet = sent.at(-1)
  assert.equal(timers.size, 1)
  revoke(owner.id)
  owner.reply(packet, { cancel: true })
  await tick()
  assert.deepEqual(waiting, [{}])
  assert.equal(timers.size, 0)
})

test('DNR unload drops only the removed extension’s in-flight header changes, even after reload', () => {
  const { rules, raw, routes, request } = profile()
  const unload = rules('a', modify('a', true))
  rules('b', modify('b', true))
  const first = raw()
  request(before, first)
  unload()
  rules('a', modify('new', true))
  assert.deepEqual(outgoing(request, first), [{ requestHeaders: { 'x-b': 'yes' } }])
  assert.deepEqual(incoming(request, first), [{ responseHeaders: { 'x-reply-b': ['yes'] } }])
  routes.onCompleted(first)
  const next = raw()
  request(before, next)
  assert.deepEqual(outgoing(request, next), [{ requestHeaders: { 'x-new': 'yes', 'x-b': 'yes' } }])
  assert.deepEqual(incoming(request, next), [{ responseHeaders: { 'x-reply-new': ['yes'], 'x-reply-b': ['yes'] } }])
  routes.onCompleted(next)
})

test('request owner destruction clears abandoned DNR state while other tabs and workers keep their changes', () => {
  const { host, tab, rules, raw, routes, request } = profile()
  rules('a', modify('a', true))
  const abandoned = Array.from({ length: 100 }, () => raw())
  const others = [raw({ webContents: host() }), raw({ webContents: undefined, initiatorOrigin: 'null' })]
  for (const details of [...abandoned, ...others]) request(before, details)
  assert.equal(tab.listenerCount('destroyed'), 1)
  tab.close()
  for (const details of abandoned) {
    assert.deepEqual(outgoing(request, details), [{}])
    assert.deepEqual(incoming(request, details), [{}])
    routes.onErrorOccurred(details)
  }
  for (const details of others) {
    assert.deepEqual(outgoing(request, details), [{ requestHeaders: { 'x-a': 'yes' } }])
    assert.deepEqual(incoming(request, details), [{ responseHeaders: { 'x-reply-a': ['yes'] } }])
    routes.onCompleted(details)
  }
})

test('evicting the oldest of 4001 pending views also releases its pending header rule', () => {
  const { tab, rules, raw, request } = profile()
  rules('a', modify('a'))
  const first = raw()
  request(before, first)
  // Unmatched requests fill the view cache but leave the header cache below its own limit.
  for (let i = 0; i < 3999; i++) request(before, raw({ url: 'https://fixture.invalid/unmatched' }))
  const last = raw()
  request(before, last)
  assert.equal(tab.listenerCount('destroyed'), 1)
  assert.deepEqual(outgoing(request, first), [{}])
  assert.deepEqual(outgoing(request, last), [{ requestHeaders: { 'x-a': 'yes' } }])
  tab.close()
})

const headerRule = (id, condition, header = 'x-dynamic') => ({ id, action: { type: 'modifyHeaders', requestHeaders: setHeader(header) }, condition: { resourceTypes: ['xmlhttprequest'], ...condition } })

test('Choices about packaged rules last until an update, while dynamic rules and the badge setting stay', async () => {
  const disk = {}
  const files = { 'on.json': [headerRule(1, { urlFilter: '/request' }, 'x-on'), headerRule(2, { urlFilter: '/request' }, 'x-second')], 'off.json': [headerRule(1, { urlFilter: '/request' }, 'x-off')] }
  const read = async path => JSON.stringify(files[path.split('/').at(-1)])
  const resources = [{ id: 'on', path: 'on.json', enabled: true }, { id: 'off', path: 'off.json', enabled: false }]
  const start = version => {
    const run = profile(read, disk)
    const extension = run.load('a', 3, ['declarativeNetRequest'], { version, declarative_net_request: { rule_resources: resources } })
    const call = (name, options) => run.handlers['declarativeNetRequest.' + name]({ extension }, options)
    const headers = async () => {
      for (let i = 0; i < 5; i++) await tick()
      const details = run.raw()
      run.request(before, details)
      return Object.keys(outgoing(run.request, details)[0].requestHeaders ?? {}).sort()
    }
    const badge = async () => {
      run.request(before, run.raw({ url: 'https://fixture.invalid/blocked' }))
      for (const show of run.timers.keys()) show()
      await tick()
      return run.badges
    }
    return { ...run, call, headers, badge }
  }
  const first = start('1.0')
  await first.call('updateDynamicRules', { addRules: [headerRule(1, { urlFilter: '/request' }), { id: 2, action: { type: 'block' }, condition: { urlFilter: '/blocked' } }] })
  await first.call('updateEnabledRulesets', { disableRulesetIds: ['on'], enableRulesetIds: ['off'] })
  first.call('setExtensionActionOptions', { displayActionCountAsBadgeText: true })
  assert.deepEqual(await first.headers(), ['x-dynamic', 'x-off'])
  first.dispose()

  const again = start('1.0')
  assert.deepEqual(await again.headers(), ['x-dynamic', 'x-off'], 'A restart keeps the choices')
  assert.deepEqual(await again.badge(), ['1'], 'A restart keeps the badge setting')
  await again.call('updateEnabledRulesets', { enableRulesetIds: ['on'], disableRulesetIds: ['off'] })
  await again.call('updateStaticRules', { rulesetId: 'on', disableRuleIds: [2] })
  assert.deepEqual(await again.headers(), ['x-dynamic', 'x-on'])
  again.dispose()

  const updated = start('2.0')
  assert.deepEqual(await updated.headers(), ['x-dynamic', 'x-on', 'x-second'], 'An update starts from its own manifest')
  assert.deepEqual(await updated.badge(), ['1'])
  updated.dispose()
  assert.deepEqual(await start('2.0').headers(), ['x-dynamic', 'x-on', 'x-second'])
})

test('A rule applies once when the address repeats its token or host', () => {
  const { load, handlers, raw, request } = profile()
  const extension = load('a', 3, ['declarativeNetRequest'])
  const append = (id, header, condition) => ({ id, action: { type: 'modifyHeaders', requestHeaders: [{ header, operation: 'append', value: 'once' }] }, condition: { resourceTypes: ['xmlhttprequest'], ...condition } })
  handlers['declarativeNetRequest.updateSessionRules']({ extension }, { addRules: [append(1, 'accept', { urlFilter: '||fixture.invalid^' }), append(2, 'accept-language', { urlFilter: '/fixture/' })] })
  const details = raw({ url: 'https://fixture.invalid/fixture/?next=fixture.invalid/fixture/' })
  request(before, details)
  assert.deepEqual(request('onBeforeSendHeaders', { ...details, requestHeaders: { Accept: 'a', 'Accept-Language': 'b' } }), [{ requestHeaders: { Accept: 'a, once', 'Accept-Language': 'b, once' } }])
})

test('Web request access follows the permissions the user has granted now', async () => {
  const { load, handlers, host, request, sent, change } = profile()
  const extension = load('a', 2, [], { optional_permissions: ['webRequest', 'webRequestBlocking'] })
  const owner = { sender: host(), extension, type: 'frame' }
  const add = () => handlers['webRequest.addListener'](owner, before, 'page:1', { urls: ['https://fixture.invalid/*'] }, ['blocking'])
  assert.throws(add, /do not have permission/)
  change(extension.id, 'webRequest', true)
  change(extension.id, 'webRequestBlocking', true)
  add()
  const held = request()
  assert.equal(sent.length, 1)
  handlers['webRequest.reply'](owner, sent[0].token, 'page:1', { cancel: true })
  await tick()
  assert.deepEqual(held, [{ cancel: true }])
  change(extension.id, 'webRequest', false)
  assert.deepEqual(request(), [{}])
  assert.equal(sent.length, 1, 'A removed permission still saw a request')
})

test('Rules and their feedback follow optional permissions', () => {
  const { load, handlers, raw, request, routes, sent, change } = profile()
  const extension = load('a', 3, [], { optional_permissions: ['declarativeNetRequestWithHostAccess', 'declarativeNetRequestFeedback'] })
  const call = (name, options) => handlers['declarativeNetRequest.' + name]({ extension }, options)
  const send = () => {
    const details = raw()
    request(before, details)
    return outgoing(request, details)
  }
  change(extension.id, 'declarativeNetRequestWithHostAccess', true)
  call('updateSessionRules', { addRules: [headerRule(1, { urlFilter: '/request' })] })
  assert.deepEqual(send(), [{ requestHeaders: { 'x-dynamic': 'yes' } }])
  assert.throws(() => call('getMatchedRules'), /declarativeNetRequestFeedback/)
  assert.equal(sent.length, 0)
  change(extension.id, 'declarativeNetRequestFeedback', true)
  send()
  assert.equal(call('getMatchedRules').rulesMatchedInfo.length, 2)
  assert.equal(sent.at(-1).name, 'declarativeNetRequest.onRuleMatchedDebug')
  change(extension.id, 'declarativeNetRequestWithHostAccess', false)
  assert.ok(!routes.onBeforeSendHeaders, 'Rules outlived their permission')
})

// Run with node --expose-gc to check collection while the profile and its rules stay live.
if (global.gc) test('finished and abandoned requests release their synthetic WebContents', async () => {
  const { host, rules, raw, routes, request } = profile()
  rules('a', modify('a'))
  const refs = [...terminals, 'destroyed'].map(event => {
    const wc = host()
    const details = raw({ webContents: wc })
    request(before, details)
    if (event === 'destroyed') wc.close()
    else routes[event](details)
    return new WeakRef(wc)
  })
  await tick()
  global.gc()
  await tick()
  global.gc()
  for (const ref of refs) assert.equal(ref.deref(), undefined)
  assert.deepEqual(request(before, raw()), [{}])
})
