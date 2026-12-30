// Run from the repository root with an optional absolute path to a packaged OpenArc.app.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { DatabaseSync } from 'node:sqlite'
import { assertFreePorts, assertTestLaunch, assertTestProfile, waitForTestWindow } from './test-profile.mjs'
import { join, resolve } from 'node:path'
import { setTimeout as wait } from 'node:timers/promises'

const bundle = assertTestLaunch(process.argv[2])
const prefix = join(tmpdir(), 'oa-reopen-search-')
assertTestProfile(prefix)
const root = mkdtempSync(prefix)
const profile = join(root, 'profile')
assertTestProfile(profile)
process.env.OA_PROFILE = profile
const stateFile = join(profile, 'state.json')
const server = createServer((req, res) => {
  res.writeHead(200, { 'Content-Type': 'text/html' })
  res.end('<title>' + req.url.slice(1) + '</title>Local fixture')
})
await new Promise((done) => server.listen(0, '127.0.0.1', done))
const base = 'http://127.0.0.1:' + server.address().port
mkdirSync(profile)
const legacy = new DatabaseSync(join(profile, 'history.sqlite'))
legacy.exec("CREATE TABLE history (id INTEGER PRIMARY KEY AUTOINCREMENT, url TEXT NOT NULL UNIQUE, title TEXT NOT NULL DEFAULT '', favicon TEXT, visited_at INTEGER NOT NULL, visit_count INTEGER NOT NULL DEFAULT 1)")
legacy.prepare('INSERT INTO history (url, title, visited_at) VALUES (?, ?, ?)').run(base + '/LegacyMarker', 'LegacyMarker', Date.now())
const international = new URL('https://bücher.test/資料').href
legacy.prepare('INSERT INTO history (url, title, visited_at) VALUES (?, ?, ?)').run(international, 'Catalog', Date.now())
legacy.close()
writeFileSync(stateFile, JSON.stringify({ settings: { onboarded: true, warnBeforeQuit: false, autoUpdate: false, littleArcGlobalShortcut: false, searchSuggestions: false, developerModeOnLocalhost: false, archiveAfter: 'never' } }))
console.log(root)
const script = (name, ...args) => execFileSync(process.execPath, [join(import.meta.dirname, name + '.mjs'), ...args], {
  env: instance ? { ...process.env, OA_TEST_BROWSER_PID: String(instance.pid) } : process.env,
  encoding: 'utf8', timeout: 10000
}).trim()
const evaluate = (view, code) => JSON.parse(script('cdp-eval', view.includes('://') ? view : 'view=' + view, code))
const shell = (code) => evaluate('shell', code)
const overlay = (code) => evaluate('overlay', code)
const act = (...args) => shell('window.openarc.invoke(...' + JSON.stringify(args) + ').then(value=>value??true)')
const key = (view, chord) => script('cdp-key', 'view=' + view, chord)
const active = () => shell('window.openarc.invoke("state.get").then(s=>{const w=Object.values(s.windows)[0];return w.activeTabBySpace[w.activeSpaceId]})')
const rows = () => overlay('Array.from(document.querySelectorAll("[data-cmd-index]"),r=>r.innerText)')
const command = (id) => act('command.run', { id })
const checkLegacy = (visible) => {
  assert.equal(act('history.list', { query: 'LegacyMarker' }).length, visible ? 1 : 0)
  assert.equal(act('search.query', { text: 'LegacyMarker' }).some((r) => r.kind === 'history' && r.url === base + '/LegacyMarker'), visible)
  assert.equal(act('search.query', { text: 'BÜCHER.test/資料' }).some(r => r.kind === 'history' && r.url === international), visible)
}
const recent = () => act('search.query', { text: '' }).map((r) => r.title)
const until = async (check) => {
  for (let i = 0; i < 100; i++) {
    if (await check()) return
    await wait(120)
  }
  throw Error('Timed out: ' + check)
}

let instance
const targets = async () => (await instance.inspect()).targets
async function launch() {
  const socket = createServer()
  await new Promise((done) => socket.listen(0, '127.0.0.1', done))
  const port = String(socket.address().port)
  await new Promise((done) => socket.close(done))
  await assertFreePorts(port)
  process.env.OA_PORT = port
  const args = bundle ? [bundle, '--args'] : [resolve('node_modules/electron/dist/Electron.app'), '--args', resolve('out/main/index.js')]
  execFileSync('open', ['-g', '-n', '--env', 'OA_TEST_WINDOW=desktop', '--stderr', join(root, 'log'), '-a', ...args, '--oa-isolated-test', '--use-mock-keychain', '--user-data-dir=' + profile, '--remote-debugging-port=' + port, '--disable-backgrounding-occluded-windows', '--disable-renderer-backgrounding'])
  instance = await waitForTestWindow(port)
  await until(() => shell('!!window.openarc'))
}
async function quit() {
  shell('setTimeout(()=>window.openarc.invoke("command.run",{id:"app.quit"}),120); true')
  await until(instance.exited)
}
const add = async (name) => {
  const tabId = act('tab.new', { url: base + '/' + name })
  await until(() => shell('window.openarc.invoke("state.get").then(s=>s.tabs["' + tabId + '"].title)') === name)
  return tabId
}
const activate = (tabId) => act('tab.activate', { tabId })
const openBar = async (name) => {
  key('shell', 'Meta+KeyT')
  await until(() => overlay('document.activeElement?.tagName==="INPUT"'))
  await wait(250)
  script('cdp-shot', 'view=overlay', join(root, name + '.png'))
  return rows()
}

try {
  await launch()
  checkLegacy(true)
  const archive = await add('OldVisit')
  act('tab.close', { tabId: archive })
  const a = await add('Roadmap')
  await add('Dashboard')
  const c = await add('Inbox')
  await add('Reading')
  activate(a)
  activate(c)
  const expected = ['Roadmap', 'Reading', 'Dashboard']
  assert.deepEqual(recent(), expected)
  const before = await openBar('before')
  assert.deepEqual(before.map((s) => s.split('\n')[0]), expected)
  await quit()
  await launch()
  assert.equal(active(), c)
  assert.deepEqual(await openBar('after'), before)
  checkLegacy(true)
  assert.deepEqual(recent(), expected)
  assert.ok(act('search.query', { text: 'OldVisit' }).some((r) => r.kind === 'history'))
  assert.ok(act('search.query', { text: 'roadm' }).some((r) => r.tabId === a))
  command('tab.openLocation')
  await until(() => overlay('document.activeElement?.value') === base + '/Inbox')
  command('tab.new')
  await until(() => overlay('document.activeElement?.value') === '' && rows().length === before.length)
  assert.deepEqual(rows(), before)
  shell('window.openarc.invoke("overlay.close").then(()=>window.openarc.invoke("command.run",{id:"tab.new"})).then(()=>true)')
  await wait(350)
  assert.equal(overlay('document.activeElement?.value'), '')
  assert.deepEqual(rows(), before)
  key('overlay', 'Enter')
  await until(() => active() === a)
  key('shell', 'Ctrl+Tab')
  await until(() => overlay('document.body.innerText.includes("Inbox")'))
  overlay('window.dispatchEvent(new KeyboardEvent("keyup",{key:"Control"}))')
  await until(() => active() === c)
  act('tab.close', { tabId: c })
  await until(() => active() === a)
  assert.deepEqual(recent(), ['Reading', 'Dashboard'])
  const home = shell('window.openarc.invoke("state.get").then(s=>s.spaces[0].id)')
  act('space.new', { name: 'Work' })
  await add('Notebook')
  act('space.activate', { spaceId: home })
  const moved = await openBar('space')
  assert.ok(moved[0].includes('Notebook') && moved[0].includes('Work'))
  key('overlay', 'Escape')
  const profileId = act('profile.new', { name: 'Separate' })
  act('space.new', { name: 'Separate', profileId })
  await add('SeparateTab')
  assert.deepEqual(recent(), [])
  checkLegacy(false)
  act('space.activate', { spaceId: home })
  checkLegacy(true)
  assert.deepEqual(recent(), ['Notebook', 'Reading', 'Dashboard'])
  await quit()
  const saved = JSON.parse(readFileSync(stateFile))
  delete saved.lastSession.mru
  writeFileSync(stateFile, JSON.stringify(saved))
  await launch()
  assert.equal(active(), a)
  assert.deepEqual(recent(), ['Notebook', 'Reading', 'Dashboard'])
  const closed = await add('RestoreMe')
  act('tab.rename', { tabId: closed, title: 'Custom title' })
  act('tab.close', { tabId: closed })
  await until(() => active() !== closed)
  const sibling = await add('Split')
  act('split.add', { tabId: a, withTabId: sibling })
  act('tab.focusPane', { tabId: a })
  act('tab.focusPane', { tabId: sibling })
  await quit()
  await launch()
  assert.equal(active(), sibling)
  assert.equal(shell('window.openarc.invoke("state.get").then(s=>Object.values(s.windows)[0].focusedTabId)'), sibling)
  script('cdp-shot', 'view=shell', join(root, 'split.png'))
  key('shell', 'Meta+Shift+KeyT')
  await until(() => active() === closed)
  assert.equal(shell('window.openarc.invoke("state.get").then(s=>s.tabs["' + closed + '"].customTitle)'), 'Custom title')
  act('settings.update', { developerModeOnLocalhost: true, showFullUrlInToolbar: false })
  const address = () => shell('document.querySelector(".oa-dev-address")?.innerText ?? ""')
  await until(() => address() === base + '/RestoreMe')
  key('shell', 'Meta+KeyL')
  await until(() => overlay('document.activeElement?.value') === base + '/RestoreMe')
  const edited = base + '/Docs/Developer?mode=Local#Section'
  assert.ok(overlay('document.execCommand("insertText", false, ' + JSON.stringify(edited) + ')'))
  await until(() => rows().length > 0)
  script('cdp-shot', 'view=overlay', join(root, 'developer-edit.png'))
  key('overlay', 'Enter')
  await until(() => active() === closed && address() === edited)
  script('cdp-shot', 'view=shell', join(root, 'developer.png'))

  // Leave only localStorage. No open tab, cookie, history, archive or quota database can identify this port.
  const site = base.replace('127.0.0.1', 'localhost')
  const page = site + '/StorageOnly'
  const visit = async () => {
    const id = act('tab.new', { url: page })
    await until(() => shell('window.openarc.invoke("state.get").then(s => s.tabs["' + id + '"]?.title === "StorageOnly")'))
    return id
  }
  const id = await visit()
  assert.equal(evaluate(page, 'localStorage.setItem("private-key","private-value"), localStorage.length'), 1)
  act('tab.close', { tabId: id })
  await until(() => shell('window.openarc.invoke("state.get").then(s => !s.tabs["' + id + '"])'))
  const settings = 'openarc://browser-settings/privacy/content/all'
  act('tab.new', { url: settings })
  const ready = () => until(async () => (await targets()).some(t => t.url === settings) && evaluate(settings, '!!window.openarc'))
  await ready()
  const request = (...args) => evaluate(settings, 'window.openarc.invoke(...' + JSON.stringify(args) + ').then(v=>v??true)')
  request('browser.clearData', { range: 'all', history: true, archive: true, cookies: false, cache: false })
  assert.ok(!act('history.list', {}).some(row => row.url.startsWith(site)))
  assert.ok(shell('window.openarc.invoke("state.get").then(s => !s.archive.some(row => row.url.startsWith(' + JSON.stringify(site) + ')))'))
  const listed = () => request('browser.sites').some(row => row.domain === 'localhost')
  assert.ok(listed())
  await quit()
  const index = join(profile, 'Partitions', 'profile-default', 'Local Storage', 'openarc-origins.json')
  assert.deepEqual(JSON.parse(readFileSync(index, 'utf8')), [site])
  assert.equal(statSync(index).mode & 0o077, 0)
  writeFileSync(index + '.tmp', 'interrupted write', { flag: 'wx' })
  await launch()
  await ready()
  assert.ok(listed())
  assert.ok(!existsSync(index + '.tmp'))
  writeFileSync(index + '.tmp', 'interrupted write', { flag: 'wx' })
  request('browser.deleteSite', { domain: 'localhost' })
  assert.ok(!listed() && !existsSync(index) && !existsSync(index + '.tmp'))
  await quit()
  await launch()
  await ready()
  assert.ok(!listed())
  await visit()
  assert.equal(evaluate(page, 'localStorage.getItem("private-key") === null'), true)
  await quit()
  console.log('Closed localStorage-only site was listed, deleted and remained empty across restarts')
  console.log('Reopen, search, Control-Tab, close, Spaces, profiles, legacy restore, split focus, ⇧⌘T and Developer Mode address editing passed')
} finally {
  server.close()
  script('bg-instance', 'stop', profile)
}
