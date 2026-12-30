// Runs the conformance extension's tests in a browser over CDP and writes the results as JSON.
// The tests run in the extension's service worker (ext) or its background page (ext-mv2), whichever the browser has.
// Usage: node run.mjs <cdp-port> <out.json> [test-name-regex] [skip-regex]
//   The browser must already have the extension loaded (see README.md) and server.mjs running.
import { writeFileSync, readFileSync, existsSync } from 'node:fs'
import { fixtureDebugger } from './debugger.mjs'
import { selectFixtureTests } from './fixture.mjs'
const [, , port, out, filter = '', skip = ''] = process.argv
const { cdp, chrome } = fixtureDebugger(port, process.env.OA_EXT === 'ext-mv2' ? 'ext-mv2' : 'ext')
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const targets = () => cdp.list()

async function worker() {
  for (let i = 0; i < 40; i++) {
    const sw = (await targets()).find((t) => (t.type === 'service_worker' && t.url === 'chrome-extension://ejidapkgigbacobnbihiaegifkojmedb/sw.js') || t.url.endsWith('/_generated_background_page.html'))
    if (sw) return sw
    await sleep(250)
  }
  throw new Error('the conformance worker is not running')
}
async function evaluate(expression, timeout = 60000) {
  const sw = await worker()
  const ws = cdp.connect(sw.webSocketDebuggerUrl)
  await new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = () => reject(new Error('cannot attach to the worker')) })
  try {
    return await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('evaluation timed out')), timeout)
      ws.onclose = () => { clearTimeout(timer); reject(new Error('worker went away')) }
      ws.onmessage = (m) => {
        const msg = JSON.parse(m.data)
        if (msg.id !== 1) return
        clearTimeout(timer)
        if (msg.error) reject(new Error(msg.error.message))
        else if (msg.result.exceptionDetails) reject(new Error(msg.result.exceptionDetails.exception?.description ?? msg.result.exceptionDetails.text))
        else resolve(msg.result.result.value)
      }
      ws.send(JSON.stringify({ id: 1, method: 'Runtime.evaluate', params: { expression, awaitPromise: true, returnByValue: true } }))
    })
  } finally {
    ws.onclose = null
    ws.close()
  }
}

// A newly registered worker can appear in /json/list before importScripts has run.
// Wait for the fixture itself, without rerunning any test or its side effects.
async function registeredTests() {
  const deadline = performance.now() + 20000
  do {
    const tests = await evaluate('typeof oaList === "function" && typeof oaRun === "function" ? oaList() : null', 10000)
    if (tests?.length) return tests
    await sleep(200)
  } while (performance.now() < deadline)
  throw Error('The extension worker did not register its tests')
}

const registered = await registeredTests()
const results = existsSync(out) && filter ? JSON.parse(readFileSync(out, 'utf8')) : { surface: {}, pageSurface: {}, tests: {} }
if (!filter && (await worker()).type === 'service_worker') {
  results.surface = await evaluate('oaSurface()')
  results.pageSurface = await evaluate("openPage().then(() => page('surface')).finally(closeOpened)")
}
const { names, skipped } = selectFixtureTests(registered, { chrome, filter, skip, notifications: process.env.OA_CHROME_NOTIFICATIONS })
const skippedCount = Object.keys(skipped).length
if (skippedCount) {
  results.skipped ??= {}
  for (const [name, reason] of Object.entries(skipped)) {
    console.warn('SKIP', name, '—', reason)
    delete results.tests[name]
    results.skipped[name] = reason
  }
  writeFileSync(out, JSON.stringify(results, null, 1))
}
const alive = () => targets().then(() => true, () => false)
for (const name of names) {
  if (results.skipped) delete results.skipped[name]
  let r
  try {
    r = (await evaluate(`oaRun(${JSON.stringify('^' + name.replace(/[.*+?^${}()|[\]\\\/]/g, '\\$&') + '$')})`, 40000))[name]
  } catch (e) {
    r = { ok: false, error: 'HARNESS: ' + e.message }
    await sleep(1500)
    if (!(await alive())) {
      results.tests[name] = { ok: false, error: 'HARNESS: the browser exited during this test' }
      writeFileSync(out, JSON.stringify(results, null, 1))
      console.log(`FAIL ${name}  — the browser exited; stopping`)
      process.exit(2)
    }
  }
  results.tests[name] = r
  console.log(`${r.ok ? 'ok  ' : 'FAIL'} ${name}${r.ok ? (r.detail ? '  ' + r.detail.slice(0, 90) : '') : '  — ' + r.error}`)
  writeFileSync(out, JSON.stringify(results, null, 1))
}
const all = names.map(name => results.tests[name])
console.log(`\n${all.filter((r) => r.ok).length}/${all.length} passed` + (skippedCount ? `, ${skippedCount} skipped` : ''))
if (!all.length || all.some(r => !r.ok)) process.exitCode = 1
