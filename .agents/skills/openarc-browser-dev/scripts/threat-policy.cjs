// Exercise the real parser, domain matcher and cache with a fixed clock and an offline Session.
const assert = require('node:assert/strict')
const fs = require('node:fs')
const { tmpdir } = require('node:os')
const { join } = require('node:path')
const ts = require('typescript')

const code = ts.transpileModule(fs.readFileSync('src/main/threatList.ts', 'utf8'), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2023 }
}).outputText
const source = 'https://raw.githubusercontent.com/hagezi/dns-blocklists/main/wildcard/tif.mini-onlydomains.txt'
const limit = 8 * 1024 * 1024
const today = '15 Jan 2026 12:00 UTC'
const yesterday = '14 Jan 2026 12:00 UTC'
const empty = { domains: 0, published: 0, unreadable: false }
const ready = { domains: 1000, published: Date.parse(yesterday), unreadable: false }
const directory = fs.mkdtempSync(join(tmpdir(), 'oa-threat-policy-'))
const cache = join(directory, 'ThreatDomains.txt')
process.once('exit', () => fs.rmSync(directory, { recursive: true, force: true }))

function launch(events = []) {
  const api = {}
  const app = {
    getPath(key) {
      assert.equal(key, 'userData')
      return directory
    }
  }
  class Clock extends Date {
    static now() { return Date.parse(today) }
  }
  const tab = (url, destroyed = false) => ({
    isDestroyed: () => destroyed, getURL: () => url, send: (...args) => events.push([url, ...args])
  })
  const webContents = { getAllWebContents: () => [
    tab('openarc://browser-settings/privacy/security'),
    tab('openarc://browser-settings', true),
    tab('openarc://browser-settings-other'),
    tab('https://unlisted.test/')
  ] }
  const load = key => key === 'electron' ? { app, webContents } : require(key)
  Function('exports', 'require', 'Date', 'fetch', code)(api, load, Clock, () => assert.fail('Unexpected network request'))
  return api
}

function list(date, host) {
  return [
    '# Title: HaGeZi\'s Threat Intelligence Feeds - mini version',
    '# Last modified: ' + date,
    '# Number of entries: 1000',
    host, 'co.uk', 'github.io', 'tenant.github.io', 'xn--bcher-kva.test',
    ...Array.from({ length: 995 }, (_, i) => 'listed-' + i + '.test')
  ].join('\n') + '\n'
}

function reply(body, init = {}, url = source) {
  return Object.defineProperty(new Response(body, init), 'url', { value: url })
}

async function verify() {
  let requests = 0
  let respond
  const regular = {
    isPersistent: () => true,
    fetch(url, options) {
      requests++
      assert.equal(url, source)
      assert.equal(options.credentials, 'omit')
      assert.equal(options.cache, 'no-store')
      assert.equal(options.redirect, 'error')
      assert.equal(options.referrerPolicy, 'no-referrer')
      assert.equal(options.bypassCustomProtocolHandlers, true)
      assert.ok(options.signal instanceof AbortSignal)
      return respond()
    }
  }
  const privateSession = { ...regular, isPersistent: () => false }
  const first = list(yesterday, 'listed.test')
  const next = list(today, 'new.test')
  const events = []
  const changed = ['openarc://browser-settings/privacy/security', 'threatListChanged']
  const api = launch(events)
  const manage = action => api.manageThreatList(regular, action)
  const listed = 'https://listed.test/'
  assert.equal(api.listedDomain(listed), false)
  assert.deepEqual(await manage('status'), empty)
  assert.deepEqual(fs.readdirSync(directory), [])
  await assert.rejects(manage('unknown'), /unavailable/)
  assert.equal(requests, 0)
  assert.deepEqual(events, [])

  respond = () => reply(list('6 Jan 2026 12:00 UTC', 'old.test'))
  await assert.rejects(manage('refresh'), /Stale/)
  assert.deepEqual(events, [changed, changed])
  assert.deepEqual(await manage('status'), empty)
  assert.equal(fs.existsSync(cache), false)
  respond = () => new Response(first)
  assert.deepEqual(await manage('refresh'), ready)
  assert.equal(fs.statSync(cache).mode & 0o777, 0o600)
  assert.equal(fs.readFileSync(cache, 'utf8'), first)
  assert.deepEqual(await api.manageThreatList(privateSession, 'status'), ready)
  for (const action of ['remove', 'refresh']) await assert.rejects(api.manageThreatList(privateSession, action), /unavailable/)

  const restored = launch()
  const loading = restored.loadThreatList()
  assert.equal(restored.loadThreatList(), loading)
  await loading
  assert.deepEqual(await restored.manageThreatList(regular, 'status'), ready)
  for (const url of [listed, 'http://A.B.Listed.TEST.:8080/path', 'https://bücher.test', 'https://a.tenant.github.io', 'https://listed-994.test']) {
    assert.equal(restored.listedDomain(url), true, url)
  }
  for (const url of [
    'invalid', 'ftp://listed.test', 'openarc://listed.test', 'https://unlisted.test', 'https://listed.test.other.test',
    'https://listed.test@other.test/?listed.test', 'https://co.uk', 'https://site.co.uk', 'https://github.io', 'https://other.github.io'
  ]) assert.equal(restored.listedDomain(url), false, url)
  assert.equal(requests, 2)

  const oversized = next + '#' + 'x'.repeat(limit)
  const chunks = new ReadableStream({
    start(controller) {
      controller.enqueue(Buffer.from(oversized.slice(0, limit)))
      controller.enqueue(Buffer.from(oversized.slice(limit)))
      controller.close()
    }
  })
  for (const [response, error] of [
    [reply(next, { status: 206 }), /Unexpected response/],
    [Object.defineProperty(new Response(next), 'redirected', { value: true }), /Unexpected response/],
    [reply(next, {}, 'https://other.test/'), /Unexpected response/],
    [reply(null), /Unexpected response/],
    [reply(next, { headers: { 'content-length': String(limit + 1) } }), /Unexpected response/],
    [reply(chunks), /too large/],
    [reply('<html>Unavailable</html>'), /header/],
    [reply(next.replace('entries: 1000', 'entries: 999')), /header/],
    [reply(next.replace('entries: 1000', 'entries: 300001')), /header/],
    [reply(next.replace(today, '17 Jan 2026 12:00 UTC')), /header/],
    [reply(next.replace(today, '13 Jan 2026 12:00 UTC')), /Stale/],
    [reply(next.replace('new.test', '*.test')), /domain/],
    [reply(next.replace('new.test', 'listed-1.test')), /Incomplete/],
    [reply(next.replace('listed-994.test', '')), /Incomplete/],
    [reply(next + 'extra.test\n'), /domain/]
  ]) {
    respond = () => response
    await assert.rejects(manage('refresh'), error)
    assert.deepEqual(await manage('status'), ready)
    assert.equal(api.listedDomain(listed), true)
    assert.equal(fs.readFileSync(cache, 'utf8'), first)
  }

  events.length = 0
  const pending = Promise.withResolvers()
  respond = () => pending.promise
  const update = manage('refresh')
  assert.deepEqual(await manage('status'), { ...ready, pending: 'refresh' })
  assert.deepEqual(await api.manageThreatList(privateSession, 'status'), { ...ready, pending: 'refresh' })
  assert.equal(api.listedDomain(listed), true)
  assert.equal(api.listedDomain('https://new.test'), false)
  await assert.rejects(manage('refresh'), /unavailable/)
  await assert.rejects(manage('remove'), /unavailable/)
  assert.deepEqual(events, [changed])
  pending.resolve(reply(next))
  assert.deepEqual(await update, { ...ready, published: Date.parse(today) })
  assert.deepEqual(events, [changed, changed])
  assert.equal(api.listedDomain(listed), false)
  assert.equal(api.listedDomain('https://new.test'), true)
  assert.equal(fs.readFileSync(cache, 'utf8'), next)
  const removal = manage('remove')
  assert.equal((await manage('status')).pending, 'remove')
  assert.deepEqual(await removal, empty)
  assert.deepEqual(events, [changed, changed, changed, changed])
  assert.equal(api.listedDomain('https://new.test'), false)
  assert.deepEqual(fs.readdirSync(directory), [])
  assert.deepEqual(await launch().manageThreatList(regular, 'status'), empty)

  // Force replacement to fail after the temporary file has been written.
  fs.mkdirSync(cache)
  respond = () => reply(next)
  await assert.rejects(manage('refresh'), { code: 'EISDIR' })
  assert.deepEqual(await manage('status'), empty)
  assert.deepEqual(fs.readdirSync(directory), ['ThreatDomains.txt'])
  fs.rmdirSync(cache)

  const original = join(directory, 'original.txt')
  fs.writeFileSync(original, first)
  for (const create of [
    () => fs.symlinkSync(original, cache),
    () => fs.linkSync(original, cache),
    () => fs.writeFileSync(cache, oversized),
    () => fs.writeFileSync(cache, first.slice(0, -100))
  ]) {
    create()
    const damaged = launch()
    assert.deepEqual(await damaged.manageThreatList(regular, 'status'), { ...empty, unreadable: true })
    assert.equal(damaged.listedDomain(listed), false)
    assert.deepEqual(await damaged.manageThreatList(regular, 'remove'), empty)
    assert.equal(fs.readFileSync(original, 'utf8'), first)
  }
  console.log('Offline threat list passed synthetic matching, private access, cache, validation and concurrent refresh checks')
}

const watchdog = setTimeout(() => { throw Error('Threat list fixture stalled') }, 10000)
verify().then(require('./threat-google.cjs')).catch(error => {
  console.error(error)
  process.exitCode = 1
}).finally(() => clearTimeout(watchdog))
