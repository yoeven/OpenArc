// Filesystem-only checks. No browser process or account storage is needed.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs, { existsSync, fstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { commandChannel } from './debugger.mjs'
import { assertTestProfile } from '../test-profile.mjs'
import { assertChromeHome, chromeDebuggerProfile, chromeProfile, install, openArcProfile, remoteSessionSignals, selectFixtureTests } from './fixture.mjs'

const prefix = join(tmpdir(), 'oa-extension-check-')
assertTestProfile(prefix)
const dir = mkdtempSync(prefix)
const json = file => JSON.parse(readFileSync(file, 'utf8'))
try {
  const notification = 'notifications create/update/getAll/clear'
  const tests = ['commands.getAll', notification]
  const select = options => selectFixtureTests(tests, { chrome: true, ...options })
  for (const notifications of [undefined, '0', 'true']) {
    const { names, skipped } = select({ notifications })
    assert.deepEqual(names, ['commands.getAll'])
    assert.match(skipped[notification], /OA_CHROME_NOTIFICATIONS=1/)
  }
  assert.deepEqual(select({ filter: '^notifications' }).names, [])
  assert.deepEqual(select({ chrome: false }), { names: tests, skipped: {} })
  assert.deepEqual(select({ notifications: '1' }), { names: tests, skipped: {} })
  assert.deepEqual(select({ notifications: '1', skip: '^notifications' }), { names: ['commands.getAll'], skipped: {} })
  assert.throws(() => select({ filter: '^missing' }), /No extension tests matched/)
  const channel = commandChannel(() => {})
  const first = channel.send('Page.enable')
  const second = channel.send('Runtime.evaluate', { expression: 'oaDownload("test")' }, 'session', 5)
  await assert.rejects(second, /oaDownload timed out/)
  channel.got('{"id":2,"result":"late"}')
  channel.got('{"id":1,"result":"ok"}')
  assert.equal(await first, 'ok')
  const pending = [channel.send('A'), channel.send('B')]
  channel.close()
  await Promise.all(pending.map(p => assert.rejects(p, /Disconnected/)))
  await assert.rejects(channel.send('C'), /Disconnected/)
  await assert.rejects(commandChannel(() => { throw Error('write failed') }).send('D'), /write failed/)
  const candidate = join(dir, 'candidate.json')
  const reference = join(import.meta.dirname, 'chrome-152-control.json')
  const diff = (only, report) => {
    writeFileSync(candidate, JSON.stringify(report))
    return spawnSync(process.execPath, [join(import.meta.dirname, 'control.mjs'), '--diff', reference, candidate], { env: { ...process.env, ONLY: only }, encoding: 'utf8' })
  }
  const { downloads } = json(reference)
  assert.equal(diff('downloads', { downloads }).status, 0)
  assert.equal(diff('downloads', { downloads: { ...downloads, 'get-plain': {} } }).status, 1)
  assert.match(diff('downloads', {}).stderr, /Missing control results/)
  assert.match(diff('downloads', { downloads, failed: 'interrupted' }).stderr, /Incomplete control run/)
  assert.match(diff('downlods', {}).stderr, /Invalid ONLY selection/)
  assert.match(diff('timeout', {}).stderr, /Invalid ONLY selection/)
  assert.match(diff('sandbox', { own: { sandbox: { atFirst: true } } }).stdout, /No comparable extension controls/)

  const minimum = json(join(import.meta.dirname, 'chrome-152-min.json'))
  const comparePermissions = (expected, actual, status, ...versions) => {
    const first = join(dir, 'first.json')
    writeFileSync(first, JSON.stringify(expected))
    writeFileSync(candidate, JSON.stringify(actual))
    const result = spawnSync(process.execPath, [join(import.meta.dirname, 'min.mjs'), '--diff', first, candidate, ...versions], { encoding: 'utf8' })
    assert.equal(result.status, status, result.stderr || result.stdout)
    assert.match(result.stdout, status ? /[1-9]\d* differences\s*$/ : /the same\s*$/)
    return result.stdout
  }
  const enabled = structuredClone(minimum)
  for (const surfaces of [enabled.before, enabled.granted.surfaces, enabled.removed.surfaces]) {
    surfaces.worker.runtime.onEnabled = 'e'
    surfaces.page.runtime.onEnabled = 'e'
  }
  comparePermissions(minimum, enabled, 1, '154')
  comparePermissions(minimum, minimum, 1, '155')
  comparePermissions(minimum, enabled, 0, '156')
  enabled.removed.surfaces.page.runtime.onEnabled = 'f'
  comparePermissions(minimum, enabled, 1, '156')
  const reversed = structuredClone(minimum)
  for (const phase of ['granted', 'removed']) reversed[phase].heard.reverse()
  const output = comparePermissions(minimum, reversed, 0)
  for (const phase of ['granted', 'removed']) {
    assert.ok(output.includes(phase + '.heard'))
    assert.ok(output.includes(JSON.stringify(minimum[phase].heard)))
    assert.ok(output.includes(JSON.stringify(reversed[phase].heard)))
  }
  for (const change of [
    report => report.granted.heard.pop(),
    report => report.removed.heard.push(report.removed.heard[0]),
    report => report.granted.heard[0][1].permissions.reverse(),
    report => report.removed.heard[1][1].origins.push('https://example.org/*'),
    report => { report.granted.heard[0][2] = 'undefined' },
    report => { report.removed.heard[1][0] = 'page onRemoved' },
    report => { report.granted.heard = report.removed.heard },
    report => { report.granted.surfaces.worker.alarms = null }
  ]) {
    const changed = structuredClone(reversed)
    change(changed)
    comparePermissions(minimum, changed, 1)
  }
  const worker = [['worker onAdded', { permissions: ['idle'] }], ['worker onAdded', { permissions: ['alarms'] }]]
  comparePermissions({ granted: { heard: worker } }, { granted: { heard: [...worker].reverse() } }, 1)
  comparePermissions({ other: minimum.granted }, { other: reversed.granted }, 1)

  const other = join(dir, 'other')
  mkdirSync(other)
  assert.throws(() => chromeProfile(other))
  assert.throws(() => openArcProfile('../ext', join(dir, 'bad')))
  assert.throws(() => install(other, 'ext'))
  const chrome = chromeProfile(join(dir, 'chrome'))
  const { download } = json(join(chrome, 'Default', 'Preferences'))
  assert.ok(download.default_directory.startsWith(join(chrome, 'downloads-')))
  assert.equal(download.prompt_for_download, false)
  assert.throws(() => chromeProfile(chrome))
  assertChromeHome('/fixture/home', '/fixture/home')
  assert.throws(() => assertChromeHome(dir, '/fixture/home'))
  assert.throws(() => assertChromeHome(undefined, '/fixture/home'))
  const binary = '/fixtures/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing'
  const args = ['headless=new', 'use-mock-keychain', 'password-store=basic', 'oa-isolated-test', 'user-data-dir=' + chrome, 'remote-debugging-port=9500', 'load-extension=' + join(import.meta.dirname, 'ext'), 'no-first-run about:blank']
  const command = [binary, ...args].join(' --')
  const check = line => chromeDebuggerProfile(line, '9500', 'ext')
  assert.equal(check(command), chrome)
  for (const arg of args.slice(0, -1)) assert.throws(() => check(command.replace(' --' + arg, '')))
  assert.throws(() => check(command.replace(binary, '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome')))
  assert.throws(() => check(command.replace(chrome, other)))
  assert.throws(() => check(command.replace('9500', '9501')))
  assert.throws(() => check(command + ' --type=renderer'))
  assert.throws(() => check([command, 'user-data-dir=' + other].join(' --')))
  assert.throws(() => chromeDebuggerProfile(command, '9500', 'ext-min'))

  const offline = openArcProfile('ext-min', join(dir, 'clean'))
  install(offline, 'ext-min')
  const seeded = json(join(offline, 'state.json'))
  assert.deepEqual(seeded.spaces, [])
  assert.deepEqual(seeded.tabs, {})
  assert.deepEqual(seeded.profiles.map(p => p.partition), ['persist:profile-default'])
  assert.ok(seeded.settings.defaultExtensionsInstalled.default.includes('ddkjiahejlhfcafbddmgiahcphecmpfh'))
  assert.ok(json(join(offline, 'Profiles/default/Extensions/conformance/manifest.json')).key)

  const profile = openArcProfile('ext-control', join(dir, 'profile'))
  const state = id => writeFileSync(join(profile, 'state.json'), JSON.stringify({ profiles: [{ id: 'default' }, { id }] }))
  for (const id of ['..', '../other', 'a/b', 'DEFAULT', '', null]) {
    state(id)
    assert.throws(() => install(profile, 'ext-control'))
  }
  state('second')
  const extensions = join(profile, 'Profiles/second/Extensions')
  mkdirSync(extensions, { recursive: true })
  const link = join(extensions, 'conformance')
  symlinkSync(other, link)
  assert.throws(() => install(profile, 'ext-control'))
  assert.ok(!existsSync(join(profile, 'Profiles/default')))
  rmSync(link)
  install(profile, 'ext-control')
  assert.ok(json(join(extensions, 'conformance/manifest.json')).key)
  assert.equal(json(join(extensions, 'conformance-second/manifest.json')).key, undefined)
  assert.ok(json(join(profile, 'state.json')).settings.downloadPath.startsWith(join(profile, 'downloads-')))

  const id = 'idedkfnfibodckikdebehomgmakcigjp'
  const session = join(profile, 'WebAuthenticationProxyRemoteSessionStateChange')
  const counts = await remoteSessionSignals(profile, id, () => readdirSync(session).length)
  assert.deepEqual(counts, { made: 1, touched: 1, another: 2, removed: 0 })
  const path = join(session, id)
  for (const interrupt of [1, 2, 3]) {
    let n = 0
    await assert.rejects(remoteSessionSignals(profile, id, async () => {
      if (++n === interrupt) throw Error('interrupted')
    }), /interrupted/)
    assert.deepEqual(readdirSync(session), [])
  }
  const write = fs.writeSync
  let descriptor
  try {
    fs.writeSync = (fd, data) => {
      descriptor = fd
      return write(fd, data)
    }
    syncBuiltinESMExports()
    let n = 0
    await remoteSessionSignals(profile, id, () => {
      if (++n === 2) assert.throws(() => fstatSync(descriptor), { code: 'EBADF' })
    })
    fs.writeSync = fd => {
      descriptor = fd
      throw Error('write interrupted')
    }
    syncBuiltinESMExports()
    await assert.rejects(remoteSessionSignals(profile, id, () => {}), /write interrupted/)
    assert.throws(() => fstatSync(descriptor), { code: 'EBADF' })
    assert.deepEqual(readdirSync(session), [])
  } finally {
    fs.writeSync = write
    syncBuiltinESMExports()
  }
  const moved = join(dir, 'moved')
  const untouched = join(dir, 'untouched')
  writeFileSync(untouched, 'keep')
  await remoteSessionSignals(profile, id, () => {
    if (!existsSync(moved)) {
      renameSync(path, moved)
      symlinkSync(untouched, path)
    }
  })
  assert.equal(readFileSync(moved, 'utf8'), '1')
  assert.equal(readFileSync(path, 'utf8'), 'keep')
  rmSync(path)
  writeFileSync(join(session, id), 'preexisting')
  await assert.rejects(remoteSessionSignals(profile, id, () => {}))
  assert.equal(readFileSync(join(session, id), 'utf8'), 'preexisting')
  assert.deepEqual(readdirSync(other), [])
  console.log('Extension fixture isolation passed')
} finally {
  rmSync(dir, { recursive: true, force: true })
}
