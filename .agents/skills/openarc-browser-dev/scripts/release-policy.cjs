// All files are synthetic. No builder invocation, real credentials, network or Keychain access.
const assert = require('node:assert/strict')
const { createHash } = require('node:crypto')
const { writeFileSync } = require('node:fs')
const { appendFile, copyFile, mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } = require('node:fs/promises')
const { createRequire } = require('node:module')
const { tmpdir } = require('node:os')
const { dirname, join } = require('node:path')
const { gzipSync } = require('node:zlib')
const { dmgMode, stageUpdateDownloads, releaseOptions, verifyApp, buildCandidate, release } = require('../../../../build/release.cjs')
const { betaOptions, verifyAdHoc, signBetaImage } = require('../../../../build/beta.cjs')
const { configureSigning } = require('../../../../build/standalone.cjs')
const { checkApp, checkData, checkSource } = require('../../../../build/privacy.cjs')
const { buildInputs, sourceArchive } = require('../../../../build/source.cjs')
const { preparePackage } = require('../../../../build/vmp-sign.cjs')
const { checkVmpClient, runVmp, vmpRequired } = require('../../../../build/vmp-verify.cjs')
const { scripts, version } = require('../../../../package.json')
const builderRequire = createRequire(createRequire(require.resolve('electron-builder')).resolve('app-builder-lib'))
const { blake2b } = builderRequire('@noble/hashes/blake2.js')
const { entriesSync } = builderRequire('tar')
const asar = builderRequire('@electron/asar')
const { load } = builderRequire('js-yaml')
const { serializeToYaml } = builderRequire('builder-util')
const { getAppUpdatePublishConfiguration } = builderRequire('app-builder-lib/out/publish/PublishManager')
const { FuseVersion, FuseV1Options: fuse } = builderRequire('@electron/fuses')
const packaging = load(require('node:fs').readFileSync('electron-builder.yml', 'utf8'))
assert.equal(scripts['dmg:beta'], 'node build/check-engine.cjs && pnpm typecheck && node build/release.cjs --beta')
const betaEnv = {
  APPLE_TEAM_ID: 'fixture', CSC_LINK: 'fixture', CSC_NAME: 'fixture', OPENARC_RELEASE_REPOSITORY: 'example/browser',
  OPENARC_PUSH_URL: 'fixture', OPENARC_PUSH_PROVIDER: 'google', EVS_ACCOUNT: 'fixture', GITHUB_TOKEN: 'fixture', GH_TOKEN: 'fixture', GITHUB_RELEASE_TOKEN: 'fixture',
  USE_HARD_LINKS: 'true', VITEST: '1', PATH: '/bin'
}
const beta = betaOptions(betaEnv)
assert.throws(() => betaOptions({ OPENARC_RELEASE_REPOSITORY: 'invalid' }), /owner\/repository/)
assert.deepEqual(betaEnv, { OPENARC_RELEASE_REPOSITORY: 'example/browser', PATH: '/bin', USE_HARD_LINKS: 'false', CSC_IDENTITY_AUTO_DISCOVERY: 'false' })
assert.deepEqual(beta.mac, { identity: null, notarize: false })
assert.equal(beta.forceCodeSigning, false)
assert.equal(beta.publish, null)
assert.equal(beta.dmg.sign, false)
assert.equal(beta.dmg.title, undefined)
assert.equal(beta.dmg.writeUpdateInfo, false)
assert.equal(beta.afterPack, require('../../../../build/vmp-sign.cjs').standalone)
assert.throws(() => betaOptions({ VMP_REQUIRED: '1' }), /pnpm dmg/)
const googleDmg = { OPENARC_DMG_PUSH: '1', OPENARC_PUSH_PROVIDER: 'google' }
const googleBetaEnv = { ...googleDmg, EVS_ACCOUNT: 'fixture', APPLE_TEAM_ID: 'fixture', GH_TOKEN: 'fixture' }
assert.deepEqual(betaOptions(googleBetaEnv), beta)
assert.deepEqual(googleBetaEnv, { USE_HARD_LINKS: 'false', CSC_IDENTITY_AUTO_DISCOVERY: 'false' })
const noPushBetaEnv = { OPENARC_DMG_PUSH: '0', EVS_ACCOUNT: 'fixture' }
assert.deepEqual(betaOptions(noPushBetaEnv), beta)
assert.deepEqual(noPushBetaEnv, { OPENARC_DMG_PUSH: '0', OPENARC_PUSH_PROVIDER: 'none', USE_HARD_LINKS: 'false', CSC_IDENTITY_AUTO_DISCOVERY: 'false' })
const noneBetaEnv = { OPENARC_PUSH_PROVIDER: 'none', APPLE_TEAM_ID: 'fixture' }
assert.deepEqual(betaOptions(noneBetaEnv), beta)
assert.deepEqual(noneBetaEnv, { OPENARC_DMG_PUSH: '0', OPENARC_PUSH_PROVIDER: 'none', USE_HARD_LINKS: 'false', CSC_IDENTITY_AUTO_DISCOVERY: 'false' })
assert.throws(() => betaOptions({ OPENARC_DMG_PUSH: '1', OPENARC_PUSH_PROVIDER: 'none' }), /pnpm dmg/)
assert.throws(() => betaOptions({ ...googleDmg, OPENARC_PUSH_URL: 'fixture' }), /pnpm dmg/)
assert.throws(() => betaOptions({ ...googleDmg, OPENARC_DMG_PUSH: 'yes' }), /OPENARC_DMG_PUSH/)
assert.throws(() => releaseOptions({}, version, 'beta'), /Unknown release mode/)
assert.throws(() => releaseOptions(betaEnv, version, 'publish'), /Apple signing team/)
const adhoc = 'Signature=adhoc\nTeamIdentifier=not set\nIdentifier=com.openarc.browser\nCodeDirectory v=20500 flags=0x10002(adhoc,runtime)'
const fakeSign = stderr => () => ({ status: 0, stderr })
verifyAdHoc('OpenArc.app', () => {}, fakeSign(adhoc))
for (const invalid of [adhoc.replace('adhoc', 'other'), adhoc.replace('not set', 'AAAAAAAAAA'), adhoc + '\nAuthority=fixture', adhoc.replace('runtime', ''), adhoc.replace('openarc', 'other')]) {
  assert.throws(() => verifyAdHoc('OpenArc.app', () => {}, fakeSign(invalid)), /Expected/)
}
const imageCommands = []
signBetaImage('test.dmg', (...args) => imageCommands.push(args), fakeSign('Signature=adhoc'))
assert.deepEqual(imageCommands, [
  ['codesign', ['--force', '--sign', '-', '--timestamp=none', 'test.dmg']],
  ['codesign', ['--verify', '--strict', 'test.dmg']]
])
assert.equal(scripts['check:dmg'], 'node build/release.cjs --check-dmg')
assert.equal(scripts.dmg, 'pnpm check:dmg && pnpm typecheck && node build/release.cjs --dmg')
assert.equal(scripts['check:candidate'], 'node build/release.cjs --check-candidate')
assert.equal(scripts['release:candidate'], 'pnpm check:candidate && pnpm typecheck && node build/release.cjs --candidate')
assert.equal(scripts.release, 'pnpm check:release && pnpm typecheck && node build/release.cjs --publish')
assert.equal(packaging.afterPack, 'build/vmp-sign.cjs')
assert.equal(packaging.afterSign, 'build/vmp-verify.cjs')
assert.equal(packaging.electronFuses, undefined, 'Builder would change the framework after signing')
assert.equal(packaging.publish, null)
assert.deepEqual(packaging.mac.target, ['dmg', 'zip'].map(target => ({ target, arch: ['arm64', 'x64'] })))
assert.deepEqual(packaging.extraResources.find(item => item.to === 'icon.png'), { from: 'build/icon.png', to: 'icon.png' })
assert.deepEqual(packaging.extraResources.find(item => item.to.startsWith('native')), { from: 'resources/native/openarc-windows.node', to: 'native/openarc-windows.node' })
const env = { OPENARC_RELEASE_REPOSITORY: 'example/browser', GH_TOKEN: 'fixture-token', APPLE_KEYCHAIN_PROFILE: 'fixture', OPENARC_SIGNING_TEAM_ID: 'AAAAAAAAAA',
  OPENARC_PUSH_URL: 'wss://push.relay-staging.org/ws', OPENARC_PUSH_ORIGIN: 'https://send.relay-staging.org' }
const { pushConfig } = require('../../../../build/push-config.cjs')
const googlePush = { google: true, relay: 'tls://mtalk.google.com:5228', origin: 'https://fcm.googleapis.com' }
assert.deepEqual(pushConfig({}), googlePush)
assert.equal(pushConfig({ OPENARC_PUSH_PROVIDER: 'none' }), null)
assert.deepEqual(pushConfig(googleDmg), googlePush)
assert.throws(() => pushConfig({ ...googleDmg, OPENARC_PUSH_URL: env.OPENARC_PUSH_URL }), /OPENARC_PUSH_PROVIDER/)
assert.throws(() => pushConfig({ ...googleDmg, OPENARC_PUSH_ORIGIN: env.OPENARC_PUSH_ORIGIN }), /OPENARC_PUSH_PROVIDER/)
assert.throws(() => pushConfig({ OPENARC_PUSH_PROVIDER: 'none', OPENARC_PUSH_URL: env.OPENARC_PUSH_URL }), /OPENARC_PUSH_PROVIDER/)
assert.throws(() => pushConfig({ OPENARC_PUSH_PROVIDER: 'unknown' }), /OPENARC_PUSH_PROVIDER/)
assert.deepEqual(pushConfig(env), { relay: env.OPENARC_PUSH_URL, origin: env.OPENARC_PUSH_ORIGIN })
for (const host of ['push.example.test', 'site.invalid', 'reserved.example.org', 'push.internal', 'co.uk', 'localhost', 'push.relay-staging.org:0']) {
  assert.throws(() => pushConfig({ ...env, OPENARC_PUSH_URL: 'wss://' + host + '/ws' }), /OPENARC_PUSH_URL/)
  assert.throws(() => pushConfig({ ...env, OPENARC_PUSH_ORIGIN: 'https://' + host }), /OPENARC_PUSH_ORIGIN/)
}
for (const host of ['fcm.googleapis.com', 'jmt17.google.com', 'fcmregistrations.googleapis.com', 'mtalk.google.com']) {
  assert.throws(() => pushConfig({ ...env, OPENARC_PUSH_URL: 'wss://' + host + '/ws' }), /Google FCM/)
  assert.throws(() => pushConfig({ ...env, OPENARC_PUSH_ORIGIN: 'https://' + host }), /Google FCM/)
}
const noPush = { ...env, OPENARC_PUSH_URL: '', OPENARC_PUSH_ORIGIN: '' }
assert.deepEqual(releaseOptions(noPush), releaseOptions(env))
assert.deepEqual(releaseOptions(noPush, version, 'candidate'), releaseOptions(env, version, 'candidate'))
assert.throws(() => releaseOptions({ ...noPush, APPLE_KEYCHAIN_PROFILE: '' }), /notarization/)
assert.throws(() => releaseOptions({ ...noPush, GH_TOKEN: '' }), /GH_TOKEN/)
for (const relay of ['', 'ws://push.relay-staging.org', 'wss://127.0.0.1', 'wss://[::1]', 'wss://host.localhost',
  'wss://user@' + 'push.relay-staging.org/', 'wss://push.relay-staging.org/secret', 'wss://push.relay-staging.org/ws?secret', 'wss://push.relay-staging.org/ws#']) {
  assert.throws(() => releaseOptions({ ...env, OPENARC_PUSH_URL: relay }), /OPENARC_PUSH_URL/)
}
for (const origin of ['', 'http://send.relay-staging.org', 'https://send.relay-staging.org/private', 'https://send.relay-staging.org/?auth', 'https://site.local']) {
  assert.throws(() => releaseOptions({ ...env, OPENARC_PUSH_ORIGIN: origin }), /OPENARC_PUSH_ORIGIN/)
}
const config = releaseOptions(env)
assert.equal(config.forceCodeSigning, true)
assert.deepEqual(config.mac, { identity: '(AAAAAAAAAA)' })
assert.deepEqual(config.dmg, { sign: true })
assert.equal(config.afterSign, verifyApp)
assert.deepEqual(config.publish, { provider: 'github', owner: 'example', repo: 'browser' })
const candidate = { ...env, GH_TOKEN: undefined }
const identity = id => '  1) ' + '0'.repeat(40) + ' "Developer ID Application: Fixture (' + id + ')"\n'
const installed = (...teams) => (command, args) => {
  if (command === 'xcrun') return assert.ok(args[0] === '--find' && ['stapler', 'notarytool'].includes(args[1]))
  assert.equal(command, 'security')
  assert.deepEqual(args, ['find-identity', '-v', '-p', 'codesigning'])
  return '  2) ABCD "Apple Development: Fixture (CCCCCCCCCC)"\n' + teams.map(identity).join('')
}
const direct = {}
configureSigning(direct, installed('AAAAAAAAAA', 'AAAAAAAAAA'))
assert.deepEqual(direct, { APPLE_TEAM_ID: 'AAAAAAAAAA', APPLE_KEYCHAIN_PROFILE: 'OpenArc' })
assert.equal(releaseOptions(direct, version, 'dmg').publish, null)
assert.throws(() => releaseOptions({ ...direct, OPENARC_RELEASE_REPOSITORY: 'invalid' }, version, 'dmg'), /download and support links/)
const withPush = { ...direct, OPENARC_DMG_PUSH: '1' }
assert.equal(dmgMode({ ...direct }), 'dmg')
assert.equal(dmgMode({ ...candidate, OPENARC_DMG_UPDATES: '0' }), 'dmg')
assert.throws(() => dmgMode({ ...direct, OPENARC_DMG_UPDATES: '1' }), /OPENARC_RELEASE_REPOSITORY/)
assert.throws(() => dmgMode({ ...candidate, OPENARC_DMG_UPDATES: 'yes' }), /OPENARC_DMG_UPDATES/)
assert.throws(() => dmgMode({ ...candidate, OPENARC_RELEASE_REPOSITORY: 'invalid' }), /OPENARC_RELEASE_REPOSITORY/)
assert.throws(() => dmgMode({ ...candidate, OPENARC_RELEASE_REPOSITORY: 'example/arm64' }), /Intel updates/)
for (const flag of [undefined, '1', '0']) {
  const updateDmg = { ...candidate, OPENARC_DMG_PUSH: flag, VMP_REQUIRED: '0' }
  const mode = dmgMode(updateDmg)
  assert.equal(mode, 'candidate')
  assert.deepEqual(releaseOptions(updateDmg, version, mode), config)
  assert.deepEqual(pushConfig(updateDmg), flag === '1' ? pushConfig(env) : flag === '0' ? null : googlePush)
}
assert.throws(() => releaseOptions(candidate, '2.0.0-beta.1', 'candidate'), /stable/)
assert.throws(() => releaseOptions(env, '1.2.3+nightly'), /stable/)
assert.equal(releaseOptions({ ...direct, ...googleDmg }, version, 'dmg').publish, null)
assert.equal(releaseOptions(withPush, version, 'dmg').publish, null)
assert.throws(() => releaseOptions({ ...withPush, OPENARC_PUSH_PROVIDER: 'none' }, version, 'dmg'), /For Web Push/)
assert.throws(() => releaseOptions({ ...withPush, OPENARC_PUSH_URL: env.OPENARC_PUSH_URL }, version, 'dmg'), /OPENARC_PUSH_ORIGIN/)
assert.throws(() => releaseOptions({ ...withPush, OPENARC_DMG_PUSH: 'yes' }, version, 'dmg'), /OPENARC_DMG_PUSH/)
assert.throws(() => releaseOptions({ ...withPush, OPENARC_PUSH_URL: env.OPENARC_PUSH_URL, OPENARC_PUSH_ORIGIN: 'https://jmt17.google.com' }, version, 'dmg'), /Google FCM/)
assert.equal(releaseOptions({ ...withPush, OPENARC_PUSH_URL: env.OPENARC_PUSH_URL, OPENARC_PUSH_ORIGIN: env.OPENARC_PUSH_ORIGIN }, version, 'dmg').publish, null)
assert.equal(releaseOptions({ ...direct, OPENARC_DMG_PUSH: '0' }, version, 'dmg').publish, null)
assert.equal(releaseOptions({ ...direct, OPENARC_PUSH_PROVIDER: 'none' }, version, 'dmg').publish, null)
const protectedDmg = releaseOptions({ ...direct, VMP_REQUIRED: '1' }, version, 'dmg')
assert.equal(protectedDmg.publish, null)
assert.equal(protectedDmg.afterPack, require('../../../../build/vmp-sign.cjs').default)
assert.equal(protectedDmg.afterSign, verifyApp)
assert.throws(() => releaseOptions({ ...direct, VMP_REQUIRED: 'true' }, version, 'dmg'), /VMP_REQUIRED/)
assert.equal(releaseOptions({ ...candidate, VMP_REQUIRED: '0' }, version, 'candidate').afterSign, verifyApp)
assert.throws(() => releaseOptions({ APPLE_TEAM_ID: 'AAAAAAAAAA' }, version, 'dmg'), /notarization/)
assert.throws(() => configureSigning({}, installed()), /Developer ID Application/)
assert.throws(() => configureSigning({}, installed('AAAAAAAAAA', 'BBBBBBBBBB')), /Multiple signing teams/)
assert.throws(() => configureSigning({ APPLE_TEAM_ID: 'BBBBBBBBBB' }, installed('AAAAAAAAAA')), /Developer ID Application/)
configureSigning({ APPLE_TEAM_ID: 'BBBBBBBBBB' }, installed('AAAAAAAAAA', 'BBBBBBBBBB'))
assert.deepEqual(releaseOptions(candidate, version, 'candidate'), config)
assert.throws(() => releaseOptions(candidate), /GH_TOKEN/)
assert.throws(() => releaseOptions(candidate, version, 'typo'), /Unknown release mode/)
for (const key of ['OPENARC_RELEASE_REPOSITORY', 'OPENARC_PUSH_URL', 'OPENARC_PUSH_ORIGIN', 'APPLE_KEYCHAIN_PROFILE', 'OPENARC_SIGNING_TEAM_ID']) {
  assert.throws(() => releaseOptions({ ...candidate, [key]: '' }, version, 'candidate'), new RegExp(key))
}
for (const target of [undefined, '', 'open-arc/open-arc', 'owner/', 'https://github.com/example/browser', 'one/two/three', 'example/browser.git', 'owner-/repo', 'example/..', 'example/r?token', 'x/y\n']) {
  assert.throws(() => releaseOptions({ ...env, OPENARC_RELEASE_REPOSITORY: target }), /OPENARC_RELEASE_REPOSITORY/)
}
for (const target of ['example/openarc-arm64', 'arm64team/browser']) {
  assert.throws(() => releaseOptions({ ...env, OPENARC_RELEASE_REPOSITORY: target }), /Intel updates/)
}
assert.throws(() => releaseOptions(env, '1.0.0-arm64'), /Intel updates/)
releaseOptions({ ...env, OPENARC_RELEASE_REPOSITORY: 'example/browser-ARM64' })
for (const token of ['', '   ', 'fixture\nsecret']) {
  assert.throws(() => releaseOptions({ ...env, GH_TOKEN: token }), /GH_TOKEN/)
}
releaseOptions({ ...env, GH_TOKEN: ' ', GITHUB_TOKEN: 'other-fixture' })
const api = { APPLE_API_KEY: 'key', APPLE_API_KEY_ID: 'id', APPLE_API_ISSUER: 'issuer' }
const apple = { APPLE_ID: 'user', APPLE_APP_SPECIFIC_PASSWORD: 'password', APPLE_TEAM_ID: 'AAAAAAAAAA' }
releaseOptions({ ...env, ...api, APPLE_KEYCHAIN_PROFILE: '' })
releaseOptions({ ...env, ...apple, APPLE_KEYCHAIN_PROFILE: '', APPLE_API_KEY: 'unused' })
assert.deepEqual(releaseOptions({ ...env, ...apple, OPENARC_SIGNING_TEAM_ID: undefined }), config)
assert.throws(() => releaseOptions({ ...env, ...apple, APPLE_TEAM_ID: 'BBBBBBBBBB' }), /must match/)
for (const value of [undefined, '', ' ', 'abc1234567', 'AAAAA', 'ABCDEFGHIJ1', 'ABCDEFGHI!']) {
  assert.throws(() => releaseOptions({ ...env, OPENARC_SIGNING_TEAM_ID: value }), /OPENARC_SIGNING_TEAM_ID/)
}
for (const partial of [{ APPLE_KEYCHAIN_PROFILE: ' ' }, { APPLE_ID: 'user', ...api }, { APPLE_APP_SPECIFIC_PASSWORD: 'password' },
  { ...apple, APPLE_TEAM_ID: ' ' }, { APPLE_API_KEY_ID: 'id' }, { ...api, APPLE_API_ISSUER: ' ' }]) {
  assert.throws(() => releaseOptions({ ...env, ...partial }), /notarization/)
}
assert.throws(() => releaseOptions({ ...env, CSC_IDENTITY_AUTO_DISCOVERY: 'false' }), /signing/)
const manual = { ...env, CSC_IDENTITY_AUTO_DISCOVERY: 'false', CSC_LINK: 'fixture.p12' }
assert.throws(() => releaseOptions(manual), /CSC_NAME/)
assert.throws(() => releaseOptions({ ...manual, CSC_NAME: '   ' }), /CSC_NAME/)
for (const value of ['-', 'Developer ID Application: Fixture', 'Developer ID Installer: Fixture']) {
  assert.throws(() => releaseOptions({ ...env, CSC_NAME: value }), /CSC_NAME/)
}
for (const CSC_LINK of [undefined, 'fixture.p12']) {
  assert.equal(releaseOptions({ ...manual, CSC_NAME: ' Fixture ', CSC_LINK }).mac.identity, 'Fixture')
}
assert.throws(() => releaseOptions({ ...env, USE_HARD_LINKS: 'true' }), /USE_HARD_LINKS/)
assert.throws(() => releaseOptions({ ...env, VITEST: '1' }), /VITEST/)

const names = [`OpenArc-${version}-mac.zip`, `OpenArc-${version}-arm64-mac.zip`, `OpenArc-${version}.dmg`, `OpenArc-${version}-arm64.dmg`]
const sourceName = `OpenArc-${version}-source.tar.gz`
const expected = [sourceName, 'latest-mac.yml', ...names, ...names.map((name) => name + '.blockmap')].sort()
const draftCheck = expected.length + 3
const stages = new Set()
const helpers = ['OpenArc Helper.app', 'OpenArc Helper (GPU).app', 'OpenArc Helper (Renderer).app', 'OpenArc Helper (Plugin).app']

async function privacyChecks(directory) {
  const source = join(directory, 'source')
  const file = join(source, 'fixture.txt')
  const manifest = { author: { name: 'OpenArc contributors' } }
  const manifestPath = join(source, 'package.json')
  await mkdir(source)
  await writeFile(manifestPath, JSON.stringify(manifest))
  checkSource(source)
  await asar.createPackage(source, join(directory, 'ok.asar'))
  await writeFile(manifestPath, JSON.stringify({ ...manifest, homepage: 'https://example.invalid' }))
  assert.throws(() => checkSource(source), /anonymous/)
  await asar.createPackage(source, join(directory, 'personal.asar'))
  await writeFile(manifestPath, JSON.stringify(manifest))
  const sample = ['-----BEGIN', 'OPENSSH', 'PRIVATE KEY-----'].join(' ')
  const value = 'x'.repeat(43)
  for (const key of ['CSC_LINK', 'CSC_KEY_PASSWORD', 'ELECTRON_BUILDER_UPDATE_SIGN_KEY', 'APPLE_APP_SPECIFIC_PASSWORD', 'EVS_PASSWD']) {
    const scan = expression => checkData(Buffer.from('const ' + key + ' = ' + expression), 'build/fixture.cjs')
    for (const quote of ['\'', '"', '\x60']) {
      assert.throws(() => scan(quote + value + quote), error => /release credential/.test(error.message) && !error.message.includes(value))
    }
    scan('process.env.' + key)
    scan('env.' + key)
  }
  const unicode = Buffer.from(sample, 'utf16le')
  const temp = ['', 'var', 'folders', 'aa', 'b'.repeat(30), 'T', 'fixture'].join('/')
  for (const [text, reason] of [
    [sample, /private key/],
    ['x'.repeat(1024 * 1024 - 8) + sample, /private key/],
    [unicode, /private key/],
    [Buffer.concat([Buffer.alloc(1024 * 1024 - 7), Buffer.from(unicode).swap16()]), /private key/],
    [JSON.stringify({ kty: 'EC', d: value }), /private signing key/],
    [JSON.stringify({ d: value, kty: 'OKP' }), /private signing key/],
    [`const pair = { kty: 'RSA', d: '${value}' }`, /private signing key/],
    [`{ 'd': '${value}', 'kty': 'EC' }`, /private signing key/],
    [['github_pat', 'x'.repeat(40)].join('_'), /access token/],
    [['npm', value].join('_'), /access token/],
    [Buffer.from('npm_' + value, 'utf16le'), /access token/],
    [`const vapidPrivateKey = '${value}'`, /release credential/],
    ['VAPID_PRIVATE_KEY=' + value, /release credential/],
    [JSON.stringify({ 'vapid-private-key': value }), /release credential/],
    ['CSC_KEY_PASSWORD=' + 'x'.repeat(24), /release credential/],
    [['sample', 'unreserved.tld'].join('@'), /example email/],
    [['https://meet.google.com', ['bbb', 'cccc', 'ddd'].join('-')].join('/'), /meeting link/],
    [temp, /local macOS temporary path/],
    ['/private' + temp, /local macOS temporary path/],
    [['', 'Users', 'example', 'workspace'].join('/'), /local home path/]
  ]) {
    await writeFile(file, text)
    assert.throws(() => checkSource(source), error => reason.test(error.message) && !error.message.includes(text) && !error.message.includes(directory))
  }
  await writeFile(file, `const address = 'sample@accounts.example.test'
    const publicKey = { kty: 'EC', x: '${value}', y: '${value}' }
    const vapidPrivateKey = process.env.VAPID_PRIVATE_KEY
    const VAPID_PRIVATE_KEY = process.env.VAPID_PRIVATE_KEY
    const vapidPublicKey = '${value}'`)
  checkSource(source)
  await rm(file)
  for (const name of ['hidden.P12', '.env.local', 'fixture.p8', 'key.pem', 'fixture.keychain-db', 'Login Data', 'history.sqlite', 'Bookmarks', 'Local Storage', '.DS_Store']) {
    await writeFile(join(source, name), '')
    assert.throws(() => checkSource(source), /sensitive file/)
    if (name === 'hidden.P12') await asar.createPackage(source, join(directory, 'key.asar'))
    await rm(join(source, name))
  }
  const resources = join(directory, 'OpenArc.app/Contents/Resources')
  const archive = join(resources, 'app.asar')
  const app = join(directory, 'OpenArc.app')
  await mkdir(resources, { recursive: true })
  const packager = { appInfo: { productFilename: 'OpenArc' }, addElectronFuses: () => assert.fail('Package reached signing') }
  for (const [fixture, reason] of [['key.asar', /sensitive file/], ['personal.asar', /anonymous/]]) {
    await copyFile(join(directory, fixture), archive)
    await assert.rejects(preparePackage({ packager, appOutDir: directory, electronPlatformName: 'darwin' }, assert.fail), reason)
  }
  await copyFile(join(directory, 'ok.asar'), archive)
  checkApp(app)
  const link = join(resources, 'outside')
  await symlink(manifestPath, link)
  assert.throws(() => checkApp(app), /outside distribution root/)
  await rm(link)
}

async function fixtureProject(root) {
  for (const name of [...buildInputs, 'LICENSE', 'README.md', 'pnpm-lock.yaml', 'electron-builder.yml', 'electron.vite.config.ts',
    'build/privacy.cjs', 'build/source.cjs', 'build/icon-privacy.cjs', 'src/main/index.ts', 'src/preload/tab.ts', 'src/renderer/index.html', 'scripts/build-native.sh', 'native/windows.m', 'resources/native/openarc-windows.node']) {
    const path = join(root, name)
    await mkdir(dirname(path), { recursive: true })
    await writeFile(path, 'fixture')
  }
  await writeFile(join(root, 'pnpm-workspace.yaml'), 'patchedDependencies: {}\n')
  for (const asset of ['build/icon.png', 'build/icon-classic.png', 'build/icon.icns']) await copyFile(asset, join(root, asset))
  await writeFile(join(root, 'package.json'), JSON.stringify({ version, author: { name: 'OpenArc contributors' }, license: 'GPL-3.0-only' }))
  sourceArchive(root)
}

async function frameworkFixture(directory) {
  const framework = join(directory, 'OpenArc.app/Contents/Frameworks/Electron Framework.framework/Versions/A')
  await mkdir(join(framework, 'Resources'), { recursive: true })
  await writeFile(join(framework, 'Electron Framework'), 'fixture')
  return join(framework, 'Resources/Electron Framework.sig')
}

async function vmpChecks(context, order) {
  const directory = context.appOutDir
  const signature = await frameworkFixture(directory)
  const input = { ...env, VMP_REQUIRED: '1', EVS_PYTHON: 'fixture-python', EVS_ACCOUNT_NAME: 'fixture', EVS_PASSWD: 'fixture', EVS_ANY_SKI: '1', EVS_PERSISTENT: '1', EVS_FORCE: '1', EVS_MIN_DAYS: '30' }
  assert.equal(vmpRequired({}), false)
  assert.equal(vmpRequired({ VMP_REQUIRED: '0' }), false)
  assert.equal(vmpRequired(input), true)
  assert.equal(checkVmpClient(input, () => 'vmp.py 1.3.4\n'), '1.3.4')
  assert.throws(() => checkVmpClient(input, () => { throw Error(env.GH_TOKEN) }), error => /EVS_PYTHON/.test(error.message) && !error.message.includes(env.GH_TOKEN))
  assert.throws(() => checkVmpClient(input, () => 'unknown'), /1\.3\.2/)
  assert.throws(() => checkVmpClient({ ...input, EVS_MIN_DAYS: '-1' }, assert.fail), /EVS_MIN_DAYS/)
  assert.throws(() => runVmp('sign-pkg', directory, assert.fail, {}), /VMP_REQUIRED/)
  assert.throws(() => runVmp('sign-pkg', directory, () => { throw Error(env.GH_TOKEN) }, input), error => /VMP sign-pkg failed/.test(error.message) && !error.message.includes(env.GH_TOKEN))
  const denied = Object.assign(Error(), { stderr: Buffer.from('Binary signature denied ' + env.GH_TOKEN) })
  assert.throws(() => runVmp('sign-pkg', directory, () => { throw denied }, input), error => /keep file URL privileges disabled/.test(error.message) && !error.message.includes(env.GH_TOKEN))
  const wire = { version: FuseVersion.V1, ...Buffer.from('01001100') }
  const run = (python, args, options) => {
    assert.equal(python, input.EVS_PYTHON)
    const command = args[4]
    assert.deepEqual(args, ['-I', '-m', 'castlabs_evs.vmp', '--no-ask', command, '--streaming', '--name-hint', 'OpenArc', '--min-days', '30', directory])
    order.push(command)
    const signing = command === 'sign-pkg'
    assert.deepEqual(options.env, { HOME: '/var/empty', PATH: '/usr/bin:/bin', ...(signing ? { EVS_ACCOUNT_NAME: 'fixture', EVS_PASSWD: 'fixture' } : {}) })
    if (signing) writeFileSync(signature, 'fixture')
  }
  const evs = (command, path) => runVmp(command, path, run, input)
  await preparePackage(context, evs, async () => {
    order.push('read fuses')
    return wire
  })
  assert.deepEqual(order, ['fuses', 'read fuses', 'sign-pkg', 'verify-pkg'])
  order.length = 0
  await assert.rejects(preparePackage(context, evs, async () => ({ ...wire, [fuse.GrantFileProtocolExtraPrivileges]: 49 })), /GrantFileProtocolExtraPrivileges/)
  assert.deepEqual(order, ['fuses'])
  await rm(signature)
  await assert.rejects(preparePackage(context, (command, path) => runVmp(command, path, () => {}, input), async () => wire), /Electron Framework\.sig/)
  await writeFile(signature, '')
  assert.throws(() => evs('verify-pkg', directory), /Electron Framework\.sig/)
  await rm(signature)
  await symlink('../Electron Framework', signature)
  assert.throws(() => evs('sign-pkg', directory), /Electron Framework\.sig/)
  assert.throws(() => evs('verify-pkg', directory), /Electron Framework\.sig/)
  await rm(signature)
}

async function scenario(directory, fault, error, expectedRequests, mode = 'publish', signedDmg = false) {
  const candidateOnly = mode !== 'publish'
  const standalone = mode === 'dmg'
  const vmp = !standalone || signedDmg
  const root = join(directory, 'project')
  const entry = join(root, 'src/main/index.ts')
  await writeFile(entry, 'fixture')
  const source = sourceArchive(root, true)
  const input = { ...env, ZIPOPT: '-0', EVS_PYTHON: 'fixture-python', EVS_ANY_SKI: '1', EVS_PASSWD: 'fixture' }
  if (signedDmg) input.VMP_REQUIRED = '1'
  if (candidateOnly && fault !== 'inherited tokens') delete input.GH_TOKEN
  if (fault === 'opt in to push') input.OPENARC_DMG_PUSH = '1'
  if (fault === 'disable push') input.OPENARC_DMG_PUSH = '0'
  if (fault === 'google push' || fault === 'unrequested google push') {
    delete input.OPENARC_PUSH_URL
    delete input.OPENARC_PUSH_ORIGIN
    input.OPENARC_PUSH_PROVIDER = 'google'
    if (fault === 'google push') input.OPENARC_DMG_PUSH = '1'
  }
  const expectedPush = fault === 'disable push' ? null : standalone && fault !== 'opt in to push' ? googlePush : pushConfig(env)
  if (fault === 'inherited tokens') Object.assign(input, { GITHUB_TOKEN: 'other', GITHUB_RELEASE_TOKEN: 'extra' })
  const requests = []
  const commands = []
  const assets = []
  const images = new Set()
  let stage
  async function notarize(path) {
    assert.ok(path.endsWith('.dmg') && !images.has(path))
    images.add(path)
    commands.push('notarize')
    if (fault === 'image notary failure') throw new Error('image notary failure')
    if (fault === 'source changed during notarization') await writeFile(entry, 'changed late')
    await appendFile(path, ' synthetic ticket')
  }
  const builder = {
    Arch: { 1: 'x64', 3: 'arm64', x64: 1, arm64: 3 },
    Platform: { MAC: { createTarget(...args) {
      assert.deepEqual(args, standalone ? ['dmg', 3, 1] : [])
      return 'mac'
    } } },
    async build({ targets, config, publish, projectDir }) {
      assert.equal(projectDir, root)
      assert.deepEqual(commands, vmp ? ['EVS client', 'build'] : ['build'])
      assert.notEqual(fault, 'source changed during compilation')
      if (fault === 'source changed during packaging') await writeFile(entry, 'changed')
      assert.equal(input.VMP_REQUIRED, vmp ? '1' : undefined)
      assert.equal(config.afterPack, require('../../../../build/vmp-sign.cjs')[vmp ? 'default' : 'standalone'])
      if (standalone) {
        assert.equal(config.publish, null)
        assert.equal(input.OPENARC_RELEASE_REPOSITORY, 'example/browser')
        assert.deepEqual(pushConfig(input), expectedPush)
      }
      assert.equal(input.ZIPOPT, '-X')
      for (const key of ['GH_TOKEN', 'GITHUB_TOKEN', 'GITHUB_RELEASE_TOKEN']) assert.equal(input[key], undefined)
      assert.equal(targets, 'mac')
      assert.equal(publish, 'never')
      assert.equal(config.forceCodeSigning, true)
      assert.equal(config.dmg.sign, true)
      assert.equal(config.mac.identity, '(AAAAAAAAAA)')
      assert.ok(!JSON.stringify(config).includes(env.GH_TOKEN))
      const output = config.directories.output
      assert.ok(output.startsWith(join(root, 'release', mode + '-')))
      stage = output
      assert.equal(stages.has(output), false)
      stages.add(output)
      assert.deepEqual(await readdir(output), [])
      for (const arch of [3, 1]) {
        if (arch === 1 && fault === 'unsigned') continue
        const appOutDir = join(output, arch === 1 ? 'mac' : 'mac-arm64')
        const resources = join(appOutDir, 'OpenArc.app/Contents/Resources')
        await mkdir(resources, { recursive: true })
        for (const helper of helpers) {
          if (fault === 'missing CDM helper' && helper === 'OpenArc Helper.app') continue
          await mkdir(join(dirname(resources), 'Frameworks', helper), { recursive: true })
        }
        if (vmp) {
          const signature = await frameworkFixture(appOutDir)
          if (fault !== 'missing VMP signature' || arch !== 1) await writeFile(signature, 'fixture')
        }
        await copyFile(join(directory, fault === 'private material' ? 'key.asar' : 'ok.asar'), join(resources, 'app.asar'))
        if (standalone) {
          if (fault === 'wrong feed') await writeFile(join(resources, 'app-update.yml'), 'provider: github')
        } else {
          const appInfo = { updaterCacheDirName: 'open-arc-updater' }
          const feed = await getAppUpdatePublishConfiguration({
            config, appInfo, platformSpecificBuildOptions: {}, info: { appInfo, config }, expandMacro: value => value
          }, null, arch, false)
          if (fault === 'wrong feed') feed.repo = 'different'
          if (fault === 'feed headers') feed.requestHeaders = { Authorization: 'fixture' }
          await writeFile(join(resources, 'app-update.yml'), serializeToYaml(feed))
        }
        await config.afterSign({ appOutDir, arch, packager: { appInfo: { productFilename: 'OpenArc' } } })
      }
      if (standalone) {
        for (const name of names.filter(name => name.endsWith('.dmg'))) await writeFile(join(output, name), 'fixture ' + name)
        return []
      }
      const files = []
      for (const name of names) {
        const data = Buffer.from('fixture ' + name)
        const checksum = Buffer.from(blake2b(data, { dkLen: 18 })).toString('base64')
        const blockmap = { version: '2', files: [{ name: 'file', offset: 0, checksums: [fault === 'bad block' ? 'wrong' : checksum], sizes: [data.length] }] }
        await writeFile(join(output, name), data)
        if (fault !== 'missing map') await writeFile(join(output, name + '.blockmap'), gzipSync(JSON.stringify(blockmap), { level: 9 }))
        files.push({ url: name, size: data.length, sha512: createHash('sha512').update(data).digest('base64') })
      }
      if (fault === 'duplicate entry') files[1] = files[0]
      if (fault === 'bad hash') files[2].sha512 = 'wrong'
      const manifest = { version, files, path: files[0].url, sha512: files[0].sha512, releaseDate: new Date(0).toISOString() }
      if (fault === 'stale') manifest.version = '0.0.0-stale'
      if (fault === 'manifest secret') manifest.releaseNotes = 'GH_TOKEN=' + 'x'.repeat(24)
      if (fault !== 'missing manifest') await writeFile(join(output, 'latest-mac.yml'), serializeToYaml(manifest, false, true))
      return expected.filter((name) => name !== 'latest-mac.yml' && name !== sourceName).map((name) => join(output, name))
    }
  }
  const repository = 'https://api.github.com/repos/example/browser'
  const releases = repository + '/releases'
  const upload = 'https://uploads.github.com/repos/example/browser/releases/42/assets'
  const draft = { id: 42, tag_name: 'v' + version, draft: true, prerelease: false, assets, upload_url: upload + '{?name,label}' }
  const response = (status, data) => ({ status, json: async () => data })
  const assertVerified = () => {
    const checks = arch => ['codesign', 'inspect', ...Array(helpers.length + 1).fill('entitlements'), 'xcrun', 'spctl', 'fuses', 'verify-pkg', arch + ' app', arch + ' framework', arch + ' native helper']
    const archives = ['unzip', 'compare', 'hdiutil', 'compare', 'unzip', 'compare', 'hdiutil', 'compare']
    const image = ['codesign', 'inspect', 'notarize', 'codesign', 'inspect', 'xcrun', 'spctl']
    assert.equal(images.size, 2)
    assert.deepEqual(commands, ['EVS client', 'build', ...checks('arm64'), ...checks('x86_64'), ...archives, ...image, ...image, ...archives])
  }
  const request = async (url, { method, body, headers, redirect }) => {
    requests.push(method)
    assert.equal(candidateOnly, false, 'A candidate must never invoke the publisher')
    assert.equal(redirect, 'error')
    assert.equal(headers.Authorization, 'Bearer ' + env.GH_TOKEN)
    assert.equal(url.includes(env.GH_TOKEN), false)
    assertVerified()
    if (url === repository) {
      assert.equal(method, 'GET')
      assert.equal(body, undefined)
      const info = { id: 201, full_name: 'Example/Browser', private: false, visibility: 'public' }
      if (fault === 'repo missing') return response(404, { message: env.GH_TOKEN })
      if (fault === 'repo private' || (fault === 'visibility changed' && assets.length)) info.private = true
      if (fault === 'repo internal') info.visibility = 'internal'
      if (fault === 'repo redirected') info.full_name = 'another/browser'
      if (fault === 'repo archived') info.archived = true
      if (fault === 'repo disabled') info.disabled = true
      if (fault === 'repo incomplete') delete info.private
      if (fault === 'repo replaced' && assets.length) info.id++
      return response(200, info)
    }
    if (url === releases) {
      assert.deepEqual(requests, ['GET', 'POST'])
      assert.equal(method, 'POST')
      assert.deepEqual(JSON.parse(body), { tag_name: draft.tag_name, name: version, draft: true, prerelease: false })
      if (fault === 'existing') return response(422, { message: env.GH_TOKEN })
      if (fault === 'network') throw new Error(headers.Authorization)
      if (fault === 'occupied') return response(201, { ...draft, assets: [{ name: 'unrelated' }] })
      if (fault === 'redirect') return response(201, { ...draft, upload_url: 'https://example.invalid/assets' })
      if (fault === 'asset changed') await writeFile(join(stage, 'latest-mac.yml'), 'replaced')
      if (fault === 'archive changed') await writeFile(join(stage, sourceName), 'replaced')
      return response(201, draft)
    }
    if (method === 'POST') {
      const name = new URL(url).searchParams.get('name')
      assert.equal(url, upload + '?name=' + name)
      assert.ok(expected.includes(name))
      const data = Buffer.from(await body.arrayBuffer())
      if (name === sourceName) {
        assert.equal(createHash('sha256').update(data).digest('hex'), source.sha256)
        const files = new Map(Array.from(entriesSync(data), file => [file.path, file.text()]))
        assert.equal(files.size, source.files)
        assert.equal(files.get(`OpenArc-${version}-source/src/main/index.ts`), 'fixture')
      }
      if (name.endsWith('.dmg')) assert.equal(data.toString(), 'fixture ' + name + ' synthetic ticket')
      if (name === 'latest-mac.yml') {
        for (const file of load(data).files) {
          const bytes = 'fixture ' + file.url + (file.url.endsWith('.dmg') ? ' synthetic ticket' : '')
          assert.equal(file.size, bytes.length)
          assert.equal(file.sha512, createHash('sha512').update(bytes).digest('base64'))
        }
      }
      assert.equal(headers['Content-Length'], String(data.length))
      if (fault === 'upload failed' && assets.length === 2) return response(502, { message: env.GH_TOKEN })
      const asset = { name, state: 'uploaded', size: data.length, digest: 'sha256:' + createHash('sha256').update(data).digest('hex') }
      if (fault === 'bad source digest' && name === sourceName) asset.digest = 'sha256:wrong'
      assets.push(asset)
      return response(201, asset)
    }
    assert.equal(url, releases + '/42')
    assert.deepEqual(assets.map((asset) => asset.name).sort(), expected)
    if (method === 'GET') {
      if (fault === 'wrong id') return response(200, { ...draft, id: 7 })
      if (fault === 'wrong tag') return response(200, { ...draft, tag_name: 'v9.0.0' })
      if (fault === 'duplicate upload') assets[1] = assets[0]
      if (fault === 'bad digest') assets.at(-1).digest = 'sha256:wrong'
      if (fault === 'missing source') assets.splice(assets.findIndex(asset => asset.name === sourceName), 1)
      return response(200, draft)
    }
    assert.equal(method, 'PATCH')
    assert.deepEqual(JSON.parse(body), { draft: false })
    return response(200, { ...draft, draft: false })
  }
  const inspect = (command, args) => {
    assert.equal(command, 'codesign')
    assert.equal(args[0], '--display')
    if (args[1] === '--entitlements') {
      assert.deepEqual(args.slice(2, -1), ['-', '--xml'])
      commands.push('entitlements')
      const path = args.at(-1)
      const cdm = path.endsWith('/OpenArc.app/Contents/Frameworks/OpenArc Helper.app')
      if (cdm && fault === 'unreadable entitlements') return { status: 1 }
      if (cdm && fault === 'empty entitlements') return { status: 0, stdout: '' }
      const leaked = fault === 'app exemption' && path.endsWith('/OpenArc.app') || fault === 'renderer exemption' && path.endsWith('/OpenArc Helper (Renderer).app')
      let value = cdm || leaked ? '<true/>' : ''
      if (cdm && fault === 'missing CDM entitlement') value = ''
      if (cdm && fault === 'disabled CDM entitlement') value = '<false/>'
      if (cdm && fault === 'string CDM entitlement') value = '<string>true</string>'
      const entry = value && '<key>com.apple.security.cs.disable-library-validation</key>' + value
      return { status: 0, stdout: '<plist version="1.0"><dict><key>com.apple.security.cs.allow-jit</key><true/>' + entry + '</dict></plist>' }
    }
    commands.push('inspect')
    const image = args[2].endsWith('.dmg')
    const authority = fault === 'development' || (image && fault === 'development image') ? 'Apple Development' : 'Developer ID Application'
    const different = fault === 'wrong distributor' || fault === 'mixed teams' && args[2].includes('/mac/') || image && fault === 'wrong image team' || images.has(args[2]) && fault === 'image resign'
    const team = different ? 'BBBBBBBBBB' : 'AAAAAAAAAA'
    return { status: 0, stderr: [
      'Authority=' + authority + ': Fixture', 'TeamIdentifier=' + team,
      fault === 'no timestamp' ? 'Signed Time=fixture' : 'Timestamp=fixture',
      image || fault === 'no runtime' ? 'CodeDirectory flags=0x0(none)' : 'CodeDirectory flags=0x10000(runtime)',
      image || fault === 'wrong ID' ? 'Identifier=example.app' : 'Identifier=com.openarc.browser'
    ].join('\n') }
  }
  const run = (command, args, options) => {
    if (command === process.execPath) {
      assert.ok(args[0].endsWith('/electron-vite/bin/electron-vite.js'))
      assert.deepEqual(args.slice(1), ['build'])
      assert.equal(options.cwd, root)
      assert.deepEqual(pushConfig(options.env), expectedPush)
      for (const key of ['GH_TOKEN', 'GITHUB_TOKEN', 'GITHUB_RELEASE_TOKEN']) assert.equal(options.env[key], undefined)
      assert.equal(Object.keys(options.env).some(key => key.startsWith('EVS_')), false)
      commands.push('build')
      if (fault === 'source changed during compilation' || fault === 'reverted edit') writeFileSync(entry, 'changed')
      if (fault === 'reverted edit') writeFileSync(entry, 'fixture')
      return
    }
    if (command === 'fixture-python') {
      assert.equal(vmp, true)
      assert.deepEqual(args.slice(0, 3), ['-I', '-m', 'castlabs_evs.vmp'])
      assert.deepEqual(options.env, { PATH: '/usr/bin:/bin', HOME: '/var/empty' })
      if (args[3] === '--version') {
        commands.push('EVS client')
        assert.equal(stage, undefined)
        return fault === 'old EVS' ? 'vmp.py 1.3.1' : 'vmp.py 1.3.2\n'
      }
      assert.deepEqual(args.slice(3, -1), ['--no-ask', 'verify-pkg', '--streaming', '--name-hint', 'OpenArc'])
      assert.equal(args.at(-1), join(stage, commands.includes('verify-pkg') ? 'mac' : 'mac-arm64'))
      commands.push(args[4])
      if (fault === 'invalid VMP') throw Error('Invalid signature')
      return
    }
    const image = args.at(-1).endsWith('.dmg')
    if (command === 'codesign') assert.deepEqual(args.slice(0, -1), image ? ['--verify', '--strict'] : ['--verify', '--deep', '--strict'])
    if (command === 'xcrun') assert.deepEqual(args.slice(0, 2), ['stapler', 'validate'])
    if (command === 'spctl') {
      assert.deepEqual(args.slice(0, -1), image ? ['--assess', '--type', 'open', '--context', 'context:primary-signature'] : ['--assess', '--type', 'execute'])
      if (image && fault === 'gatekeeper refusal') throw new Error(fault)
    }
    if (command === 'lipo') {
      const [path, option, arch] = args
      assert.equal(option, '-verify_arch')
      const prefix = arch === 'x86_64' ? '/mac/OpenArc.app/Contents/' : '/mac-arm64/OpenArc.app/Contents/'
      const binary = [
        ['MacOS/OpenArc', 'app'],
        ['Frameworks/Electron Framework.framework/Electron Framework', 'framework'],
        ['Resources/native/openarc-windows.node', 'native helper']
      ].find(([file]) => path.endsWith(prefix + file))
      assert.ok(binary, 'Unexpected architecture check on ' + path)
      const check = arch + ' ' + binary[1]
      commands.push(check)
      if (fault === 'missing ' + check) throw new Error(fault)
      return
    }
    commands.push(command)
    if (fault === 'unstapled' && command === 'xcrun' && args[2].endsWith('/mac/OpenArc.app')) throw new Error('unstapled')
    if (fault === 'unstapled image' && command === 'xcrun' && image) throw new Error(fault)
    if (fault === 'broken dmg' && command === 'hdiutil') throw new Error('broken dmg')
  }
  const log = (line) => assert.ok(!line.includes(env.GH_TOKEN))
  const readFuses = async path => {
    assert.ok(path.endsWith('/OpenArc.app'))
    commands.push('fuses')
    const wire = { version: FuseVersion.V1, ...Buffer.from('01001100') }
    if (fault === 'file privilege') wire[fuse.GrantFileProtocolExtraPrivileges] = 49
    if (fault === 'missing integrity') delete wire[fuse.EnableEmbeddedAsarIntegrityValidation]
    return wire
  }
  const build = candidateOnly ? buildCandidate : release
  const compare = async (path, data, contents) => {
    assert.ok(contents.has('OpenArc.app/Contents/Resources/app.asar'))
    assert.deepEqual(await readFile(path), data)
    if (fault === 'wrong archive' && path.endsWith('.zip')) throw new Error(fault)
    if (fault === 'wrong final image' && path.endsWith('.dmg') && images.size === 2) throw new Error(fault)
    commands.push('compare')
  }
  const result = build(input, { builder, request, root, notarize, inspect, run, log, readFuses, compare }, mode)
  if (error) {
    await assert.rejects(result, (err) => error.test(err.message) && !err.message.includes(env.GH_TOKEN))
    assert.ok(!requests.includes('PATCH'))
    if (standalone && stage) assert.ok(!(await readdir(stage)).includes('downloads'))
  } else if (standalone) {
    const { output } = await result
    assert.equal(output, join(stage, 'downloads'))
    assert.equal(images.size, 2)
    for (const cmd of ['codesign', 'inspect', 'xcrun', 'spctl', 'compare', 'hdiutil']) assert.equal(commands.filter(c => c === cmd).length, ['codesign', 'inspect'].includes(cmd) ? 6 : 4)
    assert.equal(commands.filter(c => c === 'entitlements').length, 2 * (helpers.length + 1))
    assert.equal(commands.filter(c => c === 'verify-pkg').length, vmp ? 2 : 0)
    const labels = ['Apple-Silicon', 'Intel'].map(label => `OpenArc-${version}-${label}.dmg`)
    assert.deepEqual((await readdir(output)).sort(), [...labels, sourceName, 'SHA256SUMS.txt'].sort())
    const sums = []
    for (const name of [...labels, sourceName]) {
      const data = await readFile(join(output, name))
      const hash = createHash('sha256').update(data).digest('hex')
      if (name === sourceName) assert.equal(hash, source.sha256)
      else assert.equal(data.toString(), 'fixture ' + (name === labels[0] ? names[3] : names[2]) + ' synthetic ticket')
      sums.push(hash + '  ' + name)
    }
    assert.equal(await readFile(join(output, 'SHA256SUMS.txt'), 'utf8'), sums.join('\n') + '\n')
  } else if (candidateOnly) {
    const output = await result
    assertVerified()
    assert.equal(output.output, stage)
    assert.deepEqual(output.target, config.publish)
    assert.deepEqual(output.assets.map(file => file.name).sort(), expected)
    const downloads = await stageUpdateDownloads(output)
    assert.equal(downloads, join(stage, 'downloads'))
    assert.deepEqual((await readdir(downloads)).sort(), [...expected, 'SHA256SUMS.txt'].sort())
    assert.equal(await readFile(join(downloads, 'SHA256SUMS.txt'), 'utf8'), output.assets.map(file => file.digest.slice(7) + '  ' + file.name + '\n').join(''))
    for (const file of output.assets) {
      assert.equal(file.path, join(stage, file.name))
      const data = await readFile(file.path)
      assert.deepEqual(await readFile(join(downloads, file.name)), data)
      assert.equal(file.size, data.length)
      assert.equal(file.digest, 'sha256:' + createHash('sha256').update(data).digest('hex'))
      if (file.name === sourceName) assert.equal(file.digest, 'sha256:' + source.sha256)
    }
    await appendFile(output.assets[0].path, 'changed')
    await assert.rejects(stageUpdateDownloads(output), /asset changed/)
  } else {
    await result
    assert.equal(requests.at(-1), 'PATCH')
  }
  assert.equal(requests.length, expectedRequests, fault)
}

async function main() {
  const directory = await mkdtemp(join(tmpdir(), 'openarc-release-policy-'))
  try {
    await privacyChecks(directory)
    await fixtureProject(join(directory, 'project'))
    const order = []
    const packager = { appInfo: { productFilename: 'OpenArc' }, async addElectronFuses(ctx, settings) {
      assert.equal(ctx.appOutDir, directory)
      assert.equal(settings.version, FuseVersion.V1)
      for (const key of ['RunAsNode', 'EnableNodeOptionsEnvironmentVariable', 'EnableNodeCliInspectArguments', 'GrantFileProtocolExtraPrivileges']) assert.equal(settings[fuse[key]], false)
      for (const key of ['EnableCookieEncryption', 'EnableEmbeddedAsarIntegrityValidation', 'OnlyLoadAppFromAsar']) assert.equal(settings[fuse[key]], true)
      await Promise.resolve()
      order.push('fuses')
    } }
    await vmpChecks({ packager, appOutDir: directory, electronPlatformName: 'darwin' }, order)
    await scenario(directory, 'success', null, draftCheck + 2)
    await scenario(directory, 'success', null, 0, 'candidate')
    await scenario(directory, 'inherited tokens', null, 0, 'candidate')
    await scenario(directory, 'inherited tokens', null, 0, 'dmg')
    await scenario(directory, 'opt in to push', null, 0, 'dmg')
    await scenario(directory, 'disable push', null, 0, 'dmg')
    await scenario(directory, 'google push', null, 0, 'dmg')
    await scenario(directory, 'unrequested google push', null, 0, 'dmg')
    await scenario(directory, 'success', null, 0, 'dmg', true)
    await scenario(directory, 'opt in to push', null, 0, 'dmg', true)
    for (const mode of ['dmg', 'candidate', 'publish']) {
      await scenario(directory, 'old EVS', /castlabs-evs 1\.3\.2/, 0, mode, mode === 'dmg')
      await scenario(directory, 'missing VMP signature', /Electron Framework\.sig/, 0, mode, mode === 'dmg')
    }
    await scenario(directory, 'invalid VMP', /VMP verify-pkg failed/, 0, 'dmg', true)
    for (const mode of ['dmg', 'candidate', 'publish']) {
      await scenario(directory, 'missing CDM entitlement', /Missing Widevine loader entitlement/, 0, mode)
      await scenario(directory, 'renderer exemption', /Unexpected Widevine loader entitlement on OpenArc Helper \(Renderer\)/, 0, mode)
    }
    await scenario(directory, 'missing CDM helper', /Missing OpenArc Helper for Widevine/, 0)
    await scenario(directory, 'unreadable entitlements', /Could not inspect signed entitlements/, 0)
    await scenario(directory, 'app exemption', /Unexpected Widevine loader entitlement on OpenArc.app/, 0)
    for (const fault of ['empty entitlements', 'disabled CDM entitlement', 'string CDM entitlement']) {
      await scenario(directory, fault, /Missing Widevine loader entitlement/, 0)
    }
    for (const [fault, error] of [
      ['development', /Developer ID Application/], ['unstapled', /unstapled/], ['unsigned', /Missing verified/], ['wrong feed', /Unexpected update feed/],
      ['wrong distributor', /Mismatched signing team/], ['no timestamp', /secure timestamp/], ['no runtime', /hardened runtime/], ['wrong ID', /Expected OpenArc/],
      ['wrong image team', /Mismatched signing team/], ['image resign', /Unexpected signature/], ['image notary failure', /image notary failure/],
      ['unstapled image', /unstapled image/], ['gatekeeper refusal', /gatekeeper refusal/], ['broken dmg', /broken dmg/],
      ['private material', /sensitive file/], ['file privilege', /GrantFileProtocolExtraPrivileges/], ['missing integrity', /EnableEmbeddedAsarIntegrityValidation/],
      ['wrong final image', /wrong final image/], ['source changed during notarization', /Source changed during/]
    ]) await scenario(directory, fault, error, 0, 'dmg')
    await scenario(directory, 'reverted edit', /Source changed during/, 0)
    for (const step of ['compilation', 'packaging', 'notarization']) {
      await scenario(directory, 'source changed during ' + step, /Source changed during/, 0)
    }
    for (const [fault, error] of [
      ['development', /Developer ID Application/], ['unstapled', /unstapled/], ['unsigned', /Missing verified/], ['wrong feed', /embedded update feed/],
      ['wrong distributor', /Mismatched signing team/], ['mixed teams', /Mismatched signing team/],
      ['no timestamp', /secure timestamp/], ['no runtime', /hardened runtime/], ['wrong ID', /Expected OpenArc/],
      ['development image', /Developer ID Application/], ['wrong image team', /Mismatched signing team/], ['image resign', /Unexpected signature/],
      ['image notary failure', /image notary failure/], ['unstapled image', /unstapled image/], ['gatekeeper refusal', /gatekeeper refusal/],
      ['private material', /sensitive file/], ['feed headers', /embedded update feed/], ['manifest secret', /release credential/],
      ['invalid VMP', /VMP verify-pkg failed/],
      ['file privilege', /GrantFileProtocolExtraPrivileges/], ['missing integrity', /EnableEmbeddedAsarIntegrityValidation/],
      ['missing x86_64 native helper', /missing x86_64 native helper/], ['missing arm64 framework', /missing arm64 framework/],
      ['missing manifest', /latest-mac.yml/], ['stale', /latest-mac.yml/], ['duplicate entry', /latest-mac.yml/], ['bad hash', /latest-mac.yml/],
      ['missing map', /blockmap/], ['bad block', /blockmap/], ['broken dmg', /broken dmg/], ['wrong archive', /wrong archive/], ['wrong final image', /wrong final image/]
    ]) {
      await scenario(directory, fault, error, 0)
      await scenario(directory, fault, error, 0, 'candidate')
    }
    await scenario(directory, 'repo missing', /404/, 1)
    for (const fault of ['repo private', 'repo internal', 'repo redirected', 'repo archived', 'repo disabled', 'repo incomplete']) {
      await scenario(directory, fault, /public GitHub repository/, 1)
    }
    await scenario(directory, 'existing', /422/, 2)
    await scenario(directory, 'network', /failed/, 2)
    await scenario(directory, 'occupied', /asset count/, 2)
    await scenario(directory, 'redirect', /upload URL/, 2)
    await scenario(directory, 'archive changed', /changed before upload/, 2)
    await scenario(directory, 'asset changed', /changed before upload/, 3)
    await scenario(directory, 'bad source digest', /verified bytes/, 3)
    await scenario(directory, 'upload failed', /502/, 5)
    await scenario(directory, 'wrong id', /draft changed/, draftCheck)
    await scenario(directory, 'wrong tag', /draft changed/, draftCheck)
    await scenario(directory, 'duplicate upload', /verified bytes/, draftCheck)
    await scenario(directory, 'bad digest', /verified bytes/, draftCheck)
    await scenario(directory, 'missing source', /asset count/, draftCheck)
    await scenario(directory, 'visibility changed', /public GitHub repository/, draftCheck + 1)
    await scenario(directory, 'repo replaced', /repository changed/, draftCheck + 1)
    console.log('Offline release checks passed')
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
}

main().catch((error) => {
  console.error(error)
  process.exitCode = 1
})
