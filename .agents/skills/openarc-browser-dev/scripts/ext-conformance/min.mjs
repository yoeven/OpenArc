// Runs the few-permissions extension (ext-min) in a browser over CDP: which chrome.* namespaces its worker, its page, its
// content script and the web page have, before an optional permission is granted, after a click on its page grants
// some (the real flow: a button, a user gesture, chrome.permissions.request), after they are removed, and in a worker
// that starts with them granted. Writes a report; compare two with `node min.mjs --diff <chrome.json> <openarc.json>`.
// Usage: node min.mjs <cdp-port> <out.json> [inspector-port]      (the inspector port of an OpenArc test instance, which is asked to start the worker; Chrome is given a tab)
import { writeFileSync, readFileSync } from 'node:fs'
import { fixtureDebugger } from './debugger.mjs'
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
if (process.argv[2] === '--diff') {
  const [a, b] = [3, 4].map((i) => JSON.parse(readFileSync(process.argv[i], 'utf8')))
  const major = process.argv[5]
  if (major !== undefined && !/^\d+$/.test(major)) throw new Error('Expected the Chromium major version')
  if (Number(major) >= 155) {
    // https://developer.chrome.com/docs/extensions/reference/api/runtime#event-onEnabled
    // Preserve the recorded 152 result. Require the new event in both extension contexts only.
    for (const surfaces of [a.before, a.granted.surfaces, a.removed.surfaces]) {
      for (const context of [surfaces.worker, surfaces.page]) context.runtime.onEnabled ??= 'e'
    }
    console.log(`Comparing with Chrome 152 plus runtime.onEnabled for Chromium ${major}`)
  }
  let differences = 0
  // The worker logs its own callback directly, but receives the page's via runtime.sendMessage.
  const deliveryOrderOnly = (x, y, path) => {
    const event = path === 'granted.heard' ? 'onAdded' : path === 'removed.heard' ? 'onRemoved' : null
    if (!event || !Array.isArray(x) || x.length !== 2 || !x.every(Array.isArray)) return false
    const names = x.map(([name]) => name)
    return names.includes('worker ' + event) && names.includes('page ' + event) && JSON.stringify([x[1], x[0]]) === JSON.stringify(y)
  }
  const walk = (x, y, path) => {
    if (x && y && typeof x === 'object' && typeof y === 'object' && !Array.isArray(x) && !Array.isArray(y)) {
      for (const key of new Set([...Object.keys(x), ...Object.keys(y)])) walk(x[key], y[key], path ? `${path}.${key}` : key)
    } else if (JSON.stringify(x) !== JSON.stringify(y)) {
      if (deliveryOrderOnly(x, y, path)) console.log('The page and worker reported the same callbacks in a different order.')
      else differences++
      console.log(`${path}\n    first:  ${JSON.stringify(x)}\n    second: ${JSON.stringify(y)}`)
    }
  }
  walk(a, b, '')
  console.log(differences ? `\n${differences} differences` : 'the same')
  process.exit(differences ? 1 : 0)
}
const [, , port, out, inspect] = process.argv
const { cdp, main } = fixtureDebugger(port, 'ext-min', { inspect, chrome: !inspect })
const ID = 'lblchepcmllljfbmjkgapkpkidjigeie'
const targets = () => cdp.list()
const find = async (test, what, tries = 60) => {
  for (let i = 0; i < tries; i++) {
    const t = (await targets()).find(test)
    if (t) return t
    await sleep(250)
  }
  throw new Error(`${what} not found`)
}
const send = async (target, method, params, client = cdp) => {
  const ws = client.connect(target.webSocketDebuggerUrl)
  await new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = () => reject(new Error(`cannot attach to ${target.url}`)) })
  try {
    return await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`${method} timed out`)), 30000)
      ws.onmessage = (m) => {
        const msg = JSON.parse(m.data)
        if (msg.id !== 1) return
        clearTimeout(timer)
        if (msg.error) reject(new Error(msg.error.message))
        else resolve(msg.result)
      }
      ws.send(JSON.stringify({ id: 1, method, params }))
    })
  } finally {
    ws.close()
  }
}
const evaluate = async (target, expression, client = cdp) => {
  const r = await send(target, 'Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true }, client)
  if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text)
  return r.result.value
}
const isWorker = (t) => t.type === 'service_worker' && t.url === `chrome-extension://${ID}/min-sw.js`
/** An idle worker is stopped and has no target: it is started again. */
const wake = async () => {
  if (inspect) {
    const target = (await main.list())[0]
    await evaluate(target, `(async () => { const { session, webContents } = process.mainModule.require('electron'); for (const ses of new Set(webContents.getAllWebContents().map((wc) => wc.session))) if (ses.extensions.getExtension('${ID}')) await ses.serviceWorkers.startWorkerForScope('chrome-extension://${ID}/') })()`, main)
  } else await cdp.request(`new?chrome-extension://${ID}/wake.html`, 'PUT')
}
const worker = async () => {
  if (!(await targets()).some(isWorker)) await wake()
  return find(isWorker, 'the worker of ext-min')
}
const sw = async (expression) => evaluate(await worker(), expression)
const pageTarget = () => find((t) => t.type === 'page' && t.url === `chrome-extension://${ID}/page.html`, 'page.html of ext-min')
const click = async (y) => {
  const page = await pageTarget()
  await evaluate(page, 'window.last = null')
  for (const type of ['mousePressed', 'mouseReleased']) await send(page, 'Input.dispatchMouseEvent', { type, x: 100, y, button: 'left', clickCount: 1 })
  for (let i = 0; i < 60; i++) {
    const last = await evaluate(page, 'window.last')
    if (last) return last
    await sleep(250)
  }
  return 'the click was not answered in 15 s'
}

if (!inspect) {
  // Chrome turns an unpacked extension off some seconds after it starts unless developer mode is on.
  const tab = await (await cdp.request('new?chrome://extensions/', 'PUT')).json()
  await sleep(1200)
  await evaluate(tab, `(async () => { await chrome.developerPrivate.updateProfileConfiguration({ inDeveloperMode: true }); const info = await chrome.developerPrivate.getExtensionInfo('${ID}'); if (info.state !== 'ENABLED') await chrome.management.setEnabled('${ID}', true) })()`)
  await cdp.request('close/' + tab.id)
  await sleep(1000)
}
const report = {}
report.withoutGesture = await sw('oaNoGesture()')
const pageTab = await sw('oaOpenPage()')
await pageTarget()
report.before = await sw(`oaSurfaces(${pageTab})`)
report.facts = await sw('oaFacts()')
report.grant = await click(30)
await sleep(500)
report.granted = { surfaces: await sw(`oaSurfaces(${pageTab})`), use: await sw('oaUse()'), heard: await sw('oaHeard()') }
report.remove = await click(110)
await sleep(500)
report.removed = { surfaces: await sw(`oaSurfaces(${pageTab})`), use: await sw('oaUse()'), heard: await sw('oaHeard()') }
report.notOptional = await click(190)
// A worker that starts with them granted has them as its first line runs.
report.grantAgain = (await click(30)).r
const startedBefore = await sw('oaStarted')
await sw('chrome.runtime.reload()').catch(() => undefined)
await sleep(3000)
// Reloading closes the extension's own pages and starts its worker again.
report.afterReload = { atStart: await sw('oaAtStart()'), worker: Object.keys(await sw('oaShape()')), restarted: (await sw('oaStarted')) !== startedBefore, pagesLeft: (await targets()).filter((t) => t.type === 'page' && t.url === `chrome-extension://${ID}/page.html`).length }
const again = await sw('oaOpenPage()')
await pageTarget()
report.cleanup = (await click(110)).r
await sw(`chrome.tabs.remove(${again})`)
writeFileSync(out, JSON.stringify(report, null, 1))
console.log(`written ${out}`)
