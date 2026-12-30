// Opt in with --terminate-isolated. The only hard stop is the first background development process.
import assert from 'node:assert/strict'
import { execFile, execFileSync } from 'node:child_process'
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { promisify } from 'node:util'
import { until } from './site-probe.mjs'
import { assertFreePorts, assertPortOwner, assertTestLaunch, assertTestProfile, testProcess, waitForTestWindow } from './test-profile.mjs'

if (process.argv.length !== 3 || process.argv[2] !== '--terminate-isolated') throw Error('Usage: node main-process-recovery.mjs --terminate-isolated')
assert.equal(process.platform, 'darwin')
assertTestLaunch()
const scripts = import.meta.dirname
const repo = resolve(scripts, '../../../..')
const executable = realpathSync(join(repo, 'node_modules/electron/dist/Electron.app/Contents/MacOS/Electron'))
const entry = realpathSync(join(repo, 'out/main/index.js'))
const prefix = join(tmpdir(), 'oa-main-recovery-')
assertTestProfile(prefix)
const root = mkdtempSync(prefix)
const profile = join(root, 'profile')
assertTestProfile(profile)
mkdirSync(profile, { mode: 0o700 })
const original = lstatSync(profile)
const marker = join(profile, 'SessionRunning')
const stateFile = join(profile, 'state.json')
process.env.OA_PROFILE = profile
const profiles = ['default', 'work'].map(id => ({ id, name: id, partition: 'persist:profile-' + id }))
const spaces = profiles.map(({ id }, index) => ({ id: index ? 'office' : 'home', profileId: id, name: id, icon: '★' }))
const settings = {
  onboarded: true, restoreSession: true, warnBeforeQuit: false, autoUpdate: false, autoPip: false, archiveAfter: 'never',
  searchSuggestions: false, littleArcGlobalShortcut: false, developerModeOnLocalhost: false
}
writeFileSync(stateFile, JSON.stringify({ settings, profiles, spaces, tabs: {} }), { flag: 'wx', mode: 0o600 })
console.log(root)

function checkProfile() {
  assertTestProfile(profile)
  const current = lstatSync(profile)
  assert.ok(current.isDirectory() && current.dev === original.dev && current.ino === original.ino, 'Disposable profile was replaced')
}

function markerId() {
  const stat = lstatSync(marker, { throwIfNoEntry: false })
  if (!stat) return
  assert.ok(stat.isFile() && stat.uid === process.getuid() && stat.nlink === 1 && stat.size === 0)
  return [stat.dev, stat.ino]
}

let connections = 0
const requests = []
const server = createServer((req, res) => {
  requests.push(req.url)
  if (!/^\/(home|dormant|work|pane|private|little)$/.test(req.url)) return res.writeHead(404).end()
  res.writeHead(200, { 'Content-Type': 'text/html', 'Cache-Control': 'no-store' })
  res.end('<!doctype html><title>' + req.url + '</title><link rel="icon" href="data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII="><main>Local recovery test<input></main>')
})
server.on('connection', () => connections++)
const listen = socket => new Promise((ok, fail) => socket.once('error', fail).listen(0, '127.0.0.1', () => ok(String(socket.address().port))))

// Executed by main-eval in the pinned, patched browser. All state changes use the owning shell.
async function exercise(req, { phase, scripts, base, profile, executable, pid, cdp, ids }) {
  const assert = req('node:assert/strict')
  const { app, BaseWindow, webContents } = req('electron')
  const { realpathSync, writeFileSync } = req('node:fs')
  const { join } = req('node:path')
  assert.equal(process.pid, pid)
  assert.equal(process.type, 'browser')
  assert.equal(realpathSync(process.execPath), executable)
  assert.equal(realpathSync(app.getPath('userData')), realpathSync(profile))
  assert.equal(app.commandLine.getSwitchValue('user-data-dir'), profile)
  assert.equal(app.commandLine.getSwitchValue('remote-debugging-port'), cdp)
  assert.ok(!app.isPackaged && process.env.OA_TEST_WINDOW === 'desktop' && Array.isArray(globalThis.__prompts))
  for (const flag of ['oa-isolated-test', 'use-mock-keychain', 'disable-background-networking']) assert.ok(app.commandLine.hasSwitch(flag))
  if (phase === 'identity') return process.pid
  const wait = req(join(scripts, 'wait-for-startup.cjs'))
  const ui = () => webContents.getAllWebContents().filter(w => w.getURL().startsWith('openarc://ui/?view=shell'))
  const shell = await wait('first regular shell', () => ui().find(w => w.session.isPersistent() && !w.isLoading()))
  const win = BaseWindow.getAllWindows().find(w => w.contentView.children.some(v => v.webContents === shell))
  const invoke = (wc, ...args) => wc.executeJavaScript('window.openarc.invoke(...' + JSON.stringify(args) + ')')
  const state = () => invoke(shell, 'state.get')
  const initial = await state()
  assert.equal(initial.windows[win.id].kind, 'main')
  assert.equal(initial.windows[win.id].activeSpaceId, 'home')
  assert.equal(initial.settings.warnBeforeQuit, false)
  const visible = (snapshot, owner, id, name) => {
    const page = webContents.fromId(snapshot.tabs[id]?.webContentsId ?? -1)
    return page && page.getURL() === base + '/' + name && page.getTitle() === '/' + name && !page.isLoadingMainFrame() &&
      owner?.isVisible() && owner.contentView.children.some(v => v.webContents === page && v.getVisible() && v.getBounds().width > 0) && page
  }
  if (phase === 'create') {
    assert.equal(Object.keys(initial.tabs).length, 0)
    assert.equal(BaseWindow.getAllWindows().length, 1)
    const open = req(join(scripts, 'open-test-window.cjs'))
    const add = async (owner, name) => {
      const id = await invoke(owner.shell, 'tab.new', { url: base + '/' + name })
      await wait('attached ' + name, async () => visible(await invoke(owner.shell, 'state.get'), owner.win, id, name))
      return id
    }
    const dormant = await add({ win, shell }, 'dormant')
    const home = await add({ win, shell }, 'home')
    const doc = visible(await state(), win, home, 'home')
    await doc.executeJavaScript('document.querySelector("input").value = "unsaved-local-draft"')
    const sibling = await open(req, 'main', () => invoke(shell, 'app.newWindow', {}))
    await invoke(sibling.shell, 'overlay.close')
    await invoke(sibling.shell, 'space.activate', { spaceId: 'office' })
    const work = await add(sibling, 'work')
    const pane = await add(sibling, 'pane')
    await invoke(sibling.shell, 'split.add', { tabId: work, withTabId: pane })
    await invoke(sibling.shell, 'sidebar.toggle')
    await wait('work split', async () => {
      const s = await state()
      return s.windows[sibling.win.id].sidebarCollapsed && visible(s, sibling.win, work, 'work') && visible(s, sibling.win, pane, 'pane')
    })
    const little = await open(req, 'little', () => invoke(shell, 'app.openLittleArc', { url: base + '/little' }))
    await wait('Little OpenArc', async () => visible(await state(), little.win, little.state.windows[little.win.id].focusedTabId, 'little'))
    const incognito = await open(req, 'incognito', () => invoke(shell, 'app.newWindow', { incognito: true }))
    await invoke(incognito.shell, 'overlay.close')
    await add(incognito, 'private')
    // Desktop-level test windows do not take real focus. Refocus the older regular window without changing a tab.
    win.emit('focus')
    assert.equal((await state()).lastSession.activeSpaceId, 'office')
    return { dormant, home, work, pane }
  }
  assert.deepEqual(Object.keys(initial.tabs).sort(), Object.values(ids).sort())
  assert.equal(BaseWindow.getAllWindows().length, 1)
  const card = () => shell.executeJavaScript('!!document.querySelector("[data-session-recovery]")')
  if (phase === 'prompt') {
    await wait('recovery card', card)
    assert.ok(await invoke(shell, 'session.recovery', { action: 'check' }))
    assert.ok(!initial.windows[win.id].focusedTabId && Object.values(initial.tabs).every(tab => !tab.webContentsId && !tab.live && !tab.loading))
    writeFileSync(join(profile, '..', 'recovery.png'), await req(join(scripts, 'capture-view.cjs'))(shell))
    return true
  }
  if (phase === 'restore') {
    const point = await shell.executeJavaScript(`(() => {
      const button = [...document.querySelectorAll('[data-session-recovery] button')].find(el => el.textContent === 'Restore')
      const r = button.getBoundingClientRect()
      const x = r.x + r.width / 2, y = r.y + r.height / 2
      return button.contains(document.elementFromPoint(x, y)) && { x, y }
    })()`)
    assert.ok(point)
    shell.debugger.attach('1.3')
    try {
      for (const type of ['mousePressed', 'mouseReleased']) await shell.debugger.sendCommand('Input.dispatchMouseEvent', { type, ...point, button: 'left', clickCount: 1 })
    } finally {
      shell.debugger.detach()
    }
    const restored = await wait('both regular windows', async () => {
      const s = await state()
      const other = Object.values(s.windows).find(w => w.activeSpaceId === 'office')
      const sibling = BaseWindow.getAllWindows().find(w => w.id === other?.id)
      const home = visible(s, win, ids.home, 'home')
      const work = visible(s, sibling, ids.work, 'work')
      const pane = visible(s, sibling, ids.pane, 'pane')
      return home && work && pane && { s, other, home, work, pane }
    })
    const { s, other, home, work, pane } = restored
    assert.equal(s.windows[win.id].focusedTabId, ids.home)
    assert.ok(other.kind === 'main' && other.profileId === 'work' && other.sidebarCollapsed && other.focusedTabId === ids.pane)
    assert.deepEqual(s.splits[s.tabs[ids.work].splitId].tabIds, [ids.work, ids.pane])
    assert.ok(home.session !== work.session && work.session === pane.session && !s.tabs[ids.dormant].webContentsId)
    assert.equal(await home.executeJavaScript('document.querySelector("input").value'), '')
    await invoke(shell, 'session.recovery', { action: 'restore' })
    assert.equal(BaseWindow.getAllWindows().length, 2)
  } else {
    assert.equal(phase, 'clean')
    await wait('one selected page on clean restart', async () => visible(await state(), win, ids.home, 'home'))
    assert.equal(BaseWindow.getAllWindows().length, 1)
  }
  assert.equal(await invoke(shell, 'session.recovery', { action: 'check' }), false)
  assert.equal(await card(), false)
  setTimeout(() => app.quit(), 300)
  return true
}

const execute = promisify(execFile)
const used = new Set()
async function launch(stage, ids) {
  checkProfile()
  assert.ok(!testProcess({ profile }))
  const listeners = [createServer(), createServer()]
  const [cdp, inspect] = await Promise.all(listeners.map(listen))
  await Promise.all(listeners.map(server => new Promise(done => server.close(done))))
  await assertFreePorts(cdp, inspect)
  for (const port of [cdp, inspect]) {
    assert.ok(!used.has(port))
    used.add(port)
  }
  const env = { ...process.env, OA_PORT: cdp, OA_INSPECT: inspect, OA_LOOPBACK_ONLY: '1' }
  delete env.OA_TEST_BROWSER_PID
  delete env.OA_FAKE_MEDIA
  const run = async (name, ...args) => (await execute(process.execPath, [join(scripts, name), ...args], { cwd: repo, env, timeout: 65000 })).stdout.trim()
  let pid
  const ownProcess = () => {
    checkProfile()
    const target = testProcess({ profile, cdp, inspect })
    assert.ok(Number.isSafeInteger(pid) && pid > 1 && target?.pid === pid && !target.visible)
    assert.equal(testProcess({ profile })?.pid, pid)
    const command = execFileSync('/bin/ps', ['-ww', '-p', String(pid), '-o', 'command='], { encoding: 'utf8' })
    assert.ok(command.includes('/Contents/MacOS/Electron ' + entry + ' '), 'Expected the development Electron executable and checkout')
    assertPortOwner(pid, cdp)
    assertPortOwner(pid, inspect)
  }
  const stop = () => {
    checkProfile()
    if (pid && !testProcess({ profile })) return
    if (pid) assert.equal(testProcess({ profile, cdp, inspect })?.pid, pid)
    const args = pid ? ['stop', profile] : ['stop-pending', profile, cdp, inspect]
    execFileSync(process.execPath, [join(scripts, 'bg-instance.mjs'), ...args], { env, timeout: 15000 })
  }
  const interrupt = () => {
    stop()
    process.exit(130)
  }
  process.once('SIGINT', interrupt)
  process.once('SIGTERM', interrupt)
  const base = 'http://127.0.0.1:' + server.address().port
  const check = async phase => {
    ownProcess()
    const input = { phase, scripts, base, profile, executable, pid, cdp, ids }
    const output = await run('main-eval.mjs', 'return (' + exercise + ')(require, ' + JSON.stringify(input) + ')')
    if (output.startsWith('ERROR ')) throw Error(output)
    return JSON.parse(output)
  }
  try {
    const started = await run('bg-instance.mjs', 'start', cdp, inspect, profile)
    const launch = started.match(/^patched; pid ([1-9]\d*); cdp (\d+); inspector (\d+); /)
    assert.ok(launch && launch[2] === cdp && launch[3] === inspect, 'Missing patched launcher identity')
    pid = Number(launch[1])
    env.OA_TEST_BROWSER_PID = String(pid)
    ownProcess()
    const browser = await waitForTestWindow(cdp)
    assert.equal(browser.pid, pid)
    const running = markerId()
    assert.ok(running)
    if (stage === 'create') {
      const created = await check('create')
      await until('automatic save of both regular windows', () => {
        checkProfile()
        const s = JSON.parse(readFileSync(stateFile, 'utf8'))
        const [home, work] = s.recoveryWindows ?? []
        return s.recoveryWindows?.length === 2 && home.activeSpaceId === 'home' && home.activeTabBySpace.home === created.home &&
          work.activeSpaceId === 'office' && work.activeTabBySpace.office === created.pane && work.sidebarCollapsed && s.tabs[created.work].splitId
      })
      for (const path of [stateFile, stateFile + '.bak']) assert.doesNotMatch(readFileSync(path, 'utf8'), /\/private"|\/little"|unsaved-local-draft/)
      assert.deepEqual([...new Set(requests)].sort(), ['/dormant', '/home', '/little', '/pane', '/private', '/work'])
      assert.equal(await check('identity'), pid)
      assert.deepEqual(markerId(), running)
      ownProcess()
      process.kill(pid, 'SIGKILL')
      await until('exit of the isolated main process', browser.exited, 15000)
      assert.deepEqual(markerId(), running, 'The interrupted app must leave its marker intact')
      console.log('Terminated the verified development process after the window snapshot reached disk')
      return created
    }
    if (stage === 'restore') {
      assert.equal(await check('prompt'), true)
      assert.equal(connections, 0, 'Unexpected preconnect before Restore')
      assert.deepEqual(requests, [], 'Unexpected navigation before Restore')
    }
    assert.equal(await check(stage), true)
    await until('normal app quit', browser.exited, 20000)
    assert.equal(markerId(), undefined)
    assert.deepEqual(requests.sort(), stage === 'restore' ? ['/home', '/pane', '/work'] : ['/home'])
    console.log(stage === 'restore' ? 'Restored the two selected Spaces and their three visible panes after consent' : 'Clean restart reopened one regular window without another prompt')
  } finally {
    process.off('SIGINT', interrupt)
    process.off('SIGTERM', interrupt)
    stop()
  }
}

try {
  await listen(server)
  assert.equal(markerId(), undefined)
  const ids = await launch('create')
  for (const stage of ['restore', 'clean']) {
    server.closeAllConnections()
    requests.length = 0
    connections = 0
    await launch(stage, ids)
  }
  checkProfile()
  assert.ok(!testProcess({ profile }))
  rmSync(profile, { recursive: true })
} finally {
  server.close()
  server.closeAllConnections()
}
