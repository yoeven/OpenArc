// Run with Node from the repository root. No profile, network, Electron or Keychain access.
const assert = require('node:assert/strict')
const { EventEmitter } = require('node:events')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const ts = require('node:module').createRequire(process.cwd() + '/package.json')('typescript')

const hubs = new Map()
const hub = ses => {
  if (!hubs.has(ses)) hubs.set(ses, new Map())
  return { set: (event, name, stage, urls) => stage ? hubs.get(ses).set(name, { event, stage, urls }) : hubs.get(ses).delete(name) }
}
let respond
const electron = { net: { request: options => Object.assign(new EventEmitter(), { end() { queueMicrotask(() => respond(this, options)) }, abort() { this.aborted = true } }) } }
const code = ts.transpileModule(fs.readFileSync('src/main/certificateExceptions.ts', 'utf8'), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText
const load = () => {
  const api = {}
  Function('exports', 'require', code)(api, name => name === 'electron' ? electron : name === './requestHub' ? { requestHub: hub } : require(name))
  return api
}
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oa-cert-'))
const now = Date.now
async function run() {
  const api = load()
  const file = path.join(dir, 'Profiles', 'one', 'certificate-exceptions.json')
  const session = () => ({ closed: 0, async closeAllConnections() { this.closed++ } })
  const [ses, other, secret] = [session(), session(), session()]
  const used = []
  api.setupCertificateExceptions(ses, wc => used.push(wc), file)
  api.setupCertificateExceptions(other, () => {}, path.join(dir, 'Profiles', 'two', 'certificate-exceptions.json'))
  api.setupCertificateExceptions(secret, () => {})
  const cert = { data: 'leaf', issuerCert: { data: 'issuer' } }
  const reissued = { data: 'leaf', issuerCert: { data: 'another issuer' } }
  const url = 'https://router.example:8443/login'
  const unknown = 'ERR_CERT_AUTHORITY_INVALID'

  assert.equal(api.certificateAllowed(ses, url, cert, unknown), false)
  api.allowCertificate(ses, url, cert, unknown)
  // One host, certificate chain and error, on any port, in one profile.
  assert.equal(api.certificateAllowed(ses, url, cert, unknown), true)
  assert.equal(api.certificateAllowed(ses, 'https://router.example/', cert, unknown), true)
  assert.equal(api.certificateAllowed(ses, url, reissued, unknown), false)
  assert.equal(api.certificateAllowed(ses, url, cert, 'ERR_CERT_DATE_INVALID'), false)
  assert.equal(api.certificateAllowed(ses, 'https://sub.router.example/', cert, unknown), false)
  assert.equal(api.certificateAllowed(other, url, cert, unknown), false)
  assert.equal(api.certificateAllowed(secret, url, cert, unknown), false)
  assert.equal(api.acceptedCertificate(ses, url), cert)
  assert.equal(api.hasCertificateException(ses, 'http://router.example/'), false)
  for (const fatal of ['ERR_CERT_REVOKED', 'ERR_CERT_INVALID', 'ERR_CERT_CONTAINS_ERRORS', 'ERR_SSL_PINNED_KEY_NOT_IN_CERT_CHAIN', 'ERR_SSL_PROTOCOL_ERROR']) {
    api.allowCertificate(ses, url, cert, fatal)
    assert.equal(api.certificateAllowed(ses, url, cert, fatal), false)
  }

  // Only these hosts are watched, and only a page's embedded requests mark it.
  const stage = hubs.get(ses).get('certificate-exceptions')
  assert.deepEqual(stage.urls, ['https://router.example/*', 'wss://router.example/*'])
  const wc = { isDestroyed: () => false }
  for (const details of [{ resourceType: 'image', url }, { resourceType: 'mainFrame', url }, { resourceType: 'image', url: 'https://else.example/' }]) stage.stage({ ...details, webContents: wc })
  assert.deepEqual(used, [wc])

  // Restarts keep it until the first week ends. A later certificate does not extend that.
  assert.equal(fs.statSync(file).mode & 0o777, 0o600)
  const expires = JSON.parse(fs.readFileSync(file))['router.example'].expires
  assert.ok(Math.abs(expires - now() - 7 * 86400000) < 5000)
  const restarted = load()
  const next = session()
  restarted.setupCertificateExceptions(next, () => {}, file)
  assert.equal(restarted.certificateAllowed(next, url, cert, unknown), true)
  Date.now = () => now() + 6 * 86400000
  restarted.allowCertificate(next, url, reissued, unknown)
  assert.equal(restarted.certificateAllowed(next, url, cert, unknown), true)
  Date.now = () => now() + 7 * 86400000 + 1000
  assert.equal(restarted.certificateAllowed(next, url, cert, unknown), false)
  assert.equal(restarted.certificateAllowed(next, url, reissued, unknown), false)
  assert.equal(restarted.hasCertificateException(next, url), false)
  Date.now = now
  fs.writeFileSync(file, '{"router.example":{"expires":9e15,"keys":["x"]},"bad":null}')
  const damaged = session()
  load().setupCertificateExceptions(damaged, () => {}, file)
  assert.equal(hubs.get(damaged).size, 0)

  // Private windows write nothing and IPv6 hosts survive normalization.
  api.allowCertificate(secret, 'https://[::1]:9443/', cert, unknown)
  assert.equal(api.certificateAllowed(secret, 'https://[::1]/', cert, unknown), true)
  api.noteValidCertificate(secret, '::1')
  assert.equal(api.hasCertificateException(secret, 'https://[::1]/'), false)
  assert.deepEqual(fs.readdirSync(path.join(dir, 'Profiles')), ['one'])

  // A good certificate, Turn On Warnings and cleared history each bring the warning back.
  api.noteValidCertificate(ses, 'else.example')
  assert.equal(api.hasCertificateException(ses, url), true)
  api.noteValidCertificate(ses, 'router.example')
  assert.equal(api.hasCertificateException(ses, url), false)
  api.allowCertificate(ses, url, cert, unknown)
  api.allowCertificate(ses, 'https://second.example/', cert, unknown)
  await api.turnOnCertificateWarnings(ses, url)
  assert.ok(ses.closed === 1 && !api.hasCertificateException(ses, url) && api.hasCertificateException(ses, 'https://second.example/'))
  api.forgetCertificateExceptions(ses)
  assert.deepEqual(JSON.parse(fs.readFileSync(file)), {})
  assert.equal(hubs.get(ses).size, 0)

  // An HSTS host redirects by itself. Any other request stops before it is sent. Anything unclear offers no way past.
  const probes = []
  const hsts = async (address, answer) => {
    respond = (request, options) => {
      probes.push(options)
      answer(request, () => [...hubs.get(ses).values()].find(s => s.event === 'beforeSendHeaders').stage({ url: options.url }))
    }
    const result = await api.usesHsts(ses, address)
    assert.equal(hubs.get(ses).size, 0)
    return result
  }
  assert.equal(await hsts('https://bank.example/a?b', r => r.emit('redirect', 307, 'GET', 'https://bank.example/x')), true)
  assert.equal(await hsts(url, (r, send) => { assert.deepEqual(send(), { cancel: true }); r.emit('error', Error('blocked')) }), false)
  assert.equal(await hsts(url, r => r.emit('error', Error('offline'))), undefined)
  assert.equal(await hsts(url, r => r.emit('redirect', 302, 'GET', 'https://router.example/')), undefined)
  assert.ok(probes.every(p => p.credentials === 'omit' && p.redirect === 'manual' && !p.url.includes('a?b') && !p.url.includes('login')))
  const count = probes.length
  for (const local of ['https://127.0.0.1:8443/', 'https://[::1]/', 'https://localhost/']) assert.equal(await api.usesHsts(ses, local), false)
  assert.equal(probes.length, count)
  console.log('Certificate exception scope, expiry, storage, revocation and HSTS checks passed')
}
run().finally(() => {
  Date.now = now
  fs.rmSync(dir, { recursive: true, force: true })
})
