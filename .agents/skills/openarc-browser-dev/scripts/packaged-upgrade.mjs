// node packaged-upgrade.mjs /old/OpenArc.app /new/OpenArc.app [--same-version-rehearsal]
// Only use trusted signed builds supporting the isolated test flags. Never supply a profile.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { cpSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { inspectPage, until } from './site-probe.mjs'
import { assertFreePorts, assertTestLaunch, assertTestProfile, testProcess, waitForTestWindow } from './test-profile.mjs'

const entry = path => lstatSync(path, { throwIfNoEntry: false })
const digest = path => createHash('sha256').update(readFileSync(path)).digest('hex')
const statePath = profile => join(profile, 'state.json')
const marker = profile => join(profile, 'SessionRunning')
const shellUrl = url => url.startsWith('openarc://ui/?view=shell')
const bridge = shell => (...args) => shell.evaluate('window.openarc.invoke(...' + JSON.stringify(args) + ')')

function buildInfo(path) {
  const app = assertTestLaunch(path)
  execFileSync('/usr/bin/codesign', ['--verify', '--deep', '--strict', app], { timeout: 60000 })
  const resources = join(app, 'Contents', 'Resources')
  assert.ok(!entry(join(resources, 'app-update.yml')), 'Expected a manual distribution build without an update feed')
  const plist = join(app, 'Contents', 'Info.plist')
  const version = execFileSync('/usr/bin/plutil', ['-extract', 'CFBundleShortVersionString', 'raw', plist], { encoding: 'utf8' }).trim()
  const asar = join(resources, 'app.asar')
  assert.ok(entry(asar)?.isFile())
  return { app, version, sha256: digest(asar) }
}

function checkPair(old, next, rehearsal) {
  assert.notEqual(old.app, next.app, 'Expected two distinct signed app paths')
  assert.notEqual(old.sha256, next.sha256, 'Both bundles have the same app.asar')
  for (const { version } of [old, next]) assert.match(version, /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/)
  if (rehearsal) assert.equal(old.version, next.version, 'Use rehearsal mode only for equal versions')
  else assert.ok(old.version.localeCompare(next.version, 'en', { numeric: true }) < 0, 'Supply the older version first')
}

function stopped(profile) {
  assertTestProfile(profile)
  assert.ok(!testProcess({ profile }), 'The disposable profile is still in use')
  assert.ok(!entry(marker(profile)), 'A clean quit must remove the session marker')
}

// Take independent copies only while stopped. Never follow cached links or copy process sockets.
function snapshot(source, target) {
  stopped(source)
  assertTestProfile(target)
  assert.ok(!entry(target))
  cpSync(source, target, {
    recursive: true, force: false, errorOnExist: true,
    filter(path) {
      const stat = lstatSync(path)
      assert.equal(stat.uid, process.getuid())
      return stat.isDirectory() || stat.isFile()
    }
  })
  stopped(target)
  assert.equal(digest(statePath(target)), digest(statePath(source)))
  assert.notEqual(lstatSync(statePath(target)).ino, lstatSync(statePath(source)).ino)
}

async function listen(server) {
  await new Promise((ok, fail) => server.once('error', fail).listen(0, '127.0.0.1', ok))
  return server.address().port
}

async function launch(root, stage, build, profile, run) {
  process.env.OA_PROFILE = profile
  assertTestProfile(profile)
  assert.ok(!testProcess({ profile }))
  assert.deepEqual(buildInfo(build.app), build, 'Packaged build changed during the test')
  const listener = createServer()
  const port = String(await listen(listener))
  await new Promise(done => listener.close(done))
  await assertFreePorts(port)
  const sockets = []
  const stop = () => execFileSync(process.execPath, [join(import.meta.dirname, 'bg-instance.mjs'), 'stop', profile], { timeout: 15000 })
  const interrupt = () => {
    stop()
    process.exit(130)
  }
  process.once('SIGINT', interrupt)
  process.once('SIGTERM', interrupt)
  try {
    execFileSync('open', ['-g', '-n', '--env', 'OA_TEST_WINDOW=desktop', '--stderr', join(root, stage + '.log'), '-a', build.app, '--args',
      '--oa-isolated-test', '--use-mock-keychain', '--user-data-dir=' + profile, '--remote-debugging-port=' + port,
      '--disable-backgrounding-occluded-windows', '--disable-renderer-backgrounding', '--mute-audio'], { timeout: 15000 })
    const instance = await waitForTestWindow(port)
    const command = execFileSync('/bin/ps', ['-ww', '-p', String(instance.pid), '-o', 'command='], { encoding: 'utf8' })
    assert.ok(command.trimStart().startsWith(join(build.app, 'Contents/MacOS/OpenArc') + ' '), 'Unexpected running app path')
    const page = matches => inspectPage(instance, sockets, matches)
    const shell = await page(shellUrl)
    await until('browser bridge', () => shell.evaluate('!!window.openarc'))
    const invoke = bridge(shell)
    const state = () => invoke('state.get')
    const first = await state()
    assert.equal(first.appVersion, build.version)
    assert.equal(first.hasUpdateFeed, false)
    assert.equal(first.settings.warnBeforeQuit, false)
    assert.equal(first.settings.onboarded, true)
    assert.equal((await instance.inspect()).targets.filter(t => shellUrl(t.url)).length, 1)
    assert.ok(entry(marker(profile))?.isFile())
    await until('sidebar mounted', () => shell.evaluate('!!document.querySelector("[data-new-tab]")'))
    assert.ok(!await shell.evaluate('!!document.querySelector(\'dialog[aria-label="Set up OpenArc"]\')'))
    const shot = async name => {
      const { data } = await shell.send('Page.captureScreenshot', { format: 'png' })
      writeFileSync(join(root, name + '.png'), Buffer.from(data, 'base64'))
    }
    await run({ shell, invoke, state, page, shot })
    await shot(stage)
    await shell.evaluate('setTimeout(() => window.openarc.invoke("command.run", {id:"app.quit"}), 100)')
    await until('test app exit', instance.exited, 20000)
    stopped(profile)
  } catch (error) {
    stop()
    throw error
  } finally {
    for (const socket of sockets) socket.close()
    process.off('SIGINT', interrupt)
    process.off('SIGTERM', interrupt)
  }
}

function seed(profile, base) {
  assertTestProfile(profile)
  mkdirSync(profile)
  const settings = { onboarded: true, restoreSession: true, warnBeforeQuit: false, autoUpdate: false, autoPip: false,
    littleArcGlobalShortcut: false, searchSuggestions: false, developerModeOnLocalhost: false, archiveAfter: 'never' }
  writeFileSync(statePath(profile), JSON.stringify({ settings }), { flag: 'wx' })
  const db = new DatabaseSync(join(profile, 'history.sqlite'))
  try {
    db.exec("CREATE TABLE history (id INTEGER PRIMARY KEY AUTOINCREMENT, url TEXT NOT NULL UNIQUE, title TEXT NOT NULL DEFAULT '', favicon TEXT, visited_at INTEGER NOT NULL, visit_count INTEGER NOT NULL DEFAULT 1)")
    db.prepare('INSERT INTO history (url, title, visited_at) VALUES (?, ?, ?)').run(base + 'LegacyVisit', 'LegacyVisit', Date.now())
  } finally {
    db.close()
  }
}

async function storage(doc, expected, set) {
  const values = () => doc.evaluate('[localStorage.getItem("qa"), document.cookie]')
  const pair = value => [value, value ? 'qa=' + value : '']
  assert.deepEqual(await values(), pair(expected))
  if (set) {
    await doc.evaluate('localStorage.setItem("qa",' + JSON.stringify(set) + ')')
    await doc.evaluate('document.cookie=' + JSON.stringify('qa=' + set + '; Max-Age=3600; Path=/; SameSite=Lax'))
    assert.deepEqual(await values(), pair(set))
  }
}

function journey(base, ids) {
  const doc = async ({ page }, name) => {
    const target = await page(url => url === base + name)
    await until('local page ' + name, () => target.evaluate('document.readyState === "complete" && document.title === ' + JSON.stringify(name)))
    return target
  }
  const open = async (ctx, name) => {
    const id = await ctx.invoke('tab.new', { url: base + name })
    await doc(ctx, name)
    return id
  }
  const visit = async (ctx, name) => {
    const tabId = await open(ctx, name)
    await ctx.invoke('tab.close', { tabId })
    await until('closed visit ' + name, async () => !(await ctx.state()).tabs[tabId])
  }
  const history = async (invoke, work, upgraded) => {
    const visits = (await invoke('history.list', {})).map(row => row.url)
    for (const [name, present] of Object.entries({ LegacyVisit: !work, HomeVisit: !work, WorkVisit: work, UpgradeVisit: !work && upgraded, PrivateVisit: false })) {
      const url = base + name
      assert.equal(visits.includes(url), present, name + ' history')
      const results = await invoke('search.query', { text: name })
      assert.equal(results.some(row => row.kind === 'history' && row.url === url), present, name + ' search')
    }
  }
  const active = async (ctx, work = false) => {
    const space = work ? ids.work : ids.home
    const tab = work ? ids.workTab : ids.homeTab
    await until('active tab ' + tab, async () => {
      const win = Object.values((await ctx.state()).windows)[0]
      return win.profileId === (work ? ids.profile : 'default') && win.activeSpaceId === space && win.focusedTabId === tab && win.activeTabBySpace[space] === tab &&
        ctx.shell.evaluate('document.querySelector("[data-slot]")?.dataset.slot === ' + JSON.stringify(tab))
    })
    return doc(ctx, work ? 'WorkPage' : 'HomePage')
  }
  const verify = async (ctx, upgraded) => {
    const state = await ctx.state()
    assert.equal(state.settings.searchEngine, 'kagi')
    assert.equal(state.settings.sidebarPosition, upgraded ? 'right' : 'left')
    assert.equal(state.profiles.find(p => p.id === ids.profile)?.name, 'Separate')
    const work = state.spaces.find(s => s.id === ids.work)
    assert.deepEqual([work.name, work.profileId], ['Work', ids.profile])
    assert.equal(state.spaces.find(s => s.id === ids.home)?.name, 'Home')
    assert.equal(state.folders[ids.folder]?.name, 'Saved pages')
    const pin = state.tabs[ids.pin]
    assert.deepEqual([pin.location, pin.spaceId, pin.folderId, pin.customTitle, pin.savedUrl], ['pinned', ids.home, ids.folder, 'Saved page', base + 'PinnedPage'])
    assert.deepEqual(Object.keys(state.tabs).sort(), [ids.pin, ids.homeTab, ids.workTab].sort())
    for (const [name, profileId] of [['HomeVisit', 'default'], ['WorkVisit', ids.profile]]) {
      assert.ok(state.archive.some(item => item.url === base + name && item.profileId === profileId), 'Missing archived ' + name)
    }
    assert.equal(state.archive.some(item => item.url === base + 'UpgradeVisit'), upgraded)
    assert.ok(!JSON.stringify(state).includes('PrivateVisit'))
    await storage(await active(ctx), upgraded ? 'new' : 'home')
    await history(ctx.invoke, false, upgraded)
    await ctx.invoke('space.activate', { spaceId: ids.work })
    await storage(await active(ctx, true), 'work')
    await history(ctx.invoke, true, upgraded)
    await ctx.invoke('space.activate', { spaceId: ids.home })
    await storage(await active(ctx), upgraded ? 'new' : 'home')
  }
  const incognito = async (ctx, upgraded) => {
    const regular = await ctx.shell.evaluate('location.href')
    await ctx.invoke('app.newWindow', { incognito: true })
    const shell = await ctx.page(url => shellUrl(url) && url !== regular)
    await until('Incognito bridge', () => shell.evaluate('!!window.openarc'))
    const invoke = bridge(shell)
    const before = await invoke('state.get')
    assert.equal(Object.values(before.windows)[0].kind, 'incognito')
    assert.deepEqual(before.tabs, {})
    assert.deepEqual(before.archive, [])
    const id = await open({ ...ctx, invoke }, 'PrivateVisit')
    assert.ok((await invoke('state.get')).tabs[id])
    assert.ok(!(await ctx.state()).tabs[id])
    assert.deepEqual(await invoke('history.list', {}), [])
    await storage(await doc(ctx, 'PrivateVisit'), null, 'private')
    await storage(await doc(ctx, 'HomePage'), upgraded ? 'new' : 'home')
    // Leave the private window open through Quit to exercise serialization.
  }
  return {
    async baseline(ctx) {
      const first = await ctx.state()
      ids.home = first.spaces[0].id
      await ctx.invoke('settings.update', { searchEngine: 'kagi' })
      await ctx.invoke('space.update', { spaceId: ids.home, name: 'Home' })
      await visit(ctx, 'HomeVisit')
      ids.pin = await open(ctx, 'PinnedPage')
      ids.folder = await ctx.invoke('folder.new', { name: 'Saved pages', spaceId: ids.home, tabIds: [ids.pin] })
      await ctx.invoke('tab.rename', { tabId: ids.pin, title: 'Saved page' })
      ids.homeTab = await open(ctx, 'HomePage')
      await storage(await active(ctx), null, 'home')
      ids.profile = await ctx.invoke('profile.new', { name: 'Separate' })
      ids.work = await ctx.invoke('space.new', { name: 'Work', profileId: ids.profile })
      assert.deepEqual(await ctx.invoke('history.list', {}), [])
      await visit(ctx, 'WorkVisit')
      ids.workTab = await open(ctx, 'WorkPage')
      await storage(await active(ctx, true), null, 'work')
      await ctx.invoke('space.activate', { spaceId: ids.home })
      await verify(ctx, false)
      await incognito(ctx, false)
    },
    async upgrade(ctx) {
      await verify(ctx, false)
      await visit(ctx, 'UpgradeVisit')
      await ctx.invoke('tab.activate', { tabId: ids.homeTab })
      await ctx.invoke('settings.update', { sidebarPosition: 'right' })
      await storage(await active(ctx), 'home', 'new')
      await verify(ctx, true)
      await incognito(ctx, true)
    },
    verify
  }
}

async function restore(ctx, traffic, ids) {
  const { state, invoke, shell, shot } = ctx
  const card = () => shell.evaluate('!!document.querySelector("[data-session-recovery]")')
  await until('Restore pages prompt', card)
  assert.ok(await invoke('session.recovery', { action: 'check' }))
  const dormant = await state()
  const roles = new Map([[ids.homeTab, 'home'], [ids.workTab, 'work'], [ids.pin, 'pin']])
  const role = id => roles.get(id) ?? 'unexpected'
  const windows = Object.values(dormant.windows).map(w => ({ kind: w.kind, focused: w.focusedTabId === null ? null : role(w.focusedTabId) }))
  assert.deepEqual(windows, [{ kind: 'main', focused: null }], 'Unexpected window or focus before Restore')
  const pages = Object.entries(dormant.tabs).map(([id, tab]) => ({ role: role(id), live: !!(tab.live || tab.webContentsId), loading: !!tab.loading }))
  pages.sort((a, b) => a.role.localeCompare(b.role))
  assert.deepEqual(pages, ['home', 'pin', 'work'].map(role => ({ role, live: false, loading: false })), 'Expected only dormant saved tabs before Restore')
  await shot('before-restore')
  const point = await shell.evaluate('(() => {' +
    'const b = [...document.querySelectorAll("[data-session-recovery] button")].find(el => el.textContent === "Restore")\n' +
    'const r = b.getBoundingClientRect()\n' +
    'const x = r.left + r.width / 2, y = r.top + r.height / 2\n' +
    'return b.contains(document.elementFromPoint(x, y)) && { x, y } })()')
  assert.ok(point, 'Restore must be clickable')
  assert.deepEqual(traffic.requests, [], 'Unexpected page or icon request before Restore')
  assert.equal(traffic.connections, 0, 'Unexpected preconnect before Restore')
  for (const type of ['mousePressed', 'mouseReleased']) await shell.send('Input.dispatchMouseEvent', { type, ...point, button: 'left', clickCount: 1 })
  await until('restored document request', () => traffic.requests.includes('/HomePage'), 30000)
  assert.ok(!traffic.requests.some(url => /WorkPage|PinnedPage/.test(url)), 'Only the selected page may load on Restore')
  await until('consumed recovery prompt', async () => !await card())
  assert.equal(await invoke('session.recovery', { action: 'check' }), false)
}

async function main(args) {
  const rehearsal = args[2] === '--same-version-rehearsal'
  if (args.length !== (rehearsal ? 3 : 2)) throw Error('Usage: node packaged-upgrade.mjs /old/OpenArc.app /new/OpenArc.app [--same-version-rehearsal]')
  const old = buildInfo(args[0])
  const next = buildInfo(args[1])
  checkPair(old, next, rehearsal)
  const prefix = join(tmpdir(), 'oa-manual-upgrade-')
  assertTestProfile(prefix)
  const root = mkdtempSync(prefix)
  const identity = lstatSync(root)
  const profile = join(root, 'profile')
  const backup = join(root, 'backup')
  const recovery = join(root, 'recovery')
  const rollback = join(root, 'rollback')
  const ids = {}
  const builds = [old, next].map(({ version, sha256 }) => ({ version, sha256 }))
  const report = { rehearsal, builds, passed: [] }
  const record = stage => {
    report.passed.push(stage)
    writeFileSync(join(root, 'result.json'), JSON.stringify(report, null, 2))
    console.log('Passed', stage)
  }
  console.log(root)
  console.log(rehearsal ? 'Same-version rehearsal' : 'Manual upgrade', builds)
  execFileSync(process.execPath, [join(import.meta.dirname, 'packaged-sites.mjs'), next.app, '--local-setup'], { stdio: 'inherit' })
  record('fresh-onboarding')
  const traffic = { requests: [], connections: 0 }
  const server = createServer((req, res) => {
    // Count icon requests too. The shell can render a saved tab without loading its page.
    const icon = /^\/icon-[a-z]+\.png$/i.test(req.url)
    if (icon || req.url === '/favicon.ico') {
      traffic.requests.push(req.url)
      res.writeHead(200, { 'Content-Type': 'image/png', 'Cache-Control': 'no-store' })
      return res.end(Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64'))
    }
    if (!/^\/[a-z]+$/i.test(req.url)) return res.writeHead(404).end()
    traffic.requests.push(req.url)
    res.writeHead(200, { 'Content-Type': 'text/html', 'Cache-Control': 'no-store' })
    res.end('<!doctype html><link rel="icon" href="/icon-' + req.url.slice(1) + '.png"><title>' + req.url.slice(1) + '</title><main>OpenArc upgrade fixture</main>')
  })
  server.on('connection', () => traffic.connections++)
  const base = 'http://127.0.0.1:' + await listen(server) + '/'
  const { baseline, upgrade, verify } = journey(base, ids)
  let interruptedState
  const stage = async (label, build, data, run) => {
    traffic.requests = []
    traffic.connections = 0
    console.log('Testing', label, build.version)
    await launch(root, label, build, data, async ctx => {
      await run(ctx)
      if (run !== upgrade) return
      // A clean quit can save zero open windows. Capture the real on-disk window list while still running.
      interruptedState = await until('persisted live session', () => {
        const bytes = readFileSync(statePath(data))
        const saved = JSON.parse(bytes)
        const [row] = saved.recoveryWindows ?? []
        if (saved.settings.sidebarPosition !== 'right' || row?.activeSpaceId !== ids.home ||
            row.activeTabBySpace[ids.home] !== ids.homeTab || row.activeTabBySpace[ids.work] !== ids.workTab) return
        assert.equal(saved.recoveryWindows.length, 1)
        assert.equal(row.kind, 'main')
        assert.ok(!bytes.includes('PrivateVisit'))
        return bytes
      })
    })
    for (const file of [statePath(data), statePath(data) + '.bak']) {
      assert.ok(!readFileSync(file, 'utf8').includes('PrivateVisit'), 'Incognito URL reached saved state')
    }
    const saved = JSON.parse(readFileSync(statePath(data), 'utf8'))
    assert.equal(saved.lastSession.activeSpaceId, ids.home)
    assert.equal(saved.lastSession.activeTabBySpace[ids.home], ids.homeTab)
    assert.equal(saved.lastSession.activeTabBySpace[ids.work], ids.workTab)
    assert.equal(traffic.requests.filter(url => url === '/PrivateVisit').length, [baseline, upgrade].includes(run) ? 1 : 0)
    record(label)
  }
  try {
    seed(profile, base)
    await stage('baseline', old, profile, baseline)
    snapshot(profile, backup)
    const before = digest(statePath(backup))
    await stage('upgrade', next, profile, upgrade)
    const after = digest(statePath(profile))
    assert.notEqual(before, after)

    // Simulate an interruption only on a copy. Prove the app's own backup is usable too.
    snapshot(profile, recovery)
    writeFileSync(statePath(recovery), interruptedState)
    writeFileSync(marker(recovery), '', { flag: 'wx', mode: 0o600 })
    await stage('interrupted-session', next, recovery, async ctx => {
      await restore(ctx, traffic, ids)
      await verify(ctx, true)
      await until('saved restored selection', () => {
        const saved = JSON.parse(readFileSync(statePath(recovery), 'utf8'))
        return saved.lastSession.activeTabBySpace[ids.home] === ids.homeTab && saved.settings.sidebarPosition === 'right'
      })
    })
    const broken = '{"profiles":'
    const previous = JSON.parse(readFileSync(statePath(recovery) + '.bak', 'utf8'))
    assert.equal(previous.lastSession.activeTabBySpace[ids.home], ids.homeTab)
    assert.equal(previous.settings.sidebarPosition, 'right')
    writeFileSync(statePath(recovery), broken)
    await stage('damaged-state', next, recovery, async ctx => {
      await verify(ctx, true)
      const preserved = readdirSync(recovery).filter(name => /^state\.json\.invalid-\d+$/.test(name))
      assert.equal(preserved.length, 1)
      assert.equal(readFileSync(join(recovery, preserved[0]), 'utf8'), broken)
    })

    // Never run the older app against an upgraded profile. Restore a copy of the pre-upgrade snapshot.
    assert.equal(digest(statePath(backup)), before)
    snapshot(backup, rollback)
    await stage('rollback', old, rollback, ctx => verify(ctx, false))
    assert.equal(digest(statePath(backup)), before)
    assert.equal(digest(statePath(profile)), after)
    await stage('reopen-upgrade', next, profile, ctx => verify(ctx, true))
    const final = lstatSync(root)
    assert.ok(final.isDirectory() && final.ino === identity.ino && final.dev === identity.dev)
    for (const dir of [profile, backup, recovery, rollback]) {
      stopped(dir)
      rmSync(dir, { recursive: true })
    }
    record('snapshot-integrity')
    console.log(rehearsal ? 'Rehearsal only. Version upgrade not tested.' : 'Cross-version fixture passed. Rollback used the pre-upgrade backup.')
  } finally {
    server.closeAllConnections()
    server.close()
  }
}

if (import.meta.main) await main(process.argv.slice(2))
