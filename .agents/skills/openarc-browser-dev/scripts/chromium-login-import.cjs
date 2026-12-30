// Synthetic Chromium cookie/password decryption, preview, Keychain denial, and staged storage/backup checks.
const assert = require('node:assert/strict')
const { createCipheriv, createHash, pbkdf2Sync } = require('node:crypto')
const { EventEmitter } = require('node:events')
const fs = require('node:fs')
const os = require('node:os')
const { dirname, join } = require('node:path')
const { DatabaseSync } = require('node:sqlite')
const ts = require('typescript')
const secrets = require('./secrets-fixture.cjs')

const root = fs.mkdtempSync(join(os.tmpdir(), 'oa-login-import-'))
const userData = join(root, 'userData')
const sessionData = join(root, 'sessionData')
const home = join(root, 'home')
const support = join(home, 'Library/Application Support')
const arc = join(support, 'Arc')
const arcMod = join(support, 'ArcMod')
const chrome = join(support, 'Google/Chrome')

const switches = new Set()
const app = Object.assign(new EventEmitter(), {
  getPath(name) {
    if (name === 'userData') return userData
    if (name === 'sessionData') return sessionData
    if (name === 'home') return home
    if (name === 'temp') return join(root, 'temp')
    return join(root, name)
  },
  getVersion: () => 'fixture',
  commandLine: { hasSwitch: flag => switches.has(flag) }
})

const cookiesByProfile = new Map()
const flushedProfiles = new Set()
let keychainCalls = []
let keychainResponse = () => ({ status: 'ok', value: 'test-safe-storage-secret' })
let runningApps = new Set()
let quitRequests = []
let isolatedVaultFlag = false
let safeStorageAvailable = true

const safeStorage = {
  isEncryptionAvailable: () => safeStorageAvailable,
  encryptString: text => Buffer.from('ENC:' + text, 'utf8'),
  decryptString: buf => {
    const str = buf.toString('utf8')
    if (!str.startsWith('ENC:')) throw new Error('Bad mock ciphertext')
    return str.slice(4)
  }
}

const sessionFor = id => {
  if (!cookiesByProfile.has(id)) cookiesByProfile.set(id, [])
  return {
    cookies: {
      async set(details) {
        cookiesByProfile.get(id).push(details)
      },
      async flushStore() {
        flushedProfiles.add(id)
      }
    }
  }
}

const native = {
  authenticateOwner(_reason, done) {
    setImmediate(() => done(true))
    return true
  },
  readKeychainPassword(service, account, done) {
    keychainCalls.push({ service, account })
    setImmediate(() => done(keychainResponse(service, account)))
    return true
  },
  isAppRunning: bundleId => runningApps.has(bundleId),
  quitApp: bundleId => {
    quitRequests.push(bundleId)
    runningApps.delete(bundleId)
    return true
  }
}

const theme = { colors: ['#6E6AE8'], intensity: 0.6, grain: 0, mode: 'system' }
const modules = {
  electron: { app, dialog: {}, nativeTheme: {} },
  './secrets': secrets(safeStorage),
  '@shared/theme': { DEFAULT_THEME: theme, ARC_DEFAULT_THEME: { ...theme, arc: 'default' } },
  '@shared/commands': { COMMANDS_BY_ID: { 'tab.new': { accelerator: 'CmdOrCtrl+T' } } },
  './profiles': { profileSession: sessionFor },
  './nativeWindows': { nativeWindows: () => native },
  './menu': { rebuildMenu() {} },
  './perf': { timed: (_, fn) => fn() },
  './vaultIsolation': { get isolatedTestVault() { return isolatedVaultFlag } }
}

function load(name, mocks = {}) {
  const source = fs.readFileSync('src/main/' + name + '.ts', 'utf8')
  const js = ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS } }).outputText
  const exp = {}
  new Function('exports', 'require', 'setTimeout', 'setImmediate', '__dirname', js)(
    exp,
    id => mocks[id] ?? modules[id] ?? (id.startsWith('node:') ? require(id) : {}),
    setTimeout,
    setImmediate,
    root
  )
  return (modules['./' + name] = exp)
}

function encryptV10(plaintext, password, hostKeyForV24 = null) {
  const key = pbkdf2Sync(Buffer.from(password, 'utf8'), 'saltysalt', 1003, 16, 'sha1')
  const iv = Buffer.alloc(16, 0x20)
  const payload = hostKeyForV24
    ? Buffer.concat([createHash('sha256').update(hostKeyForV24, 'utf8').digest(), Buffer.from(plaintext, 'utf8')])
    : Buffer.from(plaintext, 'utf8')
  const cipher = createCipheriv('aes-128-cbc', key, iv)
  return Buffer.concat([Buffer.from('v10', 'ascii'), cipher.update(payload), cipher.final()])
}

function json(file, data) {
  fs.mkdirSync(dirname(file), { recursive: true })
  fs.writeFileSync(file, JSON.stringify(data))
}

function futureChromeUtc(secondsFromNow = 86400) {
  return (BigInt(Math.floor(Date.now() / 1000) + secondsFromNow) + 11_644_473_600n) * 1_000_000n
}

function writeCookiesDb(file, metaVersion, rows, wal = false) {
  fs.mkdirSync(dirname(file), { recursive: true })
  const db = new DatabaseSync(file)
  db.exec(`
    CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT);
    INSERT INTO meta VALUES ('version', '${metaVersion}');
    CREATE TABLE cookies (
      host_key TEXT, name TEXT, value TEXT, encrypted_value BLOB, path TEXT,
      expires_utc INTEGER, is_secure INTEGER, is_httponly INTEGER,
      samesite INTEGER, has_expires INTEGER, top_frame_site_key TEXT
    );
  `)
  if (wal) db.exec('PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 0')
  const insert = db.prepare('INSERT INTO cookies VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
  for (const r of rows) {
    insert.run(
      r.host_key, r.name, r.value ?? '', r.encrypted_value ?? Buffer.alloc(0), r.path ?? '/',
      r.expires_utc ?? 0n, r.is_secure ?? 1, r.is_httponly ?? 0,
      r.samesite ?? -1, r.has_expires ?? (r.expires_utc ? 1 : 0), r.top_frame_site_key ?? ''
    )
  }
  db.close()
}

function writeLoginData(file, rows) {
  fs.mkdirSync(dirname(file), { recursive: true })
  const db = new DatabaseSync(file)
  db.exec(`
    CREATE TABLE logins (
      origin_url TEXT, action_url TEXT, username_value TEXT, password_value BLOB, blacklisted_by_user INTEGER
    );
  `)
  const insert = db.prepare('INSERT INTO logins VALUES (?, ?, ?, ?, ?)')
  for (const r of rows) {
    insert.run(r.origin_url, r.action_url ?? '', r.username_value, r.password_value, r.blacklisted_by_user ?? 0)
  }
  db.close()
}

function writeStorage(profileDir, label) {
  const localDb = join(profileDir, 'Local Storage/leveldb')
  const idb = join(profileDir, `IndexedDB/https_${label}.test_0.indexeddb.leveldb`)
  const idbBlob = join(profileDir, `IndexedDB/https_${label}.test_0.indexeddb.blob/1/00`)
  const webStorageBucketIdb = join(profileDir, 'WebStorage/2/IndexedDB/indexeddb.blob/1/00')
  const webStorageBucketCache = join(profileDir, 'WebStorage/2/CacheStorage')
  const opfs = join(profileDir, 'File System/000/t/00')
  const swCache = join(profileDir, 'Service Worker/CacheStorage')
  const sess = join(profileDir, 'Session Storage')
  for (const dir of [localDb, idb, idbBlob, webStorageBucketIdb, webStorageBucketCache, opfs, swCache, sess]) {
    fs.mkdirSync(dir, { recursive: true })
  }
  fs.writeFileSync(join(localDb, 'CURRENT'), 'MANIFEST-000001\n')
  fs.writeFileSync(join(localDb, '000003.log'), `META:https://${label}-ls.test\0local-${label}`)
  fs.writeFileSync(join(localDb, 'LOCK'), 'held')
  fs.writeFileSync(join(idb, '000001.ldb'), `idb-${label}`)
  fs.writeFileSync(join(idb, 'LOCK'), 'held')
  fs.writeFileSync(join(idbBlob, '2'), `blob-${label}`)
  fs.writeFileSync(join(profileDir, 'WebStorage/QuotaManager'), `quota-${label}`)
  fs.writeFileSync(join(profileDir, 'WebStorage/QuotaManager-shm'), 'stale-shm')
  fs.writeFileSync(join(webStorageBucketIdb, '2'), `bucket-blob-${label}`)
  fs.writeFileSync(join(webStorageBucketCache, 'idx'), `bucket-cache-${label}`)
  fs.writeFileSync(join(opfs, '00000001'), `opfs-${label}`)
  fs.writeFileSync(join(swCache, 'img'), `sw-cache-${label}`)
  fs.writeFileSync(join(sess, '000002.log'), `session-${label}`)
  fs.writeFileSync(join(sess, 'LOCK'), 'held')
  fs.writeFileSync(join(profileDir, 'SharedStorage'), `shared-${label}`)
  // Symlinks inside source storage must never be copied.
  fs.symlinkSync(join(root, 'outside.txt'), join(localDb, 'linked.ldb'))
}

let liveStore
async function run() {
  fs.mkdirSync(join(root, 'temp'), { recursive: true })
  fs.mkdirSync(userData, { recursive: true })
  fs.mkdirSync(sessionData, { recursive: true })
  fs.writeFileSync(join(root, 'outside.txt'), 'secret-outside')

  load('../shared/urls')
  modules['@shared/urls'] = modules['./../shared/urls']
  modules['@shared/sidebar'] = load('../shared/sidebar')
  load('tabHistory')
  const { store } = load('store')
  liveStore = store
  load('history')
  const cryptoMod = load('chromiumCrypto')
  const storageFs = { ...fs, promises: { ...fs.promises } }
  const storageMod = load('storageImport', { 'node:fs': storageFs })
  const sealed = new Map()
  const vault = load('passwordVault', { './secrets': secrets({
    isEncryptionAvailable: () => safeStorageAvailable,
    encryptString(text) {
      const handle = String(sealed.size)
      sealed.set(handle, text)
      return Buffer.from(handle)
    },
    decryptString: handle => sealed.get(handle.toString())
  }), electron: { app, safeStorage: { getSelectedStorageBackend: () => 'gnome_libsecret' } } })
  const manager = load('passwordManager')
  const accounts = async profileId => {
    const { items, canceled, error } = await manager.savedPasswords({ profileId, current: () => true })
    assert.ifError(error)
    assert.ok(!canceled)
    return items.map(({ id, ...metadata }) => metadata)
  }
  const importers = load('importers')
  store.load()

  // 1. Test Chromium v20 (legacy) and v24 (Chromium 130+ SHA-256 host_key prefix) cookie decryption + edge cases.
  const secret = 'test-safe-storage-secret'
  const key = cryptoMod.deriveChromiumKey(secret)
  const wrongKey = cryptoMod.deriveChromiumKey('wrong-secret')

  const v20Dir = join(root, 'cookies-v20')
  writeCookiesDb(join(v20Dir, 'Cookies'), 20, [
    { host_key: '.code.example.test', name: 'user_session', encrypted_value: encryptV10('legacy-token', secret), expires_utc: futureChromeUtc(), is_secure: 1, is_httponly: 1, samesite: 1 },
    { host_key: 'app.example.test', name: '__Host-auth', encrypted_value: encryptV10('host-only-val', secret), expires_utc: 0n, has_expires: 0, is_secure: 1, is_httponly: 1, samesite: 2 }
  ])
  const v20 = cryptoMod.readChromiumCookies(v20Dir, key)
  assert.equal(v20.cookies.length, 2)
  assert.equal(v20.sessionCookies.length, 1)
  const gh = v20.cookies.find(c => c.name === 'user_session')
  assert.equal(gh.domain, '.code.example.test')
  assert.equal(gh.url, 'https://code.example.test/')
  assert.equal(gh.value, 'legacy-token')
  assert.equal(gh.sameSite, 'lax')
  assert.equal(gh.httpOnly, true)
  const hostOnly = v20.cookies.find(c => c.name === '__Host-auth')
  assert.equal(hostOnly.domain, undefined, 'Host-only cookies must omit domain')
  assert.equal(hostOnly.url, 'https://app.example.test/')
  assert.equal(hostOnly.value, 'host-only-val')
  assert.equal(hostOnly.expirationDate, undefined)
  assert.equal(hostOnly.sameSite, 'strict')

  const v24Dir = join(root, 'cookies-v24')
  writeCookiesDb(join(v24Dir, 'Network/Cookies'), 24, [
    { host_key: '.google.com', name: 'SID', encrypted_value: encryptV10('v24-sid-value', secret, '.google.com'), expires_utc: futureChromeUtc(), is_secure: 1, is_httponly: 1, samesite: 0 },
    { host_key: 'bad-hash.test', name: 'tampered', encrypted_value: encryptV10('bad', secret, 'other.test'), expires_utc: futureChromeUtc(), is_secure: 1 },
    { host_key: 'expired.test', name: 'old', encrypted_value: encryptV10('old', secret, 'expired.test'), expires_utc: futureChromeUtc(-3600), is_secure: 1 },
    { host_key: 'part.test', name: 'chips', encrypted_value: encryptV10('p', secret, 'part.test'), expires_utc: futureChromeUtc(), is_secure: 1, top_frame_site_key: 'https://top.test' },
    { host_key: 'insecure.test', name: 'plain', value: 'unencrypted', expires_utc: futureChromeUtc(), is_secure: 0, samesite: 0 }
  ], true)
  const v24 = cryptoMod.readChromiumCookies(v24Dir, key)
  assert.equal(v24.cookies.length, 2)
  assert.equal(v24.undecryptable, 1, 'Mismatched SHA-256 host_key hash must be rejected in v24')
  const sid = v24.cookies.find(c => c.name === 'SID')
  assert.equal(sid.value, 'v24-sid-value')
  assert.equal(sid.sameSite, 'no_restriction')
  const plain = v24.cookies.find(c => c.name === 'plain')
  assert.equal(plain.sameSite, 'unspecified', 'SameSite=None without Secure must downgrade to unspecified')
  assert.equal(cryptoMod.readChromiumCookies(v24Dir, wrongKey).cookies.length, 1, 'Only unencrypted cookie should survive wrong key')

  // 2. Test Login Data password decryption & filtering.
  writeLoginData(join(v24Dir, 'Login Data'), [
    { origin_url: 'https://code.example.test/login', username_value: 'octocat', password_value: encryptV10('s3cr3t-pass', secret) },
    { origin_url: 'http://insecure.test/', username_value: 'skip', password_value: encryptV10('nope', secret) },
    { origin_url: 'https://never.test/', username_value: 'blocked', password_value: encryptV10('nope', secret), blacklisted_by_user: 1 }
  ])
  assert.equal(cryptoMod.countChromiumPasswords(v24Dir), 1)
  const logins = cryptoMod.readChromiumPasswords(v24Dir, key)
  assert.deepEqual(logins.entries, [{ origin: 'https://code.example.test', username: 'octocat', password: 's3cr3t-pass' }])

  // An HTTP page's login must not move to the HTTPS site its form submits to.
  writeLoginData(join(root, 'http-login/Login Data'), [
    { origin_url: 'http://plain.test/login', action_url: 'https://secure.test/session', username_value: 'user', password_value: encryptV10('http-pw', secret) }
  ])
  assert.deepEqual(cryptoMod.readChromiumPasswords(join(root, 'http-login'), key).entries, [])

  // Chrome keeps logins saved to a signed-in account in a second file.
  const accountDir = join(root, 'account-logins')
  const login = (site, password) => ({ origin_url: 'https://' + site + '.test/', username_value: 'me', password_value: encryptV10(password, secret) })
  writeLoginData(join(accountDir, 'Login Data'), [login('local', 'local-pw')])
  writeLoginData(join(accountDir, 'Login Data For Account'), [login('account', 'account-pw')])
  const sites = () => cryptoMod.readChromiumPasswords(accountDir, key)
  assert.equal(cryptoMod.countChromiumPasswords(accountDir), 2)
  assert.deepEqual(sites().entries.map(entry => entry.password).sort(), ['account-pw', 'local-pw'])
  assert.equal(sites().failed, false)
  fs.writeFileSync(join(accountDir, 'Login Data'), 'not a database')
  assert.equal(cryptoMod.countChromiumPasswords(accountDir), 1)
  assert.deepEqual([sites().entries.length, sites().failed], [1, true], 'One damaged file must not hide the other')

  // 3. Test ArcMod preview, running-browser detection/quit, and full import across 2 profiles with 1 Keychain prompt.
  const arcUser = join(arcMod, 'User Data')
  json(join(arcUser, 'Local State'), { profile: { info_cache: { Default: { name: 'Personal' }, 'Profile 1': { name: 'Work' } } } })
  json(join(arcMod, 'StorableSidebar.json'), {
    sidebar: {
      containers: [{
        spaces: [
          'sp1', { id: 'sp1', title: 'Personal', containerIDs: ['pinned', 'p1'] },
          'sp2', { id: 'sp2', title: 'Work', profile: { custom: { _0: { directoryBasename: 'Profile 1' } } }, containerIDs: ['unpinned', 't1'] }
        ],
        items: [
          'p1', { id: 'p1', childrenIds: ['i1'] },
          'i1', { id: 'i1', data: { tab: { savedURL: 'https://linear.app/', savedTitle: 'Linear' } } },
          't1', { id: 't1', childrenIds: ['i2'] },
          'i2', { id: 'i2', data: { tab: { savedURL: 'https://slack.com/', savedTitle: 'Slack' } } }
        ]
      }]
    }
  })
  writeCookiesDb(join(arcUser, 'Default/Network/Cookies'), 24, [
    { host_key: '.linear.app', name: 'token', encrypted_value: encryptV10('lin-tok', secret, '.linear.app'), expires_utc: futureChromeUtc(), is_secure: 1 },
    { host_key: 'linear.app', name: 'sess', encrypted_value: encryptV10('lin-sess', secret, 'linear.app'), expires_utc: 0n, has_expires: 0, is_secure: 1 }
  ])
  writeCookiesDb(join(arcUser, 'Profile 1/Network/Cookies'), 24, [
    { host_key: '.slack.com', name: 'd', encrypted_value: encryptV10('xoxd-work', secret, '.slack.com'), expires_utc: futureChromeUtc(), is_secure: 1 }
  ])
  writeLoginData(join(arcUser, 'Default/Login Data'), [
    { origin_url: 'https://linear.app/login', username_value: 'me@example.test', password_value: encryptV10('linear-pw', secret) }
  ])
  writeLoginData(join(arcUser, 'Profile 1/Login Data'), [
    { origin_url: 'https://work.example.test/login', username_value: 'work', password_value: encryptV10('work-test', secret) }
  ])
  writeStorage(join(arcUser, 'Default'), 'linear')
  writeStorage(join(arcUser, 'Profile 1'), 'slack')

  runningApps.add('company.thebrowser.Browser.mod')
  // Pre-create an OpenArc profile named "Work" already linked to stock Arc (Profile 2) to verify cross-source name matching with ArcMod (Profile 1).
  store.state.profiles.push({ id: 'manual-work', name: 'Work', partition: 'persist:profile-manual-work', arcDirectory: 'Profile 2', blockedPermissions: [], allowPopups: false })
  const preview = importers.previewBrowserImport('arcmod')
  assert.equal(preview.found, true)
  assert.equal(preview.spaces, 2)
  assert.equal(preview.bookmarks, 1)
  assert.equal(preview.tabs, 1)
  assert.equal(preview.cookies, 3)
  assert.equal(preview.passwords, 2)
  assert.equal(preview.hasSiteData, true)
  assert.equal(preview.sourceRunning, true)
  assert.equal(preview.keychainLabel, 'Arc Safe Storage')
  assert.deepEqual(preview.profileMatches, [
    { sourceName: 'Personal', targetName: 'Default', isNew: false },
    { sourceName: 'Work', targetName: 'Work', isNew: false }
  ])

  const quit = await importers.quitImportSource('arcmod')
  assert.deepEqual(quit, { closed: true, wasRunning: true })
  assert.deepEqual(quitRequests, ['company.thebrowser.Browser.mod'])
  assert.equal(importers.previewBrowserImport('arcmod').sourceRunning, false)

  keychainCalls = []
  const imported = await importers.importFromBrowser('arcmod', ['bookmarks', 'cookies', 'siteData', 'passwords'], store.state.spaces[0].id)
  assert.ifError(imported.error)
  assert.equal(keychainCalls.length, 1, 'Should prompt Keychain only once for all profiles + cookies + passwords')
  assert.deepEqual(keychainCalls[0], { service: 'Arc Safe Storage', account: 'Arc' })
  assert.equal(imported.cookies, 3)
  assert.equal(imported.passwords, 2)
  assert.equal(imported.siteDataProfiles, 2)
  assert.equal(imported.restartRequired, true)
  assert.equal(cookiesByProfile.get('default').length, 2)
  const workProfile = store.state.profiles.find(p => p.arcModDirectory === 'Profile 1')
  assert.equal(workProfile?.id, 'manual-work', 'Unambiguous profile name should match existing OpenArc profile without duplicating')
  assert.equal(store.state.profiles.filter(p => p.name.startsWith('Work')).length, 1)
  assert.equal(cookiesByProfile.get(workProfile.id).length, 1)
  assert.equal(cookiesByProfile.get(workProfile.id)[0].value, 'xoxd-work')
  assert.ok(flushedProfiles.has('default') && flushedProfiles.has(workProfile.id))
  const personal = { origin: 'https://linear.app', username: 'me@example.test' }
  const work = { origin: 'https://work.example.test', username: 'work' }
  assert.deepEqual(await accounts('default'), [personal])
  assert.deepEqual(await accounts(workProfile.id), [work])

  // Password-only stock Arc migration must reuse the mapped profile and preserve a newer local login.
  const arcUserData = join(arc, 'User Data')
  json(join(arcUserData, 'Local State'), { profile: { info_cache: { Default: { name: 'Personal' }, 'Profile 2': { name: 'Work' } } } })
  writeLoginData(join(arcUserData, 'Default/Login Data'), [
    { origin_url: 'https://personal.example.test/', username_value: 'home', password_value: encryptV10('home-test', secret) }
  ])
  writeLoginData(join(arcUserData, 'Profile 2/Login Data'), [
    { origin_url: work.origin, username_value: work.username, password_value: encryptV10('older-test', secret) },
    { origin_url: 'https://code.example.test/', username_value: 'team', password_value: encryptV10('team-test', secret) }
  ])
  const passwordsOnly = source => importers.importFromBrowser(source, ['passwords'], store.state.spaces[0].id)
  const added = await passwordsOnly('arc')
  assert.ifError(added.error)
  assert.equal(added.passwords, 2)
  assert.equal(added.passwordsSkipped, 1)
  assert.deepEqual(await accounts('default'), [personal, { origin: 'https://personal.example.test', username: 'home' }])
  assert.deepEqual(await accounts(workProfile.id), [work, { origin: 'https://code.example.test', username: 'team' }])
  const item = (await vault.listPasswords(workProfile.id, work.origin))[0]
  let preserved = false
  await vault.fillSelectedPassword(workProfile.id, item.id, item.origin, value => { preserved = value === 'work-test' })
  assert.ok(preserved)
  for (const source of ['arc', 'arcmod']) {
    const repeat = await passwordsOnly(source)
    assert.ifError(repeat.error)
    assert.equal(repeat.passwords, 0)
    assert.equal(repeat.passwordsSkipped, source === 'arc' ? 3 : 2)
  }

  // A partial import must report unreadable rows as well as successful and duplicate entries.
  writeLoginData(join(arcUserData, 'Profile 3/Login Data'), [
    { origin_url: 'https://partial.example.test/', username_value: 'one', password_value: encryptV10('good-test', secret) },
    { origin_url: 'https://partial.example.test/', username_value: 'two', password_value: Buffer.from('v10bad') }
  ])
  json(join(arcUserData, 'Local State'), { profile: { info_cache: { Default: { name: 'Personal' }, 'Profile 2': { name: 'Work' }, 'Profile 3': { name: 'Other' } } } })
  const partialLogin = await passwordsOnly('arc')
  assert.equal(partialLogin.passwords, 1)
  assert.equal(partialLogin.passwordsSkipped, 4)
  assert.match(partialLogin.error, /could not be decrypted/)

  // 4. Test pre-import backup, symlink/-shm exclusion, IndexedDB + blob sibling replacement, WebStorage/OPFS/CacheStorage/SharedStorage, and session cookie restore.
  const defaultPart = join(sessionData, 'Partitions/profile-default')
  fs.mkdirSync(join(defaultPart, 'Local Storage/leveldb'), { recursive: true })
  fs.writeFileSync(join(defaultPart, 'Local Storage/leveldb/000001.log'), 'existing-local')
  json(join(defaultPart, 'Local Storage/openarc-origins.json'), ['https://keep-origin.test'])
  fs.mkdirSync(join(defaultPart, 'IndexedDB/https_existing.test_0.indexeddb.leveldb'), { recursive: true })
  fs.writeFileSync(join(defaultPart, 'IndexedDB/https_existing.test_0.indexeddb.leveldb/000001.ldb'), 'stay')
  fs.mkdirSync(join(defaultPart, 'IndexedDB/https_linear.test_0.indexeddb.leveldb'), { recursive: true })
  fs.writeFileSync(join(defaultPart, 'IndexedDB/https_linear.test_0.indexeddb.leveldb/000001.ldb'), 'old-linear')
  fs.mkdirSync(join(defaultPart, 'IndexedDB/https_linear.test_0.indexeddb.blob/1/00'), { recursive: true })
  fs.writeFileSync(join(defaultPart, 'IndexedDB/https_linear.test_0.indexeddb.blob/1/00/9'), 'stale-linear-blob')
  fs.writeFileSync(join(defaultPart, 'SharedStorage'), 'old-shared')
  fs.writeFileSync(join(defaultPart, 'SharedStorage-wal'), 'stale-shared-wal')

  const applied = storageMod.applyPendingStorageImports()
  assert.equal(applied.applied, 14)
  assert.ok(applied.backupDir && fs.existsSync(applied.backupDir))
  assert.equal(storageMod.latestImportBackup(), applied.backupDir)
  assert.equal(fs.readFileSync(join(defaultPart, 'Local Storage/leveldb/000003.log'), 'utf8'), 'META:https://linear-ls.test\0local-linear')
  assert.ok(!fs.existsSync(join(defaultPart, 'Local Storage/leveldb/LOCK')), 'LOCK files must be excluded')
  assert.ok(!fs.existsSync(join(defaultPart, 'Local Storage/leveldb/linked.ldb')), 'Symlinks must be excluded')
  assert.equal(fs.readFileSync(join(applied.backupDir, 'Partitions/profile-default/Local Storage/leveldb/000001.log'), 'utf8'), 'existing-local')
  assert.equal(fs.readFileSync(join(defaultPart, 'IndexedDB/https_existing.test_0.indexeddb.leveldb/000001.ldb'), 'utf8'), 'stay', 'Unrelated IndexedDB origins must be preserved')
  assert.equal(fs.readFileSync(join(defaultPart, 'IndexedDB/https_linear.test_0.indexeddb.leveldb/000001.ldb'), 'utf8'), 'idb-linear')
  assert.equal(fs.readFileSync(join(defaultPart, 'IndexedDB/https_linear.test_0.indexeddb.blob/1/00/2'), 'utf8'), 'blob-linear')
  assert.ok(!fs.existsSync(join(defaultPart, 'IndexedDB/https_linear.test_0.indexeddb.blob/1/00/9')), 'Stale IndexedDB blob siblings must be backed up and replaced')
  assert.equal(fs.readFileSync(join(applied.backupDir, 'Partitions/profile-default/IndexedDB/https_linear.test_0.indexeddb.leveldb/000001.ldb'), 'utf8'), 'old-linear')
  assert.equal(fs.readFileSync(join(applied.backupDir, 'Partitions/profile-default/IndexedDB/https_linear.test_0.indexeddb.blob/1/00/9'), 'utf8'), 'stale-linear-blob')
  assert.equal(fs.readFileSync(join(defaultPart, 'WebStorage/QuotaManager'), 'utf8'), 'quota-linear')
  assert.ok(!fs.existsSync(join(defaultPart, 'WebStorage/QuotaManager-shm')), 'SQLite -shm files must be excluded')
  assert.equal(fs.readFileSync(join(defaultPart, 'WebStorage/2/IndexedDB/indexeddb.blob/1/00/2'), 'utf8'), 'bucket-blob-linear')
  assert.equal(fs.readFileSync(join(defaultPart, 'WebStorage/2/CacheStorage/idx'), 'utf8'), 'bucket-cache-linear')
  assert.equal(fs.readFileSync(join(defaultPart, 'File System/000/t/00/00000001'), 'utf8'), 'opfs-linear')
  assert.equal(fs.readFileSync(join(defaultPart, 'Service Worker/CacheStorage/img'), 'utf8'), 'sw-cache-linear')
  assert.equal(fs.readFileSync(join(defaultPart, 'SharedStorage'), 'utf8'), 'shared-linear')
  assert.ok(!fs.existsSync(join(defaultPart, 'SharedStorage-wal')), 'Stale SharedStorage-wal must be backed up before replacing SharedStorage')
  assert.equal(fs.readFileSync(join(applied.backupDir, 'Partitions/profile-default/SharedStorage-wal'), 'utf8'), 'stale-shared-wal')
  const mergedOrigins = JSON.parse(fs.readFileSync(join(defaultPart, 'Local Storage/openarc-origins.json'), 'utf8'))
  assert.ok(mergedOrigins.includes('https://keep-origin.test') && mergedOrigins.includes('https://linear.test') && mergedOrigins.includes('https://linear-ls.test'))
  assert.ok(!storageMod.hasPendingStorageImport())
  assert.equal(storageMod.hasPendingSessionCookies(), true)

  cookiesByProfile.get('default').length = 0
  const restoredCount = await storageMod.restorePendingSessionCookies(sessionFor)
  assert.equal(restoredCount, 1)
  assert.equal(cookiesByProfile.get('default')[0].name, 'sess')
  assert.equal(cookiesByProfile.get('default')[0].value, 'lin-sess')
  assert.equal(storageMod.hasPendingSessionCookies(), false)
  assert.equal(await storageMod.restorePendingSessionCookies(sessionFor), 0, 'Pending session cookie file must be deleted after restore')

  // A shared store is indivisible, but other stores and profiles still succeed.
  const ioError = code => Object.assign(new Error(code), { code })
  const stageArc = () => importers.importFromBrowser('arcmod', ['siteData'], store.state.spaces[0].id)
  for (const name of ['Local Storage/leveldb/000003.log', 'SharedStorage']) {
    storageFs.promises.copyFile = async (src, dest) => {
      if (src === join(arcUser, 'Profile 1', name)) throw ioError('EIO')
      fs.copyFileSync(src, dest)
    }
    const failed = await stageArc()
    assert.equal(failed.siteDataProfiles, 2)
    assert.equal(failed.storageFailures.length, 1)
    assert.equal(failed.storageFailures[0].profile, 'Work')
    assert.equal(failed.storageFailures[0].label, name.split('/')[0] + ' (shared)')
    assert.ok(failed.restartRequired && storageMod.hasPendingStorageImport())
    assert.equal(storageMod.applyPendingStorageImports().applied, 13)
  }
  storageFs.promises.copyFile = fs.promises.copyFile
  const stageRoot = join(userData, 'pending-import')
  const manifest = join(stageRoot, 'manifest.json')
  const profiles = () => JSON.parse(fs.readFileSync(manifest, 'utf8')).profiles
  const local = join(defaultPart, 'Local Storage')
  const old = join(local, 'leveldb/000003.log')
  fs.writeFileSync(old, 'must survive')
  const source = join(arcUser, 'Default')
  const target = { sourceDir: source, profileId: 'default' }
  const stage = async () => assert.equal((await storageMod.stageStorageImports([target], 'Local Storage')).count, 1)
  const previousBackup = storageMod.latestImportBackup()
  const intact = () => {
    assert.equal(fs.readFileSync(old, 'utf8'), 'must survive')
    assert.equal(storageMod.latestImportBackup(), previousBackup)
    assert.ok(!storageMod.hasPendingSessionCookies())
  }
  await stage()
  const previous = fs.readFileSync(manifest, 'utf8')
  storageFs.renameSync = (src, dest) => {
    if (dest === manifest) throw ioError('ENOSPC')
    fs.renameSync(src, dest)
  }
  await assert.rejects(stage, /ENOSPC/)
  storageFs.renameSync = fs.renameSync
  assert.equal(fs.readFileSync(manifest, 'utf8'), previous, 'A failed restage must keep the previous manifest and files')
  assert.ok(fs.existsSync(join(stageRoot, profiles()[0].stage, 'Local Storage/leveldb/000003.log')))
  fs.rmSync(join(stageRoot, profiles()[0].stage, 'Local Storage/leveldb/CURRENT'))
  assert.match(storageMod.applyPendingStorageImports().error, /kept your previous/)
  intact()

  json(manifest, { version: 1, profiles: { default: ['Local Storage'] } })
  json(join(stageRoot, 'profiles/default/Local Storage/leveldb/CURRENT'), 'legacy partial copy')
  assert.match(storageMod.applyPendingStorageImports().error, /kept your previous/)
  intact()
  await stage()
  assert.match(storageMod.applyPendingStorageImports(new Set(['other'])).error, /kept your previous/)
  intact()

  storageFs.lstatSync = (file, options) => {
    const info = fs.lstatSync(file, options)
    if (file === join(source, 'SharedStorage')) info.size = 8 * 1024 ** 3
    return info
  }
  const limited = await stageArc()
  assert.match(limited.storageFailures[0].reason, /8 GB/)
  assert.equal(limited.storageFailures.length, 1)
  assert.equal(limited.siteDataProfiles, 2)
  fs.rmSync(stageRoot, { recursive: true })
  storageFs.lstatSync = fs.lstatSync
  assert.ok(!storageMod.hasPendingStorageImport())

  await stage()
  storageFs.renameSync = (src, dest) => {
    if (src === local) throw ioError('ENOSPC')
    fs.renameSync(src, dest)
  }
  storageFs.promises.copyFile = async () => { throw ioError('ENOSPC') }
  const full = storageMod.applyPendingStorageImports()
  assert.equal(full.applied, 0)
  assert.match(full.error, /disk space/)
  assert.ok(!full.recoveryRequired)
  storageFs.promises.copyFile = fs.promises.copyFile
  storageFs.renameSync = fs.renameSync
  intact()

  // Break a late install, then the first rollback. Reload the module to simulate a fresh launch.
  const workLocal = join(sessionData, 'Partitions/profile-manual-work/Local Storage')
  const workFile = join(workLocal, 'leveldb/000003.log')
  fs.writeFileSync(workFile, 'previous work')
  fs.writeFileSync(join(defaultPart, 'SharedStorage-wal'), 'previous journal')
  const oldBlob = join(defaultPart, 'IndexedDB/https_linear.test_0.indexeddb.blob/1/00/2')
  fs.writeFileSync(oldBlob, 'previous blob')
  assert.equal((await stageArc()).siteDataProfiles, 2)
  await storageMod.savePendingSessionCookies({ default: [{ name: 'temporary' }] })
  storageFs.renameSync = (src, dest) => {
    if (dest === workLocal) throw ioError('EIO')
    fs.renameSync(src, dest)
  }
  const interrupted = storageMod.applyPendingStorageImports()
  assert.ok(interrupted.recoveryRequired && interrupted.error)
  assert.ok(storageMod.hasPendingStorageImport())
  assert.ok(!storageMod.hasPendingSessionCookies())
  storageFs.renameSync = fs.renameSync
  const recovered = load('storageImport').applyPendingStorageImports()
  assert.equal(recovered.applied, 0)
  assert.match(recovered.error, /kept your previous/)
  assert.ok(!recovered.recoveryRequired && !storageMod.hasPendingStorageImport())
  intact()
  assert.equal(fs.readFileSync(workFile, 'utf8'), 'previous work')
  assert.equal(fs.readFileSync(oldBlob, 'utf8'), 'previous blob')
  assert.equal(fs.readFileSync(join(defaultPart, 'SharedStorage-wal'), 'utf8'), 'previous journal')
  assert.equal((await stageArc()).siteDataProfiles, 2)
  const retry = storageMod.applyPendingStorageImports()
  assert.ifError(retry.error)
  assert.equal(retry.applied, 14)
  assert.notEqual(retry.backupDir, applied.backupDir)
  assert.equal(fs.readFileSync(join(retry.backupDir, 'Partitions/profile-default/Local Storage/leveldb/000003.log'), 'utf8'), 'must survive')
  assert.match(fs.readFileSync(old, 'utf8'), /local-linear/)
  assert.ok(!storageMod.hasPendingSessionCookies())

  // One failed site must keep both its database and its external blob. A sibling in the
  // same profile and a different profile must still import, even on an install error.
  const db = 'IndexedDB/https_linear.test_0.indexeddb'
  const siteFile = db + '.leveldb/000001.ldb'
  const siteBlob = db + '.blob/1/00/2'
  const other = 'IndexedDB/https_other.test_8443.indexeddb.leveldb/000002.ldb'
  const otherSource = join(source, other)
  fs.mkdirSync(dirname(otherSource), { recursive: true })
  fs.writeFileSync(otherSource, 'other incoming')
  fs.writeFileSync(join(defaultPart, siteFile), 'keep database')
  fs.writeFileSync(oldBlob, 'keep blob')
  // A blob tree alone must not make a lock-only or incomplete site eligible for replacement.
  const checkIncomplete = async () => {
    const staged = await storageMod.stageStorageImports([target])
    assert.deepEqual(staged.failures.map(f => f.label), ['https://linear.test'])
    assert.equal(storageMod.applyPendingStorageImports().applied, 7)
    assert.equal(fs.readFileSync(join(defaultPart, siteFile), 'utf8'), 'keep database')
    assert.equal(fs.readFileSync(oldBlob, 'utf8'), 'keep blob')
    assert.equal(fs.readFileSync(join(defaultPart, other), 'utf8'), 'other incoming')
  }
  fs.rmSync(join(source, siteFile))
  await checkIncomplete()
  fs.writeFileSync(join(source, siteFile), 'idb-linear')
  const linkedBlob = join(source, siteBlob + '-linked')
  fs.symlinkSync(join(root, 'outside.txt'), linkedBlob)
  await checkIncomplete()
  fs.unlinkSync(linkedBlob)

  // Moving the database underneath the blob tree keeps the file count and byte total intact.
  assert.equal((await storageMod.stageStorageImports([target])).count, 1)
  const stagedSite = join(stageRoot, profiles().find(unit => unit.key === 'https_linear.test_0.indexeddb').stage)
  fs.renameSync(join(stagedSite, siteFile), join(stagedSite, siteBlob + '-misplaced'))
  const incomplete = storageMod.applyPendingStorageImports()
  assert.equal(incomplete.applied, 7)
  assert.match(incomplete.error, /linear\.test/)
  assert.equal(fs.readFileSync(join(defaultPart, siteFile), 'utf8'), 'keep database')
  assert.equal(fs.readFileSync(oldBlob, 'utf8'), 'keep blob')

  const shared = join(source, 'SharedStorage')
  fs.writeFileSync(shared, '')
  fs.writeFileSync(shared + '-wal', 'orphaned journal')
  const emptyShared = await storageMod.stageStorageImports([target], 'SharedStorage')
  assert.equal(emptyShared.count, 0)
  assert.equal(emptyShared.failures[0].key, 'SharedStorage')
  assert.ok(!storageMod.hasPendingStorageImport())
  fs.writeFileSync(shared, 'shared-linear')
  fs.unlinkSync(shared + '-wal')

  const failBlob = async (src, dest) => {
    if (src === join(source, siteBlob)) throw ioError('EIO')
    fs.copyFileSync(src, dest)
  }
  storageFs.promises.copyFile = failBlob
  const partial = await stageArc()
  assert.ok(partial.restartRequired)
  assert.equal(partial.storageFailures.length, 1)
  const issue = partial.storageFailures[0]
  assert.equal(issue.profile, 'Default')
  assert.equal(issue.label, 'https://linear.test')
  assert.ok(issue.token)
  assert.equal((await importers.retryStorageImport(issue.token)).staged, false)
  storageFs.promises.copyFile = fs.promises.copyFile
  assert.equal(storageMod.applyPendingStorageImports().applied, 14)
  assert.equal(fs.readFileSync(join(defaultPart, siteFile), 'utf8'), 'keep database')
  assert.equal(fs.readFileSync(oldBlob, 'utf8'), 'keep blob')
  assert.equal(fs.readFileSync(join(defaultPart, other), 'utf8'), 'other incoming')

  fs.writeFileSync(otherSource, 'updated sibling')
  assert.equal((await stageArc()).siteDataProfiles, 2)
  storageFs.renameSync = (src, dest) => {
    if (dest === join(defaultPart, db + '.blob') && src.startsWith(stageRoot)) throw ioError('EIO')
    fs.renameSync(src, dest)
  }
  const partialApply = storageMod.applyPendingStorageImports()
  storageFs.renameSync = fs.renameSync
  assert.equal(partialApply.applied, 14)
  assert.match(partialApply.error, /linear\.test/)
  assert.equal(fs.readFileSync(join(defaultPart, siteFile), 'utf8'), 'keep database')
  assert.equal(fs.readFileSync(oldBlob, 'utf8'), 'keep blob')
  assert.equal(fs.readFileSync(join(defaultPart, other), 'utf8'), 'updated sibling')

  storageFs.promises.copyFile = failBlob
  const again = await stageArc()
  const retryToken = again.storageFailures[0].token
  const beforeRetry = profiles()
  fs.writeFileSync(otherSource, 'must not re-copy')
  storageFs.promises.copyFile = async (src, dest) => {
    assert.ok(src.startsWith(join(source, db + '.')), 'Retry touched unrelated data')
    fs.copyFileSync(src, dest)
  }
  assert.equal((await importers.retryStorageImport(issue.token)).staged, false, 'Stale retry must expire')
  assert.equal((await importers.retryStorageImport(retryToken)).staged, true)
  assert.equal((await importers.retryStorageImport(retryToken)).staged, false, 'Retry tokens are single use')
  storageFs.promises.copyFile = fs.promises.copyFile
  assert.deepEqual(profiles().slice(0, beforeRetry.length), beforeRetry)
  assert.equal(storageMod.applyPendingStorageImports().applied, 15)
  assert.equal(fs.readFileSync(join(defaultPart, other), 'utf8'), 'updated sibling')
  assert.equal(fs.readFileSync(join(defaultPart, siteFile), 'utf8'), 'idb-linear')
  assert.equal(fs.readFileSync(oldBlob, 'utf8'), 'blob-linear')

  // Copying must leave the main thread free between files, and two imports must not replace each other's manifest.
  const bulk = join(root, 'bulk')
  const bulkStore = join(bulk, 'Service Worker/CacheStorage')
  fs.mkdirSync(bulkStore, { recursive: true })
  for (let i = 0; i < 1500; i++) fs.writeFileSync(join(bulkStore, 'entry' + i), Buffer.alloc(32768, i))
  let ticks = 0
  let longest = 0
  let last = performance.now()
  const beat = setInterval(() => {
    longest = Math.max(longest, performance.now() - last)
    last = performance.now()
    ticks++
  }, 1)
  const started = performance.now()
  const [large, small] = await Promise.all([
    storageMod.stageStorageImports([{ sourceDir: bulk, profileId: 'default' }]),
    storageMod.stageStorageImports([{ sourceDir: join(arcUser, 'Profile 1'), profileId: 'manual-work' }])
  ])
  const elapsed = performance.now() - started
  clearInterval(beat)
  assert.deepEqual([large.count, small.count, large.failures, small.failures], [1, 1, [], []])
  assert.ok(ticks > 20 && longest < elapsed / 2, `Copying blocked the main thread for ${Math.round(longest)} of ${Math.round(elapsed)} ms`)
  assert.deepEqual([...new Set(profiles().map(unit => unit.id))].sort(), ['default', 'manual-work'])
  assert.equal(profiles().find(unit => unit.id === 'default').files, 1500)

  // Clearing a profile's site data also takes its import that waits for a restart. Another profile keeps its own.
  await storageMod.savePendingSessionCookies({ default: [{ name: 'cleared' }], 'manual-work': [{ name: 'kept' }] })
  const waitingCookies = () => JSON.parse(safeStorage.decryptString(fs.readFileSync(join(stageRoot, 'session-cookies.bin')))).byProfile
  const [discarded] = profiles().filter(unit => unit.id === 'default')
  await storageMod.dropImportedStorage('another')
  assert.equal(new Set(profiles().map(unit => unit.id)).size, 2)
  await storageMod.dropImportedStorage('default')
  assert.deepEqual([...new Set(profiles().map(unit => unit.id))], ['manual-work'])
  assert.deepEqual(waitingCookies(), { 'manual-work': [{ name: 'kept' }] })
  assert.ok(!fs.existsSync(join(stageRoot, discarded.stage)) && profiles().every(unit => fs.existsSync(join(stageRoot, unit.stage))))
  await storageMod.dropImportedStorage('manual-work')
  assert.ok(!fs.existsSync(stageRoot), 'Nothing is left to apply at the next launch')

  // Older backups give up only the stores that the newest backup also holds.
  const backups = () => fs.readdirSync(userData).filter(name => name.startsWith('pre-import-')).sort()
  const until = async test => { for (let i = 0; i < 200 && !test(); i++) await new Promise(resolve => setTimeout(resolve, 10)) }
  for (const name of backups()) fs.rmSync(join(userData, name), { recursive: true })
  const oldBackup = join(userData, 'pre-import-20250101-000000-' + '0'.repeat(8) + '-0000-0000-0000-' + '0'.repeat(12))
  const kept = (profile, name) => join(oldBackup, 'Partitions/profile-' + profile, name)
  const write = file => { fs.mkdirSync(dirname(file), { recursive: true }); fs.writeFileSync(file, 'original') }
  write(kept('default', 'Local Storage/leveldb/000001.log'))
  write(kept('default', siteFile))
  write(kept('default', siteBlob))
  write(kept('default', 'IndexedDB/https_only-copy.test_0.indexeddb.leveldb/000001.ldb'))
  write(kept('another', 'Local Storage/leveldb/000001.log'))
  const unrelated = join(userData, 'pre-import-notes')
  write(join(unrelated, 'Partitions/profile-default/Local Storage/mine'))
  fs.rmSync(join(defaultPart, db + '.blob'), { recursive: true })
  assert.equal((await stageArc()).siteDataProfiles, 2)
  storageFs.renameSync = (src, dest) => {
    if (dest === manifest || !dest.startsWith(join(userData, 'pre-import-'))) return fs.renameSync(src, dest)
    throw ioError('EIO')
  }
  assert.match(storageMod.applyPendingStorageImports().error, /kept your previous/)
  storageFs.renameSync = fs.renameSync
  await new Promise(resolve => setTimeout(resolve, 50))
  assert.ok(fs.existsSync(kept('default', siteFile)), 'A failed import must keep older backups')
  fs.rmSync(stageRoot, { recursive: true, force: true })
  assert.equal((await stageArc()).siteDataProfiles, 2)
  const newest = storageMod.applyPendingStorageImports()
  assert.ifError(newest.error)
  await until(() => !['Local Storage', siteFile, db + '.blob'].some(name => fs.existsSync(kept('default', name))))
  assert.deepEqual(['Local Storage', siteFile, db + '.blob', 'IndexedDB/https_only-copy.test_0.indexeddb.leveldb/000001.ldb'].map(name => fs.existsSync(kept('default', name))), [false, false, false, true])
  assert.ok(fs.existsSync(kept('another', 'Local Storage/leveldb/000001.log')), 'Another profile keeps its backup')
  assert.ok(fs.existsSync(join(unrelated, 'Partitions/profile-default/Local Storage/mine')))
  assert.equal(storageMod.latestImportBackup(), newest.backupDir)
  assert.ok(fs.existsSync(join(newest.backupDir, 'Partitions/profile-default/Local Storage')))
  assert.equal((await stageArc()).siteDataProfiles, 2)
  const latest = storageMod.applyPendingStorageImports()
  await until(() => !fs.existsSync(newest.backupDir))
  assert.deepEqual(backups(), [oldBackup, latest.backupDir, unrelated].map(path => path.slice(userData.length + 1)).sort(), 'A fully replaced backup leaves no empty folder')

  // Clearing or deleting a profile also removes the website data that imports set aside for it, and nothing else.
  const setAside = (folder, profile) => join(userData, folder, 'Partitions/profile-' + profile)
  const current = latest.backupDir.slice(userData.length + 1)
  assert.ok(fs.existsSync(setAside(current, 'default')) && fs.existsSync(setAside(current, 'manual-work')))
  const earlier = oldBackup.slice(userData.length + 1)
  write(join(oldBackup, 'Partitions/profile-only/IndexedDB/https_kept.test_0.indexeddb.leveldb/000001.ldb'))
  const outside = join(root, 'outside-backup')
  write(join(outside, 'Partitions/profile-default/mine'))
  const linkedBackup = join(userData, 'pre-import-20250102-000000-' + '1'.repeat(8) + '-0000-0000-0000-' + '0'.repeat(12))
  fs.symlinkSync(outside, linkedBackup, 'dir')
  for (const id of ['', '../profile-default', 'a/b']) await assert.rejects(storageMod.dropImportBackups(id))
  const { promises: disk } = storageFs
  storageFs.promises = { ...disk, rm: async (path, options) => {
    if (path === setAside(current, 'default')) throw ioError('EPERM')
    return disk.rm(path, options)
  } }
  await assert.rejects(storageMod.dropImportBackups('default'), 'A copy that could not be deleted must be reported')
  storageFs.promises = disk
  assert.ok(!fs.existsSync(setAside(earlier, 'default')), 'One locked copy does not keep the others')
  assert.ok(fs.existsSync(setAside(current, 'default')))
  await storageMod.dropImportBackups('default')
  assert.ok(!fs.existsSync(setAside(current, 'default')))
  assert.ok(fs.existsSync(setAside(current, 'manual-work')) && fs.existsSync(setAside(earlier, 'another')) && fs.existsSync(setAside(earlier, 'only')), 'Another profile keeps its copy')
  assert.equal(storageMod.latestImportBackup(), latest.backupDir)
  await storageMod.dropImportBackups('manual-work')
  assert.ok(!fs.existsSync(latest.backupDir), 'An empty backup leaves no folder')
  assert.equal(storageMod.latestImportBackup(), null, 'Settings must not offer a removed folder')
  await storageMod.dropImportBackups('another')
  await storageMod.dropImportBackups('only')
  assert.ok(!fs.existsSync(oldBackup))
  assert.ok(fs.existsSync(join(outside, 'Partitions/profile-default/mine')) && fs.existsSync(join(unrelated, 'Partitions/profile-default/Local Storage/mine')))
  await storageMod.dropImportBackups('default')
  fs.unlinkSync(linkedBackup)

  // A repeat import would replace newer sign-ins, so the preview reports a source that this profile already has.
  assert.deepEqual(store.state.profiles.find(p => p.id === 'manual-work').importedSignIns, ['arcmod:Profile 1'])
  assert.equal(importers.previewBrowserImport('arcmod').signInsImported, true)
  assert.equal(importers.previewBrowserImport('arc').signInsImported, false, 'Passwords alone never replace a sign-in')

  // 5. Test Keychain denial falls back gracefully while still importing non-Keychain data.
  keychainCalls = []
  keychainResponse = () => ({ status: 'denied' })
  const denied = await importers.importFromBrowser('arcmod', ['cookies', 'passwords', 'siteData'], store.state.spaces[0].id)
  assert.equal(denied.keychainDenied, true)
  assert.match(denied.error, /Keychain access/)
  assert.equal(denied.siteDataProfiles, 2, 'Website data should still stage even if Keychain was declined')

  // 6. Test Chrome single-profile import + isolated-test Keychain & running-app guards.
  const chromeDefault = join(chrome, 'Default')
  json(join(chrome, 'Local State'), { profile: { info_cache: { Default: { name: 'Personal' } } } })
  writeCookiesDb(join(chromeDefault, 'Network/Cookies'), 24, [
    { host_key: 'notion.so', name: 'token_v2', encrypted_value: encryptV10('notion-tok', 'peanuts', 'notion.so'), expires_utc: futureChromeUtc(), is_secure: 1 }
  ])
  json(join(chromeDefault, 'Bookmarks'), { roots: { bar: { type: 'folder', children: [{ type: 'url', name: 'Notion', url: 'https://notion.so/' }] } } })

  switches.add('oa-isolated-test')
  switches.add('user-data-dir')
  runningApps.add('com.google.Chrome')
  keychainCalls = []
  const isolatedImporters = load('importers')
  // Under isolated test mode, home is userData/home.
  const isoChrome = join(userData, 'home/Library/Application Support/Google/Chrome/Default')
  json(join(userData, 'home/Library/Application Support/Google/Chrome/Local State'), { profile: { info_cache: { Default: { name: 'Personal' } } } })
  json(join(isoChrome, 'Bookmarks'), { roots: { bar: { type: 'folder', children: [{ type: 'url', name: 'Notion', url: 'https://notion.so/' }] } } })
  writeCookiesDb(join(isoChrome, 'Network/Cookies'), 24, [
    { host_key: 'notion.so', name: 'token_v2', encrypted_value: encryptV10('notion-tok', 'peanuts', 'notion.so'), expires_utc: futureChromeUtc(), is_secure: 1 }
  ])
  const isoPreview = isolatedImporters.previewBrowserImport('chrome', 'Default', 'default')
  assert.equal(isoPreview.signInsImported, false)
  assert.equal(isoPreview.sourceRunning, false, 'Isolated tests must never inspect real running apps')
  assert.equal(isoPreview.cookies, 1)
  cookiesByProfile.get('default').length = 0
  const isoRes = await isolatedImporters.importFromBrowser('chrome', ['cookies'], store.state.spaces[0].id, 'Default')
  assert.ifError(isoRes.error)
  assert.equal(isoRes.cookies, 1)
  assert.equal(cookiesByProfile.get('default')[0].value, 'notion-tok')
  assert.equal(keychainCalls.length, 0, 'Isolated tests must never touch macOS Keychain')
  const chromeSignIns = profileId => isolatedImporters.previewBrowserImport('chrome', 'Default', profileId).signInsImported
  assert.deepEqual([chromeSignIns('default'), chromeSignIns('manual-work')], [true, false], 'Another OpenArc profile can still receive these sign-ins')

  console.log('Passed Chromium v20/v24 cookie & password decryption, ArcMod preview/quit, staged storage backup, copy failure, rollback, retry, session cookie restore and isolation checks')
}

run().finally(() => {
  if (liveStore) {
    liveStore.flush()
    liveStore.file = ''
  }
  app.emit('will-quit')
  fs.rmSync(root, { recursive: true, force: true })
})
