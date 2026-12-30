// Opt-in frontmost test of the signed app, against an empty disposable profile and local pages.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as wait } from 'node:timers/promises'
import { inspectPage, until } from './site-probe.mjs'
import { assertFreePorts, assertTestLaunch, assertTestProfile, testProcess, waitForTestWindow } from './test-profile.mjs'

if (process.platform !== 'darwin' || process.argv.length !== 4 || process.argv[2] !== '--visible') {
  throw Error('Usage on an idle Mac: node window-focus.mjs --visible /path/to/OpenArc.app')
}
const bundle = assertTestLaunch(process.argv[3])
const root = mkdtempSync(join(tmpdir(), 'oa-keys-'))
const profile = process.env.OA_PROFILE = join(root, 'profile')
assertTestProfile(profile)
mkdirSync(profile)
writeFileSync(join(profile, 'state.json'), JSON.stringify({ settings: {
  onboarded: true, warnBeforeQuit: false, autoUpdate: false, autoPip: false, littleArcGlobalShortcut: false, searchSuggestions: false
} }))
const helper = join(root, 'window-focus')
execFileSync('/usr/bin/swiftc', [join(import.meta.dirname, 'window-focus.swift'), '-o', helper], { timeout: 60000 })
const desktop = code => execFileSync('/usr/bin/osascript', ['-l', 'JavaScript', '-e', 'ObjC.import("AppKit"); ' + code], { timeout: 5000, encoding: 'utf8' }).trim()
const front = () => Number(desktop('$.NSWorkspace.sharedWorkspace.frontmostApplication.processIdentifier'))
const listen = async server => {
  await new Promise((ok, fail) => server.once('error', fail).listen(0, '127.0.0.1', ok))
  return String(server.address().port)
}
const socket = createServer()
const port = await listen(socket)
await new Promise(done => socket.close(done))
const idle = () => Number(/"HIDIdleTime" = (\d+)/.exec(execFileSync('/usr/sbin/ioreg', ['-r', '-c', 'IOHIDSystem', '-d', '1'], { encoding: 'utf8' }))?.[1]) > 12000000000
await until('idle desktop before testing', idle, 45000)
const previous = front()
assert.ok(previous > 0 && !['com.apple.loginwindow', 'com.apple.ScreenSaver.Engine', ''].includes(desktop('ObjC.unwrap($.NSWorkspace.sharedWorkspace.frontmostApplication.bundleIdentifier)')))
const server = createServer((req, res) => {
  if (req.url === '/image.png') return res.writeHead(200, { 'Content-Type': 'image/png' }).end(Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2ZkAAAAASUVORK5CYII=', 'base64'))
  if (!/^\/[ABC]$/.test(req.url)) return res.writeHead(404).end()
  res.writeHead(200, { 'Content-Type': 'text/html', 'Cache-Control': 'no-store' })
  res.end('<title>Focus ' + req.url.slice(1) + '</title><h1>OpenArc keyboard check</h1><input autofocus autocomplete="off"><img src="/image.png" style="position:fixed;top:180px;left:80px;width:100px;height:100px" onmousedown="event.preventDefault()"><script>window.typed=[];document.oninput=e=>typed.push(e.isTrusted)</script>')
})
const origin = 'http://127.0.0.1:' + await listen(server)
const sockets = []
const owner = () => testProcess({ profile, cdp: port })
let instance
const cleanup = () => {
  for (const ws of sockets) ws.close()
  server.closeAllConnections()
  server.close()
  const current = owner()
  if (!current?.visible || (instance && current.pid !== instance.pid)) return
  try {
    if (front() === current.pid) {
      desktop('$.NSRunningApplication.runningApplicationWithProcessIdentifier(' + previous + ').activateWithOptions(2)')
    }
  } finally {
    execFileSync(process.execPath, [join(import.meta.dirname, 'bg-instance.mjs'), 'stop-visible', port, profile], { timeout: 15000 })
    assert.ok(!owner())
  }
}
const interrupt = () => {
  cleanup()
  process.exit(130)
}
process.once('SIGINT', interrupt)
process.once('SIGTERM', interrupt)
try {
  await assertFreePorts(port)
  assert.ok(idle() && front() === previous)
  execFileSync('open', ['-n', '--stderr', join(root, 'app.log'), '-a', bundle, '--args', '--oa-isolated-test', '--use-mock-keychain',
    '--user-data-dir=' + profile, '--remote-debugging-port=' + port, '--oa-visible-test=' + port, '--mute-audio',
    '--disable-component-update', '--disable-background-networking', '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1', '--proxy-server=http://127.0.0.1:1'], { timeout: 15000 })
  instance = await waitForTestWindow(port)
  const pid = instance.pid
  assert.ok(owner()?.visible && owner().pid === pid)
  await until('isolated foreground', () => front() === pid, 3000)
  const native = key => {
    assert.equal(owner()?.pid, pid)
    return execFileSync(helper, [String(pid), bundle, profile, port, key], { encoding: 'utf8', timeout: 4000 }).trim()
  }
  const target = match => inspectPage(instance, sockets, match, true)
  const view = (name, id) => target(url => url.startsWith('openarc://ui/?view=' + name + '&windowId=' + id))
  const invoke = (channel, ...args) => channel.evaluate('window.openarc.invoke(...' + JSON.stringify(args) + ')')
  const shell = await target(url => url.startsWith('openarc://ui/?view=shell'))
  const state = () => invoke(shell, 'state.get')
  const initial = await state()
  assert.equal(Object.keys(initial.tabs).length, 0)
  const first = Object.keys(initial.windows)[0]
  const focused = page => page.evaluate('document.hasFocus() && document.activeElement?.tagName === "INPUT"')
  const ready = (page, label) => until(label, () => focused(page), 3000)
  const local = async (ui, name) => {
    await invoke(ui, 'tab.new', { url: origin + '/' + name })
    const page = await target(url => url === origin + '/' + name)
    await ready(page, 'autofocus ' + name)
    return page
  }
  const value = page => page.evaluate('document.querySelector("input").value')
  const type = async (page, key, expected) => {
    await ready(page, 'input before ' + expected)
    native(key)
    await until('typed ' + expected, async () => await value(page) === expected, 2000)
    assert.deepEqual(await page.evaluate('typed'), [...expected].map(() => true))
  }
  const a = await local(shell, 'A')
  await type(a, 'x', 'x')
  native('new')
  const second = await until('second window', async () => Object.keys((await state()).windows).find(id => id !== first), 3000)
  const other = await view('shell', second)
  const bar = await view('overlay', second)
  await ready(bar, 'new window command bar')
  native('z')
  await until('typing in command bar', () => bar.evaluate('document.activeElement?.value?.startsWith("z")'))
  assert.equal(await value(a), 'x')
  native('escape')
  await until('dismiss picker', async () => !await focused(bar))
  const b = await local(other, 'B')
  await type(b, 'y', 'y')
  console.log('PASS New window, typing and Escape')
  native('cycle')
  await ready(a, 'Command-backtick to first window')
  assert.equal(await focused(b), false)
  await type(a, 'y', 'xy')
  assert.equal(await value(b), 'y')
  native('raise-B')
  await type(b, 'x', 'yx')
  assert.equal(await value(a), 'xy')
  console.log('PASS Both directions, independent drafts')
  native('tab')
  await ready(bar, 'new tab command bar')
  native('x')
  await until('new tab draft', () => bar.evaluate('document.activeElement?.value?.startsWith("x")'))
  native('escape')
  await type(b, 'z', 'yxz')
  console.log('PASS Escape restores page')
  const sheet = async (name, action, parent = 'Focus B') => {
    await action()
    const attached = () => {
      const status = native('status')
      // An internal page may still have its initial window title when the sheet opens.
      return status.includes('key AXSheet') && status.includes('Focus A false false') &&
        (parent ? status.includes(parent + ' true true') : status.includes(' true true'))
    }
    await until(name + ' has native focus', attached, 4000)
    assert.equal(await focused(a), false)
    if (name === 'Save Image As') {
      native('raise-A')
      await type(a, 'z', 'xyz')
      native('raise-B')
      await until('back to second window sheet', attached, 3000)
    }
    native('cancel')
    await until(name + ' dismissed', () => native('status').includes('key AXWindow'), 3000)
    console.log('PASS ' + name + ' attached and cancelled')
  }
  const menu = async kind => {
    await wait(400)
    const selected = native(kind)
    if (!selected.includes('selected')) {
      native('escape')
      throw Error('Menu item ' + kind + ' missing')
    }
  }
  const extra = await invoke(other, 'space.new', { name: 'Test Space' })
  const c = await local(other, 'C')
  await type(c, 'x', 'x')
  await sheet('Delete Space', async () => {
    await other.evaluate('window.openarc.invoke("space.menu",{spaceId:"' + extra + '",anchor:{x:100,y:190,width:18,height:18}}); true')
    await menu('delete')
  }, 'Focus C')
  await type(c, 'y', 'xy')
  await invoke(other, 'space.activate', { spaceId: initial.windows[first].activeSpaceId })
  await type(b, 'x', 'yxzx')
  await sheet('Save Image As', async () => {
    for (const type of ['mousePressed', 'mouseReleased']) await b.send('Input.dispatchMouseEvent', { type, x: 115, y: 215, button: 'right', clickCount: 1 })
    await menu('image')
  })
  await type(b, 'z', 'yxzxz')
  await sheet('Save Page As', () => native('save'))
  await type(b, 'x', 'yxzxzx')
  const settingsUrl = 'openarc://browser-settings/downloads'
  await invoke(other, 'tab.new', { url: settingsUrl })
  const settings = await target(url => url === settingsUrl)
  const search = `document.querySelector('input[aria-label="Search settings"]')`
  await until('settings input', () => settings.evaluate('!!' + search))
  const settingsSheet = async (page, action, standalone) => {
    const launch = 'window.sheetDone=false; window.openarc.invoke(' + JSON.stringify(action) + ').then(r=>window.sheetDone=!r); true'
    await sheet((standalone ? 'Standalone ' : '') + action, () => page.evaluate(launch), null)
    await until('cancelled ' + action, () => page.evaluate('window.sheetDone && document.hasFocus()'), 3000)
  }
  const actions = [['settings.chooseDownloadPath', 'y'], ['app.exportData', 'z']]
  for (const [action, key] of actions) {
    await settings.evaluate(search + '.focus(); true')
    await ready(settings, 'settings search')
    const before = await settings.evaluate(search + '.value')
    await settingsSheet(settings, action, false)
    await ready(settings, 'restored ' + action)
    native(key)
    await until('settings input after ' + action, async () => await settings.evaluate(search + '.value') === before + key, 2000)
    assert.equal(await value(a), 'xyz')
    console.log('PASS typing after', action)
  }
  native('close')
  await type(b, 'y', 'yxzxzxy')
  const selection = async () => {
    const { windows } = await state()
    return [first, second].map(id => [windows[id].activeSpaceId, windows[id].focusedTabId])
  }
  const beforeSettings = await selection()
  const isSettings = url => url.startsWith('openarc://settings/')
  const openPreferences = async () => {
    native('settings')
    const page = await target(isSettings)
    await until('standalone Settings', () => page.evaluate('document.hasFocus() && !!window.openarc'))
    return page
  }
  const closePreferences = async key => {
    native(key)
    await until('standalone Settings closed', async () => !(await instance.inspect()).targets.some(t => isSettings(t.url)), 3000)
    assert.deepEqual(await selection(), beforeSettings)
    assert.equal(await value(a), 'xyz')
    await ready(b, 'restored window 2 after ' + key)
  }
  const preferences = await openPreferences()
  for (const key of ['reload', 'first-tab', 'last-tab']) {
    native(key)
    assert.deepEqual(await selection(), beforeSettings)
    assert.equal(await preferences.evaluate('document.hasFocus()'), true)
  }
  for (const [action] of actions) {
    await settingsSheet(preferences, action, true)
    assert.equal(await focused(b), false)
    await preferences.evaluate('window.gotTab=false; addEventListener("keydown",e=>window.gotTab=e.isTrusted && e.key==="Tab",{once:true,capture:true}); true')
    native('next')
    await until('Tab reaches standalone Settings', () => preferences.evaluate('window.gotTab'), 2000)
  }
  await closePreferences('close')
  await type(b, 'x', 'yxzxzxyx')
  await openPreferences()
  await closePreferences('close-window')
  await type(b, 'y', 'yxzxzxyxy')
  console.log('PASS Standalone Settings keeps shortcuts local, accepts Tab and returns focus on both close shortcuts')
  const tabId = (await state()).windows[first].focusedTabId
  const source = (await instance.inspect()).targets.find(t => t.url === origin + '/A')
  await invoke(other, 'tab.activate', { tabId })
  const peer = await inspectPage({ inspect: async () => {
    const info = await instance.inspect()
    return { ...info, targets: info.targets.filter(t => t.id !== source.id) }
  } }, sockets, url => url === origin + '/A', true)
  await type(peer, 'z', 'z')
  native('cycle')
  await type(a, 'x', 'xyzx')
  assert.equal(await value(peer), 'z')
  native('cycle')
  await type(peer, 'y', 'zy')
  assert.equal(await value(a), 'xyzx')
  console.log('PASS Same tab, separate documents and text fields')
  native('close-window')
  await until('closed window', async () => !(await state()).windows[second])
  await type(a, 'z', 'xyzxz')
  console.log('PASS Closing active window returns keyboard to first window')
} finally {
  cleanup()
  console.log('Restored previous application', previous === front())
}
