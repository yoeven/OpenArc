// Opt in only after approval. No audio, video or screen pixels leave the native stream.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as wait } from 'node:timers/promises'
import { assertFreePorts, assertTestLaunch, assertTestProfile, testProcess, waitForTestWindow } from './test-profile.mjs'

const [, , target, mode, ...extra] = process.argv
if (!target || extra.length || !['--denial-only', '--local-devices', '--local-pair', '--local-screen', '--local-screen-audio', '--notification-recovery', '--notification-click'].includes(mode)) {
  throw Error('Usage: node packaged-media.mjs /path/to/OpenArc.app --denial-only|--local-devices|--local-pair|--local-screen|--local-screen-audio|--notification-recovery|--notification-click')
}
const systemAudio = mode === '--local-screen-audio'
const monitor = mode === '--local-screen' || systemAudio
const bundle = assertTestLaunch(target)
execFileSync('/usr/bin/codesign', ['--verify', '--deep', '--strict', bundle])
if (systemAudio) assert.ok(execFileSync('/usr/bin/plutil', ['-extract', 'NSAudioCaptureUsageDescription', 'raw', join(bundle, 'Contents', 'Info.plist')], { encoding: 'utf8' }).trim())
const prefix = join(tmpdir(), 'oa-local-media-')
assertTestProfile(prefix)
const root = mkdtempSync(prefix)
const profile = join(root, 'profile')
assertTestProfile(profile)
mkdirSync(profile)
process.env.OA_PROFILE = profile
const settings = { onboarded: true, warnBeforeQuit: false, autoUpdate: false, littleArcGlobalShortcut: false, searchSuggestions: false }
writeFileSync(join(profile, 'state.json'), JSON.stringify({ settings }), { flag: 'wx' })
const listen = async server => {
  await new Promise((ok, fail) => server.once('error', fail).listen(0, '127.0.0.1', ok))
  return server.address().port
}
const reservation = createServer()
const port = await listen(reservation)
await new Promise(done => reservation.close(done))
const documentServer = createServer((req, res) => {
  if (req.url !== '/local') return res.writeHead(404).end()
  res.writeHead(200, { 'content-type': 'text/html', 'content-security-policy': "default-src 'none'; frame-ancestors 'none'", 'cache-control': 'no-store' })
  res.end('<!doctype html><title>OpenArc local permission check</title>')
})
const url = 'http://127.0.0.1:' + await listen(documentServer) + '/local'
const until = async (probe, name) => {
  const deadline = performance.now() + 12000
  while (performance.now() < deadline) {
    const result = await probe()
    if (result) return result
    await wait(100)
  }
  throw Error('Timed out waiting for ' + name)
}

const connections = []
let launchRequested = false
let browserPid
let browser
let cleanup
async function connect(matches) {
  const ws = await until(async () => {
    const instance = await browser.inspect()
    if (instance.pid !== browserPid || cleanup) throw Error('Isolated browser changed')
    const tab = instance.targets.find(t => matches(t.url))
    if (tab) return instance.connect(tab)
  }, 'isolated page')
  connections.push(ws)
  await new Promise((ok, fail) => {
    const timer = setTimeout(() => fail(Error('Isolated debugger did not open')), 5000)
    ws.onopen = () => {
      clearTimeout(timer)
      ok()
    }
    ws.onerror = () => {
      clearTimeout(timer)
      fail(Error('Isolated debugger connection failed'))
    }
  })
  let id = 0
  const send = (method, params) => new Promise((resolve, reject) => {
    const current = ++id
    const timer = setTimeout(() => reject(Error('No reply to ' + method)), 10000)
    ws.onmessage = event => {
      const msg = JSON.parse(event.data)
      if (msg.id !== current) return
      clearTimeout(timer)
      if (msg.error || msg.result?.exceptionDetails) return reject(Error('Page failed ' + method))
      resolve(msg.result)
    }
    ws.send(JSON.stringify({ id: current, method, params }))
  })
  const evaluate = async expression => (await send('Runtime.evaluate', { expression, userGesture: true, returnByValue: true, awaitPromise: true })).result.value
  return { send, evaluate }
}

// These functions execute in the signed app. No recording, playback, peer connection or canvas.
function request(kind, expected) {
  if (location.href !== expected) throw Error('Local test document changed')
  window.outcome = null
  const media = navigator.mediaDevices
  const settings = { video: kind !== 'microphone', audio: kind === 'microphone' || kind === 'combined' || kind === 'screen-audio' }
  const stream = kind === 'screen' || kind === 'screen-audio' ? media.getDisplayMedia(settings) : media.getUserMedia(settings)
  stream.then(async s => {
    const tracks = s.getTracks()
    try {
      let delivered
      if (kind === 'screen-audio') {
        // Frame counters advance even when the desktop is quiet.
        const audio = s.getAudioTracks()[0]
        const initial = audio?.stats.deliveredFrames
        const end = performance.now() + 1000
        while (audio?.readyState === 'live' && performance.now() < end) {
          await new Promise(resolve => setTimeout(resolve, 50))
          delivered = audio.stats.deliveredFrames - initial
          if (delivered > 0) break
        }
      }
      const live = tracks.every(t => t.readyState === 'live')
      const { displaySurface, width, height } = s.getVideoTracks()[0]?.getSettings() ?? {}
      window.outcome = { live, kinds: tracks.map(t => t.kind), displaySurface, width, height, delivered }
    } catch (error) {
      window.outcome = { error: error.name }
    } finally {
      for (const track of tracks) track.stop()
      if (window.outcome) window.outcome.ended = tracks.every(t => t.readyState === 'ended')
    }
  }, err => { window.outcome = { error: err.name } })
}

async function run() {
  const shell = await connect(s => s.startsWith('openarc://ui/?view=shell'))
  const overlay = await connect(s => s.startsWith('openarc://ui/?view=overlay'))
  await until(() => shell.evaluate('!!window.openarc'), 'browser bridge')
  const invoke = (...args) => shell.evaluate('window.openarc.invoke(...' + JSON.stringify(args) + ')')
  const tabId = await invoke('tab.new', { url })
  const page = await connect(s => s === url)
  await page.send('Emulation.setFocusEmulationEnabled', { enabled: true })
  await until(() => page.evaluate('document.readyState === "complete" && document.hasFocus()'), 'focused local document')
  const start = kind => page.evaluate('(' + request.toString() + ')(...' + JSON.stringify([kind, url]) + ')')
  const result = () => until(() => page.evaluate('window.outcome'), 'permission decision')
  const click = async (label, selector = 'button') => {
    const button = `[...document.querySelectorAll(${JSON.stringify(selector)})].find(b => !b.disabled && b.offsetWidth && ${label ? 'b.textContent.trim() === ' + JSON.stringify(label) : 'true'})`
    await until(() => overlay.evaluate('!!' + button), label || 'monitor')
    await wait(250)
    assert.equal(await page.evaluate('location.href'), url)
    const owner = monitor ? '#share-heading bdi' : mode === '--notification-recovery' ? '#permission-description bdi' : '#site-request bdi'
    const requester = mode === '--notification-recovery' ? new URL(url).host : new URL(url).origin
    const point = await overlay.evaluate(`(() => {
      if (document.querySelector(${JSON.stringify(owner)})?.textContent !== ${JSON.stringify(requester)}) throw Error('Unexpected requester')
      const r = ${button}.getBoundingClientRect()
      return { x:r.x+r.width/2, y:r.y+r.height/2 }
    })()`)
    for (const type of ['mousePressed', 'mouseReleased']) await overlay.send('Input.dispatchMouseEvent', { type, ...point, button: 'left', clickCount: 1 })
    await wait(200)
  }
  if (monitor) {
    await start(systemAudio ? 'screen-audio' : 'screen')
    await click('Entire Screen')
    const monitorStatus = () => until(() => overlay.evaluate('document.querySelector(".share-access")?.innerText || (document.querySelector(".share-sources button") && "ready")'), 'monitor access')
    let status = await monitorStatus()
    // A locked desktop may grant access but return no sources. The first empty list offers Retry.
    if (status.includes('No sources available')) {
      assert.ok(status.includes('Retry'))
      assert.ok(await overlay.evaluate('[...document.querySelectorAll("button")].some(b => b.textContent.trim() === "Share" && b.disabled)'))
      await click('Retry')
      status = await monitorStatus()
      console.log('Empty monitor list retried')
    }
    if (status !== 'ready') {
      await click('Cancel')
      assert.match(status, /Open System Settings|restricted/)
      if (!status.includes('restricted')) assert.ok(status.includes('Restart OpenArc') && status.includes('Retry'))
      assert.equal((await result()).error, 'NotAllowedError')
      console.log('Screen recovery and cancellation passed. No monitor selected.')
      if (systemAudio) throw Error('System audio was not tested because no screen was available')
      return
    }
    await click(null, '.share-panel[data-type="screen"] .share-sources button')
    assert.equal(await overlay.evaluate('!!document.querySelector(".share-dialog input:checked")'), false)
    if (systemAudio) {
      await click(null, '.share-panel[data-type="screen"] input[title="Share with system audio"]')
      assert.equal(await overlay.evaluate('!!document.querySelector(".share-dialog input:checked")'), true)
    }
    await click(systemAudio ? 'Share with Audio' : 'Share')
    const stream = await result()
    assert.equal(stream.error, undefined, 'Monitor capture failed to start')
    assert.ok(stream.live && stream.ended && stream.width && stream.height && stream.displaySurface === 'monitor')
    if (systemAudio) {
      assert.deepEqual(stream.kinds.sort(), ['audio', 'video'], 'System audio unavailable at startup')
      assert.ok(stream.delivered > 0, 'No system audio frames arrived')
      console.log('Monitor and system audio tracks live and stopped. Audio frames delivered:', stream.delivered)
      return
    }
    assert.deepEqual(stream.kinds, ['video'])
    console.log('Monitor live and stopped with no audio', stream.width, stream.height)
    return
  }
  const set = (permission, setting) => invoke('site.setPermission', { tabId, permission, setting })
  if (mode === '--notification-click') {
    // Only a real click on this document's native notice can complete the check.
    const title = 'OpenArc notification check ' + new URL(url).port
    await set('notifications', 'allow')
    try {
      const saved = (await invoke('site.permissions', { tabId })).find(row => row.permission === 'notifications')
      assert.equal(saved?.setting, 'allow')
      assert.equal(saved.systemStatus, undefined, 'Requires existing macOS notification access for OpenArc')
      await until(() => page.evaluate('Notification.permission === "granted"'), 'notification access')
      assert.equal(await page.evaluate('location.href'), url)
      await page.evaluate(`{
        const notice = window.testNotice = new Notification(${JSON.stringify(title)}, {
          body: 'Click to verify delivery to the local test tab.', silent: true, requireInteraction: true
        })
        notice.onerror = () => { window.outcome = 'error' }
        notice.onclick = event => { if (event.isTrusted) window.outcome = 'clicked' }
      }`)
      assert.equal(await page.evaluate('window.testNotice?.title'), title)
      console.log('Click only the silent macOS notification titled', title)
      const deadline = performance.now() + 120000
      while (performance.now() < deadline) {
        const outcome = await page.evaluate('window.outcome')
        if (outcome) {
          assert.equal(outcome, 'clicked')
          assert.equal(await page.evaluate('location.href'), url)
          console.log('Native notification click reached the original loopback document')
          return
        }
        await wait(250)
      }
      throw Error('No native notification click within two minutes')
    } finally {
      await page.evaluate('window.testNotice?.close()')
      await set('notifications', 'ask')
    }
  }
  if (mode === '--notification-recovery') {
    // Only exercise an existing macOS denial. Never request system access on an unconfigured Mac.
    await set('notifications', 'allow')
    const rule = async () => (await invoke('site.permissions', { tabId })).find(row => row.permission === 'notifications')
    const saved = await rule()
    assert.equal(saved?.setting, 'allow')
    assert.equal(saved.systemStatus, 'denied', 'This test requires an existing macOS notification denial. Leave system settings unchanged.')
    await until(() => page.evaluate('Notification.permission === "denied"'), 'effective notification denial')
    assert.equal(await page.evaluate('location.href'), url)
    await page.evaluate('void Notification.requestPermission().then(value => window.outcome = value)')
    await until(() => overlay.evaluate('!!document.querySelector("#permission-description")'), 'notification recovery')
    const card = await overlay.evaluate(`document.querySelector('[aria-labelledby="permission-heading"]')?.innerText`)
    for (const text of ['Allow Notifications', 'Open System Settings', 'Restart OpenArc', 'Retry', 'Cancel']) assert.ok(card?.includes(text), text)
    await click('Cancel', '[aria-labelledby="permission-heading"] button')
    assert.equal(await result(), 'denied')
    assert.equal((await rule()).setting, 'allow')
    await set('notifications', 'ask')
    await until(() => page.evaluate('Notification.permission === "default"'), 'reset notification prompt')
    console.log('Real notification denial, recovery, cancellation and site reset passed')
    const local = 'openarc://browser-settings/privacy/content/localNetwork'
    await invoke('tab.new', { url: local })
    const settings = await connect(s => s === local)
    await until(() => settings.evaluate('document.querySelectorAll("[role=radio]").length === 2'), 'local network controls')
    assert.ok(await settings.evaluate('document.body.innerText.includes("In Privacy & Security, choose Local Network")'))
    console.log('Packaged local network settings verified')
    return
  }
  const consent = async (question, answer) => {
    await until(() => overlay.evaluate(`document.querySelector('#site-request')?.textContent.includes(${JSON.stringify(question)})`), question)
    await click(answer, '[aria-labelledby="site-request"] button')
  }
  await start('combined')
  await consent('camera, microphone?', 'Not Now')
  assert.equal((await result()).error, 'NotAllowedError')
  await start('camera')
  assert.equal((await result()).error, 'NotAllowedError')
  console.log('Combined denial and repeat request passed')
  for (const kind of ['camera', 'microphone']) await set(kind, 'ask')
  if (mode !== '--local-devices' && mode !== '--local-pair') return
  for (const kind of ['camera', 'microphone']) {
    await set(kind, 'allow')
    const status = await until(() => page.evaluate(`navigator.permissions.query({name:'${kind}'}).then(p => p.state === 'prompt' ? null : p.state)`), kind + ' authorization')
    await set(kind, 'ask')
    assert.equal(status, 'granted', 'No existing ' + kind + ' permission. Device test skipped.')
    if (mode === '--local-pair') continue
    await start(kind)
    await consent('access your ' + kind + '?', 'Allow')
    const stream = await result()
    assert.ok(stream.live && stream.ended, kind + ' did not open and stop')
    assert.deepEqual(stream.kinds, [kind === 'camera' ? 'video' : 'audio'])
    await set(kind, 'ask')
    console.log(kind, 'live and stopped')
  }
  if (mode === '--local-pair') {
    // Both OS grants were checked above. Open the physical devices only once.
    await start('combined')
    await consent('camera, microphone?', 'Allow')
    const stream = await result()
    assert.ok(stream.live && stream.ended, 'Combined capture did not open and stop')
    assert.deepEqual(stream.kinds.sort(), ['audio', 'video'])
    const rows = await invoke('site.permissions', { tabId })
    const saved = () => JSON.parse(readFileSync(join(profile, 'site-permissions.json'), 'utf8'))[new URL(url).origin]
    assert.deepEqual(saved(), { camera: 'allow', microphone: 'allow' })
    for (const kind of ['camera', 'microphone']) {
      assert.equal(rows.find(row => row.permission === kind)?.setting, 'allow', kind + ' decision not saved')
      await set(kind, 'ask')
    }
    assert.equal(saved(), undefined)
    console.log('One consent saved both choices. Both tracks became live and stopped.')
  }
}

async function closeTest() {
  for (const ws of connections) ws.close()
  documentServer.close()
  documentServer.closeAllConnections()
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
  launchRequested = true
  execFileSync('open', ['-g', '-n', '--env', 'OA_TEST_WINDOW=desktop', '--stderr', join(root, 'log'), '-a', bundle, '--args', '--oa-isolated-test', '--use-mock-keychain',
    '--user-data-dir=' + profile, '--remote-debugging-port=' + port, '--disable-backgrounding-occluded-windows', '--disable-renderer-backgrounding'], { timeout: 15000 })
  browser = await waitForTestWindow(port)
  browserPid = browser.pid
  await run()
} finally {
  await stop()
}
