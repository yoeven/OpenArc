// Explicit external smoke test. The public Shaka demo and test license server see the test requests.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as wait } from 'node:timers/promises'
import { assertFreePorts, assertTestDebugger, assertTestLaunch, assertTestProfile, testProcess } from './test-profile.mjs'

const [, , target, flag] = process.argv
if (!target || flag !== '--public-sample') throw Error('Usage: node protected-playback.mjs /path/to/OpenArc.app --public-sample')
const bundle = assertTestLaunch(target)
const prefix = join(tmpdir(), 'oa-protected-')
assertTestProfile(prefix)
const root = mkdtempSync(prefix)
const profile = join(root, 'profile')
assertTestProfile(profile)
mkdirSync(profile)
process.env.OA_PROFILE = profile
const downloadPath = join(profile, 'downloads')
mkdirSync(downloadPath)
writeFileSync(join(profile, 'state.json'), JSON.stringify({ settings: {
  warnBeforeQuit: false, onboarded: true, littleArcGlobalShortcut: false, autoUpdate: false, autoPip: false, searchSuggestions: false, downloadPath
} }))
const listen = async (server) => {
  await new Promise((ok, fail) => server.once('error', fail).listen(0, '127.0.0.1', ok))
  return server.address().port
}
const socket = createServer()
const port = String(await listen(socket))
await new Promise(done => socket.close(done))
const env = { ...process.env, OA_PORT: port }
let launchRequested = false
let browserPid
let cleanup
const evaluate = (match, js, timeout = 65_000) => {
  if (cleanup || assertTestDebugger(port).pid !== browserPid) throw Error('Isolated browser changed')
  return JSON.parse(execFileSync(process.execPath, [join(import.meta.dirname, 'cdp-eval.mjs'), match, js], {
    env: { ...env, OA_TEST_BROWSER_PID: String(browserPid) }, encoding: 'utf8', timeout
  }))
}
const action = (...args) => evaluate('view=shell', 'window.openarc.invoke(...' + JSON.stringify(args) + ').then(r => r ?? true)')
const component = () => evaluate('view=shell', 'window.openarc.invoke("browser.info").then(info => info.widevine)')
let loads = 0
let firstRequest
const server = createServer((req, res) => {
  if (req.url !== '/sample') return res.writeHead(404).end()
  firstRequest ??= Date.now()
  res.writeHead(200, {
    'Content-Type': 'text/html',
    'Cache-Control': 'no-store',
    'Content-Security-Policy': "default-src 'none'; script-src https://cdn.jsdelivr.net; media-src blob:; connect-src https://storage.googleapis.com https://cwip-shaka-proxy.appspot.com"
  })
  res.end(`<!doctype html><title>Protected sample ${++loads}</title>
    <video muted playsinline></video>
    <script src="https://cdn.jsdelivr.net/npm/shaka-player@4.15.12/dist/shaka-player.compiled.js"
      crossorigin="anonymous" integrity="sha384-kQ1fdX85GRbelqwSKE5624FBIShXcPFMqVD+hYK8LpH291KoP9ReBTnuIHHPmV6u"></script>`)
})
const url = 'http://127.0.0.1:' + await listen(server) + '/sample'
const ready = async title => {
  for (let i = 0; i < 160; i++) {
    try {
      const { pid } = assertTestDebugger(port)
      browserPid ??= pid
      if (pid !== browserPid || cleanup) throw Error('Isolated browser changed')
      const tabs = await (await fetch('http://127.0.0.1:' + port + '/json/list', { redirect: 'error', signal: AbortSignal.timeout(900) })).json()
      if (tabs.some(t => title ? t.url === url && t.title === title : t.url.includes('view=shell')) &&
          evaluate(title ? url : 'view=shell', title ? 'document.readyState === "complete"' : '!!window.openarc')) return
    } catch {}
    await wait(200)
  }
  throw Error('Test page failed to load')
}

// Check the public player state only. Never log license data or record audio/video.
async function probe() {
  const video = document.querySelector('video')
  if (!window.shaka) return { error: 'Demo player unavailable' }
  shaka.polyfill.installAll()
  const player = new shaka.Player()
  const delay = ms => new Promise(done => setTimeout(done, ms))
  let callback
  let first
  let latest
  const onFrame = (_, { presentedFrames, mediaTime }) => {
    latest = { presentedFrames, mediaTime }
    first ??= latest
    callback = video.requestVideoFrameCallback(onFrame)
  }
  try {
    await player.attach(video)
    player.configure({ drm: { servers: { 'com.widevine.alpha': 'https://cwip-shaka-proxy.appspot.com/no_auth' } } })
    await player.load('https://storage.googleapis.com/shaka-demo-assets/sintel-widevine/dash.mpd')
    callback = video.requestVideoFrameCallback(onFrame)
    await video.play()
    for (let i = 0; i < 60 && video.currentTime < 6; i++) await delay(250)
    const { totalVideoFrames, droppedVideoFrames } = video.getVideoPlaybackQuality()
    const frames = totalVideoFrames - droppedVideoFrames
    const presented = first ? latest.presentedFrames - first.presentedFrames + 1 : 0
    const advanced = first && latest.mediaTime > first.mediaTime
    const system = player.keySystem()
    const usable = Object.values(player.getKeyStatuses()).includes('usable')
    const passed = system === 'com.widevine.alpha' && usable && video.currentTime >= 5 && frames >= 75 && presented >= 75 && advanced
    return { system, usable, frames, dropped: droppedVideoFrames, presented, seconds: +video.currentTime.toFixed(1), passed }
  } catch (err) {
    return { error: err.code || err.name }
  } finally {
    if (callback !== undefined) video.cancelVideoFrameCallback(callback)
    video.pause()
    await player.destroy()
  }
}

async function closeTest() {
  server.close()
  server.closeAllConnections()
  if (!launchRequested) return
  const currentPid = () => testProcess({ profile, cdp: port })?.pid
  // Launch Services can return before the isolated process is visible.
  for (let i = 0; !browserPid && i < 20; i++) {
    browserPid = currentPid()
    if (!browserPid) await wait(100)
  }
  if (!browserPid || currentPid() !== browserPid) return
  try {
    process.kill(browserPid, 'SIGTERM')
  } catch (error) {
    if (error.code !== 'ESRCH') throw error
  }
  for (let i = 0; i < 40 && currentPid() === browserPid; i++) await wait(100)
  if (currentPid() === browserPid) throw Error('Isolated browser did not quit: ' + browserPid)
}

const stop = () => cleanup ??= closeTest()
console.log(root)
try {
  await assertFreePorts(port)
  for (const [signal, code] of [['SIGINT', 130], ['SIGTERM', 143]]) {
    process.on(signal, () => stop().catch(console.error).finally(() => process.exit(code)))
  }
  const started = Date.now()
  launchRequested = true
  execFileSync('open', ['-g', '-n', '--env', 'OA_TEST_WINDOW=desktop', '--stderr', join(root, 'log'), '-a', bundle, '--args',
    '--oa-isolated-test', '--use-mock-keychain', '--user-data-dir=' + profile, '--remote-debugging-port=' + port,
    '--disable-backgrounding-occluded-windows', '--disable-renderer-backgrounding', '--mute-audio'], { timeout: 15000 })
  await ready()
  const tabId = action('tab.new', { url })
  await ready('Protected sample 1')
  // The first capability query can wait for the CDM. It must not hold the shell or navigate the page.
  const sample = () => evaluate(url, '(' + probe.toString() + ')()', 16 * 60_000)
  const probing = Date.now()
  const cold = sample()
  console.log('Cold page', { ...cold, navigationMs: firstRequest - started, probeMs: Date.now() - probing, component: component() })
  assert.equal(loads, 1, 'Browser reloaded the sample without a user action')
  if (cold.error === 6001) {
    const deadline = Date.now() + 30_000
    while (!component()?.startsWith('Installed') && Date.now() < deadline) await wait(1000)
    if (component()?.startsWith('Installed')) {
      action('tab.reload', { tabId })
      await ready('Protected sample 2')
      console.log('Diagnostic playback after manual reload', sample())
    } else console.log('Unavailable component', component())
  }
  assert.equal(cold.passed, true, 'No confirmed protected playback on the first document')
} finally {
  await stop()
}
