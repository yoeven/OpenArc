// Test harness for the conformance worker. Each test is `t(name, async () => detail)`: it passes if it resolves.
const BASE = 'http://127.0.0.1:9479'
const T = {}
const t = (name, fn) => (T[name] = fn)
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const sorted = (v) => (Array.isArray(v) ? v.map(sorted) : v && typeof v === 'object' ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, sorted(v[k])])) : v)
const show = (v) => { try { return JSON.stringify(sorted(v)) } catch (e) { return String(v) } }
const ok = (v, message) => { if (!v) throw new Error(message || 'assertion failed') }
const eq = (got, want, message = '') => { if (show(got) !== show(want)) throw new Error(`${message}: expected ${show(want)}, got ${show(got)}`.replace(/^: /, '')) }
const has = (obj, keys, message = '') => { const lacks = keys.filter((k) => obj == null || obj[k] === undefined); if (lacks.length) throw new Error(`${message} lacks ${lacks.join(', ')}`.trim()) }
const within = (p, ms, what = 'call') => Promise.race([p, new Promise((_, rej) => setTimeout(() => rej(new Error(`${what} did not settle in ${ms} ms`)), ms))])
const rejects = async (make, pattern) => {
  let value
  try {
    value = await within(make(), 4000)
  } catch (e) {
    if (pattern && !pattern.test(e.message)) throw new Error(`rejected with the wrong message: ${e.message}`)
    return e.message
  }
  throw new Error(`should have rejected, resolved with ${show(value)?.slice(0, 80)}`)
}
/** Resolves with the arguments of the first firing that satisfies `pred`. Call before causing the event. */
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
/** Records every firing of the events while `during` runs. */
const record = async (events, during, settle = 400) => {
  const seen = []
  const listeners = Object.entries(events).map(([name, event]) => { const l = (...args) => seen.push({ name, args }); event.addListener(l); return [event, l] })
  try { await during(seen) } finally { await sleep(settle); for (const [event, l] of listeners) event.removeListener(l) }
  return seen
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
/** Opens a tab on the test server (or any URL) and waits for it to finish loading, without relying on tab events. */
const openTab = async (path = '/plain', props = {}) => {
  const url = /^[a-z-]+:/.test(path) ? path : BASE + path
  const tab = await chrome.tabs.create({ url, ...props })
  ok(tab && typeof tab.id === 'number', `tabs.create returned ${show(tab)}`)
  opened.add(tab.id)
  return until(async () => { const now = await chrome.tabs.get(tab.id); return now.status === 'complete' && now.url && now.url !== 'about:blank' ? now : null }, 8000, `load of ${url}`)
}
const closeOpened = async () => {
  for (const id of [...opened]) { try { await chrome.tabs.remove(id) } catch (e) {} opened.delete(id) }
}
const inTab = async (tabId, func, args = [], extra = {}) => (await chrome.scripting.executeScript({ target: { tabId }, func, args, ...extra }))[0].result
/** Asks an open extension page (page.html) to run one of its commands. */
const page = async (cmd, extra = {}) => { const r = await chrome.runtime.sendMessage({ to: 'page', cmd, ...extra }); if (!r) throw new Error('page did not answer'); if (!r.ok) throw new Error(r.error); return r.v }
const openPage = async (query = 'tab') => {
  const tab = await openTab(chrome.runtime.getURL(`page.html?${query}`))
  await until(() => chrome.runtime.sendMessage({ to: 'page', cmd: 'ping' }).then((r) => r && r.ok, () => false), 4000, 'extension page ready')
  return tab
}

/** Runs the tests whose names match `filter` (a regex source) and returns { name: { ok, detail | error, ms } }. */
async function oaRun(filter = '', timeout = 12000) {
  const re = new RegExp(filter)
  const results = {}
  // A browser window always has a tab; a test profile that was wiped starts without one.
  if (!(await chrome.tabs.query({ windowType: 'normal' })).length) { await chrome.tabs.create({}); await sleep(500) }
  for (const [name, fn] of Object.entries(T)) {
    if (!re.test(name)) continue
    const started = Date.now()
    try {
      const detail = await within(fn(), timeout, 'test')
      results[name] = { ok: true, detail: detail === undefined ? undefined : show(detail)?.slice(0, 160), ms: Date.now() - started }
    } catch (e) {
      results[name] = { ok: false, error: String((e && e.message) || e).slice(0, 3000), ms: Date.now() - started }
    }
    await closeOpened()
  }
  return results
}
const oaList = () => Object.keys(T)
