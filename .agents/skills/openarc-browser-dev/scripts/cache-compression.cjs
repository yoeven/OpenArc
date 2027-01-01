// macOS. Runs the real script over invented cache files in a temporary folder. No browser, profile or Keychain access.
const assert = require('node:assert/strict')
const { spawn, execFileSync } = require('node:child_process')
const { once } = require('node:events')
const fs = require('node:fs')
const { join } = require('node:path')
const ts = require('node:module').createRequire(process.cwd() + '/package.json')('typescript')

const root = fs.realpathSync(fs.mkdtempSync(join(require('node:os').tmpdir(), "oa compress's ")))
const app = { isPackaged: true, getPath: () => root, commandLine: { hasSwitch: () => false } }
const api = {}
const code = ts.transpileModule(fs.readFileSync('src/main/cacheCompression.ts', 'utf8'), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText
const powerMonitor = { onBatteryPower: false, idle: 0, getSystemIdleTime: () => powerMonitor.idle }
const timers = new Set()
const setTimer = (fn, ms) => { const timer = { fn, ms }; timers.add(timer); return timer }
const tick = ms => { for (const timer of [...timers]) if (timer.ms === ms) timer.fn() }
Function('exports', 'require', 'setInterval', 'clearInterval', code)(api, name => name === 'electron' ? { app, powerMonitor } : require(name), setTimer, timer => timers.delete(timer))

const day = 86400
const now = Math.floor(Date.now() / 1000)
const text = n => Buffer.from(`function generated${n}() { return ${n} }\n`.repeat(6000))
const files = {}
const write = (path, data, age = 5) => {
  const file = join(root, path)
  fs.mkdirSync(join(file, '..'), { recursive: true })
  fs.writeFileSync(file, data, { mode: 0o600 })
  fs.utimesSync(file, now - age * day, now - age * day)
  files[path] = Buffer.from(data)
}
const compressed = path => execFileSync('/usr/bin/stat', ['-f', '%Sf', join(root, path)], { encoding: 'utf8' }).includes('compressed')
const inode = path => fs.statSync(join(root, path)).ino
const intact = () => { for (const [path, data] of Object.entries(files)) assert.ok(fs.readFileSync(join(root, path)).equals(data), path) }
const run = async (pid = 999999, ...mode) => {
  const child = spawn('/bin/zsh', ['-f', '-c', api.COMPRESS_SCRIPT, 'openarc-compress-caches', String(pid), root, '2', ...mode], { stdio: ['ignore', 'ignore', 'pipe'] })
  let errors = ''
  child.stderr.on('data', data => { errors += data })
  const [exit] = await once(child, 'close')
  assert.equal(errors, '')
  return exit
}
async function main() {
  const js = 'Partitions/profile-a/Code Cache/js/'
  const offline = 'Partitions/profile b/Service Worker/CacheStorage/abc/id one/'
  for (let n = 0; n < 450; n++) write(js + n + '_0', text(n))
  write(offline + 'one_0', text(1))
  write(offline + "it's $(odd) *_1", text(2))
  write('Code Cache/js/ui_0', text(3))
  const packed = js + 'packed_0'
  write(packed, require('node:crypto').randomBytes(200000))
  const skipped = [js + 'recent_0', js + 'small_0', js + 'index', js + 'index-dir/the-real-index', js + 'sparse_s', 'Partitions/profile-a/Cache/Cache_Data/web_0', 'Partitions/profile-a/IndexedDB/site.leveldb/000005.ldb', 'Partitions/profile-a/Cookies', 'state.json']
  for (const path of skipped) write(path, path.includes('small') ? 'tiny' : text(4), path.includes('recent') ? 1 : 5)
  const linked = js + 'linked_0'
  write(linked, text(5))
  fs.linkSync(join(root, linked), join(root, 'elsewhere'))
  const outside = fs.mkdtempSync(join(root, '..', 'oa-outside-'))
  fs.writeFileSync(join(outside, 'x_0'), text(6))
  fs.utimesSync(join(outside, 'x_0'), now - 9 * day, now - 9 * day)
  fs.symlinkSync(outside, join(root, 'Partitions/profile-a/Service Worker'))
  const folder = join(root, js)
  fs.utimesSync(folder, now - 7 * day, now - 7 * day)
  const before = fs.statSync(folder).mtimeMs
  const keep = inode(packed)

  // A lock or a browser process using this folder stops it before the first file.
  fs.symlinkSync('host-1', join(root, 'SingletonLock'))
  const waiting = spawn('/bin/zsh', ['-f', '-c', api.COMPRESS_SCRIPT, 'openarc-compress-caches', String(process.pid), root, '2'], { stdio: 'ignore' })
  await new Promise(ok => setTimeout(ok, 700))
  assert.ok(waiting.exitCode === null && !fs.existsSync(join(root, '.compressing')))
  waiting.kill('SIGKILL')
  fs.unlinkSync(join(root, 'SingletonLock'))

  assert.equal(await run(), 0)
  intact()
  for (let n = 0; n < 450; n++) assert.ok(compressed(js + n + '_0'), String(n))
  for (const path of [offline + 'one_0', offline + "it's $(odd) *_1", 'Code Cache/js/ui_0']) assert.ok(compressed(path), path)
  for (const path of [...skipped, linked, packed]) assert.ok(!compressed(path), path)
  assert.ok(!execFileSync('/usr/bin/stat', ['-f', '%Sf', join(outside, 'x_0')], { encoding: 'utf8' }).includes('compressed'))
  assert.equal(inode(packed), keep)
  assert.equal(fs.statSync(folder).mtimeMs, before)
  assert.equal(Math.round(fs.statSync(join(root, js + '7_0')).mtimeMs / 1000), now - 5 * day)
  assert.equal(fs.statSync(join(root, js + '7_0')).mode & 0o777, 0o600)
  assert.ok(!fs.existsSync(join(root, '.compressing')))

  // Chromium's read and write open expands a file. It counts as used and stays that way.
  fs.closeSync(fs.openSync(join(root, js + '3_0'), 'r+'))
  assert.ok(!compressed(js + '3_0'))
  const second = inode(js + '8_0')
  assert.equal(await run(), 0)
  assert.ok(!compressed(js + '3_0') && inode(js + '8_0') === second)
  intact()

  // Opening the browser stops the work at once and leaves every file whole, compressed or not.
  fs.rmSync(join(root, '.compressed'))
  for (let n = 1000; n < 3400; n++) write(js + n + '_0', text(n))
  api.compressCachesAfterQuit()
  const own = process.pid
  const pid = Number(fs.readFileSync(join(root, 'compress.pid'), 'utf8'))
  assert.ok(pid > 1 && pid !== own)
  await new Promise(ok => setTimeout(ok, 300))
  let started = Date.now()
  api.stopCompressingCaches()
  assert.ok(Date.now() - started < 1500 && !fs.existsSync(join(root, 'compress.pid')))
  // Until this test returns to its event loop the stopped child remains as a zombie.
  const state = require('node:child_process').spawnSync('/bin/ps', ['-o', 'stat=', '-p', String(pid)], { encoding: 'utf8' }).stdout.trim()
  assert.ok(!state || state.startsWith('Z'), state)
  const working = spawn('/bin/zsh', ['-f', '-c', api.COMPRESS_SCRIPT, 'openarc-compress-caches', '999999', root, '2'], { detached: true, stdio: 'ignore' })
  fs.writeFileSync(join(root, 'compress.pid'), String(working.pid))
  for (let i = 0; i < 500 && !compressed(js + '1000_0') && !compressed(js + '3399_0'); i++) await new Promise(ok => setTimeout(ok, 10))
  const closed = once(working, 'close')
  api.stopCompressingCaches()
  await closed
  const done = Array.from({ length: 2400 }, (_, n) => compressed(js + (n + 1000) + '_0')).filter(Boolean).length
  assert.ok(done > 0 && done < 2400, 'Interrupted after ' + done)
  intact()
  assert.equal(await run(), 0)
  intact()
  assert.ok(compressed(js + '1000_0') && compressed(js + '3399_0') && !fs.existsSync(join(root, '.compressing')))

  // Beside a running browser: only generated code, and nothing it holds open, changed or deleted.
  for (const name of ['.compressed', '.compressed-live']) fs.rmSync(join(root, name), { force: true })
  for (let n = 5000; n < 5400; n++) write(js + n + '_0', text(n))
  write(offline + 'later_0', text(7))
  fs.symlinkSync('host-1', join(root, 'SingletonLock'))
  const held = fs.openSync(join(root, js + '5003_0'), 'r')
  fs.utimesSync(folder, now - 7 * day, now - 7 * day)
  const busy = run(process.pid, 'live')
  for (let i = 0; i < 1000 && !fs.existsSync(join(root, '.compressing/files')); i++) await new Promise(ok => setTimeout(ok, 2))
  for (const n of [5050, 5250]) { fs.rmSync(join(root, js + n + '_0')); delete files[js + n + '_0'] }
  write(js + '5060_0', text(1), 0)
  write(js + '5260_0', text(1), 0)
  assert.equal(await busy, 0)
  intact()
  for (let n = 5000; n < 5400; n++) assert.equal(!!files[js + n + '_0'] && compressed(js + n + '_0'), ![5003, 5050, 5060, 5250, 5260].includes(n), String(n))
  assert.ok(!fs.existsSync(join(root, js + '5050_0')) && !fs.existsSync(join(root, js + '5250_0')))
  assert.ok(!compressed(offline + 'later_0') && !fs.existsSync(join(root, '.compressed')) && !fs.existsSync(join(root, '.compressing')))
  fs.closeSync(held)
  // Without the browser it cannot tell which files are open.
  write(js + '6000_0', text(8))
  fs.rmSync(join(root, '.compressed-live'))
  assert.equal(await run(999999, 'live'), 1)
  assert.ok(!compressed(js + '6000_0'))
  fs.unlinkSync(join(root, 'SingletonLock'))
  assert.equal(await run(), 0)
  for (const path of [js + '5003_0', js + '6000_0', offline + 'later_0']) assert.ok(compressed(path), path)
  intact()

  // It starts once the Mac is unused and plugged in, and stops as soon as someone returns.
  for (let n = 7000; n < 7800; n++) write(js + n + '_0', text(n))
  const pidFile = join(root, 'compress.pid')
  api.compressCachesWhenAway()
  tick(60000)
  powerMonitor.idle = 299
  tick(60000)
  powerMonitor.idle = 900
  powerMonitor.onBatteryPower = true
  tick(60000)
  assert.ok(!fs.existsSync(pidFile))
  powerMonitor.onBatteryPower = false
  tick(60000)
  const first = fs.readFileSync(pidFile, 'utf8')
  tick(60000)
  tick(2000)
  assert.equal(fs.readFileSync(pidFile, 'utf8'), first)
  for (let i = 0; i < 1000 && !fs.existsSync(join(root, '.compressing/files')); i++) await new Promise(ok => setTimeout(ok, 5))
  powerMonitor.idle = 0
  tick(2000)
  const settled = async () => { for (let i = 0; i < 3000 && fs.existsSync(pidFile); i++) await new Promise(ok => setTimeout(ok, 10)); await new Promise(ok => setTimeout(ok, 50)) }
  await settled()
  assert.ok(!fs.existsSync(join(root, '.compressing')) && !fs.existsSync(join(root, '.compressed-live')) && timers.size === 1)
  intact()
  powerMonitor.idle = 900
  tick(60000)
  await settled()
  assert.ok(compressed(js + '7000_0') && compressed(js + '7799_0') && fs.existsSync(join(root, '.compressed-live')))
  intact()
  tick(60000)
  assert.ok(!fs.existsSync(pidFile), 'Once a day is enough')
  // The cutoff is two days old, so the next run is due a day later.
  fs.utimesSync(join(root, '.compressed-live'), now - 3.1 * day, now - 3.1 * day)
  tick(60000)
  assert.ok(fs.existsSync(pidFile))
  api.stopCompressingCaches()
  await settled()

  // A stale number never stops somebody else's process.
  fs.writeFileSync(join(root, 'compress.pid'), String(process.pid))
  api.stopCompressingCaches()
  app.isPackaged = false
  api.compressCachesAfterQuit()
  assert.ok(!fs.existsSync(join(root, 'compress.pid')))
  fs.rmSync(outside, { recursive: true })
  console.log('Cache compression kept every byte, skipped files in use, databases and the HTTP cache, and stopped cleanly')
}
main().catch(error => {
  console.error(error)
  process.exitCode = 1
  powerMonitor.idle = 0
  api.stopCompressingCaches()
}).finally(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 }))
