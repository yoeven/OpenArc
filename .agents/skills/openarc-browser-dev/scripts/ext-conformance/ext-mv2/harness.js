// Test harness for the Manifest V2 conformance extension. It runs in the background page and calls chrome.* the way
// Manifest V2 extensions do: with callbacks, failure in chrome.runtime.lastError. Each test is `t(name, async () => detail)`.
window.__isBackground = true
window.oaEcho = (v) => 'echo:' + v
const BASE = 'http://127.0.0.1:9479'
const T = {}
const t = (name, fn) => (T[name] = fn)
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const sorted = (v) => (Array.isArray(v) ? v.map(sorted) : v && typeof v === 'object' ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, sorted(v[k])])) : v)
const show = (v) => { try { return JSON.stringify(sorted(v)) } catch (e) { return String(v) } }
const ok = (v, message) => { if (!v) throw new Error(message || 'assertion failed') }
const eq = (got, want, message = '') => { if (show(got) !== show(want)) throw new Error(`${message}: expected ${show(want)}, got ${show(got)}`.replace(/^: /, '')) }
const within = (p, ms, what = 'call') => Promise.race([p, new Promise((_, rej) => setTimeout(() => rej(new Error(`${what} did not settle in ${ms} ms`)), ms))])
/** chrome.<path>(...args, callback) as a promise: rejects with runtime.lastError. */
const c = (path, ...args) => new Promise((resolve, reject) => {
  const parts = path.split('.')
  const name = parts.pop()
  const owner = parts.reduce((o, k) => o && o[k], chrome)
  if (!owner || typeof owner[name] !== 'function') return reject(new Error(`chrome.${path} is not a function`))
  owner[name](...args, (...results) => {
    const err = chrome.runtime.lastError
    if (err) reject(new Error(err.message))
    else resolve(results.length > 1 ? results : results[0])
  })
})
const rejects = async (make, pattern) => {
  let value
  try { value = await within(make(), 4000) } catch (e) {
    if (pattern && !pattern.test(e.message)) throw new Error(`rejected with the wrong message: ${e.message}`)
    return e.message
  }
  throw new Error(`should have failed, gave ${show(value)?.slice(0, 80)}`)
}
const once = (event, pred = () => true, ms = 5000, what = 'event', extra = []) => {
  ok(event && typeof event.addListener === 'function', `${what} is missing`)
  return new Promise((resolve, reject) => {
    const listener = (...args) => {
      let hit = false
      try { hit = pred(...args) } catch (e) { hit = false }
      if (!hit) return
      clearTimeout(timer)
      event.removeListener(listener)
      resolve(args)
    }
    const timer = setTimeout(() => { event.removeListener(listener); reject(new Error(`${what} did not fire`)) }, ms)
    event.addListener(listener, ...extra)
  })
}
const until = async (check, ms = 5000, what = 'condition') => {
  const end = Date.now() + ms
  for (;;) {
    let value
    try { value = await check() } catch (e) { value = null }
    if (value) return value
    if (Date.now() > end) throw new Error(`${what} not reached in ${ms} ms`)
    await sleep(80)
  }
}
const opened = new Set()
const openTab = async (path = '/plain', props = {}) => {
  const url = /^[a-z-]+:/.test(path) ? path : BASE + path
  const tab = await c('tabs.create', { url, ...props })
  ok(tab && typeof tab.id === 'number', `tabs.create gave ${show(tab)}`)
  opened.add(tab.id)
  return until(async () => { const now = await c('tabs.get', tab.id); return now.status === 'complete' && now.url && now.url !== 'about:blank' ? now : null }, 8000, `load of ${url}`)
}
const closeOpened = async () => {
  for (const id of [...opened]) { try { await c('tabs.remove', id) } catch (e) {} opened.delete(id) }
}
const unwrap = (r, who) => { if (!r) throw new Error(`${who} did not answer`); if (!r.ok) throw new Error(r.error); return r.v }
const page = async (cmd, extra = {}) => unwrap(await c('runtime.sendMessage', { to: 'page', cmd, ...extra }), 'the page')
const content = async (tabId, cmd, extra = {}, options = { frameId: 0 }) => unwrap(await c('tabs.sendMessage', tabId, { to: 'content', cmd, ...extra }, options), 'the content script')
const openPage = async (query = 'tab') => {
  const tab = await openTab(chrome.runtime.getURL(`page.html?${query}`))
  await until(() => c('runtime.sendMessage', { to: 'page', cmd: 'ping' }).then((r) => r && r.ok, () => false), 4000, 'extension page ready')
  return tab
}

async function oaRun(filter = '', timeout = 12000) {
  const re = new RegExp(filter)
  const results = {}
  if (!(await c('tabs.query', { windowType: 'normal' })).length) { await c('tabs.create', {}); await sleep(500) }
  for (const [name, fn] of Object.entries(T)) {
    if (!re.test(name)) continue
    const started = Date.now()
    try {
      const detail = await within(fn(), timeout, 'test')
      results[name] = { ok: true, detail: detail === undefined ? undefined : show(detail)?.slice(0, 160), ms: Date.now() - started }
    } catch (e) {
      results[name] = { ok: false, error: String((e && e.message) || e).slice(0, 300), ms: Date.now() - started }
    }
    await closeOpened()
  }
  return results
}
const oaList = () => Object.keys(T)
const oaSurface = () => ({})

// What the pages and content scripts talk to.
const installed = []
chrome.runtime.onInstalled.addListener((details) => installed.push(details))
chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (msg && msg.echo !== undefined) sendResponse({ echoed: msg.echo, from: { tab: sender.tab ? sender.tab.id : null, frameId: sender.frameId, url: sender.url, id: sender.id } })
})
if (chrome.extension.onRequest) chrome.extension.onRequest.addListener((msg, sender, sendResponse) => { if (msg && msg.viaRequest !== undefined) sendResponse({ requested: msg.viaRequest, tab: sender.tab ? sender.tab.id : null }) })
chrome.runtime.onConnect.addListener((port) => port.onMessage.addListener((m) => port.postMessage({ echoed: m, name: port.name, tab: port.sender && port.sender.tab ? port.sender.tab.id : null })))
