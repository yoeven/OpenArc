// Exercise the production provider with no API key, browser process or network.
const assert = require('node:assert/strict')
const fs = require('node:fs')
const { createHash } = require('node:crypto')
const ts = require('typescript')

function load(name, mocks = {}, isolated = false) {
  const source = fs.readFileSync('src/main/' + name + '.ts', 'utf8')
  const code = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2023 } }).outputText
  const result = {}
  const env = { OPENARC_SAFE_BROWSING_API_KEY: 'synthetic' }
  const electron = { app: { commandLine: { hasSwitch: () => isolated } }, session: { fromPartition: () => network } }
  const resolve = key => key === 'electron' ? electron : mocks[key] ?? require(key)
  Function('exports', 'require', 'process', 'Date', code)(result, resolve, { env }, Clock)
  if (name === 'threatProtection') assert.equal(env.OPENARC_SAFE_BROWSING_API_KEY, undefined)
  return result
}

let now = Date.now()
class Clock extends Date {
  static now() { return now }
}
const provider = load('googleSafeBrowsing')
const { threatExpressions, SafeBrowsingClient } = provider
const sample = 'https://example.com/bad?secret=token#fragment'
const digest = value => createHash('sha256').update(value).digest()
const hash = digest('example.com/bad')
const prefix = hash.subarray(0, 4).toString('base64')
const body = (threatType, attributes) => ({
  cacheDuration: '3600s',
  fullHashes: [{ fullHash: hash.toString('base64'), fullHashDetails: [{ threatType, attributes }] }]
})
const errors = []
let lookups = 0
const network = {
  async setProxy(value) { assert.deepEqual(value, { mode: 'system' }) },
  async fetch(target, options) {
    lookups++
    const url = new URL(target)
    assert.equal(url.origin + url.pathname, 'https://safebrowsing.googleapis.com/v5/hashes:search')
    assert.doesNotMatch(target, /example|secret|token|fragment|synthetic/)
    assert.equal(options.headers['X-Goog-Api-Key'], 'synthetic')
    assert.equal(options.credentials, 'omit')
    assert.equal(options.redirect, 'error')
    assert.equal(options.referrerPolicy, 'no-referrer')
    const prefixes = url.searchParams.getAll('hashPrefixes')
    assert.ok(prefixes.includes(prefix))
    assert.ok(prefixes.every(item => Buffer.from(item, 'base64').length === 4))
    return Response.json(body('MALWARE'))
  }
}

async function check() {
  for (const url of ['http://10.0.0.1/', 'http://localhost/', 'https://private.local/', 'http://[::1]/', 'https://name:secret@example.com/', 'file:///tmp/foo']) {
    assert.deepEqual(threatExpressions(url), [])
  }
  const values = threatExpressions('https://a.b.example.co.uk/a//b/%252e%252e/c%2523d?q=1//2#private')
  assert.ok(values.includes('example.co.uk/a/c%23d?q=1//2'))
  assert.ok(values.includes('b.example.co.uk/a/'))
  assert.ok(values.includes('a.b.example.co.uk/'))
  assert.ok(!values.some(x => x.startsWith('co.uk/')))
  assert.equal(threatExpressions('https://a.b.c.d.e.f.com/a/b/c/d/e/f?q').length, 30)
  const client = new SafeBrowsingClient(network.fetch, 'synthetic', error => errors.push(error))
  assert.deepEqual(await Promise.all([client.unsafe(sample), client.unsafe(sample)]), [true, true])
  assert.equal(await client.unsafe('http://example.com/bad'), true)
  assert.equal(lookups, 1)
  now += 30 * 60_000 + 1
  assert.equal(await client.unsafe(sample), true)
  assert.equal(lookups, 2)
  client.close()
  assert.equal(await client.unsafe(sample), false)
  for (const response of [
    body('UNKNOWN'), body('MALWARE', ['CANARY']), body('SOCIAL_ENGINEERING', ['FRAME_ONLY']),
    body('MALWARE', ['UNKNOWN']), { cacheDuration: '60s' }, { cacheDuration: '60s', fullHashes: [] },
    { cacheDuration: '60s', fullHashes: [{ ...body('MALWARE').fullHashes[0], fullHash: Buffer.concat([hash.subarray(0, 4), Buffer.alloc(28)]).toString('base64') }] }
  ]) {
    let count = 0
    const check = new SafeBrowsingClient(async () => { count++; return Response.json(response) }, '', error => errors.push(error))
    assert.equal(await check.unsafe(sample), false)
    assert.equal(await check.unsafe(sample), false)
    assert.equal(count, 1)
  }
  assert.ok(errors.every(failed => !failed))
  let requests = 0
  const failure = new SafeBrowsingClient(async () => { requests++; return new Response('invalid') }, '', error => errors.push(error))
  assert.equal(await failure.unsafe(sample), false)
  assert.equal(await failure.unsafe(sample), false)
  assert.equal(requests, 1)
  assert.equal(errors.at(-1), true)
  const stalled = new SafeBrowsingClient(() => new Promise(() => {}), '', () => {})
  const result = stalled.unsafe(sample)
  stalled.close()
  assert.equal(await result, false)
  const settings = {}
  let downloads = 0
  const regular = { isPersistent: () => true }
  const privateSession = { isPersistent: () => false }
  const mocks = {
    './googleSafeBrowsing': provider,
    './pushNetwork': { pushNetworkReady: () => true, watchPushNetwork: () => () => {} },
    './browserSettings': { sessionOverrides: () => ({ proxy: { mode: 'system' } }) },
    './store': { store: { state: { settings }, update: callback => callback({ settings }) } },
    './threatList': {
      async manageThreatList(ses, action, transport) {
        if (action === 'refresh') {
          assert.equal(ses, regular)
          assert.equal(transport, network)
          downloads++
        }
        return { published: 0 }
      },
      notifyThreatList() {}
    }
  }
  const protection = load('threatProtection', mocks)
  const manage = (action, session = regular) => protection.protectionSettings(session, action)
  assert.equal(protection.googleThreat(regular, sample), undefined)
  const stop = protection.watchProtection(regular, 'default')
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(downloads, 1)
  await manage('remove')
  assert.equal((await manage('status')).automatic, false)
  await manage('auto')
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(downloads, 2)
  await assert.rejects(manage('googleOn', privateSession))
  await manage('googleOn')
  assert.equal(protection.googleThreat(privateSession, sample), undefined)
  assert.equal(await protection.googleThreat(regular, sample), true)
  await manage('googleOff')
  assert.equal(protection.googleThreat(regular, sample), undefined)
  stop()
  const isolated = load('threatProtection', mocks, true)
  await assert.rejects(isolated.protectionSettings(regular, 'googleOn'))
  assert.equal((await isolated.protectionSettings(regular, 'status')).automatic, false)
  assert.equal(lookups, 3)
  let inspect
  const navigation = load('threatNavigation', {
    './requestHub': { requestHub: () => ({ set(_phase, _name, fn) { inspect = fn } }) },
    './threatList': { loadThreatList() {}, listedDomain: () => false },
    './threatProtection': { googleThreat: async () => true }
  })
  navigation.installThreatWarnings(regular)
  const wc = { isDestroyed: () => false }
  assert.deepEqual(await inspect({ webContents: wc, resourceType: 'mainFrame', method: 'GET', url: sample, id: 10 }), { cancel: true })
  assert.equal(navigation.takeThreatWarning(wc, sample).google, true)
  const pages = load('errorPages', { './threatNavigation': { takeThreatWarning: () => ({ google: true }) }, './httpsFirst': { takeHttpFallback() {} }, './certificateExceptions': {} })
  let script
  pages.showErrorPage({ getURL: () => sample, executeJavaScript: async source => { script = source } }, -20, '', sample)
  assert.match(script, /Advisory provided by Google/)
  assert.doesNotMatch(script, /HaGeZi|secret=token/)
  console.log('Offline Google Safe Browsing, consent, refresh scheduling and attribution checks passed')
}
module.exports = check
