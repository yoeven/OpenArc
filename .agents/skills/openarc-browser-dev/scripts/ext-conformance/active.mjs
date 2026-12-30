// Runs the activeTab extension (ext-active) in a browser over CDP: what it may do in a tab before its button is used
// there, after, after the tab goes to another page of the site, to another site and back; then the same for a site and
// for `storage` granted through chrome.permissions.request (what its content script sees included).
// Usage: CFT=<binary> node active.mjs chrome <out.json>   starts Chrome for Testing headless itself
//        OA_PROFILE=<test profile> node active.mjs openarc <cdp-port> <out.json> <inspector-port>  an OpenArc test instance with ext-active installed (OA_EXT=ext-active sh openarc.sh)
//        node active.mjs --diff <chrome.json> <openarc.json>
import { execFileSync, spawn } from 'node:child_process'
import { commandChannel, fixtureDebugger } from './debugger.mjs'
import { chromeBinary, chromeProfile, requireFixture } from './fixture.mjs'
import { readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const [, , mode, a, b] = process.argv
if (mode === '--diff') {
  const [x, y] = [a, b].map((file) => JSON.parse(readFileSync(file, 'utf8')))
  for (const report of [x, y]) delete report.openarcOnly
  let differences = 0
  const walk = (p, q, path) => {
    if (p && q && typeof p === 'object' && typeof q === 'object' && !Array.isArray(p) && !Array.isArray(q)) {
      for (const key of new Set([...Object.keys(p), ...Object.keys(q)])) walk(p[key], q[key], path ? `${path}.${key}` : key)
    } else if (JSON.stringify(p) !== JSON.stringify(q)) {
      differences++
      console.log(`${path}\n    first:  ${JSON.stringify(p)}\n    second: ${JSON.stringify(q)}`)
    }
  }
  walk(x, y, '')
  console.log(differences ? `\n${differences} differences` : 'the same')
  process.exit(differences ? 1 : 0)
}

const HERE = dirname(fileURLToPath(import.meta.url))
const ID = 'jnlfjheidbmdcpkolbbegfojhkpgodpk'
const BASE = 'http://127.0.0.1:9479'
const OTHER = 'http://localhost:9479'
const chromeMode = mode === 'chrome'
const out = chromeMode ? a : b
if (!['chrome', 'openarc'].includes(mode) || !out) throw Error('Choose chrome or openarc and a report path')
const binary = chromeMode ? chromeBinary(process.env.CFT) : null
const profile = chromeMode ? chromeProfile() : requireFixture(process.env.OA_PROFILE, 'ext-active')
if (!chromeMode && !process.argv[5]) throw Error('Expected an isolated inspector')
const ports = chromeMode ? null : fixtureDebugger(a, 'ext-active', { inspect: process.argv[5], chrome: false, profile })

// One connection to the browser; every target is a session on it.
let write
let child
const { got, close, send } = commandChannel(text => write(text))
if (chromeMode) {
  child = spawn(binary, ['--headless=new', '--use-mock-keychain', '--password-store=basic', `--user-data-dir=${profile}`, '--remote-debugging-pipe', '--enable-unsafe-extension-debugging', '--no-first-run', '--no-default-browser-check', '--mute-audio', '--disable-background-networking', 'about:blank'], { stdio: ['ignore', 'ignore', 'ignore', 'pipe', 'pipe'] })
  process.once('exit', () => child.kill())
  child.once('exit', close)
  let buffer = ''
  child.stdio[4].on('data', (data) => {
    buffer += data
    for (let i = buffer.indexOf('\0'); i >= 0; i = buffer.indexOf('\0')) {
      got(buffer.slice(0, i))
      buffer = buffer.slice(i + 1)
    }
  })
  write = (text) => child.stdio[3].write(text + '\0')
  await sleep(1500)
} else {
  const { webSocketDebuggerUrl } = await (await ports.cdp.request('version')).json()
  const ws = ports.cdp.connect(webSocketDebuggerUrl)
  await new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = () => reject(new Error('cannot reach the test instance')) })
  ws.onmessage = (m) => got(m.data)
  ws.onclose = close
  write = (text) => ws.send(text)
}
const targets = async (filter) => (await send('Target.getTargets', filter ? { filter } : {})).targetInfos
const find = async (test, what, filter) => {
  for (let i = 0; i < 60; i++) {
    const t = (await targets(filter)).find(test)
    if (t) return t
    await sleep(250)
  }
  throw new Error(`${what} not found`)
}
const attach = async (target) => (await send('Target.attachToTarget', { targetId: target.targetId, flatten: true })).sessionId
const evaluate = async (session, expression) => {
  const r = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true }, session)
  if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text)
  return r.result.value
}

const report = {}
try {
  if (chromeMode) {
    await send('Extensions.loadUnpacked', { path: join(HERE, 'ext-active') })
    // Chrome turns an unpacked extension off some seconds after it starts unless developer mode is on.
    const { targetId } = await send('Target.createTarget', { url: 'chrome://extensions/' })
    await sleep(1200)
    const settings = await attach({ targetId })
    await evaluate(settings, `(async () => { await chrome.developerPrivate.updateProfileConfiguration({ inDeveloperMode: true }); const info = await chrome.developerPrivate.getExtensionInfo('${ID}'); if (info.state !== 'ENABLED') await chrome.management.setEnabled('${ID}', true) })()`)
    await send('Target.closeTarget', { targetId })
    await sleep(1000)
  }
  const worker = await attach(await find((t) => t.type === 'service_worker' && t.url === `chrome-extension://${ID}/active-sw.js`, 'the worker of ext-active'))
  // The worker outlives a run, and its count with it: a second run on the same instance would differ by that alone.
  await evaluate(worker, 'clicks = 0')
  const pageTab = await evaluate(worker, 'oaOpenPage()')
  const pageTarget = await find((t) => t.url === `chrome-extension://${ID}/page.html`, 'page.html of ext-active')
  const page = await attach(pageTarget)
  const ext = (expression) => evaluate(page, expression)
  for (let i = 0; i < 40 && (await ext('typeof window.oaState')) !== 'function'; i++) await sleep(250)

  const other = await ext(`oaOpen('${BASE}/plain?other', false)`)
  const tab = await ext(`oaOpen('${BASE}/', true)`)
  const tabTarget = await find((t) => t.url === `${BASE}/` && t.type !== 'tab', 'the test tab')
  const web = await attach(tabTarget)
  // A frame of another site and an empty one, beside the page's own.
  await evaluate(web, `new Promise((done) => { const f = document.createElement('iframe'); f.src = '${OTHER}/frame'; f.onload = () => done(1); document.body.append(f, document.createElement('iframe')) })`)
  const state = (capture) => ext(`oaState(${tab}, ${other}, ${!!capture})`)
  /** The user clicks the extension's button on the test tab. */
  const press = async () => {
    if (chromeMode) {
      const wanted = await ext(`chrome.tabs.get(${tab}).then((t) => t.url || t.pendingUrl || '')`).catch(() => '')
      const shown = await evaluate(web, 'location.href')
      const holder = await find((t) => t.type === 'tab' && (t.url === shown || t.url === wanted), 'the tab target', [{ type: 'tab' }])
      await send('Extensions.triggerAction', { id: ID, targetId: holder.targetId })
    } else {
      const shell = await attach(await find((t) => t.url.includes('view=shell'), 'the shell'))
      const shown = await evaluate(web, 'location.href')
      await evaluate(shell, `(async () => { const s = await window.openarc.invoke('state.get'); const t = Object.values(s.tabs).find((t) => t.url === ${JSON.stringify(shown)}); if (!t) throw new Error('no OpenArc tab at ' + ${JSON.stringify(shown)}); await window.openarc.invoke('extension.activate', { tabId: t.id, extensionId: '${ID}', anchor: { x: 10, y: 10, width: 10, height: 10 } }) })()`)
    }
    await sleep(500)
  }
  /** A real click on one of page.html's buttons: the gesture chrome.permissions.request needs. */
  const click = async (y) => {
    await ext(`oaActivate(${pageTab})`)
    await ext('window.last = null')
    for (const type of ['mousePressed', 'mouseReleased']) await send('Input.dispatchMouseEvent', { type, x: 100, y, button: 'left', clickCount: 1 }, page)
    let last = 'the click was not answered in 15 s'
    for (let i = 0; i < 60; i++) {
      const value = await ext('window.last')
      if (value) {
        last = value
        break
      }
      await sleep(250)
    }
    await ext(`oaActivate(${tab})`)
    return last
  }
  const BUTTON = { grantStorage: 30, removeStorage: 110, grantHost: 190, removeHost: 270 }

  report.before = await state(true)
  await press()
  report.clicked = await state(true)
  await ext(`oaGo(${tab}, '${BASE}/plain?same')`)
  report.sameSite = await state(true)
  await ext(`oaGo(${tab}, '${OTHER}/plain?other-site')`)
  report.otherSite = await state(true)
  await ext(`oaGo(${tab}, '${BASE}/plain?back')`)
  report.back = await state(true)
  await press()
  report.clickedAgain = await state()
  // Its site here is one its content script runs on and nothing more: there is nothing the user could grant.
  report.requestsNotGrantable = await ext(`oaRequests(${tab})`)

  // An optional site is closed until the user grants it, and open without a click on the tab once they have.
  await ext(`oaGo(${tab}, '${OTHER}/plain?optional')`)
  report.host = { before: await state(), requests: await ext(`oaRequests(${tab})`) }
  if (!chromeMode) {
    // Headless Chrome cannot answer this sheet. Check it separately in the inactive OpenArc fixture.
    const main = body => {
      const value = execFileSync(process.execPath, [join(HERE, '../main-eval.mjs'), body], {
        env: { ...process.env, OA_PROFILE: profile, OA_INSPECT: process.argv[5] }, encoding: 'utf8', timeout: 10000
      }).trim()
      if (value !== 'true') throw Error('Optional host consent fixture failed: ' + value)
    }
    const only = (report.openarcOnly = {})
    main(`
      const { app, BaseWindow, dialog } = require('electron')
      if (!app.commandLine.hasSwitch('oa-isolated-test') || !app.commandLine.hasSwitch('use-mock-keychain') ||
          process.env.OA_TEST_WINDOW !== 'desktop' || !Array.isArray(globalThis.__prompts) || globalThis.__restoreHostSheet) return false
      const owners = BaseWindow.getAllWindows().filter(w => w.contentView.children.some(v => v.webContents?.getURL().startsWith('openarc://ui/?view=shell')))
      if (owners.length !== 1) return false
      const owner = owners[0]
      const show = dialog.showMessageBox
      const focus = owner.isFocused
      let approved = false
      globalThis.__restoreHostSheet = () => {
        owner.isFocused = focus
        dialog.showMessageBox = show
        delete globalThis.__restoreHostSheet
        return approved
      }
      owner.isFocused = () => true
      dialog.showMessageBox = async (parent, options) => {
        if (approved || parent !== owner || !options?.message?.includes('OpenArc conformance (activeTab)') ||
            !options.detail?.includes('localhost') || options.cancelId !== 1) return { response: 1 }
        approved = true
        return { response: 0 }
      }
      return true
    `)
    try {
      only.grant = await click(BUTTON.grantHost)
    } finally {
      main('return globalThis.__restoreHostSheet()')
    }
    only.granted = await state()
    only.remove = await click(BUTTON.removeHost)
    only.removed = await state()
    if (only.grant.ok !== true || only.granted.contains !== true || only.remove.ok !== true || only.removed.contains !== false) throw Error('Optional host grant or removal failed')
  }

  // `storage` as an optional permission, seen from a content script: one that was running, and one that starts afterwards.
  await ext(`oaGo(${tab}, '${BASE}/plain?storage')`)
  report.storage = { before: await ext(`oaContent(${tab}, true)`), grant: await click(BUTTON.grantStorage) }
  await sleep(400)
  report.storage.grantedRunning = await ext(`oaContent(${tab}, true)`)
  await ext(`oaGo(${tab})`)
  report.storage.grantedNew = await ext(`oaContent(${tab}, true)`)
  report.storage.remove = await click(BUTTON.removeStorage)
  await sleep(400)
  report.storage.removedRunning = await ext(`oaContent(${tab}, true)`)
  await ext(`oaGo(${tab})`)
  report.storage.removedNew = await ext(`oaContent(${tab}, true)`)

  await ext(`chrome.tabs.remove([${tab}, ${other}])`)
  await ext(`chrome.tabs.remove(${pageTab})`).catch(() => undefined)
} catch (err) {
  report.failed = String(err?.stack ?? err)
  console.error(report.failed)
}
writeFileSync(out, JSON.stringify(report, null, 1))
console.log(`written ${out}`)
process.exit(report.failed ? 1 : 0)
