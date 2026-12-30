// Installs real extensions from the Chrome Web Store into a running OpenArc test instance (as OpenArc itself installs
// them), lets them start, opens their popup and options pages and two web pages as tabs, and reports for each: whether it
// loaded, whether its background is running, and every error or failed API call it logged.
// The instance needs the conformance extension (it opens the tabs). Start one with real-ext.sh.
// Usage: node real-ext.mjs <cdp-port> <inspect-port> <profile-dir> <out.json> <id>[,<id>…]
import { writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { assertTestProfile } from '../test-profile.mjs'
import { fixtureDebugger } from './debugger.mjs'

const [, , cdp, inspect, profile, out, idList] = process.argv
if (!/^[a-p]{32}(,[a-p]{32})*$/.test(idList)) throw Error('Expected Web Store extension IDs')
const debuggerPorts = fixtureDebugger(cdp, 'ext', { inspect, chrome: false, profile })
assertTestProfile(join(profile, 'Profiles/default/Extensions'))
const ids = idList.split(',').filter(Boolean)
const STORE = resolve(dirname(fileURLToPath(import.meta.url)), '../../../../../node_modules/electron-chrome-web-store/dist/cjs/browser/index.js')
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

const evaluate = async (wsUrl, expression, client = debuggerPorts.cdp) => {
  const ws = client.connect(wsUrl)
  await new Promise((resolve, reject) => ((ws.onopen = resolve), (ws.onerror = reject)))
  try {
    return await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('evaluation timed out')), 120000)
      ws.onmessage = (m) => {
        const msg = JSON.parse(m.data)
        if (msg.id !== 1) return
        clearTimeout(timer)
        if (msg.result?.exceptionDetails) reject(new Error(msg.result.exceptionDetails.exception?.description ?? msg.result.exceptionDetails.text))
        else resolve(msg.result?.result?.value)
      }
      ws.send(JSON.stringify({ id: 1, method: 'Runtime.evaluate', params: { expression, awaitPromise: true, returnByValue: true } }))
    })
  } finally {
    ws.close()
  }
}
const targets = () => debuggerPorts.cdp.list()
const mainWs = (await debuggerPorts.main.list())[0].webSocketDebuggerUrl
const main = (body) => evaluate(mainWs, `(async () => { const require = process.mainModule.require; ${body} })()`, debuggerPorts.main)
const worker = async (body) => {
  const sw = (await targets()).find((t) => t.type === 'service_worker' && t.url === 'chrome-extension://ejidapkgigbacobnbihiaegifkojmedb/sw.js')
  if (!sw) throw new Error('the conformance worker is not running')
  return evaluate(sw.webSocketDebuggerUrl, `(async () => { ${body} })()`)
}

// Everything an extension's pages, workers and content scripts print as a warning or an error, from now on.
await main(`
  const { app, webContents } = require('electron')
  if (globalThis.__extLogs) return
  globalThis.__extLogs = []
  const note = (entry) => { if (globalThis.__extLogs.length < 5000) globalThis.__extLogs.push(entry) }
  const watch = (wc) => {
    wc.on('console-message', (e) => { if (e.level === 'error' || e.level === 'warning') note({ page: wc.getURL(), level: e.level, message: String(e.message).slice(0, 600), source: e.sourceId, line: e.lineNumber }) })
    wc.on('render-process-gone', (_e, d) => note({ page: wc.getURL(), level: 'crash', message: d.reason }))
  }
  for (const wc of webContents.getAllWebContents()) watch(wc)
  app.on('web-contents-created', (_e, wc) => watch(wc))
  const sessions = new Set(webContents.getAllWebContents().map((wc) => wc.session))
  for (const ses of sessions) ses.serviceWorkers.on('console-message', (_e, d) => { if (d.level >= 2) note({ worker: d.sourceUrl, level: d.level === 2 ? 'warning' : 'error', message: String(d.message).slice(0, 600), line: d.lineNumber }) })
`)

const report = {}
for (const id of ids) {
  const answer = await main(`
    const { webContents } = require('electron')
    // OpenArc's own copy is inside its bundle; this is the same code from node_modules, loading through the same session.
    const { installExtension } = require(${JSON.stringify(STORE)})
    const ses = webContents.getAllWebContents().map((wc) => wc.session).find((s) => s.extensions.getAllExtensions().some((e) => e.name.includes('conformance')))
    if (!ses) return { error: 'no session with the conformance extension' }
    try {
      const had = ses.extensions.getExtension(${JSON.stringify(id)})
      const extension = had || (await installExtension(${JSON.stringify(id)}, { session: ses, extensionsPath: ${JSON.stringify(join(profile, 'Profiles/default/Extensions'))} }))
      const m = extension.manifest
      return { name: extension.name, version: extension.version, mv: m.manifest_version, background: m.background ? (m.background.service_worker ? 'worker' : 'page') : 'none', popup: (m.action || m.browser_action || m.page_action || {}).default_popup || '', options: m.options_page || (m.options_ui || {}).page || '', contentScripts: (m.content_scripts || []).length, permissions: [...(m.permissions || [])].filter((p) => typeof p === 'string'), sidePanel: (m.side_panel || {}).default_path || '', devtools: m.devtools_page || '', newtab: (m.chrome_url_overrides || {}).newtab || '' }
    } catch (err) {
      return { error: String(err && err.message || err).split('\\n')[0] }
    }
  `).catch((err) => ({ error: err.message }))
  report[id] = answer
  console.log(answer.error ? `     ${id}: NOT INSTALLED — ${answer.error}` : `     ${id}: ${answer.name} ${answer.version} (MV${answer.mv}, ${answer.background})`)
}

// Time for each to start, show its welcome tab and fetch what it fetches.
await sleep(12000)
await worker(`
  const urls = ${JSON.stringify(['http://127.0.0.1:9479/plain?real', 'http://127.0.0.1:9479/', 'https://example.com/'])}
  for (const url of urls) await chrome.tabs.create({ url, active: false })
`)
await sleep(5000)

for (const id of ids) {
  const r = report[id]
  if (r.error) continue
  for (const [kind, path] of [['popup', r.popup], ['options', r.options], ['sidePanel', r.sidePanel], ['newtab', r.newtab]]) {
    if (!path) continue
    const url = `chrome-extension://${id}/${path.replace(/^\//, '')}`
    await worker(`await chrome.tabs.create({ url: ${JSON.stringify(url)}, active: false })`).catch((err) => (r[`${kind}Error`] = err.message))
  }
}
await sleep(8000)

const now = await targets()
const running = await main(`
  const { webContents } = require('electron')
  const ses = webContents.getAllWebContents().map((wc) => wc.session).find((s) => s.extensions.getAllExtensions().some((e) => e.name.includes('conformance')))
  const workers = Object.values(ses.serviceWorkers.getAllRunning()).map((w) => w.scope)
  return { workers, loaded: ses.extensions.getAllExtensions().map((e) => e.id), logs: globalThis.__extLogs }
`)
for (const id of ids) {
  const r = report[id]
  if (r.error) continue
  const origin = `chrome-extension://${id}/`
  r.loaded = running.loaded.includes(id)
  r.backgroundRunning = r.background === 'none' ? null : r.background === 'worker' ? running.workers.some((scope) => scope.startsWith(origin)) || now.some((t) => t.type === 'service_worker' && t.url.startsWith(origin)) : now.some((t) => t.url.startsWith(origin) && t.url.includes('_generated_background_page') || t.url === origin + (r.backgroundPage ?? '\u0000'))
  r.pages = {}
  for (const [kind, path] of [['popup', r.popup], ['options', r.options], ['sidePanel', r.sidePanel], ['newtab', r.newtab]]) {
    if (!path) continue
    const url = `${origin}${path.replace(/^\//, '')}`
    const target = now.find((t) => t.type === 'page' && t.url.split('#')[0].split('?')[0] === url.split('#')[0].split('?')[0])
    if (!target) {
      r.pages[kind] = 'no page (closed itself or went elsewhere)'
      continue
    }
    r.pages[kind] = await evaluate(target.webSocketDebuggerUrl, `(() => { const all = document.querySelectorAll('body *').length; return all + ' elements, ' + (document.body ? document.body.innerText.trim().length : 0) + ' chars of text' + (typeof chrome.runtime?.id === 'string' ? '' : ', NO chrome.runtime') })()`).catch((err) => `not readable: ${err.message}`)
  }
  const mine = running.logs.filter((l) => [l.page, l.worker, l.source].some((u) => typeof u === 'string' && u.startsWith(origin)) || (typeof l.message === 'string' && l.message.includes(id)))
  const count = new Map()
  for (const l of mine) {
    const key = `${l.level}: ${l.message}`
    count.set(key, (count.get(key) ?? 0) + 1)
  }
  r.messages = [...count].map(([text, n]) => (n > 1 ? `${text}  (×${n})` : text))
}
writeFileSync(out, JSON.stringify(report, null, 2))

for (const id of ids) {
  const r = report[id]
  if (r.error) continue
  const bad = !r.loaded || r.backgroundRunning === false
  console.log(`${bad ? 'FAIL' : 'ok  '} ${r.name} (MV${r.mv})  background ${r.background}${r.backgroundRunning === false ? ' NOT RUNNING' : ''}  ${Object.entries(r.pages).map(([k, v]) => `${k}: ${v}`).join('; ')}`)
  for (const text of r.messages) console.log(`       ${text.slice(0, 400)}`)
}
