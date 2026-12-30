// Launches an isolated OpenArc instance several times and reports the launch timeline, memory per process and store.diff cost.
// Usage: node perf-launch.mjs <dev|path/to/extracted-app-dir> [runs=5]
//        dev runs out/ of this repo; an app dir (package.json + out/, e.g. an extracted app.asar of an older build) runs with the same Electron binary.
// Env:   OA_PORT (CDP, default 9461), OA_INSPECT (main process, default 9462), OA_PROFILE (fresh empty directory under tmpdir),
//        OA_SEED (synthetic state.json in a separate temporary directory), OA_JSON (write the raw runs to this file)
//        OA_COLD_START=1 (fresh onboarding profile per run under OA_PROFILE, no seed or warmup),
//        OA_DELAY_CDM=1 (simulate a 2500 ms Widevine wait in the isolated development process)
// By default the first launch warms the caches and is not counted. Timings are ms after the process was spawned.
import { execFileSync, spawn } from 'node:child_process'
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { assertFreePorts, assertPortOwner, assertTestLaunch, assertTestProfile, testProcess } from './test-profile.mjs'

const [, , target = 'dev', runsArg = '5'] = process.argv
const runs = Number(runsArg)
const port = process.env.OA_PORT ?? '9461'
const inspect = process.env.OA_INSPECT ?? '9462'
const coldStart = process.env.OA_COLD_START === '1'
const delayCDM = process.env.OA_DELAY_CDM === '1'
const repo = resolve(dirname(fileURLToPath(import.meta.url)), '../../../..')
assertTestLaunch()
if (!Number.isSafeInteger(runs) || runs <= 0) throw Error('Choose a positive number of runs')
if (coldStart && process.env.OA_SEED) throw Error('OA_COLD_START requires an empty profile. Remove OA_SEED.')
if (resolve(target).endsWith('.app')) throw Error('Production fuses disable the inspector. Pass a development or extracted app directory.')
const entry = join(target === 'dev' ? repo : resolve(target), 'out/main/index.js')
if (!existsSync(entry)) throw Error('Missing OpenArc build at ' + entry)
await assertFreePorts(port, inspect)
const prefix = join(tmpdir(), 'openarc-perf-')
assertTestProfile(process.env.OA_PROFILE ?? prefix)
const root = process.env.OA_PROFILE ?? mkdtempSync(prefix)
assertTestProfile(root)
mkdirSync(root, { recursive: true, mode: 0o700 })
if (readdirSync(root).length) throw Error('Use a fresh, empty profiling directory')
let state = {}
if (process.env.OA_SEED) {
  const seed = resolve(process.env.OA_SEED)
  assertTestProfile(dirname(seed))
  const stat = lstatSync(seed)
  if (!stat.isFile() || stat.nlink !== 1 || stat.uid !== process.getuid()) throw Error('Expected a synthetic state file')
  state = JSON.parse(readFileSync(seed, 'utf8'))
}
const serialized = coldStart ? null : JSON.stringify({ ...state, settings: { ...state.settings, downloadPath: join(root, 'home', 'Downloads'), warnBeforeQuit: false, onboarded: true } })

// Pausing on the first line distorts the launch timeline. Isolate the app before its first import instead.
function start({ profile, home, downloads, port, inspect, entry, coldStart, delayCDM }) {
  const { app, dialog, Notification, safeStorage, systemPreferences } = require('electron')
  const fs = require('node:fs')
  const cli = app.commandLine
  if (!cli.hasSwitch('oa-isolated-test') || !cli.hasSwitch('use-mock-keychain') || process.env.OA_TEST_WINDOW !== 'desktop' ||
      cli.getSwitchValue('user-data-dir') !== profile || cli.getSwitchValue('remote-debugging-port') !== port ||
      !(cli.getSwitchValue('inspect') === inspect || process.debugPort === Number(inspect) || process.argv.includes('--inspect=' + inspect)) ||
      fs.realpathSync(app.getPath('userData')) !== fs.realpathSync(profile)) throw Error('Unexpected profiling process')
  // Also protect comparisons with extracted builds that predate the test-only paths in index.ts.
  if (coldStart) {
    if (fs.existsSync(profile + '/state.json')) throw Error('Unexpected saved state during cold start')
    fs.mkdirSync(downloads, { recursive: true })
  }
  app.setPath('home', home)
  app.setPath('downloads', downloads)
  safeStorage.isEncryptionAvailable = () => false
  safeStorage.encryptString = safeStorage.decryptString = () => { throw Error('No vault in performance fixtures') }
  safeStorage.isAsyncEncryptionAvailable = async () => false
  safeStorage.encryptStringAsync = safeStorage.decryptStringAsync = async () => { throw Error('No vault in performance fixtures') }
  // Comparisons may load an older build that defaults to a platform client identity.
  app.prependListener('select-client-certificate', (event, _wc, _host, _choices, reply) => {
    if (event.defaultPrevented) return
    event.preventDefault()
    reply()
  })
  systemPreferences.canPromptTouchID = () => false
  systemPreferences.promptTouchID = async () => { throw Error('No biometric prompts in performance fixtures') }
  systemPreferences.askForMediaAccess = async () => false
  Notification.prototype.show = () => {}
  dialog.showMessageBox = async () => ({ response: 1, checkboxChecked: false })
  dialog.showMessageBoxSync = () => 1
  dialog.showErrorBox = () => {}
  app.on('web-contents-created', (_event, wc) => wc.setAudioMuted(true))
  if (delayCDM) {
    if (app.isPackaged) throw Error('Simulated CDM readiness requires a development process')
    const { components } = require('electron')
    Object.defineProperty(components, 'whenReady', { value: () => new Promise(resolve => setTimeout(() => resolve([]), 2500)) })
  }
  fs.writeFileSync(profile + '/perf-' + process.pid + '.ready', '', { flag: 'wx' })
  require(entry)
}

function prepare(profile) {
  assertTestProfile(profile)
  const home = join(profile, 'home')
  const downloads = join(home, 'Downloads')
  if (!coldStart) mkdirSync(downloads, { recursive: true })
  // Keep the bootstrap outside a cold profile so it is empty at spawn.
  const bootstrap = coldStart ? profile + '.cjs' : join(profile, 'perf-start.cjs')
  const config = JSON.stringify({ profile, home, downloads, port, inspect, entry, coldStart, delayCDM })
  writeFileSync(bootstrap, `try { (${start})(${config}) } catch (e) { console.error(e)\n process.exit(1) }`, { flag: 'wx' })
  return { profile, bootstrap }
}

const warm = coldStart ? null : prepare(root)

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

async function targets(pid, p) {
  assertPortOwner(pid, p)
  const response = await fetch(`http://127.0.0.1:${p}/json/list`, { signal: AbortSignal.timeout(1000), redirect: 'error' })
  if (!response.ok) throw Error('Debugger target list unavailable')
  return response.json()
}

async function connect(pid, p, url) {
  if (new URL(url).origin !== 'ws://127.0.0.1:' + p) throw Error('Unexpected debugger endpoint')
  assertPortOwner(pid, p)
  const ws = new WebSocket(url)
  await new Promise((r, j) => {
    const timer = setTimeout(() => {
      j(Error('Debugger connection timed out'))
      ws.close()
    }, 5000)
    ws.addEventListener('open', () => {
      clearTimeout(timer)
      r()
    })
    ws.addEventListener('error', () => {
      clearTimeout(timer)
      j(Error('Debugger connection failed'))
    })
  })
  let id = 0
  const pending = new Map()
  ws.addEventListener('message', (m) => {
    const d = JSON.parse(m.data)
    const request = pending.get(d.id)
    if (!request) return
    pending.delete(d.id)
    clearTimeout(request.timer)
    if (d.error || d.result?.exceptionDetails) request.reject(Error('Could not evaluate profile measurement'))
    else request.resolve(d.result?.result?.value)
  })
  ws.addEventListener('close', () => {
    for (const request of pending.values()) {
      clearTimeout(request.timer)
      request.reject(Error('Debugger disconnected'))
    }
    pending.clear()
  })
  return {
    eval: (expression) =>
      new Promise((resolve, reject) => {
        const key = ++id
        const timer = setTimeout(() => {
          pending.delete(key)
          reject(Error('Profile measurement timed out'))
        }, 10000)
        pending.set(key, { resolve, reject, timer })
        ws.send(JSON.stringify({ id, method: 'Runtime.evaluate', params: { expression, awaitPromise: true, returnByValue: true } }))
      }),
    close: () => ws.close()
  }
}

const MARKS = `JSON.stringify(Object.fromEntries(performance.getEntriesByType('mark').filter((m) => m.name.startsWith('oa:')).map((m) => [m.name.slice(3), performance.timeOrigin + m.startTime])))`
const PROCESSES = `(() => {
  const { app, webContents } = process.mainModule.require('electron')
  const label = (url) => (/[?&]hud=(\\w+)/.exec(url) ? 'hud-' + /[?&]hud=(\\w+)/.exec(url)[1] : /[?&]view=(\\w+)/.exec(url)?.[1] ?? (url.startsWith('chrome-extension:') ? 'extension' : 'page'))
  const byPid = {}
  for (const wc of webContents.getAllWebContents()) (byPid[wc.getOSProcessId()] ??= []).push(label(wc.getURL()))
  return JSON.stringify(app.getAppMetrics().map((m) => ({ pid: m.pid, name: m.type === 'Tab' ? (byPid[m.pid] ?? ['renderer']).join('+') : m.serviceName || m.name || m.type, mb: m.memory.workingSetSize / 1024 })))
})()`
/** Physical footprint per pid in MB (what Activity Monitor shows as Memory); the working set also counts shared framework pages. */
function footprints() {
  const out = {}
  const unit = { K: 1 / 1024, M: 1, G: 1024 }
  for (const line of execFileSync('top', ['-l', '1', '-stats', 'pid,mem'], { encoding: 'utf8' }).split('\n')) {
    const m = /^(\d+)\s+(\d+)([KMG])/.exec(line.trim())
    if (m) out[m[1]] = Number(m[2]) * unit[m[3]]
  }
  return out
}

const DIFF = `JSON.stringify(globalThis.oaPerf?.diff ?? null)`

async function diffCost(main, trigger) {
  const before = JSON.parse(await main.eval(DIFF))
  if (!before) return null
  await trigger()
  await sleep(300)
  const after = JSON.parse(await main.eval(DIFF))
  const count = after.count - before.count
  return count ? { count, msEach: (after.ms - before.ms) / count } : null
}

async function launch() {
  await assertFreePorts(port, inspect)
  assertTestProfile(root)
  const { profile, bootstrap } = warm ?? prepare(mkdtempSync(join(root, 'run-')))
  assertTestProfile(profile)
  if (coldStart) {
    if (readdirSync(profile).length) throw Error('Expected an empty cold-start profile')
  } else writeFileSync(join(profile, 'state.json'), serialized)
  const bin = join(repo, 'node_modules/electron/dist/Electron.app/Contents/MacOS/Electron')
  const args = [bootstrap, '--oa-isolated-test', '--use-mock-keychain', `--user-data-dir=${profile}`, `--remote-debugging-port=${port}`, `--inspect=${inspect}`, '--disable-backgrounding-occluded-windows', '--disable-renderer-backgrounding']
  const env = { ...process.env, OA_TEST_WINDOW: 'desktop' }
  for (const key of ['ELECTRON_RENDERER_URL', 'ELECTRON_RUN_AS_NODE', 'NODE_OPTIONS', 'NODE_PATH']) delete env[key]
  const spawned = Date.now()
  const child = spawn(bin, args, { env, stdio: ['ignore', 'ignore', 'pipe'] })
  let error = ''
  let measured = false
  child.on('error', err => { error = err.message })
  child.stderr.on('data', data => { error = (error + data).slice(-1000) })
  const exited = new Promise(resolve => {
    child.once('exit', resolve)
    child.once('error', resolve)
  })
  const stopChild = () => {
    if (child.pid && child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
  }
  process.once('SIGINT', stopChild)
  process.once('SIGTERM', stopChild)
  const connected = []
  const open = async (p, target) => {
    if (!target || child.exitCode !== null || child.signalCode !== null) throw Error('Missing profiling target')
    const conn = await connect(child.pid, p, target.webSocketDebuggerUrl)
    connected.push(conn)
    return conn
  }
  try {
    const ready = join(profile, 'perf-' + child.pid + '.ready')
    for (let i = 0; i < 100 && !existsSync(ready); i++) {
      if (!child.pid || child.exitCode !== null || child.signalCode !== null) break
      await sleep(100)
    }
    if (!existsSync(ready)) throw Error('Profiling process did not initialize. ' + error)
    if (testProcess({ profile, cdp: port, inspect })?.pid !== child.pid) throw Error('Wrong browser process')
    const main = await open(inspect, (await targets(child.pid, inspect))[0])
    const identity = `process.pid === ${child.pid} && process.env.OA_TEST_WINDOW === 'desktop' &&
      process.mainModule.require('electron').app.commandLine.getSwitchValue('user-data-dir') === ${JSON.stringify(profile)} &&
      process.mainModule.require('electron').app.commandLine.getSwitchValue('remote-debugging-port') === '${port}' &&
      process.mainModule.require('electron').app.commandLine.hasSwitch('oa-isolated-test') &&
      process.mainModule.require('electron').app.commandLine.hasSwitch('use-mock-keychain')`
    if (!await main.eval(identity)) throw Error('Unexpected inspector identity')
    let marks = {}
    for (let i = 0; i < 200; i++) {
      marks = JSON.parse(await main.eval(MARKS))
      if (marks['first-tab-dom-ready']) break
      // A blank window has no tab to wait for.
      if (marks['shell-loaded'] && !marks['first-slots'] && Date.now() - marks['shell-loaded'] > 3000) break
      await sleep(100)
    }
    await sleep(4000)
    if (coldStart || delayCDM) marks = JSON.parse(await main.eval(MARKS))
    const pages = await targets(child.pid, port)
    const shell = await open(port, pages.find(t => /^openarc:\/\/ui\/\?view=(shell|little)(&|$)/.test(t.url)))
    if (coldStart && !await shell.eval(`window.openarc.invoke('state.get').then(state => state.settings.onboarded === false)`)) throw Error('Cold start skipped onboarding')
    const paint = JSON.parse(await shell.eval(`JSON.stringify(Object.fromEntries([...performance.getEntriesByType('paint'), ...performance.getEntriesByName('oa:state'), ...performance.getEntriesByName('oa:slots'), { name: 'start', startTime: 0 }].map((p) => [p.name.replace('oa:', ''), performance.timeOrigin + p.startTime])))`))
    for (const [name, at] of Object.entries(paint)) marks[`shell-${name}`] = at
    const processes = JSON.parse(await main.eval(PROCESSES))
    const footprint = footprints()
    for (const p of processes) p.footprint = footprint[p.pid] ?? null
    const launchDiff = JSON.parse(await main.eval(DIFF))

    const diff = {}
    if (!coldStart) diff.update = await diffCost(main, () => shell.eval(`(async () => { for (let i = 0; i < 40; i++) { await window.openarc.invoke('settings.update', {}); await new Promise((r) => setTimeout(r, 15)) } })()`))
    const tab = pages.find(x => x.type === 'page' && /^https?:/.test(x.url))
    if (!coldStart && tab) {
      const pageConn = await open(port, tab)
      diff.tabPatch = await diffCost(main, () => pageConn.eval(`(async () => { const title = document.title; for (let i = 0; i < 40; i++) { document.title = title + ' ' + i; await new Promise((r) => setTimeout(r, 15)) } document.title = title })()`))
    }
    if (!await main.eval(`(${identity}) && !!setTimeout(() => process.mainModule.require('electron').app.exit(0), 100)`)) throw Error('Profiling process changed')
    measured = true
    return { timeline: Object.fromEntries(Object.entries(marks).map(([k, v]) => [k, v - spawned])), processes, launchDiff, diff }
  } catch (err) {
    stopChild()
    throw err
  } finally {
    for (const conn of connected) conn.close()
    const timer = setTimeout(stopChild, 5000)
    const code = await exited
    clearTimeout(timer)
    child.stderr.destroy()
    process.off('SIGINT', stopChild)
    process.off('SIGTERM', stopChild)
    if (measured && code !== 0) throw Error('Profiling process did not exit cleanly')
  }
}

const median = (xs) => {
  const s = xs.filter((x) => typeof x === 'number' && !Number.isNaN(x)).sort((a, b) => a - b)
  return s.length ? (s.length % 2 ? s[(s.length - 1) / 2] : (s[s.length / 2 - 1] + s[s.length / 2]) / 2) : null
}
const fmt = (x, digits = 0) => (x === null || x === undefined ? '-' : x.toFixed(digits))

if (!coldStart) await launch()
const results = []
for (let i = 0; i < runs; i++) results.push(await launch())
if (process.env.OA_JSON) writeFileSync(process.env.OA_JSON, JSON.stringify(results, null, 1))

const ORDER = ['entry', 'ready', 'store-loaded', 'profiles-ready', 'setup-done', 'widevine', 'window-created', 'shell-start', 'shell-loaded', 'window-shown', 'shell-state', 'shell-slots', 'slots-received', 'first-slots', 'shell-first-paint', 'first-tab-committed', 'first-tab-dom-ready']
if (coldStart || delayCDM) ORDER.splice(ORDER.indexOf('shell-first-paint') + 1, 0, 'shell-first-contentful-paint')
if (coldStart) console.log('Cold start, fresh onboarding profile per run')
if (delayCDM) console.log('Synthetic Widevine readiness after 2500 ms')
console.log(`\n${target} — median of ${runs} launches (min–max), ms after spawn`)
for (const name of ORDER) {
  const xs = results.map((r) => r.timeline[name]).filter((x) => x !== undefined)
  if (xs.length) console.log(`  ${name.padEnd(22)} ${fmt(median(xs)).padStart(6)}  (${fmt(Math.min(...xs))}–${fmt(Math.max(...xs))})`)
}
console.log('\nmemory, MB (median)          footprint  working set')
const names = [...new Set(results.flatMap((r) => r.processes.map((p) => p.name)))]
const sum = (name, key) => median(results.map((r) => r.processes.filter((p) => p.name === name).reduce((a, p) => a + (p[key] ?? 0), 0)))
const total = { footprint: 0, mb: 0 }
for (const name of names) {
  total.footprint += sum(name, 'footprint') ?? 0
  total.mb += sum(name, 'mb') ?? 0
  console.log(`  ${name.slice(0, 26).padEnd(26)} ${fmt(sum(name, 'footprint'), 0).padStart(9)}  ${fmt(sum(name, 'mb'), 0).padStart(11)}`)
}
console.log(`  ${'total'.padEnd(26)} ${fmt(total.footprint, 0).padStart(9)}  ${fmt(total.mb, 0).padStart(11)}`)
console.log('\nstore.diff')
console.log(`  during launch          ${fmt(median(results.map((r) => r.launchDiff?.count)))} calls, ${fmt(median(results.map((r) => r.launchDiff?.ms)), 1)} ms total`)
console.log(`  per generic update     ${fmt(median(results.map((r) => r.diff.update?.msEach)), 3)} ms`)
console.log(`  per tab patch          ${fmt(median(results.map((r) => r.diff.tabPatch?.msEach)), 3)} ms`)
