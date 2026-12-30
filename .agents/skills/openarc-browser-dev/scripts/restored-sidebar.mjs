// Restore four synthetic profiles with a selected page only in the second Space.
// Run from the repository root, optionally passing a packaged OpenArc.app.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { setTimeout as wait } from 'node:timers/promises'
import { assertFreePorts, assertTestLaunch, assertTestProfile, waitForTestWindow } from './test-profile.mjs'

const stationary = process.argv[2] === '--stationary'
assert(process.argv.length <= 3, 'Pass a packaged app or --stationary for a simulated cursor in development')
const bundle = assertTestLaunch(stationary ? undefined : process.argv[2])
const prefix = join(tmpdir(), 'oa-space-restore-')
assertTestProfile(prefix)
const root = mkdtempSync(prefix)
const profile = join(root, 'profile')
assertTestProfile(profile)
process.env.OA_PROFILE = profile
const profiles = []
const spaces = []
const tabs = {}
const folders = {}
const now = Date.now()
for (const [i, [pins, loose, today, favorites, groups]] of [[629, 8, 3, 2, 32], [43, 21, 13, 3, 3], [20, 6, 0, 0, 3], [0, 0, 19, 1, 0]].entries()) {
  const profileId = i ? 'profile' + i : 'default'
  const spaceId = 'space' + i
  profiles.push({ id: profileId, name: 'Profile ' + i, partition: 'persist:profile-' + profileId })
  spaces.push({ id: spaceId, profileId, name: 'Space ' + i, icon: '★', theme: { colors: ['#453967'], mode: 'dark', grain: 0, intensity: 0.6 } })
  for (let j = 0; j < groups; j++) {
    const id = spaceId + 'group' + j
    folders[id] = { id, spaceId, parentId: null, name: 'Folder ' + j, open: false, order: j }
  }
  for (const [location, count] of Object.entries({ pinned: pins, today, favorite: favorites })) {
    for (let j = 0; j < count; j++) {
      const id = spaceId + location + j
      const folderId = location === 'pinned' && j >= loose ? spaceId + 'group' + (j % groups) : null
      tabs[id] = { id, location, profileId, spaceId: location === 'favorite' ? null : spaceId, folderId, order: j, title: 'Page ' + j, url: 'about:blank', createdAt: now, lastActiveAt: now, windowScope: null, splitId: null }
    }
  }
}
tabs.space1today0.url = 'about:blank#selected'
// A synthetic wheel moves Blink's pointer only. Keep the real cursor in the strip
// without moving it or racing a renderer round trip against the native hover timer.
const placement = stationary ? { right: false, bounds: { x: 80, y: 80, width: 1100, height: 720 } } : JSON.parse(execFileSync('osascript', ['-l', 'JavaScript', '-e', `
  ObjC.import('AppKit')
  const point = $.NSEvent.mouseLocation
  const screens = $.NSScreen.screens
  const top = screens.firstObject.frame.size.height
  function placement() {
    for (let i = 0; i < screens.count; i++) {
      const area = screens.objectAtIndex(i).visibleFrame
      const { x, y } = area.origin
      const { width, height } = area.size
      if (point.x < x || point.x >= x + width || point.y < y || point.y >= y + height) continue
      const right = point.x > x + width / 2
      const start = right ? x : Math.max(x, Math.floor(point.x - 70))
      const end = right ? Math.min(x + width, Math.ceil(point.x + 70)) : x + width
      return { right, bounds: { x: start, y: top - y - height, width: Math.max(640, end - start), height } }
    }
    return null
  }
  JSON.stringify(placement())
`], { encoding: 'utf8' }))
assert(placement, 'The pointer is outside the desktop work area. No browser was launched.')
const settings = { sidebarWidth: 239, sidebarPosition: placement.right ? 'right' : 'left', onboarded: true, warnBeforeQuit: false, autoUpdate: false, littleArcGlobalShortcut: false, searchSuggestions: false }
const reportPointer = () => {
  if (stationary) return
  const inside = execFileSync('osascript', ['-l', 'JavaScript', '-e', `
    ObjC.import('AppKit')
    const point = $.NSEvent.mouseLocation
    const bounds = ${JSON.stringify(placement.bounds)}
    const x = ${placement.right} ? bounds.x + bounds.width - point.x : point.x - bounds.x
    const y = $.NSScreen.screens.firstObject.frame.size.height - point.y - bounds.y
    x >= -2 && x <= ${settings.sidebarWidth + 29} && y >= -2 && y <= bounds.height + 2
  `], { encoding: 'utf8' }).trim()
  console.log('Pointer inside expected hover strip at failure:', inside)
}
const lastSession = { activeSpaceId: 'space1', activeTabBySpace: { space1: 'space1today0' }, sidebarCollapsed: true, bounds: placement.bounds }
const listeners = stationary ? [createServer(), createServer()] : [createServer()]
await Promise.all(listeners.map(server => new Promise(done => server.listen(0, '127.0.0.1', done))))
const [port, inspect] = listeners.map(server => String(server.address().port))
await Promise.all(listeners.map(server => new Promise(done => server.close(done))))
let instance
const run = (script, ...args) => execFileSync(process.execPath, [join(import.meta.dirname, script + '.mjs'), ...args], { env: { ...process.env, OA_PORT: port }, timeout: 12000, encoding: 'utf8' }).trim()
const evaluate = (view, code) => JSON.parse(run('cdp-eval', 'view=' + view, code))
const state = () => evaluate('shell', 'window.openarc.invoke("state.get").then(s=>{const w=Object.values(s.windows)[0];return [w.activeSpaceId,w.focusedTabId,w.sidebarCollapsed,Object.keys(s.tabs).length]})')
const args = bundle ? [bundle, '--args'] : [resolve('node_modules/electron/dist/Electron.app'), '--args', resolve('out/main/index.js')]
const wheel = async (view, deltaX) => {
  const x = placement.right ? evaluate(view, 'innerWidth - 70') : 70
  const { targets, connect } = await instance.inspect()
  const target = targets.find(t => t.url.includes('view=' + view))
  const ws = connect(target)
  let action = 'connecting'
  const timeout = setTimeout(() => ws.close(), 8000)
  const closed = reject => () => reject(Error('Disconnected from ' + view + ' during ' + action))
  try {
    await new Promise((resolve, reject) => {
      ws.onclose = closed(reject)
      ws.onopen = resolve
      ws.onerror = () => reject(Error('Could not connect to isolated sidebar'))
    })
    for (const type of ['mouseMoved', 'mouseWheel']) {
      await new Promise((resolve, reject) => {
        action = type
        ws.onclose = closed(reject)
        ws.onmessage = e => {
          const d = JSON.parse(e.data)
          if (d.id === 1) d.error ? reject(d.error) : resolve()
        }
        ws.send(JSON.stringify({ id: 1, method: 'Input.dispatchMouseEvent', params: { type, x, y: 310, deltaX, deltaY: 0 } }))
      })
    }
  } finally {
    clearTimeout(timeout)
    ws.close()
  }
  await wait(550)
}
console.log(root)
try {
  await assertFreePorts(...(stationary ? [port, inspect] : [port]))
  mkdirSync(profile)
  writeFileSync(join(profile, 'state.json'), JSON.stringify({ profiles, spaces, tabs, folders, settings, lastSession }))
  if (stationary) {
    process.env.OA_INSPECT = inspect
    assert.match(run('bg-instance', 'start', port, inspect, profile), /^patched; pid [1-9]\d*; /)
  } else {
    execFileSync('open', ['-g', '-n', '--env', 'OA_TEST_WINDOW=desktop', '--stderr', join(root, 'log'), '-a', ...args, '--oa-isolated-test', '--use-mock-keychain', '--user-data-dir=' + profile, '--remote-debugging-port=' + port, '--disable-backgrounding-occluded-windows', '--disable-renderer-backgrounding'])
  }
  instance = await waitForTestWindow(port)
  if (stationary) {
    assert.equal(run('main-eval', `
      const { app, BaseWindow, screen, webContents } = require('electron')
      if (app.isPackaged || !process.env.OA_TEST_WINDOW || !app.commandLine.hasSwitch('oa-isolated-test')) throw Error('Expected an isolated development process')
      const win = BaseWindow.getAllWindows().find(w => w.contentView.children.some(v => v.webContents?.getURL().includes('view=shell')))
      const { x, y } = win.getContentBounds()
      const stub = () => {}
      const display = screen.on('display-added', stub)
      display.off('display-added', stub)
      display.getCursorScreenPoint = () => ({ x: x + 70, y: y + 310 })
      // A completely covered window can stop producing frames despite the
      // launch flags. Ask for a small paint only in this disposable process.
      const views = webContents.getAllWebContents().filter(w => /view=(shell|overlay)/.test(w.getURL()))
      for (const view of views) view.setBackgroundThrottling(false)
      const deadline = Date.now() + 30000
      const paint = async () => {
        if (win.isDestroyed() || Date.now() > deadline) return
        for (const view of win.contentView.children) {
          if (view.getVisible() && views.includes(view.webContents)) await view.webContents.capturePage({ x: 0, y: 310, width: 8, height: 8 }).catch(() => {})
        }
        setTimeout(paint, 16)
      }
      void paint()
      return true
    `), 'true')
    console.log('Simulated stationary cursor in disposable development process')
  }
  await wait(1200)
  const middle = ['space1', 'space1today0', true, Object.keys(tabs).length]
  assert.deepEqual(state(), middle)
  const visible = (view, id) => evaluate(view, `(() => {
    const node = document.querySelector('[data-space-page="${id}"]')
    return !!node && !node.closest('[aria-hidden=true]') && document.elementFromPoint(${placement.right} ? innerWidth - 70 : 70, 310)?.closest('[data-space-page]') === node
  })()`)
  const trace = (view, target) => evaluate(view, `(() => {
    const xs = window.slidePositions = []
    const sample = () => {
      if (window.slidePositions !== xs) return
      const page = document.querySelector('[data-space-page="${target}"]:not([inert])')
      const sidebar = page?.closest('[data-sidebar]')
      if (sidebar && !sidebar.closest('[inert], [aria-hidden=true]')) {
        const offset = Math.round(page.getBoundingClientRect().left - sidebar.getBoundingClientRect().left)
        if (xs.at(-1) !== offset) xs.push(offset)
      }
    }
    const frame = () => {
      if (window.slidePositions !== xs) return
      const page = document.querySelector('[data-space-page="${target}"]:not([inert])')
      if (page && !page.closest('[inert], [aria-hidden=true]')) setTimeout(sample, 0)
      requestAnimationFrame(frame)
    }
    requestAnimationFrame(frame)
    return true
  })()`)
  const finish = (view, direction) => {
    const { xs, reduced, visible, pending } = evaluate(view, `(() => {
      const xs = window.slidePositions
      delete window.slidePositions
      const page = document.querySelector('[data-space-page]:not([inert])')
      const visible = !!page && !page.closest('[inert], [aria-hidden=true]')
      const pending = page?.parentElement.getAnimations().some(a => a.pending)
      return { xs, visible, pending, reduced: matchMedia('(prefers-reduced-motion: reduce)').matches }
    })()`)
    console.log('Slide into', view, { positions: xs.length, start: xs[0], end: xs.at(-1), reduced, visible, pending })
    assert(visible, 'The receiving sidebar closed before measurement finished. Check pointer placement.')
    assert(Math.abs(xs.at(-1)) <= 1, 'The destination Space never aligned')
    if (reduced) assert.deepEqual(xs, [0])
    else assert(xs.slice(1, -1).some(x => Math.sign(direction) * x > 1 && Math.abs(x) < Math.abs(xs[0])), 'No intermediate slide frame between entry and alignment')
  }
  const results = []
  for (const [from, delta] of [['space0', 60], ['space2', -60]]) {
    evaluate('shell', `window.openarc.invoke('space.activate', {spaceId:'${from}'}).then(()=>true)`)
    await wait(500)
    assert(visible('shell', from))
    trace('overlay', 'space1')
    await wheel('shell', delta)
    finish('overlay', delta)
    assert.deepEqual(state(), middle)
    const expected = evaluate('shell', 'innerWidth - 14')
    assert.equal(JSON.parse(run('cdp-eval', 'about:blank#selected', 'innerWidth')), expected, 'Native page kept the blank sidebar inset')
    const held = visible('overlay', 'space1')
    results.push(held)
    console.log(from, 'to second Space', { held })
    if (!held) continue
    run('cdp-shot', 'view=overlay', join(root, from + '.png'))
    trace('shell', from)
    await wheel('overlay', -delta)
    finish('shell', -delta)
    assert(visible('shell', from))
  }
  assert.deepEqual(results, [true, true])
} catch (error) {
  reportPointer()
  throw error
} finally {
  run('bg-instance', 'stop', profile)
}
