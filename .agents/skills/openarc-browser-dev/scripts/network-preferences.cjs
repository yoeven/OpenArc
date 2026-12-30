// Standalone. Real network preference and IPC code with in-memory Electron sessions and resolver.
const assert = require('node:assert/strict')
const fs = require('node:fs')
const ts = require('typescript')
const modules = {}
function load(name, file, extra = '') {
  const src = fs.readFileSync('src/' + file + '.ts', 'utf8') + '\n' + extra
  const js = ts.transpileModule(src, { compilerOptions: { target: ts.ScriptTarget.ES2023, module: ts.ModuleKind.CommonJS } }).outputText
  const mod = {}
  new Function('exports', 'require', js)(mod, id => id.startsWith('node:') ? require(id) : modules[id] ?? {})
  modules[name] = mod
  return mod
}

const { proxyServer, validDnsServer } = load('@shared/networkPreferences', 'shared/networkPreferences')
const { pushNetworkReady, watchPushNetwork } = load('./pushNetwork', 'main/pushNetwork')
const calls = []
let rejected = ''
let rejectClose = false
let rejectResolver = false
const makeSession = name => ({
  name,
  setSpellCheckerEnabled() {},
  active: { mode: 'system' },
  async setProxy(config) {
    assert.equal(pushNetworkReady(this), false)
    calls.push([name, config])
    if (name === 'work') await new Promise(resolve => setImmediate(resolve))
    if (rejected === 'always' || (rejected === name && config.proxyRules === 'fail.test:8888')) throw Error('private network details')
    this.active = config
  },
  async closeAllConnections() {
    assert.equal(pushNetworkReady(this), false)
    if (rejectClose && name === 'work' && this.active.proxyRules === 'fail.test:8888') throw Error('private socket details')
    calls.push([name, 'disconnected'])
  }
})
const sessions = ['default', 'work', 'incognito', 'extension', 'shell'].map(makeSession)
const [regular, work, privatePage, extension, shell] = sessions
const resolver = []
const initial = { proxy: { mode: 'system', server: '' }, secureDns: { enabled: true, server: '' } }
const state = { profiles: [regular, work, extension].map(s => ({ id: s.name })), settings: structuredClone(initial) }
modules['./store'] = { readSavedState: () => ({ settings: initial }), store: { state, update: callback => callback(state) } }
modules['./profiles'] = { checkRuleWatchers() {}, cookieScope: () => undefined, profileSession: id => sessions.find(s => s.name === id), retirePrivateUiAfterUse() {}, activePrivatePages: () => [], extensionsLoadingFor: s => s.loading ?? null }
modules['./httpsFirst'] = { installHttpsFirst() {} }
modules['./requestHub'] = { requestHub: () => ({ set() {} }) }
modules.electron = {
  nativeTheme: {},
  session: { defaultSession: shell },
  app: {
    isReady: () => true,
    on() {},
    configureHostResolver(options) {
      assert.ok(sessions.every(s => !pushNetworkReady(s)))
      if (rejectResolver || options.secureDnsServers[0]?.includes('reject.test')) throw Error(options.secureDnsServers[0])
      resolver.push(options)
    }
  },
  webContents: { getAllWebContents: () => sessions.map(session => ({ session, on() {} })) }
}
const { setSessionOverrides, applySessionSettings, failures } = load('./browserSettings', 'main/browserSettings', 'export const failures = ses => [proxyFailures.has(ses), dnsFailed]')
const { handlers } = load('./ipc', 'main/ipc', 'export { handlers }')
const update = patch => handlers['settings.update'](patch, { sender: { session: regular }, win: { kind: 'main' } })
const proxy = server => ({ mode: 'manual', server })
const dns = server => ({ enabled: true, server })
const custom = server => ({ proxy: proxy(server) })
const specific = sessions.slice(0, 3)

async function run() {
  for (const bad of ['', 'host', 'host:0', '127.0.0.1:65536', 'foo:080080', 'http://host/name:8080', 'user:password@host:42', 'ftp://example.test:443', 'invalid://example.test:443', 'direct://host:80', 'socks6://host:1080', 'a:20,b:80', 'a:1;direct://', 'http=foo:80', '[::::]:1', '..:1', 'foo..bar:80', '127.0.0.999:80', 'http://host?#:80', 'foo bar:2', 'a:001100']) {
    assert.equal(proxyServer(bad), null, bad)
    await assert.rejects(update(custom(bad)), /proxy server/)
  }
  for (const good of ['localhost:8080', '127.0.0.1:1', 'http://foo.test:80', 'https://foo.test:443', 'socks5://[::1]:1080', 'socks4://foo.test:65535']) {
    assert.equal(proxyServer(good), good)
  }
  assert.equal(proxyServer(' SOCKS://HOST:01080 '), 'socks5://host:1080')
  assert.equal(proxyServer('https://bücher.example:443'), 'https://xn--bcher-kva.example:443')
  for (const bad of ['http://bad.test', 'https:///example.test', 'https://:443', 'https://a.test:0', 'https://{dns}.test/', 'https://@example.test/', 'https://name@secret.test', 'https://a.test/{}', 'https://host.test/{?dns', 'https://host.test/{?user}', 'https://example.test/#', 'https://host.test/abc d', 'https://a.test/{dns}/{?dns}']) {
    assert.equal(validDnsServer(bad), false, bad)
    await assert.rejects(update({ secureDns: dns(bad) }), /HTTPS DNS provider/)
  }
  for (const good of ['https://dns.google/dns-query{?dns}', 'https://cloudflare-dns.com/dns-query', 'https://[::1]:8080/?q={dns}', 'https://foo.test/path?foo=1{&dns}', 'https://example.test{?dns}']) assert.ok(validDnsServer(good), good)
  for (const malformed of [{ proxy: null }, { secureDns: null }, { proxy: { mode: 'auto', server: '' } }, { secureDns: { enabled: 1, server: '' } }]) await assert.rejects(update(malformed))
  assert.deepEqual(state.settings, initial)
  assert.equal(calls.length, 0)
  assert.equal(resolver.length, 0)
  await setSessionOverrides(extension, { proxy: { mode: 'direct' } })
  calls.length = 0
  await update(custom('foo.test:8080'))
  assert.equal(calls.length, 6)
  for (const s of specific) assert.deepEqual(s.active, { mode: 'fixed_servers', proxyRules: 'foo.test:8080' })
  assert.deepEqual(extension.active, { mode: 'direct' })
  assert.deepEqual(shell.active, { mode: 'system' })
  assert.ok(specific.every(pushNetworkReady))
  assert.equal(pushNetworkReady(extension), true)
  assert.equal(pushNetworkReady(shell), false)
  const changes = []
  const stop = watchPushNetwork(regular, ready => changes.push(ready ? regular.active.proxyRules : 'offline'))
  await update({ secureDns: dns('https://dns.example.test/query{?dns}') })
  assert.deepEqual(changes.splice(0), ['offline', 'foo.test:8080'])
  assert.equal(resolver.at(-1).secureDnsMode, 'secure')
  assert.deepEqual(resolver.at(-1).secureDnsServers, ['https://dns.example.test/query{?dns}'])
  const saved = structuredClone(state.settings)
  const assertPreserved = () => {
    assert.deepEqual(state.settings, saved)
    for (const s of specific) assert.deepEqual(s.active, { mode: 'fixed_servers', proxyRules: 'foo.test:8080' })
    assert.deepEqual(extension.active, { mode: 'direct' })
    assert.deepEqual(changes.splice(0), rejected === 'always' ? ['offline'] : ['offline', 'foo.test:8080'])
  }
  rejected = 'work'
  await assert.rejects(update({ ...custom('fail.test:8888'), secureDns: dns('') }), /could not apply the proxy/)
  assertPreserved()
  assert.equal(resolver.length, 1)
  rejected = ''
  rejectClose = true
  await assert.rejects(update(custom('fail.test:8888')), /could not apply the proxy/)
  assertPreserved()
  rejectClose = false
  await assert.rejects(update({ ...custom('bar.test:7777'), secureDns: dns('https://reject.test/private') }), e => /could not apply secure DNS/.test(e.message) && !e.message.includes('private'))
  assertPreserved()
  rejected = 'always'
  await assert.rejects(update(custom('fail.test:8888')), /could not restore the previous proxy/)
  assertPreserved()
  assert.ok(specific.every(s => !pushNetworkReady(s)))
  stop()
  rejected = ''
  const first = update(custom('SOCKS://new.test:1080'))
  rejected = 'work'
  const second = assert.rejects(update(custom('fail.test:8888')), /could not apply the proxy/)
  await Promise.all([first, second])
  assert.deepEqual(state.settings.proxy, proxy('socks5://new.test:1080'))
  for (const s of specific) assert.equal(s.active.proxyRules, state.settings.proxy.server)
  await setSessionOverrides(extension, {})
  assert.equal(extension.active.proxyRules, state.settings.proxy.server)
  await update({ secureDns: { enabled: false, server: '' } })
  assert.equal(resolver.at(-1).secureDnsMode, 'off')
  await update(initial)
  assert.equal(resolver.at(-1).secureDnsMode, 'automatic')
  assert.deepEqual(state.settings, initial)
  for (const s of sessions) assert.deepEqual(s.active, { mode: 'system' })
  const restored = { proxy: proxy('fail.test:8888'), secureDns: dns('https://saved.test/dns-query') }
  state.settings = { ...restored, preferredLanguages: [], spellcheckLanguages: [] }
  rejected = 'default'
  rejectResolver = true
  const warn = console.warn
  const messages = []
  try {
    console.warn = msg => messages.push(msg)
    applySessionSettings(regular)
    await new Promise(resolve => setImmediate(resolve))
  } finally {
    console.warn = warn
  }
  assert.equal(messages.length, 1)
  assert.ok(!messages[0].includes('saved.test'))
  assert.deepEqual(failures(regular), [true, true])
  assert.ok(sessions.every(s => !pushNetworkReady(s)))
  rejected = ''
  rejectResolver = false
  await update(custom('foo.test:8080'))
  assert.ok(sessions.every(s => !pushNetworkReady(s)), 'saved DNS failure still blocks push')
  await update(restored)
  assert.deepEqual(failures(regular), [false, false])
  assert.ok(specific.every(pushNetworkReady))
  const startup = makeSession('restored')
  let loaded
  startup.loading = new Promise(resolve => { loaded = resolve })
  const observed = []
  const unsubscribe = watchPushNetwork(startup, ready => observed.push(ready ? startup.active.proxyRules : 'offline'))
  applySessionSettings(startup)
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(pushNetworkReady(startup), false)
  rejected = 'restored'
  await assert.rejects(setSessionOverrides(startup, { proxy: { mode: 'fixed_servers', proxyRules: 'fail.test:8888' } }))
  loaded()
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(pushNetworkReady(startup), false, 'an earlier proxy write cannot undo an extension failure')
  assert.deepEqual(observed, [])
  rejected = ''
  startup.loading = null
  const change = proxyRules => setSessionOverrides(startup, { proxy: { mode: 'fixed_servers', proxyRules } })
  await Promise.all([change('first.test:8888'), change('second.test:8888')])
  assert.deepEqual(observed, ['second.test:8888'])
  assert.equal(pushNetworkReady(startup), true)
  unsubscribe()
  for (const fail of [false, true]) {
    await setSessionOverrides(extension, { proxy: { mode: 'direct' } })
    const prior = state.settings.proxy.server
    rejected = fail ? 'work' : ''
    const edit = update(custom(fail ? 'fail.test:8888' : 'edited.test:8888'))
    await Promise.resolve()
    assert.equal(pushNetworkReady(extension), false)
    await setSessionOverrides(extension, {})
    assert.equal(pushNetworkReady(extension), false)
    if (fail) await assert.rejects(edit)
    else await edit
    assert.equal(extension.active.proxyRules, fail ? prior : 'edited.test:8888')
    assert.equal(pushNetworkReady(extension), true)
  }
  console.log('Proxy and secure DNS validation, isolation, rollback, extension control and overlapping saves passed')
}
run().catch(error => {
  console.error(error)
  process.exitCode = 1
})
