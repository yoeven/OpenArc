// Offline only. Exercise the packaged popup and its detached top-frame function in separate VMs.
const assert = require('node:assert/strict')
const { readFileSync } = require('node:fs')
const { join } = require('node:path')
const { setImmediate: settle } = require('node:timers/promises')
const { test } = require('node:test')
const vm = require('node:vm')

const read = file => readFileSync(join(__dirname, '../../../../resources/site-preferences', file), 'utf8')
const popup = new vm.Script(read('appearance.js') + '\n' + read('popup.js'))
const html = read('popup.html')
const allowlist = JSON.parse(read('appearance.json'))
const origin = 'https://display.test'
const tab = { id: 23, windowId: 8, active: true, incognito: false, url: origin + '/article?private=ignored#section' }
const settings = { theme: 'dark', language: 'en-US', darkMode: 'true', layout: 'grid', density: 'compact', fontSize: '16px' }
const expected = { format: 'openarc-site-appearance', version: 2, origin, preferences: settings }
const defaults = { session: true, databases: true, themeCookie: false }
const theme = { name: 'theme', value: 'light', domain: null, path: '/', secure: true, partitioned: false }

function checkbox(id) {
  const input = html.match(new RegExp('<input[^>]*id="' + id + '"[^>]*>'))?.[0]
  assert.match(input, /type="checkbox"/)
  return { checked: /\bchecked\b/.test(input), disabled: /\bdisabled\b/.test(input) }
}

test('only temporary access to the selected tab, with no other sites or background scripts', () => {
  const manifest = JSON.parse(read('manifest.json'))
  assert.equal(manifest.manifest_version, 3)
  assert.deepEqual(manifest.permissions.sort(), ['activeTab', 'scripting'])
  assert.equal(manifest.incognito, 'not_allowed')
  for (const key of ['host_permissions', 'optional_host_permissions', 'optional_permissions', 'content_scripts', 'background', 'externally_connectable']) {
    assert.equal(manifest[key], undefined, key)
  }
  const policy = manifest.content_security_policy.extension_pages.split(';').map(s => s.trim())
  for (const rule of ["default-src 'none'", "connect-src 'self'", "script-src 'self'", "object-src 'none'"]) assert.ok(policy.includes(rule), rule)
  assert.equal(manifest.action.default_popup, 'popup.html')
  assert.deepEqual([...html.matchAll(/<script[^>]*src="([^"]+)"/g)].map(match => match[1]), ['appearance.js', 'popup.js'])
  assert.match(html, /<button[^>]*id="export"[^>]*disabled/)
  assert.match(html, /<fieldset[^>]*id="choices"[^>]*disabled/)
  for (const [id, checked] of Object.entries(defaults)) assert.equal(checkbox(id).checked, checked, id)
})

// Keep an independent inventory so widening the JSON policy requires a review of the data read.
const approvedKeys = [
  'theme mode appTheme preferredTheme colorMode color-mode colorScheme color-scheme preferred-color-scheme chakra-ui-color-mode mantine-color-scheme-value vite-ui-theme vueuse-color-scheme mui-mode darkreader-theme',
  'language locale lang i18nextLng preferredLanguage uiLanguage',
  'darkMode dark-mode isDarkMode isDark darkTheme highContrast reducedMotion reduceMotion sidebarCollapsed sidebar-collapsed sidebarOpen compactMode',
  'density displayDensity tableDensity',
  'layout viewMode view-mode',
  'fontSize font-size readerFontSize'
].join(' ').split(' ').sort()

const noReads = { local: [], session: [], databases: [], theme: [] }

async function exercise({
  initial = [tab], before = initial, after = before, data = settings, session = {}, options = {}, themeItem = theme,
  page = {}, frames, blocked, restricted = false, optionalAPIs = true
} = {}) {
  const queries = [], fetches = [], injections = [], forbidden = [], downloads = []
  const reads = structuredClone(noReads)
  const snapshots = [initial, before, after]
  const urls = new Map()
  let click, result
  const elements = {
    site: { textContent: '' },
    status: { textContent: '' },
    choices: { disabled: true },
    themeExplanation: { textContent: '' },
    session: checkbox('session'),
    databases: checkbox('databases'),
    themeCookie: checkbox('themeCookie'),
    export: { disabled: true, addEventListener(type, listener) { if (type === 'click') click = listener } }
  }
  function block(api) {
    forbidden.push(api)
    throw new Error(api)
  }
  function limited(name, methods) {
    return new Proxy(methods, {
      ownKeys: () => block(name + ' enumeration'),
      get: (target, key) => Object.hasOwn(target, key) ? target[key] : block(name + '.' + String(key)),
      set: () => block(name + ' write'),
      deleteProperty: () => block(name + ' deletion')
    })
  }
  async function executeScript({ target, world, func, args }) {
    injections.push(structuredClone({ target, world, args }))
    if (restricted) throw new Error('Cannot access ' + tab.url)
    const location = new URL(page.url || initial[0].url)
    const context = { origin: location.origin, isSecureContext: true, ...page, location, args: structuredClone(args), URL, setTimeout, clearTimeout }
    context.window = context
    context.top ??= context
    for (const [store, values] of Object.entries({ local: data, session })) {
      const storage = limited(store, {
        getItem(key) {
          reads[store].push(key)
          if (!approvedKeys.includes(key)) block(store + '.' + key)
          return Object.hasOwn(values, key) ? values[key] : null
        }
      })
      Object.defineProperty(context, store + 'Storage', {
        get() {
          if (blocked === store) throw new Error('Storage unavailable')
          return storage
        }
      })
    }
    if (optionalAPIs) {
      context.indexedDB = limited('indexedDB', {
        async databases(...args) {
          reads.databases.push(args)
          return [{ name: 'unrelated', version: 1 }]
        }
      })
      context.cookieStore = limited('cookieStore', {
        async get(...args) {
          reads.theme.push(args)
          return structuredClone(themeItem)
        }
      })
    }
    for (const api of ['document', 'fetch', 'navigator', 'chrome', 'caches', 'XMLHttpRequest']) {
      Object.defineProperty(context, api, { get: () => block(api) })
    }
    result = structuredClone(await vm.runInNewContext('(' + func.toString() + ')(...args)', context))
    return frames ? frames(result) : [{ frameId: 0, result }]
  }
  class PopupURL extends URL {
    static createObjectURL(blob) {
      urls.set('blob:fixture', blob)
      return 'blob:fixture'
    }
    static revokeObjectURL(url) { urls.delete(url) }
  }
  popup.runInNewContext({
    chrome: {
      tabs: {
        async query(filter) {
          queries.push(structuredClone(filter))
          return structuredClone(snapshots.shift())
        }
      },
      scripting: { executeScript }
    },
    document: {
      getElementById: id => elements[id],
      createElement: tag => ({
        click() { downloads.push({ tag, name: this.download, blob: urls.get(this.href) }) }
      })
    },
    async fetch(file) {
      fetches.push(file)
      return { json: async () => structuredClone(allowlist) }
    },
    URL: PopupURL,
    Blob,
    setTimeout: callback => callback()
  })
  await settle()
  const ready = !elements.export.disabled
  assert.equal(elements.choices.disabled, !ready)
  for (const [id, checked] of Object.entries(options)) elements[id].checked = checked
  click?.({ isTrusted: false })
  await settle()
  assert.equal(queries.length, 1)
  assert.deepEqual([fetches.length, injections.length, downloads.length], [0, 0, 0], 'opening the popup or an untrusted click initiated export')
  click?.({ isTrusted: true })
  assert.equal(elements.choices.disabled, true)
  assert.equal(elements.export.disabled, true)
  click?.({ isTrusted: true })
  await settle()
  for (const query of queries) assert.deepEqual(query, { active: true, currentWindow: true })
  assert.deepEqual(forbidden, [])
  assert.deepEqual(fetches, ready ? ['appearance.json'] : [])
  assert.equal(urls.size, 0)
  assert.doesNotMatch(elements.status.textContent, /private=ignored|#section/)
  if (downloads.length) {
    assert.equal(elements.choices.disabled, false)
    assert.equal(elements.export.disabled, false)
  }
  return { ready, site: elements.site.textContent, status: elements.status.textContent, queries, injections, reads, downloads, elements, result }
}

async function assertFile(run, file) {
  assert.equal(run.downloads.length, 1, run.status)
  assert.deepEqual(JSON.parse(await run.downloads[0].blob.text()), file)
}

test('one trusted action produces one JSON file with only the selected origin and approved display settings', async () => {
  const data = {
    ...settings, unrelated: 'dark', preferences: '{"theme":"light"}', profile: 'ignored', 'theme.recent': 'light',
    mode: 'dark/extra', locale: 'user@example.test', isDark: 'sometimes', displayDensity: 'wide', viewMode: 'unknown',
    readerFontSize: '73px', colorScheme: 'dark'.repeat(20), 'font-size': '7', lang: 'en-US-extra'
  }
  const run = await exercise({ data })
  assert.equal(run.ready, true)
  assert.equal(run.site, origin)
  assert.equal(run.queries.length, 3)
  assert.deepEqual(run.injections, [{ target: { tabId: tab.id, frameIds: [0] }, world: 'ISOLATED', args: [allowlist, origin, defaults] }])
  assert.deepEqual(run.reads.local.sort(), approvedKeys)
  assert.deepEqual(run.reads.session.sort(), approvedKeys)
  assert.deepEqual(run.reads.databases, [[]])
  assert.deepEqual(run.reads.theme, [])
  await assertFile(run, expected)
  const [{ tag, name, blob }] = run.downloads
  assert.equal(tag, 'a')
  assert.equal(name, 'openarc-site-appearance.json')
  assert.equal(blob.type, 'application/json')
  assert.deepEqual(run.result, expected)
})

test('preserve valid quoted strings and remove extra fields in the response envelope', async () => {
  const data = { theme: '"dark"', lang: 'zh-Hant-TW', isDark: 'false', 'font-size': '72px', 'color-mode': '"SYSTEM"' }
  const frames = result => [{ frameId: 0, result: { ...result, url: tab.url, extra: 'omitted' } }]
  const run = await exercise({ data, frames })
  await assertFile(run, { ...expected, preferences: data })
})

test('tab settings stay distinct from saved settings and either store can be blocked independently', async () => {
  const sessionPreferences = { theme: 'light', layout: 'list', darkMode: 'false' }
  const session = { ...sessionPreferences, unrelated: 'dark', language: 'not-valid-language', preferences: '{"theme":"dark"}' }
  for (const blocked of [undefined, 'session', 'local']) {
    const file = { ...expected, preferences: blocked === 'local' ? {} : settings }
    if (blocked !== 'session') file.sessionPreferences = sessionPreferences
    const run = await exercise({ session, blocked })
    await assertFile(run, file)
    assert.deepEqual(run.result, file)
    if (blocked) assert.deepEqual(run.reads[blocked], [])
  }
})

test('only selected sources can be read or saved, even if an unselected group appears in a frame reply', async () => {
  const additions = { sessionPreferences: { theme: 'light' }, idbKeyval: { layout: 'list' }, localForage: { language: 'de' }, themeCookie: 'system' }
  const frames = result => [{ frameId: 0, result: { ...result, ...additions } }]
  for (const session of [true, false]) {
    for (const databases of [true, false]) {
      const options = { session, databases, themeCookie: false }
      const run = await exercise({ session: additions.sessionPreferences, options, frames })
      assert.deepEqual(run.injections[0].args[2], options)
      assert.deepEqual(run.reads.session.sort(), session ? approvedKeys : [])
      assert.deepEqual(run.reads.databases, databases ? [[]] : [])
      assert.deepEqual(run.reads.theme, [])
      const file = { ...expected }
      if (session) file.sessionPreferences = additions.sessionPreferences
      if (databases) Object.assign(file, { idbKeyval: additions.idbKeyval, localForage: additions.localForage })
      await assertFile(run, file)
    }
  }
})

test('unavailable optional APIs or unrelated databases leave saved settings intact', async () => {
  for (const optionalAPIs of [false, true]) {
    const run = await exercise({ optionalAPIs, themeItem: null, options: { themeCookie: true } })
    assert.deepEqual(run.reads.databases, optionalAPIs ? [[]] : [])
    assert.deepEqual(run.reads.theme, optionalAPIs ? [['theme']] : [])
    assert.deepEqual(run.result, expected)
    await assertFile(run, expected)
  }
})

test('explicit opt-in transfers only the selected theme string on the default HTTPS port', async () => {
  const options = { themeCookie: true }
  for (const value of ['light', 'dark', 'system']) {
    const run = await exercise({ data: {}, options, themeItem: { ...theme, value } })
    const file = { ...expected, preferences: {}, themeCookie: value }
    assert.equal(run.elements.themeCookie.disabled, false)
    assert.deepEqual(run.injections[0].args[2], { ...defaults, ...options })
    assert.deepEqual(run.reads.theme, [['theme']])
    assert.deepEqual(run.result, file)
    await assertFile(run, file)
  }
  const otherOrigin = origin + ':8443'
  const run = await exercise({ initial: [{ ...tab, url: otherOrigin + '/article' }], options })
  assert.equal(run.elements.themeCookie.disabled, true)
  assert.deepEqual(run.injections[0].args[2], defaults)
  assert.deepEqual(run.reads.theme, [])
  await assertFile(run, { ...expected, origin: otherOrigin })
})

test('the theme must be host-only, secure, unpartitioned, scoped to root and one of three values', async () => {
  for (const change of [
    { domain: 'display.test' }, { path: '/article' }, { secure: false }, { partitioned: true },
    { value: 'auto' }, { value: 'dark-mode' }, { value: ['light'] }, { value: '"system"' }
  ]) {
    const run = await exercise({ options: { themeCookie: true }, themeItem: { ...theme, ...change } })
    assert.deepEqual(run.reads.theme, [['theme']])
    assert.deepEqual(run.result, expected)
    await assertFile(run, expected)
  }
})

test('reject private, inactive, ambiguous, navigating, and unsupported tabs before any page access', async () => {
  const invalid = [
    [], [tab, { ...tab, id: 24 }],
    ...[{ incognito: true }, { incognito: undefined }, { active: false }, { active: undefined }, { id: -1 }, { windowId: -1 }, { pendingUrl: origin + '/new' }].map(change => [{ ...tab, ...change }]),
    ...['', 'invalid', 'http://display.test', 'https://user@display.test', 'file:///sample', 'chrome://settings', 'about:blank', 'blob:' + origin + '/file'].map(url => [{ ...tab, url }])
  ]
  for (const initial of invalid) {
    const run = await exercise({ initial })
    assert.equal(run.ready, false, JSON.stringify(initial))
    assert.equal(run.site, '')
    assert.deepEqual(run.injections, [])
    assert.deepEqual(run.downloads, [])
  }
})

test('recheck selected tab, window and origin both before reading and before saving', async () => {
  for (const change of [{ id: 24 }, { windowId: 9 }, { url: 'https://elsewhere.test' }, { active: false }, { incognito: true }, { pendingUrl: origin + '/next' }]) {
    for (const stage of ['before', 'after']) {
      const run = await exercise({ [stage]: [{ ...tab, ...change }] })
      assert.equal(run.injections.length, stage === 'before' ? 0 : 1)
      assert.deepEqual(run.downloads, [])
      assert.match(run.status, /tab changed/i)
      assert.equal(run.elements.choices.disabled, true)
      assert.equal(run.elements.export.disabled, true)
    }
  }
})

test('a changed, insecure, opaque or embedded document cannot read preferences', async () => {
  for (const page of [{ url: 'https://elsewhere.test' }, { isSecureContext: false }, { origin: 'null' }, { top: {} }]) {
    const run = await exercise({ page })
    assert.equal(run.injections.length, 1)
    assert.deepEqual(run.reads, noReads)
    assert.deepEqual(run.downloads, [])
  }
})

test('a restricted site or expired activeTab grant leaves the page untouched', async () => {
  const run = await exercise({ restricted: true })
  assert.equal(run.injections.length, 1)
  assert.deepEqual(run.reads, noReads)
  assert.deepEqual(run.downloads, [])
  assert.match(run.status, /try again/i)
})

test('no download for inaccessible or empty storage, unrelated settings or invalid frame responses', async () => {
  for (const options of [
    { blocked: 'local' }, { data: {} }, { data: { theme: 'unknown', language: 'invalid', fontSize: '12em' } },
    { frames: () => [] }, { frames: result => [{ frameId: 1, result }] },
    { frames: result => [{ frameId: 0, result }, { frameId: 1, result }] },
    ...[{ origin: 'https://elsewhere.test' }, { version: 1 }, { format: 'other' }, { preferences: [] }].map(change => ({
      frames: result => [{ frameId: 0, result: { ...result, ...change } }]
    }))
  ]) {
    const run = await exercise(options)
    assert.equal(run.injections.length, 1)
    assert.deepEqual(run.downloads, [])
  }
})

test('the popup independently rejects unexpected preference keys, types and values', async () => {
  for (const key of ['preferences', 'sessionPreferences', 'idbKeyval', 'localForage']) {
    for (const invalid of [{ unrelated: 'dark' }, { theme: 'free text' }, { language: 'invalid'.repeat(8) }, { darkMode: true }, { layout: ['grid'] }]) {
      const frames = result => [{ frameId: 0, result: { ...result, [key]: { ...settings, ...invalid } } }]
      const run = await exercise({ frames })
      assert.equal(run.injections.length, 1)
      assert.deepEqual(run.downloads, [])
    }
  }
  for (const themeCookie of ['auto', 'light-mode', theme, ['dark']]) {
    const frames = result => [{ frameId: 0, result: { ...result, themeCookie } }]
    const run = await exercise({ frames, options: { themeCookie: true } })
    assert.equal(run.injections.length, 1)
    assert.deepEqual(run.downloads, [])
  }
})
