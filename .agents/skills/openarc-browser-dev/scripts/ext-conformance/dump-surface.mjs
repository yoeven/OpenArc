// Dumps the real chrome.* object tree from the conformance extension's worker and from one of its pages.
// Usage: node dump-surface.mjs <cdp-port> <out.json>
import { writeFileSync } from 'node:fs'
import { fixtureDebugger } from './debugger.mjs'
const [, , port, out] = process.argv
const { cdp } = fixtureDebugger(port, 'ext')
const evalIn = async (target, expression) => {
  const ws = cdp.connect(target.webSocketDebuggerUrl)
  await new Promise((r, j) => { ws.onopen = r; ws.onerror = j })
  const res = await new Promise((resolve) => {
    ws.onmessage = (m) => { const d = JSON.parse(m.data); if (d.id === 1) resolve(d) }
    ws.send(JSON.stringify({ id: 1, method: 'Runtime.evaluate', params: { expression, awaitPromise: true, returnByValue: true } }))
  })
  ws.close()
  if (res.result?.exceptionDetails) throw new Error(res.result.exceptionDetails.exception?.description)
  return res.result.result.value
}
const DUMP = `(() => {
  const walk = (v, depth) => {
    if (typeof v === 'function') return 'f'
    if (v === null || typeof v !== 'object') return v === undefined ? null : v
    if (typeof v.addListener === 'function' && typeof v.hasListener === 'function') return 'e'
    if (depth > 4) return {}
    const o = {}
    const keys = new Set()
    for (let p = v; p && p !== Object.prototype; p = Object.getPrototypeOf(p)) for (const k of Object.getOwnPropertyNames(p)) if (k !== 'constructor') keys.add(k)
    for (const k of [...keys].sort()) { let x; try { x = v[k] } catch (e) { x = undefined } const w = walk(x, depth + 1); if (x !== undefined) o[k] = w }
    return o
  }
  const o = {}
  for (const k of Object.keys(chrome).sort()) { let x; try { x = chrome[k] } catch (e) { continue } if (x !== undefined) o[k] = walk(x, 0) }
  return JSON.stringify(o)
})()`
const targets = () => cdp.list()
const sw = (await targets()).find((t) => t.type === 'service_worker' && t.url === 'chrome-extension://ejidapkgigbacobnbihiaegifkojmedb/sw.js')
const worker = JSON.parse(await evalIn(sw, DUMP))
await evalIn(sw, `openPage('surface-dump').then(() => 1)`)
const pg = (await targets()).find((t) => t.type === 'page' && t.url.includes('page.html?surface-dump'))
const page = JSON.parse(await evalIn(pg, DUMP))
await evalIn(sw, 'closeOpened().then(() => 1)')
writeFileSync(out, JSON.stringify({ worker, page }))
const count = (o) => Object.values(o).reduce((n, v) => n + (v && typeof v === 'object' ? count(v) : 1), 0)
console.log('worker', Object.keys(worker).length, 'namespaces', count(worker), 'leaves; page', Object.keys(page).length, count(page))
