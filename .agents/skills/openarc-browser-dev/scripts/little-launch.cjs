// Check cold launch and repeat URL delivery without registering a real handler or opening any site.
const assert = require('node:assert/strict')
const { EventEmitter } = require('node:events')
const { readFileSync } = require('node:fs')
const ts = require('typescript')

const noop = () => {}
const app = Object.assign(new EventEmitter(), {
  commandLine: { hasSwitch: flag => flag === 'user-data-dir', getSwitchValue: () => '', appendSwitch: noop },
  setName: noop,
  enableSandbox: noop,
  requestSingleInstanceLock: () => true,
  whenReady: () => Promise.resolve()
})
const opened = []
const little = []
const tabs = {}
const registration = Promise.withResolvers()
let waitingForWidevine
let main
const windows = {
  all: () => little,
  anyMain: () => main,
  linkWindow: () => main,
  focused: () => main,
  createMain({ url } = {}) {
    if (url) opened.push(['main', url])
    main = { state: { profileId: 'primary', activeSpaceId: 'home' }, newTab: ({ url, spaceId }) => opened.push([spaceId ?? 'tab', url]), reveal: () => opened.push(['reveal']) }
    return main
  },
  createLittle: ({ url, profileId }) => {
    const id = String(little.length + 1)
    tabs[id] = { url }
    little.push({ kind: 'little', win: { isDestroyed: () => false }, state: { profileId }, activeTabId: () => id, reveal: () => opened.push(['reuse', id]) })
    opened.push(['little', url])
  }
}
let sourceApp = 'test.openarc.Mail'
const settings = { openExternalLinksInLittleArc: true }
const sourceRoute = { routes: [
  { mode: 'all', conditions: [{ match: 'app', value: 'test.openarc.mail' }], destination: 'recent' },
  { mode: 'all', conditions: [{ match: 'app', value: 'test.openarc.chat' }], destination: 'space:work' }
] }
const mocks = {
  './nativeWindows': { nativeWindows: () => ({ linkSourceApp: () => sourceApp }) },
  './storageImport': { applyPendingStorageImports: () => ({ applied: 0 }), hasPendingSessionCookies: () => false },
  electron: {
    app, nativeTheme: new EventEmitter(),
    protocol: { registerSchemesAsPrivileged: noop },
    components: { whenReady: () => registration.promise },
    session: { defaultSession: { setUserAgent: noop, getUserAgent: () => '' } }
  },
  './browserSettings': { hardwareAccelerationAtLaunch: () => true, cookieBlockingAtLaunch: () => false },
  './store': { store: { load: noop, state: { settings, tabs, profiles: [{ id: 'primary' }], spaces: [{ id: 'home', profileId: 'primary' }], lastSession: { activeSpaceId: 'home' } } } },
  './tabs': { tabs: { canReuseLittlePage: () => true, waitForWidevine(ready) {
    waitingForWidevine = ready
    ready.then(() => { waitingForWidevine = null })
  } } },
  './pip': { pip: { init: noop } },
  './windows': { windows }
}
const routing = {}
Function('exports', ts.transpileModule(readFileSync('src/shared/linkRouting.ts', 'utf8'), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText)(routing)
mocks['@shared/linkRouting'] = routing
settings.linkRouting = sourceRoute
mocks['./store'].store.state.spaces.push({ id: 'work', profileId: 'work' })
const noEffects = new Proxy({}, { get: () => noop })
const load = key => mocks[key] ?? (key.startsWith('node:') ? require(key) : noEffects)
const env = { ...process, argv: ['OpenArc', 'HTTP://EXAMPLE.INVALID:80', 'https://example.invalid/path#one', 'file:///tmp/a%20b.html', '--test.pdf', 'openarc://settings/', 'data:text/html,x', 'https://'] }
const source = readFileSync('src/main/index.ts', 'utf8')
const code = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText
Function('exports', 'require', 'process', code)({}, load, env)
const dispatch = (event, value) => {
  let handled = false
  app.emit(event, { preventDefault() { handled = true } }, value)
  assert(handled)
}
dispatch('open-url', 'http://example.invalid/')
dispatch('open-url', 'https://example.invalid/between')
sourceApp = 'test.openarc.Chat'
dispatch('open-url', 'HTTP://EXAMPLE.INVALID:80')
sourceApp = 'test.openarc.CHAT'
dispatch('open-url', 'http://example.invalid/')
sourceApp = undefined
dispatch('open-url', 'openarc://settings/')
dispatch('open-url', 'javascript:void(0)')
dispatch('open-file', '/tmp/a b.html')
app.emit('second-instance', {}, ['OpenArc', 'https://example.invalid/path#two', 'a b.html', 'not a site', '--ignore.pdf'], '/tmp')
assert.deepEqual(opened, [])
setImmediate(async () => {
  assert.ok(main, 'The first shell must open while Widevine registration is pending')
  assert.ok(waitingForWidevine, 'Tab loads must still be waiting for Widevine')
  assert.deepEqual(opened.splice(0), [
    ['tab', 'http://example.invalid/'], ['reveal'],
    ['tab', 'https://example.invalid/between'], ['reveal'],
    ['work', 'http://example.invalid/'], ['reveal'],
    ['little', 'file:///tmp/a%20b.html'],
    ['little', 'https://example.invalid/path#two'],
    ['little', 'https://example.invalid/path#one']
  ])
  dispatch('open-url', 'http://example.invalid/')
  assert.deepEqual(opened.splice(0), [['little', 'http://example.invalid/']])
  sourceApp = 'test.openarc.Mail'
  dispatch('open-url', 'https://example.invalid/from-app')
  assert.deepEqual(opened.splice(0), [['tab', 'https://example.invalid/from-app'], ['reveal']])
  sourceApp = undefined
  delete settings.linkRouting
  registration.resolve([])
  await waitingForWidevine
  assert.equal(waitingForWidevine, null)
  for (let i = 0; i < 2; i++) dispatch('open-url', 'http://example.invalid/')
  assert.deepEqual(opened.splice(0), [['reuse', '4'], ['reuse', '4']])
  const saved = mocks['./store'].store.state
  saved.spaces.push({ id: 'team', profileId: 'other' })
  main.state.profileId = 'other'
  main.state.activeSpaceId = 'team'
  dispatch('open-url', 'http://example.invalid/')
  dispatch('open-url', 'HTTP://EXAMPLE.INVALID:80')
  assert.deepEqual(opened.splice(0), [['little', 'http://example.invalid/'], ['reuse', '5']])
  tabs['5'].url = 'http://example.invalid/somewhere-else'
  dispatch('open-url', 'http://example.invalid/')
  assert.deepEqual(opened.splice(0), [['little', 'http://example.invalid/']])
  settings.openExternalLinksInLittleArc = false
  dispatch('open-url', 'https://example.invalid/active')
  dispatch('open-file', '/tmp/c#d.pdf')
  assert.deepEqual(opened.splice(0), [['tab', 'https://example.invalid/active'], ['reveal'], ['tab', 'file:///tmp/c%23d.pdf'], ['reveal']])
  app.emit('second-instance', {}, ['OpenArc', './file #%1.PNG', 'saved.mhtml', 'saved.mht', 'notes.JSON', 'movie.webm', '--input=secret.pdf', 'backup.zip'], '/tmp')
  assert.deepEqual(opened.splice(0), ['file%20%23%251.PNG', 'saved.mhtml', 'saved.mht', 'notes.JSON', 'movie.webm'].flatMap(file => [['tab', 'file:///tmp/' + file], ['reveal']]))
  main = null
  saved.spaces.push({ id: 'draft', draft: true, returnTo: 'team', profileId: 'pending' })
  saved.lastSession.activeSpaceId = 'draft'
  settings.openExternalLinksInLittleArc = true
  dispatch('open-url', 'http://example.invalid/')
  assert.deepEqual(opened.splice(0), [['reuse', '6']])
  saved.lastSession.activeSpaceId = 'deleted'
  dispatch('open-url', 'http://example.invalid/')
  assert.deepEqual(opened.splice(0), [['reuse', '4']])
  settings.openExternalLinksInLittleArc = false
  app.emit('second-instance', {}, ['OpenArc', 'link.svg'], '/tmp')
  app.emit('second-instance', {}, ['OpenArc'], '/tmp')
  assert.deepEqual(opened, [['main', 'file:///tmp/link.svg'], ['reveal']])
  console.log('Little OpenArc startup, scheme, path, repeat and fallback checks passed')
})

const spaces = [{ id: 'work' }, { id: 'home' }, { id: 'pending', draft: true }]
const linkRouting = routing.cleanLinkRouting({
  defaultSpaceId: 'work',
  routes: [
    { mode: 'all', conditions: [{ match: 'equals', value: 'https://docs.example.test/Team' }], destination: 'space:home' },
    { mode: 'all', conditions: [{ match: 'domain', value: 'example.test' }], destination: 'space:work' },
    { mode: 'all', conditions: [{ match: 'contains', value: '/alpha' }], destination: 'little' },
    { mode: 'all', conditions: [{ match: 'starts', value: 'https://other.test' }], destination: 'recent' },
    { mode: 'all', conditions: [{ match: 'contains', value: ' ' }], destination: 'little' },
    { mode: 'all', conditions: [{ match: 'equals', value: 'bad' }], destination: 'little' },
    { mode: 'all', conditions: [{ match: 'domain', value: 'example.test/invalid' }], destination: 'little' },
    { mode: 'all', conditions: [{ match: 'domain', value: 'pending.test' }], destination: 'space:pending' },
    null
  ]
}, spaces)
assert.equal(linkRouting.routes.length, 4)
const ipv6 = routing.cleanLinkRouting({ routes: [{ mode: 'all', conditions: [{ match: 'domain', value: '[2001:0db8:0:0:0:0:0:1]' }], destination: 'space:work' }] }, spaces)
assert.equal(routing.linkDestination('https://[2001:db8::1]:8443/team', { linkRouting: ipv6 }, spaces), 'space:work')
assert.equal(routing.linkDestination('https://[2001:db8::10]/team', { linkRouting: ipv6 }, spaces), undefined)
for (const value of ['[::1]:8080', '[::1]/team', '[bad]', '::1', '*.test', '＊.test', '%2a.test', '.example.test', 'a..example.test']) assert(!routing.validLinkCondition({ match: 'domain', value }))
for (const value of ['HTTPS://', 'HtTp', 'https://docs.test/', 'https://docs', 'https://[2001:db8:', 'http://127.0.0.', 'https://docs.test:', 'https://docs.test:65535', 'https://docs.test/@team?to=first last']) {
  assert(routing.validLinkCondition({ match: 'starts', value }), value)
}
for (const value of ['https://docs.test:65536', 'https://docs.test:abc', 'https://docs.test:80oops/path', 'https://[::1]:99999', 'https://team@docs.test/', 'http://bad name.test/', 'https://[::1/path', 'https:///no-host']) {
  assert(!routing.validLinkCondition({ match: 'starts', value }), value)
}
for (const match of ['contains', 'starts']) {
  const address = { match, value: 'https://[2001:0db8:0:0:0:0:0:1]/path' }
  const rule = { mode: 'all', conditions: [address], destination: 'space:work' }
  assert.equal(routing.linkDestination('https://[2001:db8::1]/path', { linkRouting: { routes: [rule] } }, spaces), 'space:work')
}
for (const condition of [{ match: 'domain', value: '*.example.test' }, { match: 'starts', value: 'example.test/' }]) {
  const legacy = { routes: [{ mode: 'any', conditions: [condition, { match: 'domain', value: 'docs.test' }], destination: 'space:work' }] }
  assert.deepEqual(routing.cleanLinkRouting(legacy, spaces).routes, [])
  const kept = routing.linkSettings({ linkRouting: legacy }, spaces)
  assert.deepEqual(kept.linkRouting, legacy)
  assert.equal(routing.linkDestination('https://docs.test/path', kept, spaces), 'space:work')
}

const route = (input, external = false) => routing.linkDestination(input, { linkRouting, openExternalLinksInLittleArc: false }, spaces, external)
assert.equal(route('https://Docs.Example.test:443/Team'), 'space:home')
assert.equal(route('https://docs.example.test/team'), 'space:work')
assert.equal(route('https://example.test./'), 'space:work')
assert.equal(route('https://notexample.test/'), undefined)
assert.equal(route('https://example.test.fake.test/'), undefined)
assert.equal(route('https://example.test@other.test/'), undefined)
assert.equal(route('https://other.test/Alpha'), 'little')
assert.equal(route('https://other.test/beta'), 'recent')
for (const [match, value, input, expected] of [
  ['contains', 'q=team report', 'https://docs.test/?q=team+report&sort=new', true],
  ['contains', 'q=team report', 'https://docs.test/?q=team%2Breport', false],
  ['contains', 'team report', 'https://docs.test/team+report?q=a+b#team+report', false],
  ['contains', 'team report', 'https://docs.test/#?q=team+report', false],
  ['contains', 'q=team%20report', 'https://docs.test/?q=team+report', false],
  ['contains', 'q=team+report', 'https://docs.test/?q=team%20report', false],
  ['contains', 'q=team+report', 'https://docs.test/?q=team+report', true],
  ['contains', 'q=team report&sort=a+b', 'https://docs.test/?q=team+report&sort=a+b', true],
  ['contains', 'q=team report&sort=a%20b', 'https://docs.test/?q=team+report&sort=a+b', false],
  ['contains', 'q=team report&sort=a%20b', 'https://docs.test/?q=team+report&sort=a%20b', true],
  ['contains', 'q=one two+three', 'https://docs.test/?q=one+two+three', true],
  ['contains', 'q=one two+three', 'https://docs.test/?q=one+two%20three', false],
  ['contains', 'q=one two+three', 'https://docs.test/?q=one+two%20three&q=one+two+three', true],
  ['contains', 'bücher.test?q=one two+three', 'https://sub.bücher.test/?q=one+two+three', true],
  ['contains', "q=O'Neil team+one", 'https://docs.test/?q=O%27Neil+team+one', true],
  ['starts', 'https://docs.test?q=a b&x=c+d', 'https://docs.test/?q=a+b&x=c+d', true],
  ['starts', 'https://docs.test?q=a b&x=c%20d', 'https://docs.test/?q=a+b&x=c+d', false],
  ['starts', 'https://docs.test/space here?q=a b&x=c+d#p+q', 'https://docs.test/space%20here?q=a+b&x=c+d#p+q', true],
  ['starts', 'https://docs.test/space here?q=a b&x=c+d', 'https://docs.test/space+here?q=a+b&x=c+d', false],
  ['contains', "q=O'Neil team", 'https://docs.test/?q=O%27Neil+team', true],
  ['contains', 'bücher.test?q=新 文', 'https://sub.bücher.test/?q=%E6%96%B0+%E6%96%87', true],
  ['starts', 'https://docs.test:443?q=team report', 'https://docs.test/?q=team+report', true],
  ['starts', 'https://docs.test/?q=one two three', 'https://docs.test/?q=one+two%20three', true],
  ['starts', 'https://docs.test/?q=a b#c d', 'https://docs.test/?q=a+b#c+d', false],
  ['equals', 'https://docs.test/?q=team report', 'https://docs.test/?q=team+report', false]
]) {
  const settings = { linkRouting: { routes: [{ mode: 'all', conditions: [{ match, value }], destination: 'space:work' }] } }
  assert.equal(routing.linkDestination(input, settings, spaces), expected ? 'space:work' : undefined, match + ' ' + value + ' for ' + input)
}
for (const [match, value] of [['starts', 'https://docs.test/新 文/'], ['contains', '/新 文/'], ['contains', 'q=新 文']]) {
  const settings = { linkRouting: { routes: [{ mode: 'all', conditions: [{ match, value }], destination: 'space:work' }] } }
  const typed = 'https://docs.test/新 文/results?q=新 文'
  for (const url of [typed, new URL(typed).href]) assert.equal(routing.linkDestination(url, settings, spaces), 'space:work')
  assert.equal(routing.linkDestination('https://docs.test/%2F新 文%2F?foo=q%3D新 文', settings, spaces), undefined)
}
for (const match of ['starts', 'contains']) {
  const value = 'https://bücher.test/新 文/'
  const settings = { linkRouting: { routes: [{ mode: 'all', conditions: [{ match, value }], destination: 'space:work' }] } }
  for (const url of [value, new URL(value).href + 'results']) assert.equal(routing.linkDestination(url, settings, spaces), 'space:work')
  assert.equal(routing.linkDestination('https://bücher.test/%2F新 文%2F', settings, spaces), undefined)
  assert.equal(routing.linkDestination('https://bücher.test.other.test/新 文/', settings, spaces), undefined)
}
for (const match of ['starts', 'contains']) {
  for (const [value, input, expected = true] of [
    ['https://docs.test:443/team', 'https://docs.test/team/one'],
    ['https://docs.test/team/../docs/', 'https://docs.test/docs/report'],
    ['https://docs.test/team/../docs/', 'https://docs.test/team/docs/report', false],
    ['https://docs.test/%2e/docs/', 'https://docs.test/docs/report'],
    ['https://d%6fcs.test/team/%2e./docs/', 'https://docs.test/docs/index'],
    ['https://docs.test/team\\..\\docs\\', 'https://docs.test/docs/index'],
    ['https://docs.test/./docs/?q=/old/../new', 'https://docs.test/docs/?q=/old/../new'],
    ['https://docs.test/./docs/?q=/old/../new', 'https://docs.test/docs/?q=/new', false],
    ['https://docs.test/docs/#/old/../new', 'https://docs.test/docs/#/new', false],
    ['https://docs.test/team%2F..%2Fdocs/', 'https://docs.test/docs/report', false],
    ['https://docs.test/.', 'https://docs.test/.well-known/'],
    ['https://docs.test/.', 'https://docs.test/other', false],
    ['https://docs.test/files/..', 'https://docs.test/files/..draft'],
    ['https://docs.test/files/..', 'https://docs.test/other', false],
    ['http://docs.test:80/team', 'http://docs.test/team/one'],
    ['https://docs.test:443', 'https://docs.test/team'],
    ['https://docs.test:443', 'https://docs.test.other.test/team', false],
    ['https://docs.test:443/team', 'https://docs.test:8443/team', false],
    ['https://docs.test:8443/team', 'https://docs.test/team', false],
    ['https://docs.test:808', 'https://docs.test:8080/team', false],
    ['https://docs.test:0808', 'https://docs.test:808/team'],
    ['https://[::1]:808', 'https://[::1]:8081/team', false],
    ['https://docs.test?q="project"', 'https://docs.test/?q=%22project%22'],
    ["https://docs.test/O'Neil?q=O'Neil", "https://docs.test/O'Neil?q=O%27Neil&v=1"],
    ['https://docs.test/{id}', 'https://docs.test/%7Bid%7D/start'],
    ['https://docs.test/notes#<v>', 'https://docs.test/notes#%3Cv%3E'],
    ['https://docs.test/team?', 'https://docs.test/team%3Fq=one', false],
    ['https://docs.test/team#', 'https://docs.test/team%23notes', false]
  ]) {
    const settings = { linkRouting: { routes: [{ mode: 'all', conditions: [{ match, value }], destination: 'space:work' }] } }
    assert.equal(routing.linkDestination(input, settings, spaces), expected ? 'space:work' : undefined, match + ' ' + value + ' for ' + input)
  }
}
for (const [value, input, matches] of [
  ["q=O'Neil", 'https://docs.test/?q=O%27Neil&v=1', true],
  ["q=O'Neil", 'https://docs.test/q=O%27Neil', false],
  ['q="alpha"', 'https://docs.test/?q=%22alpha%22', true],
  ['Team/{id}', 'https://docs.test/Team/%7Bid%7D', true],
  ['Team/{id}', 'https://docs.test/?q=Team/%7Bid%7D', false],
  ['docs.test:443/team', 'https://docs.test/team/one', true],
  ['docs.test/team/../docs/', 'https://sub.docs.test/docs/report', true],
  ['docs.test/team/../docs/', 'https://other.test/docs/report', false],
  ['docs.test/./docs/', 'https://docs.test:8443/docs/report', false],
  ['d%6fcs.test/team/%2e%2e/docs/', 'https://docs.test/docs/report', true],
  ['docs.test/team/../docs/', 'https://other.test/?ref=docs.test/team/../docs/', true],
  ['https://docs.test/team/../docs/', 'https://other.test/?ref=https://docs.test/team/../docs/', true],
  ['https://docs.test:443/docs/', 'https://other.test/?ref=https://docs.test:443/docs/', true],
  ['https://docs.test:808', 'https://other.test/?ref=https://docs.test:808', true],
  ['https://docs.test:808', 'https://docs.test:8080/?ref=https://docs.test:808', true],
  ['/team/../docs/', 'https://other.test/docs/', false],
  ['docs.test:443/team', 'http://docs.test/team/one', false],
  ['docs.test:443/team', 'https://docs.test:8443/team', false],
  ['docs.test:808', 'https://docs.test:8080/team', false],
  ['//docs.test:808', 'https://docs.test:8080/team', false],
  ['docs.test:80', 'http://docs.test:8080/team', false],
  ['docs.test:808', 'https://sub.docs.test:808/team', true],
  ['docs.test:808', 'https://docs.test:8080/?target=docs.test:808', true],
  ['docs.test:808', 'https://other.test/docs.test:8080', true],
  ['bücher.test:808', 'https://bücher.test:8081/team', false],
  ['[2001:0db8::1]:443/team', 'https://[2001:db8::1]/team', true],
  ['[::1]:808', 'http://[::1]:8081/team', false],
  ['bücher.test:443/team', 'https://docs.bücher.test/team/one', true],
  ['docs.test?q=one', 'https://docs.test/?q=one', true],
  ['docs.test:443/team', 'https://other.test/docs.test/team', false],
  ['q={name}', 'https://docs.test/?q={name}', true],
  ['q={name}', 'https://docs.test/#q={name}', true],
  ['q={name}', 'https://docs.test/#q=%7Bname%7D', false],
  ['bücher.test', 'https://xn--bcher-kva.test/', true],
  ['BÜCHER.test/新 文/', 'https://docs.bücher.test/新 文/index', true],
  ['bücher.test:8443/新', 'https://bücher.test:8443/新', true],
  ['bücher.test/新', 'https://bücher.test:8443/新', false],
  ['//bücher.test/新', 'http://bücher.test/新', true],
  ['//bücher.test/新', 'http://sub.bücher.test/新', false],
  ['bücher.test/新', 'https://bücher.test/%2F新', false],
  ['bücher.test/新', 'https://other.test/xn--bcher-kva.test/新', false],
  ['bücher.test/新', 'https://other.test/bücher.test/新', true],
  ['bücher.test/新', 'https://bücher.test.other.test/新', false]
]) {
  const settings = { linkRouting: { routes: [{ mode: 'all', conditions: [{ match: 'contains', value }], destination: 'space:work' }] } }
  for (const url of [input, new URL(input).href]) assert.equal(routing.linkDestination(url, settings, spaces), matches ? 'space:work' : undefined, value + ' for ' + url)
}
assert.equal(route('https://random.test/', true), 'space:work')
assert.equal(route('file:///alpha', true), 'recent')
assert.equal(route('openarc://settings/alpha'), undefined)
assert.deepEqual(routing.cleanLinkRouting(linkRouting, []), { routes: linkRouting.routes.slice(2) })

assert.equal(routing.linkDestination('https://example.test/', { linkRouting: sourceRoute }, spaces, false, 'test.openarc.mail'), undefined)
assert.equal(routing.validLinkCondition({ match: 'app', value: 'https://example.test/' }), false)
assert.equal(routing.validLinkCondition({ match: 'app', value: 'test..app' }), false)
