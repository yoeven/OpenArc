// The normal start mode opens behind other apps. The explicit start-visible mode is for test-instance.sh.
// It is opened behind everything (`open -g`), paused before its first line (--inspect-brk), and patched so that:
//   OpenArc's windows sit at desktop level (OA_TEST_WINDOW), other windows show without activating the app, focus() and app.focus() do nothing, every page is muted,
//   import sources and default downloads use a disposable home, notifications are recorded instead of shown (globalThis.__notifications),
//   message boxes are recorded and answered (globalThis.__prompts, answer = globalThis.__answer, default 1).
// Usage: node bg-instance.mjs start <cdp-port> <inspect-port> <profile-dir> [path/to/OpenArc.app]
//        node bg-instance.mjs status <cdp-port> <inspect-port> <profile-dir>
//        node bg-instance.mjs stop <profile-dir>
import { execFileSync } from 'node:child_process'
import { lstatSync, mkdirSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { assertFreePorts, assertPortOwner, assertTestLaunch, assertTestProfile, testProcess } from './test-profile.mjs'

const [, , cmd, a, b, c, appPath] = process.argv
const repo = resolve(dirname(fileURLToPath(import.meta.url)), '../../../..')
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const mainPid = (profile) => testProcess({ profile })?.pid
const stop = async (profile) => {
  const pid = mainPid(profile)
  if (!pid) return
  process.kill(pid)
  for (let i = 0; i < 20 && mainPid(profile); i++) await sleep(150)
  if (mainPid(profile) === pid) process.kill(pid, 'SIGKILL')
}

if (cmd === 'stop-visible') {
  const target = testProcess({ cdp: a, visible: true })
  if (target) {
    if (!target.visible) throw Error('Refusing to stop a background test from the visible launcher')
    if (b && b !== target.profile) throw Error('Wrong visible test profile')
    assertPortOwner(target.pid, a)
    await stop(target.profile)
  }
  process.exit(0)
}

if (cmd === 'stop-pending') {
  // After system sleep, the launcher can time out before Launch Services creates the process.
  assertTestProfile(a)
  if (!b || !c) throw Error('Expected both debugger ports for an interrupted startup')
  for (let i = 0; i < 24; i++) {
    const target = testProcess({ profile: a, cdp: b, inspect: c })
    if (target) {
      if (mainPid(a) === target.pid) await stop(a)
      break
    }
    await sleep(150)
  }
  process.exit(0)
}

if (cmd === 'stop') {
  assertTestProfile(a)
  await stop(a)
  process.exit(0)
}

const [port, inspect, profile] = [a, b, c]
assertTestProfile(profile)
if (cmd === 'status') {
  const target = testProcess({ profile, cdp: port, inspect })
  if (!target) throw Error('No matching isolated browser')
  assertPortOwner(target.pid, port)
  assertPortOwner(target.pid, inspect)
  console.log(target.pid)
  process.exit(0)
}
const visible = cmd === 'start-visible'
if (!visible && cmd !== 'start') throw Error('Expected start, stop or status')
if (visible && appPath) throw Error('Visible test mode requires the local development build')
const bundle = assertTestLaunch(appPath)
if (mainPid(profile)) throw Error('Profile is busy. Stop your own instance before restarting it.')
await assertFreePorts(port, inspect)
mkdirSync(profile, { recursive: true, mode: 0o700 })
// For disposable processes only. Never use a test key with a personal data directory.
const flags = ['--oa-isolated-test', '--use-mock-keychain', `--user-data-dir=${profile}`, `--remote-debugging-port=${port}`, `--inspect-brk=${inspect}`, '--disable-backgrounding-occluded-windows', '--disable-renderer-backgrounding']
const loopbackOnly = process.env.OA_LOOPBACK_ONLY === '1'
if (process.env.OA_TEST_CACHE_MIB) {
  const size = process.env.OA_TEST_CACHE_MIB
  if (!loopbackOnly || !['0', '512'].includes(size)) throw Error('Cache comparison requires the loopback fixture')
  flags.push('--disk-cache-size=' + (Number(size) * 1024 * 1024))
}
if (loopbackOnly) {
  if (bundle || visible) throw Error('Loopback fixtures require a background development instance')
  flags.push('--disable-background-networking', '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1', '--proxy-server=http://127.0.0.1:1', '--allow-loopback-in-peer-connection')
}
if (visible) flags.unshift('--oa-visible-test=' + port)
if (process.env.OA_FAKE_MEDIA === '1') flags.push('--use-fake-device-for-media-stream')
const log = visible ? join(profile, 'visible.log') : join(profile, '..', `oa-bg-${port}.log`)
const existing = lstatSync(log, { throwIfNoEntry: false })
if (existing && (!existing.isFile() || existing.uid !== process.getuid() || existing.nlink !== 1)) throw Error('Unsafe browser log target')
// OA_TEST_WINDOW=desktop: OpenArc's own windows open at desktop level, behind every app, and never take focus (windows.ts).
const open = ['-g', '-n', '--env', 'OA_TEST_WINDOW=desktop', '--stdout', log, '--stderr', log]
if (bundle) execFileSync('open', [...open, '-a', bundle, '--args', ...flags])
else execFileSync('open', [...open, '-a', join(repo, 'node_modules/electron/dist/Electron.app'), '--args', join(repo, 'out/main/index.js'), ...flags])

let pid
let ws
const patch = async () => {
  for (let i = 0; i < 50 && !pid; i++) {
    pid = testProcess({ profile, cdp: port, inspect })?.pid
    if (!pid) await sleep(200)
  }
  if (!pid) throw Error('Could not identify the isolated process')
  const PATCH = `(() => {
  if (process.pid !== ${pid}) throw Error('Wrong test process')
  const electron = (typeof require === 'function' ? require : process.getBuiltinModule('node:module').createRequire(process.execPath))('electron')
  const { app, dialog, Notification, safeStorage, systemPreferences } = electron
  if (!app.commandLine.hasSwitch('use-mock-keychain') || !app.commandLine.hasSwitch('oa-isolated-test')) throw Error('Expected isolated Keychain')
  if (app.commandLine.getSwitchValue('user-data-dir') !== ${JSON.stringify(profile)} || app.commandLine.getSwitchValue('remote-debugging-port') !== ${JSON.stringify(port)}) throw Error('Wrong test profile or port')
  if (${loopbackOnly}) {
    // Skip default extension installation. The store adapter also captures Node fetch before ready, outside Chromium's proxy.
    app.prependOnceListener('ready', () => { electron.net.isOnline = () => false })
    const loopbackFetch = globalThis.fetch
    globalThis.fetch = async (input, options) => {
      const url = new URL(input?.url ?? input)
      if (url.hostname !== '127.0.0.1') throw Error('External fetch disabled in loopback fixture')
      return loopbackFetch(input, { ...options, redirect: 'error' })
    }
  }
  // The UI can show a grant before Electron receives its answer or either track starts.
  if (${!bundle && !visible} && app.commandLine.hasSwitch('use-fake-device-for-media-stream')) {
    const replies = globalThis.__mediaReplies = new WeakMap()
    app.on('session-created', session => {
      const install = session.setPermissionRequestHandler
      session.setPermissionRequestHandler = function (handler) {
        if (!handler) return install.call(this, handler)
        return install.call(this, (wc, permission, callback, details) => {
          if (permission !== 'media' || !wc) return handler(wc, permission, callback, details)
          const reply = { calls: 0 }
          replies.set(wc, reply)
          return handler(wc, permission, allowed => {
            reply.calls++
            reply.allowed = allowed
            callback(allowed)
            reply.returned = performance.now()
          }, details)
        })
      }
    })
  }
  // Electron's default error alert blocks the inspector indefinitely, even behind other apps.
  process.prependListener('uncaughtException', error => {
    process.getBuiltinModule('node:fs').writeSync(2, 'Uncaught Exception in isolated test: ' + (error?.stack || error) + '\\n')
    app.exit(1)
  })
  // Comparisons may load an older build that defaults to a platform client identity.
  app.prependListener('select-client-certificate', (event, _wc, _host, _choices, reply) => {
    if (event.defaultPrevented) return
    event.preventDefault()
    reply()
  })
  // Hundreds of empty fixture profiles should not compete to download the CDM.
  // The signed protected-playback launcher always runs the real component path.
  if (${!bundle} && electron.components) {
    app.prependOnceListener('ready', () => { electron.components.updatesEnabled = false })
  }
  systemPreferences.canPromptTouchID = () => false
  systemPreferences.promptTouchID = async () => { throw Error('Touch ID disabled during tests') }
  systemPreferences.askForMediaAccess = async () => false
  electron.desktopCapturer.getSources = async () => { throw Error('Use synthetic desktop sources during tests') }
  electron.shell.openExternal = async () => { throw Error('External apps disabled during tests') }
  electron.shell.openPath = async () => 'External apps disabled during tests'
  electron.shell.showItemInFolder = () => {}
  if (${loopbackOnly && process.env.OA_TEST_SHEETS === '1'}) {
    globalThis.__testSheets = { open: dialog.showOpenDialog, save: dialog.showSaveDialog, confirm: dialog.showMessageBox }
  }
  dialog.showOpenDialog = async () => ({ canceled: true, filePaths: [] })
  dialog.showSaveDialog = async () => ({ canceled: true, filePath: '' })
  dialog.showOpenDialogSync = dialog.showSaveDialogSync = () => undefined
  safeStorage.isAsyncEncryptionAvailable = async () => false
  safeStorage.encryptStringAsync = safeStorage.decryptStringAsync = async () => { throw Error('Use an in-memory vault fixture') }
  safeStorage.isEncryptionAvailable = () => false
  safeStorage.encryptString = safeStorage.decryptString = () => { throw Error('Use an in-memory vault fixture') }
  delete process.env.ELECTRON_RENDERER_URL
  if (${visible}) {
    delete process.env.OA_TEST_WINDOW
    electron.globalShortcut.register = () => false
  } else {
    const showInactive = electron.BaseWindow.prototype.showInactive
    for (const proto of [electron.BaseWindow.prototype, electron.BrowserWindow.prototype]) {
      proto.showInactive = function () {
        // PiP needs to composite even when a test is running behind other apps.
        if (this.isAlwaysOnTop()) {
          this.setIgnoreMouseEvents(true)
          this.setOpacity(0.02)
        }
        return showInactive.call(this)
      }
      proto.show = function () { return this.showInactive() }
      proto.focus = function () {}
      proto.moveTop = function () {}
    }
    app.focus = () => {}
    app.show = () => {}
  }
  app.setAsDefaultProtocolClient = () => false
  app.relaunch = () => { throw Error('Relaunch disabled during tests') }
  if (app.dock) {
    app.dock.bounce = () => -1
    app.dock.setBadge = () => {}
    app.dock.downloadFinished = () => {}
  }
  app.on('web-contents-created', (_e, wc) => wc.setAudioMuted(true))
  globalThis.__systemAccess = { location: 'denied', notifications: 'granted', screenRequests: 0 }
  const load = process.dlopen
  process.dlopen = function (mod, file, ...args) {
    const result = load.call(this, mod, file, ...args)
    if (String(file).endsWith('/openarc-windows.node')) {
      const native = mod.exports
      const occlusion = new Map()
      if (${visible}) globalThis.__nativeOccluded = win => native.occluded(Number(win.getMediaSourceId().split(':')[1]))
      if (!${visible}) globalThis.__testWindowVisibility = win => {
        const id = Number(win.getMediaSourceId().split(':')[1])
        if (!Number.isSafeInteger(id) || id <= 0) throw Error('Expected an isolated native window')
        const state = { covered: false }
        occlusion.set(id, state)
        win.once('closed', () => occlusion.delete(id))
        return state
      }
      mod.exports = Object.create(native, {
        occluded: { value: id => occlusion.get(id)?.covered ?? native.occluded(id) },
        requestDefaultBrowser: { value: () => false },
        requestScreenAccess: { value: () => { globalThis.__systemAccess.screenRequests++; return false } },
        locationAccess: { value: () => globalThis.__systemAccess.location },
        notificationAccess: { value: (_request, done) => {
          setImmediate(() => done(globalThis.__systemAccess.notifications))
          return true
        } }
      })
    }
    return result
  }
  globalThis.__notifications = []
  Notification.prototype.show = function () { globalThis.__notifications.push({ title: this.title, body: this.body }); setTimeout(() => this.emit('show'), 0) }
  globalThis.__prompts = []
  globalThis.__answer = 1
  dialog.showMessageBox = async (...args) => { const o = args[args.length - 1]; globalThis.__prompts.push({ sheet: args.length > 1, message: o.message, detail: o.detail, buttons: o.buttons }); return { response: globalThis.__answer, checkboxChecked: false } }
  dialog.showMessageBoxSync = (...args) => { const o = args[args.length - 1]; globalThis.__prompts.push({ sync: true, message: o.message, detail: o.detail, buttons: o.buttons }); return globalThis.__answer }
  return 'patched'
})()`

  const waitForPort = async (expected) => {
    for (let i = 0; i < 80; i++) {
      try {
        assertPortOwner(pid, expected)
        const response = await fetch(`http://127.0.0.1:${expected}/json/list`, { signal: AbortSignal.timeout(500), redirect: 'error' })
        const list = await response.json()
        if (list.length && (expected === inspect || list.some(t => t.url.includes('view=shell')))) {
          assertPortOwner(pid, expected)
          return list
        }
      } catch (err) {
        if (err.message === 'Debugger belongs to a different process') throw err
      }
      await sleep(200)
    }
    throw Error('No isolated target on ' + expected + ', see ' + log)
  }
  const list = await waitForPort(inspect)
  if (new URL(list[0].webSocketDebuggerUrl).origin !== 'ws://127.0.0.1:' + inspect) throw Error('Unexpected debugger endpoint')
  ws = new WebSocket(list[0].webSocketDebuggerUrl)
  await new Promise((ok, fail) => {
    ws.onopen = ok
    ws.onerror = () => fail(Error('Inspector did not open'))
  })
  let id = 0
  const pending = new Map()
  let paused
  const gotPaused = new Promise(r => { paused = r })
  ws.onmessage = (m) => {
    const msg = JSON.parse(m.data)
    if (msg.method === 'Debugger.paused') paused(msg.params)
    if (msg.id && pending.has(msg.id)) {
      pending.get(msg.id)(msg)
      pending.delete(msg.id)
    }
  }
  const send = (method, params = {}) => new Promise((resolve, reject) => {
    pending.set(++id, msg => msg.error ? reject(Error(msg.error.message)) : resolve(msg.result))
    ws.send(JSON.stringify({ id, method, params }))
  })
  await send('Runtime.enable')
  await send('Debugger.enable')
  await send('Runtime.runIfWaitingForDebugger')
  const stopAt = await gotPaused
  const res = await send('Debugger.evaluateOnCallFrame', { callFrameId: stopAt.callFrames[0].callFrameId, expression: PATCH, returnByValue: true })
  if (res.result?.value !== 'patched') throw Error('Isolation failed: ' + JSON.stringify(res).slice(0, 400))
  await send('Debugger.resume')
  ws.close()
  await waitForPort(port)
  if (mainPid(profile) !== pid) throw Error('Isolated process exited')
  console.log(`patched; pid ${pid}; cdp ${port}; inspector ${inspect}; log ${log}`)
}

let timer
try {
  await Promise.race([patch(), new Promise((_, reject) => {
    timer = setTimeout(() => reject(Error('Timed out isolating the test browser')), 38000)
  })])
} catch (err) {
  ws?.close()
  if (pid && mainPid(profile) === pid) await stop(profile)
  throw err
} finally {
  clearTimeout(timer)
}
