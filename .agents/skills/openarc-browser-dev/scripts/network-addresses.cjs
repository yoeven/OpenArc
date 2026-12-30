// Test address classification without sending requests or looking up hostnames.
const assert = require('node:assert/strict')
const fs = require('node:fs')
const ts = require('typescript')
const src = fs.readFileSync('src/main/networkAccess.ts', 'utf8')
const { outputText } = ts.transpileModule(src, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } })
const api = {}
Function('exports', 'require', outputText)(api, require)
const origin = 'https://site.example'
const examples = {
  'local-network': ['10.0.0.1', '172.16.0.1', '172.31.255.255', '192.168.1.2', '169.254.1.5', '100.64.1.2', '[fd12::15]', '[fe80::1]', 'printer.local', 'office.lan', 'tv.home.arpa', '[::ffff:c0a8:101]'],
  'loopback-network': ['localhost', 'a.localhost.', '127.0.0.2', '[::1]', '[::ffff:7f00:1]', '0.0.0.0'],
  public: ['192.0.2.1', '172.32.0.1', 'printer.local.example', 'localhost.example', 'example.com', '[2001:db8::1]']
}
for (const [key, hosts] of Object.entries(examples)) {
  for (const host of hosts) {
    const target = 'https://' + host
    const expected = key === 'public' ? undefined : key
    assert.equal(api.networkPermission(target + ':9000/path', origin), expected, host)
    assert.equal(api.networkPermission('wss://' + host + '/', origin), expected, host)
    assert.equal(api.networkPermission(target + '/', target), undefined)
    assert.equal(api.networkPermission(target + '/', 'http://localhost:4000'), undefined)
  }
}
assert.equal(api.networkPermission('http://localhost:5000', 'https://192.168.0.1'), 'loopback-network')
assert.equal(api.networkPermission('https://host.example/?target=127.0.0.1', origin), undefined)
const local = 'http://localhost:3000/file'
assert.equal(api.networkPermission(local, 'null'), 'loopback-network')
const session = {}
const frame = { isDestroyed: () => false }
const page = { id: 11, session, mainFrame: frame, isDestroyed: () => false, getURL: () => 'about:blank' }
let granted = true
const release = api.prepareExtensionDownload(page, origin + '/file#client', url => granted && [origin + '/file', local].includes(url))
const allowed = (patch = {}, contents = page, ses = session) => api.extensionDownloadAllowed(ses, contents, {
  id: 20, resourceType: 'other', webContentsId: page.id, webContents: contents, initiatorOrigin: 'null', frame, url: local, ...patch
})
assert.equal(allowed(), false, 'cannot start with an unrelated destination')
assert.equal(allowed({ url: origin + '/file' }), true, 'bind the public first request')
assert.equal(allowed(), true, 'same download redirected to a host in scope')
for (const patch of [
  { id: 21 }, { resourceType: 'xhr' }, { initiatorOrigin: origin }, { webContentsId: 10 },
  { webContents: {} }, { frame: { ...frame } }, { url: 'http://127.0.0.1/' }
]) assert.equal(allowed(patch), false)
assert.equal(allowed({}, { ...page }), false)
assert.equal(allowed({}, page, {}), false)
frame.detached = true
assert.equal(allowed(), false)
frame.detached = false
granted = false
assert.equal(allowed(), false, 'revoked host access')
granted = true
page.isDestroyed = () => true
assert.equal(allowed(), false)
page.isDestroyed = () => false
release()
assert.equal(allowed(), false, 'grant ends at claim, cancellation or disposal')
console.log('Network and loopback address classification passed')
