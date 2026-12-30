// Exercise the profile registry and URL translation with synthetic strings only.
const assert = require('node:assert/strict')
const { mkdtempSync, readFileSync, rmSync, writeFileSync } = require('node:fs')
const { join } = require('node:path')
const ts = require('typescript')
const load = (file, imports = {}) => {
  const code = ts.transpileModule(readFileSync(file, 'utf8'), { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS } }).outputText
  const result = {}
  Function('exports', 'require', code)(result, name => imports[name] ?? require(name))
  return result
}
const urls = load('src/shared/urls.ts')
const { WebProtocols } = load('src/main/webProtocols.ts', { '@shared/urls': urls })
const dir = mkdtempSync(join(require('node:os').tmpdir(), 'oa-web-protocol-'))
const file = join(dir, 'handlers.json')
const a = 'https://one.invalid'
const b = 'https://two.invalid:8443'
const template = origin => origin + '/receive?link=%s&extra=%s'
const scheme = 'web+synthetic'
const link = scheme + ':test?q=one%20two&quote=\'#hash'
const translated = origin => origin + '/receive?link=web%2Bsynthetic%3Atest%3Fq%3Done%2520two%26quote%3D%27%23hash&extra=%s'
const list = reg => reg.settings({ action: 'list' })
const ask = (reg, origin = a) => reg.request(origin, scheme, template(origin), false)
try {
  const registry = new WebProtocols(file)
  assert.deepEqual(list(registry), { enabled: true, entries: [] })
  for (const forbidden of ['http', 'https', 'data', 'file', 'about', 'nntp', 'javascript', 'chrome', 'blob', 'openarc', 'foo', 'web+', 'web+a1', 'web+ü', 'web+a-b']) {
    assert.equal(registry.request(a, forbidden, template(a), false), undefined, forbidden)
  }
  for (const origin of ['http://one.invalid', 'http://127.0.0.1.invalid', 'file://', 'openarc://history', 'null']) {
    assert.equal(ask(registry, origin), undefined, origin)
  }
  for (const bad of [template(b), 'https://user:password@one.invalid/%s', a + '/%25s', 'blob:' + a + '/%s', a + '/%s' + 'a'.repeat(8192)]) {
    assert.equal(registry.request(a, scheme, bad, false), undefined)
  }
  assert.ok(ask(registry, 'http://127.0.0.1:8020'))
  assert.ok(ask(registry, 'http://[::1]'))
  assert.ok(ask(registry, 'http://localhost'))
  assert.ok(registry.request(a, 'mailto', template(a), false))
  const first = ask(registry)
  assert.equal(first.previousOrigin, undefined)
  assert.equal(registry.destination(link), undefined)
  first.answer(true)
  assert.equal(registry.destination(link), translated(a))
  assert.equal(registry.destination(scheme + '://user:password@one.invalid/'), undefined)
  assert.equal(registry.destination(link + '\n'), undefined)
  assert.equal(registry.destination('openarc://about'), undefined)
  assert.equal(ask(registry), undefined)
  assert.deepEqual(list(registry).entries, [{ origin: a, scheme, blocked: false }])
  assert.equal(readFileSync(file, 'utf8').includes('quote'), false)
  assert.equal(new WebProtocols(file).destination(link), translated(a))
  assert.equal(new WebProtocols(join(dir, 'other')).destination(link), undefined)
  const replace = ask(registry, b)
  assert.equal(replace.previousOrigin, a)
  replace.answer(false)
  assert.equal(ask(registry, b), undefined)
  assert.equal(registry.destination(link), translated(a))
  registry.settings({ action: 'remove', scheme, origin: b, blocked: true })
  const stale = ask(registry, b)
  registry.settings({ action: 'toggle', enabled: false })
  stale.answer(true)
  assert.equal(registry.destination(link), undefined)
  assert.equal(ask(registry, b), undefined)
  registry.settings({ action: 'toggle', enabled: true })
  assert.equal(registry.destination(link), translated(a))
  const newer = ask(registry, b)
  registry.reset(origin => origin === b)
  newer.answer(true)
  assert.equal(registry.destination(link), translated(a))
  ask(registry, b).answer(true)
  registry.request(a, scheme, template(b), true)
  registry.request(a, scheme, template(a), true)
  registry.request(b, scheme, b + '/different?source=%s', true)
  assert.equal(registry.destination(link), translated(b))
  registry.request(b, scheme, template(b), true)
  assert.equal(registry.destination(link), undefined)
  ask(registry, a).answer(true)
  registry.reset()
  assert.equal(new WebProtocols(file).destination(link), undefined)
  writeFileSync(file, JSON.stringify({ enabled: true, entries: [{ origin: a, scheme, template: template(b) }] }))
  const warn = console.warn
  const warnings = []
  try {
    console.warn = message => warnings.push(message)
    assert.equal(new WebProtocols(file).destination(link), undefined)
    assert.deepEqual(warnings, ['Unable to read web protocol handlers'])
  } finally {
    console.warn = warn
  }
  assert.equal(urls.isLikelyUrl(link), true)
  assert.equal(urls.normalizeInput(link, 'google'), link)
  const internal = 'openarc://browser-settings/'
  const chrome = 'chrome://settings/'
  const aliases = {
    'privacy/security': 'security', 'privacy/clear': 'clearBrowserData', 'privacy/cookies': 'cookies',
    'privacy/content': 'content', 'privacy/content/handlers': 'handlers', 'search/searchEngines': 'searchEngines',
    'privacy/content/bluetooth': 'content/bluetoothDevices', 'privacy/content/usb': 'content/usbDevices',
    'privacy/content/hid': 'content/hidDevices', 'privacy/content/serial': 'content/serialPorts'
  }
  for (const [section, path] of Object.entries(aliases)) {
    assert.equal(urls.internalUrlFor(chrome + path), internal + section)
    assert.equal(urls.chromeUrlFor(internal + section), chrome + path)
    assert.equal(urls.chromeUrlFor(internal + section + '/?search=external%20apps#result'), chrome + path + '?search=external%20apps#result')
  }
  for (const category of [
    'location', 'camera', 'microphone', 'notifications', 'localNetwork', 'loopbackNetwork', 'localNetworkAccess',
    'localFonts', 'fileSystem', 'midi', 'midiDevices', 'clipboard', 'idleDetection', 'windowManagement', 'storageAccess',
    'topLevelStorageAccess', 'persistentStorage', 'capturedSurfaceControl', 'automaticFullscreen', 'automaticDownloads',
    'ar', 'vr', 'handTracking', 'paymentHandler', 'screenWakeLock', 'backgroundSync', 'sensors', 'protectedContent',
    'autoPictureInPicture', 'javascript', 'images', 'popups', 'sound', 'pdfDocuments', 'zoomLevels', 'all'
  ]) {
    const target = chrome + 'content/' + category
    assert.equal(urls.chromeUrlFor(internal + 'privacy/content/' + category), target)
    assert.equal(urls.chromeUrlFor(urls.internalUrlFor(target)), target)
  }
  const detail = internal + 'privacy/content/site/'
  const encoded = encodeURIComponent(b)
  assert.equal(urls.chromeUrlFor(detail + encoded + '?search=hidden'), chrome + 'content/siteDetails?site=' + encoded)
  for (const invalid of ['two.invalid', 'https%3A%ZZ', encodeURIComponent(b + '/secret'), encodeURIComponent('https://user@two.invalid')]) {
    assert.equal(urls.chromeUrlFor(detail + invalid), chrome + 'content/all')
  }
  assert.equal(urls.chromeUrlFor(internal + 'privacy/content/siteDetails?site=invalid'), chrome + 'content/all')
  assert.equal(urls.chromeUrlFor(internal + 'privacy/content/__proto__'), chrome + 'privacy/content/__proto__')
  assert.equal(urls.chromeUrlFor(internal + 'about'), 'chrome://version/')
  console.log('PASS web protocol validation, consent, replacement, stale decisions, URL translation and profile isolation')
} finally {
  rmSync(dir, { recursive: true, force: true })
}
