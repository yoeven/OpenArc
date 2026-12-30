// Node only. A synthetic vault writes opaque handles to its own temporary directory.
const assert = require('node:assert/strict')
const crypto = require('node:crypto')
const fs = require('node:fs')
const { tmpdir } = require('node:os')
const path = require('node:path')
const ts = require('typescript')

const source = fs.readFileSync(path.resolve(__dirname, '../../../../src/main/passwordVault.ts'), 'utf8')
const js = ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS } }).outputText
const run = new Function('exports', 'require', 'process', js)
const root = fs.mkdtempSync(path.join(tmpdir(), 'oa-password-vault-'))
const folder = id => path.join(root, 'Profiles', id, 'Passwords')
const file = id => path.join(folder(id), 'passwords.bin')
const sealed = new Map()
const marker = 'test-only-value'
let available = true
let failure = ''
let calls = 0
const storage = {
  isEncryptionAvailable() {
    calls++
    if (failure === 'replace') {
      const current = file('default')
      fs.renameSync(current, current + '.original')
      fs.copyFileSync(current + '.original', current)
    }
    return available
  },
  encryptString(text) {
    calls++
    if (failure === 'encrypt') throw new Error(marker)
    if (failure === 'empty') return Buffer.alloc(0)
    const handle = crypto.randomUUID()
    sealed.set(handle, text)
    return Buffer.from(handle)
  },
  decryptString(bytes) {
    calls++
    const text = sealed.get(bytes.toString())
    if (failure === 'decrypt' || !text) throw new Error(marker)
    return text
  }
}

function load(isolatedTestVault = false) {
  const app = {
    getPath(key) {
      assert.equal(key, 'userData')
      return root
    }
  }
  const deps = {
    electron: { app, safeStorage: storage },
    './vaultIsolation': { isolatedTestVault },
    'node:crypto': crypto,
    'node:path': path,
    'node:fs': {
      ...fs,
      renameSync(temp, target) {
        assert.equal(path.dirname(temp), path.dirname(target))
        assert.equal(fs.statSync(temp).mode & 0o777, 0o600)
        assert.ok(sealed.has(fs.readFileSync(temp, 'utf8')))
        if (failure === 'rename') throw new Error(marker)
        fs.renameSync(temp, target)
      }
    }
  }
  const exports = {}
  run(exports, id => deps[id] ?? {}, { platform: 'darwin' })
  return exports
}

const reject = action => assert.throws(action, error => error instanceof Error && !error.message.includes(marker) && !error.message.includes(root))

function check() {
  const vault = load()
  const { siteOrigin, importPasswords: save, listPasswords: list, removePassword, removeProfilePasswords } = vault
  const origin = 'https://example.test'
  const first = { origin, username: 'a,b', password: '  ' + marker + ',"雪"\r\n ' }
  const second = { origin: origin + ':8443', username: '', password: '  ' }
  assert.equal(siteOrigin('HTTPS://Example.test:443/a?q=b#part'), origin)
  assert.equal(siteOrigin('https://é.test/path'), 'https://xn--9ca.test')
  for (const url of ['http://example.test', 'file:///a', 'javascript:bad', 'https://user@example.test', 'https://@example.test', 'https://*.test', 'https:///example.test', 'https://exam\tple.test', 'https://example.test\\@other.test', 'https://%65xample.test']) {
    assert.equal(siteOrigin(url), undefined)
  }
  reject(() => save('default', Array(10001).fill(first)))

  const a = 'default'
  const b = 'aabbccddeeff'
  assert.deepEqual(list(a), [])
  removeProfilePasswords(a)
  assert.equal(calls, 0)
  available = false
  reject(() => save(a, [first]))
  assert.equal(fs.existsSync(file(a)), false)
  available = true
  const duplicate = { ...first, password: 'changed' }
  const other = { ...first, username: 'someone else' }
  assert.deepEqual(save(a, [first, duplicate, second, other, { ...first, origin: 'http://example.test' }]), { added: 3, skipped: 2 })
  assert.equal(fs.statSync(folder(a)).mode & 0o777, 0o700)
  assert.equal(fs.statSync(file(a)).mode & 0o777, 0o600)
  const handle = fs.readFileSync(file(a), 'utf8')
  const original = sealed.get(handle)
  assert.ok(JSON.parse(original).entries[0].password === first.password)
  assert.deepEqual(save(a, [duplicate]), { added: 0, skipped: 1 })
  assert.equal(fs.readFileSync(file(a), 'utf8'), handle)
  const restarted = load()
  const visible = restarted.listPasswords(a, origin)
  assert.equal(visible.length, 2)
  assert.equal(restarted.compareLogin(a, first), undefined)
  assert.deepEqual(restarted.compareLogin(a, duplicate), { replacing: visible[0].id })
  assert.deepEqual(restarted.compareLogin(b, duplicate), { replacing: undefined })
  assert.deepEqual(Object.keys(visible[0]).sort(), ['id', 'origin', 'username'])
  assert.equal(list(a, second.origin).length, 1)
  assert.equal(list(a, 'https://sub.example.test').length, 0)
  assert.equal(list(a, origin + '/path').length, 0)
  assert.deepEqual(list(b), [])
  assert.deepEqual(save(b, [first]), { added: 1, skipped: 0 })
  assert.equal(removePassword(b, visible[0].id), false)
  assert.equal(list(b).length, 1)

  const added = vault.savePassword('editing', first)
  assert.deepEqual(Object.keys(added).sort(), ['id', 'origin', 'username'])
  reject(() => vault.savePassword('editing', first))
  reject(() => vault.savePassword('editing', { ...first, password: '' }, added.id))
  reject(() => vault.savePassword('editing', { ...first, origin: second.origin }, added.id))
  reject(() => vault.savePassword(b, first, added.id))
  const edited = vault.savePassword('editing', duplicate, added.id)
  assert.notEqual(edited.id, added.id)
  reject(() => vault.savePassword('editing', first, added.id))
  assert.equal(removePassword('editing', added.id), false)
  let latest
  load().fillSelectedPassword('editing', edited.id, first.origin, value => { latest = value })
  assert.equal(latest, duplicate.password)
  removeProfilePasswords('editing')
  const isolated = load(true)
  const before = calls
  reject(() => isolated.listPasswords(a))
  reject(() => isolated.importPasswords('unused', [first]))
  reject(() => isolated.removeProfilePasswords(a))
  assert.equal(calls, before)
  for (const id of ['', '../default', 'a/b', '__proto__']) reject(() => save(id, [first]))
  fs.symlinkSync(path.dirname(folder(a)), path.join(root, 'Profiles', 'linked'), 'dir')
  reject(() => list('linked'))
  fs.linkSync(file(a), path.join(root, 'alias'))
  reject(() => list(a))
  fs.unlinkSync(path.join(root, 'alias'))
  fs.chmodSync(folder(a), 0o755)
  reject(() => list(a))
  fs.chmodSync(folder(a), 0o700)
  fs.chmodSync(file(a), 0o644)
  reject(() => list(a))
  fs.chmodSync(file(a), 0o600)
  failure = 'replace'
  reject(() => list(a))
  fs.renameSync(file(a) + '.original', file(a))
  failure = ''
  available = false
  reject(() => list(a))
  assert.throws(() => list(a), /Quit and reopen OpenArc, then choose Always Allow for “OpenArc Safe Storage”/, 'Trying again cannot work until OpenArc reopens')
  reject(() => removePassword(a, visible[0].id))
  available = true
  for (failure of ['decrypt', 'encrypt', 'empty', 'rename']) {
    reject(() => removePassword(a, visible[0].id))
    assert.equal(fs.readFileSync(file(a), 'utf8'), handle)
    assert.deepEqual(fs.readdirSync(folder(a)), ['passwords.bin'])
  }
  failure = ''
  for (const change of [
    data => { data.version++ },
    data => { data.profileId = b },
    data => { data.entries[1].extra = marker },
    data => { data.entries[1].origin = 'http://example.test' },
    data => { data.entries[1].password = '' },
    data => { data.entries[1].id = data.entries[0].id },
    data => { data.entries[2].username = first.username }
  ]) {
    const data = JSON.parse(original)
    change(data)
    sealed.set(handle, JSON.stringify(data))
    reject(() => list(a))
    reject(() => save(a, [first]))
    reject(() => removeProfilePasswords(a))
    assert.equal(fs.readFileSync(file(a), 'utf8'), handle)
  }
  sealed.set(handle, marker)
  reject(() => list(a))
  sealed.set(handle, original)
  assert.equal(removePassword(a, visible[0].id), true)
  assert.equal(removePassword(a, visible[0].id), false)
  assert.equal(list(a).length, 2)
  removeProfilePasswords(a)
  assert.equal(fs.existsSync(file(a)), false)
  assert.equal(list(b).length, 1)
  assert.equal(removePassword(b, list(b)[0].id), true)
  assert.equal(fs.existsSync(file(b)), false)
}

try {
  check()
  console.log('Synthetic password validation, profile separation, vault isolation and atomic update checks passed')
} finally {
  fs.rmSync(root, { recursive: true, force: true })
}
