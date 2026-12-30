// Run from the repository root with an optional absolute path to a packaged OpenArc.app.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { setTimeout as wait } from 'node:timers/promises'
import { assertFreePorts, assertTestLaunch, assertTestProfile, waitForTestWindow } from './test-profile.mjs'
import { inspectPage } from './site-probe.mjs'

const bundle = assertTestLaunch(process.argv[2])
const prefix = join(tmpdir(), 'oa-link-history-')
assertTestProfile(prefix)
const root = mkdtempSync(prefix)
const profile = join(root, 'profile')
assertTestProfile(profile)
process.env.OA_PROFILE = profile
const stateFile = join(profile, 'state.json')
const server = createServer((req, res) => {
  res.writeHead(200, { 'Content-Type': 'text/html' })
  res.end(
    '<title>' +
      req.url.slice(1) +
      '</title><a style="display:block;width:220px;height:70px" href="/child" target="_blank">Child</a><a style="display:block;width:220px;height:70px" href="/next">Next</a><input>'
  )
})
await new Promise((done) => server.listen(0, '127.0.0.1', done))
const base = 'http://127.0.0.1:' + server.address().port
mkdirSync(profile)
writeFileSync(
  stateFile,
  JSON.stringify({
    settings: { onboarded: true, warnBeforeQuit: false, autoUpdate: false, littleArcGlobalShortcut: false, searchSuggestions: false, developerModeOnLocalhost: false, archiveAfter: 'never' }
  })
)
console.log(root)
const script = (name, ...args) => execFileSync(process.execPath, [join(import.meta.dirname, name + '.mjs'), ...args], { encoding: 'utf8', timeout: 10000 }).trim()
const evaluate = (view, code) => JSON.parse(script('cdp-eval', 'view=' + view, code))
const shell = (code) => evaluate('shell', code)
const act = (...args) => shell('window.openarc.invoke(...' + JSON.stringify(args) + ').then(value=>value??true)')
const active = () => shell('window.openarc.invoke("state.get").then(s=>{const w=Object.values(s.windows)[0];return w.activeTabBySpace[w.activeSpaceId]})')
const command = (id) => act('command.run', { id })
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
  execFileSync('open', [
    '-g',
    '-n',
    '--env',
    'OA_TEST_WINDOW=desktop',
    '--stderr',
    join(root, 'log'),
    '-a',
    ...args,
    '--oa-isolated-test',
    '--use-mock-keychain',
    '--user-data-dir=' + profile,
    '--remote-debugging-port=' + port,
    '--disable-backgrounding-occluded-windows',
    '--disable-renderer-backgrounding'
  ])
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
async function archiveAfterRestart() {
  const anchor = await add('Anchor')
  const ids = []
  for (const name of ['First', 'Second', 'Third', 'Fourth', 'Fifth']) ids.push(await add(name))
  const press = (...keys) => script('cdp-key', 'view=shell', '--burst', ...keys.map(key => 'Meta+' + key))
  const close = ids.map(() => 'KeyW')
  const undo = ids.map(() => 'KeyZ')
  const snapshot = () => shell(`window.openarc.invoke('state.get').then(s => ({
    order: Object.values(s.tabs).sort((a, b) => a.order - b.order).map(t => t.id),
    focused: Object.values(s.windows)[0].focusedTabId,
    page: s.tabs['${ids.at(-1)}']?.webContentsId,
    archive: s.archive.map(a => a.reopen?.id),
    archiveIds: s.archive.map(a => a.id)
  }))`)
  const archived = () => snapshot().archive
  const checkOpen = () => {
    const state = snapshot()
    assert.deepEqual(state.archive, [])
    assert.deepEqual(state.order, [anchor, ...ids].reverse())
    assert.equal(state.focused, ids.at(-1))
  }
  const originalPage = snapshot().page
  press(...close, ...undo)
  await until(() => {
    const current = snapshot().page
    return current && current !== originalPage
  })
  checkOpen()
  press(...close)
  await until(() => active() === anchor)
  assert.deepEqual(archived(), ids)
  const archiveIds = snapshot().archiveIds
  await quit()
  await launch()
  assert.deepEqual(archived(), ids)
  assert.deepEqual(snapshot().archiveIds, archiveIds)
  command('archive.view')
  const buttons = 'Array.from(document.querySelectorAll(\'button[title="Restore"]\'))'
  await until(() => shell(buttons + '.length') === ids.length)
  script('cdp-shot', 'view=shell', join(root, 'archived.png'))
  press('KeyZ')
  await until(() => active() === ids[0])
  assert.deepEqual(archived(), ids.slice(1))
  press(...undo.slice(1))
  await until(() => active() === ids.at(-1))
  checkOpen()
  await until(() => shell(buttons + '.length') === 0)
  press('Shift+KeyT')
  checkOpen()
  press(...close, 'KeyW')
  await until(() => archived().length === ids.length + 1)
  assert.deepEqual(archived(), [anchor, ...ids])
  press('KeyZ', ...undo)
  await until(() => active() === ids.at(-1))
  checkOpen()
  console.log('Rapid close, immediate undo, persistent Archive IDs and one restoration per tab passed')
}

async function linkHistory() {
  const id = await add('source')
  const click = (name, y) => script('cdp-mouse', 'drag', base + '/' + name, '42', String(y), '42')
  const current = () => shell('window.openarc.invoke("state.get").then(s=>s.tabs[Object.values(s.windows)[0].focusedTabId]?.title)')
  script('cdp-eval', base + '/source', 'document.querySelector("input").value="keep"')
  click('source', 35)
  await until(() => current() === 'child')
  const child = active()
  assert.notEqual(child, id)
  const btns = 'document.querySelector(\'button[title^="Toggle Sidebar"]\').parentElement.querySelectorAll("button")'
  await until(() => shell('!' + btns + '[1].disabled'))
  script('cdp-shot', 'view=shell', join(root, 'back.png'))
  click('child', 105)
  await until(() => current() === 'next')
  command('tab.back')
  await until(() => current() === 'child')
  assert.equal(active(), child)
  command('tab.forward')
  await until(() => current() === 'next')
  command('tab.back')
  await until(() => current() === 'child')
  shell(btns + '[1].click();true')
  await until(() => active() === id)
  assert.ok(!shell('window.openarc.invoke("state.get").then(s=>!!s.tabs["' + child + '"])'))
  assert.equal(JSON.parse(script('cdp-eval', base + '/source', 'document.querySelector("input").value')), 'keep')
  click('source', 35)
  await until(() => current() === 'child')
  const linked = active()
  const rootShell = (await targets()).find((t) => t.url.includes('view=shell')).url
  const invoke = (url, ...args) => JSON.parse(script('cdp-eval', url, 'window.openarc.invoke(...' + JSON.stringify(args) + ').then(v=>v??true)'))
  const canBack = (url, tabId) => JSON.parse(script('cdp-eval', url, 'window.openarc.invoke("state.get").then(s=>s.tabs["' + tabId + '"]?.canGoBack??"missing")'))
  const show = async (incognito) => {
    const old = (await targets()).map((t) => t.id)
    invoke(rootShell, 'app.newWindow', { incognito })
    const find = async () => (await targets()).find((t) => !old.includes(t.id) && t.url.includes('view=shell'))
    await until(find)
    await wait(800)
    return (await find()).url
  }
  const documentId = (url, row) => JSON.parse(script('cdp-eval', url, 'window.openarc.invoke("state.get").then(s=>s.tabs[' + JSON.stringify(row) + ']?.webContentsId??0)'))
  const original = documentId(rootShell, id)
  assert.ok(original)
  const sockets = []
  const first = await inspectPage(instance, sockets, url => url === base + '/source')
  const second = await show(false)
  try {
    invoke(second, 'tab.activate', { tabId: id })
    await until(() => documentId(second, id))
    const copy = documentId(second, id)
    assert.notEqual(copy, original)
    await until(async () => (await targets()).filter(t => t.url === base + '/source').length === 2)
    assert.equal(canBack(rootShell, linked), true)
    invoke(rootShell, 'tab.back', { tabId: linked })
    await until(() => canBack(rootShell, linked) === 'missing')
    assert.equal(documentId(rootShell, id), original)
    assert.equal(documentId(second, id), copy)
    assert.equal(await first.evaluate('document.querySelector("input").value'), 'keep')
    console.log('Child Back preserved both independent Today documents and the original draft')
  } finally {
    for (const ws of sockets) ws.close()
  }
  // Pin a separate opener after following its link. These two windows share one live document.
  const saved = invoke(rootShell, 'tab.new', { url: base + '/saved' })
  await until(async () => (await targets()).some(t => t.url === base + '/saved'))
  await until(() => JSON.parse(script('cdp-eval', base + '/saved', '!!document.querySelector("a")')))
  click('saved', 35)
  const childId = () => JSON.parse(script('cdp-eval', rootShell, 'window.openarc.invoke("state.get").then(s=>Object.values(s.tabs).find(t=>t.url==="' + base + '/child")?.id??"")'))
  await until(childId)
  const guarded = childId()
  invoke(rootShell, 'tab.pin', { tabId: saved })
  invoke(second, 'tab.activate', { tabId: saved })
  await until(() => canBack(rootShell, guarded) === false)
  assert.equal(documentId(rootShell, saved), documentId(second, saved))
  invoke(rootShell, 'tab.back', { tabId: guarded })
  await wait(250)
  assert.equal(canBack(rootShell, guarded), false)
  console.log('Back guarded while another window displays the same pinned document')
  invoke(second, 'tab.new', { url: base + '/neutral' })
  await until(() => canBack(rootShell, guarded) === true)
  invoke(rootShell, 'tab.back', { tabId: guarded })
  await until(() => canBack(rootShell, guarded) === 'missing')
  const inc = await show(true)
  const privId = invoke(inc, 'tab.new', { url: base + '/private' })
  await until(async () => (await targets()).some((t) => t.url === base + '/private'))
  await wait(400)
  click('private', 35)
  await until(async () => (await targets()).some((t) => t.url === base + '/child'))
  const findChild = () => JSON.parse(script('cdp-eval', inc, 'window.openarc.invoke("state.get").then(s=>Object.values(s.tabs).find(t=>t.url==="' + base + '/child")?.id??"missing")'))
  await until(() => findChild() !== 'missing')
  const privChild = findChild()
  assert.equal(canBack(inc, privChild), true)
  assert.equal(canBack(rootShell, privChild), 'missing')
  invoke(inc, 'tab.back', { tabId: privChild })
  await until(() => findChild() === 'missing')
  assert.equal(canBack(inc, privId), false)
  assert.equal(canBack(rootShell, privId), 'missing')
  console.log('Private child Back isolated, ordinary and private origins intact')
  console.log('Link navigation, draft preservation and window isolation passed')
}

try {
  await launch()
  if (process.argv.includes('--archive')) await archiveAfterRestart()
  else await linkHistory()
  await quit()
} finally {
  server.close()
  script('bg-instance', 'stop', profile)
}
