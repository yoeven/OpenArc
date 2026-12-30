// Measures what the glass window (vibrancy) costs while a page scrolls, against the same window made opaque.
// Usage: node glass-cpu.mjs [seconds=8] [rounds=2]   (test instance already running, started with --inspect)
// Env:   OA_PORT (CDP, default 9333), OA_INSPECT (main process inspector, default OA_PORT + 1)
// Prints CPU per process as a share of one core. WindowServer is where macOS blends the glass, and it serves every app, so keep the Mac otherwise still.
// Only valid with the screen unlocked, the display awake and the test window not covered: macOS doesn't composite a window nobody can see.
// The script refuses a locked or sleeping screen but can't tell a covered window; an OA_TEST_WINDOW=desktop instance sits behind every app, so raise it first
// (BaseWindow.setAlwaysOnTop(true, 'floating') over the inspector) and lower it afterwards. If the rounds disagree, the Mac was too busy to trust the means.
import { execFileSync } from 'node:child_process'
import { assertPortOwner, assertTestDebugger } from './test-profile.mjs'

const [, , secondsArg = '8', roundsArg = '2'] = process.argv
const seconds = Number(secondsArg)
const rounds = Number(roundsArg)
const port = process.env.OA_PORT ?? '9333'
const inspect = process.env.OA_INSPECT ?? String(Number(port) + 1)
const target = assertTestDebugger(port)
if (assertTestDebugger(inspect, true).pid !== target.pid) throw Error('Both ports must belong to the same isolated browser')
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const sh = (cmd, args) => execFileSync(cmd, args, { encoding: 'utf8' })

const locked = /CGSSessionScreenIsLocked<\/key>\s*<true/.test(sh('ioreg', ['-n', 'Root', '-d1', '-a']))
const asleep = /Display Asleep: Yes/.test(sh('system_profiler', ['SPDisplaysDataType']))
if ((locked || asleep) && !process.env.OA_FORCE) {
  console.error(`The screen is ${locked ? 'locked' : 'asleep'}, so the window isn't being composited and the numbers would mean nothing. Unlock and rerun (OA_FORCE=1 runs anyway).`)
  process.exit(1)
}

async function connect(url, expected) {
  if (new URL(url).origin !== 'ws://127.0.0.1:' + expected) throw Error('Unexpected debugger endpoint')
  assertPortOwner(target.pid, expected)
  const ws = new WebSocket(url)
  await new Promise((r, j) => {
    ws.addEventListener('open', r)
    ws.addEventListener('error', j)
  })
  let id = 0
  const pending = new Map()
  ws.addEventListener('message', (m) => {
    const d = JSON.parse(m.data)
    pending.get(d.id)?.(d.result?.result?.value)
    pending.delete(d.id)
  })
  return (expression) =>
    new Promise((r) => {
      pending.set(++id, r)
      ws.send(JSON.stringify({ id, method: 'Runtime.evaluate', params: { expression, awaitPromise: true, returnByValue: true } }))
    })
}

const list = async (p) => (await fetch(`http://127.0.0.1:${p}/json/list`, { redirect: 'error' })).json()
const main = await connect((await list(inspect))[0].webSocketDebuggerUrl, inspect)

// A long page with text and colour, so every scrolled frame is new pixels.
const html = `<body style="margin:0;font:16px system-ui;background:linear-gradient(#1b1b2f,#3a506b,#5bc0be,#1b1b2f);background-size:100% 4000px">${Array.from({ length: 600 }, (_, i) => `<p style="margin:12px 40px;color:#fff">Row ${i} — the quick brown fox jumps over the lazy dog, again and again and again.</p>`).join('')}</body>`
const before = await main(`(() => {
  if (process.pid !== ${target.pid} || process.env.OA_TEST_WINDOW !== 'desktop') throw Error('Unexpected performance target')
  const { webContents } = process.mainModule.require('electron')
  const wc = webContents.getAllWebContents().find((w) => /^https?:/.test(w.getURL()))
  if (!wc) return null
  globalThis.__glassTab = wc
  const url = wc.getURL()
  wc.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(${JSON.stringify(html)}))
  return url
})()`)
if (!before) {
  console.error('No web page tab is open in the test instance.')
  process.exit(1)
}
await sleep(1500)

const pids = JSON.parse(
  await main(`(() => {
  const { app, webContents } = process.mainModule.require('electron')
  const names = {}
  for (const wc of webContents.getAllWebContents()) names[wc.getOSProcessId()] = wc === globalThis.__glassTab ? 'page' : (/[?&]view=(\\w+)/.exec(wc.getURL())?.[1] ?? null)
  const out = {}
  for (const m of app.getAppMetrics()) {
    const name = m.type === 'Browser' ? 'main' : m.type === 'GPU' ? 'gpu' : names[m.pid]
    if (name === 'main' || name === 'gpu' || name === 'page' || name === 'shell') out[name] = m.pid
  }
  return JSON.stringify(out)
})()`)
)
pids.WindowServer = Number(sh('pgrep', ['-x', 'WindowServer']).trim().split('\n')[0])

/** Cumulative CPU seconds per pid. */
function cpuTimes() {
  const out = {}
  for (const line of sh('ps', ['-o', 'pid=,time=', '-p', Object.values(pids).join(',')]).trim().split('\n')) {
    const [pid, time] = line.trim().split(/\s+/)
    const parts = time.split(':').map(Number)
    out[pid] = parts.reduce((a, x) => a * 60 + x, 0)
  }
  return out
}

const setGlass = (on) =>
  main(`(() => {
  const win = process.mainModule.require('electron').BaseWindow.getAllWindows()[0]
  win.setVibrancy(${on ? `'hud'` : 'null'})
  win.setBackgroundColor(${on ? `'#00000000'` : `'#2b2b2f'`})
})()`)

const tabTarget = (await list(port)).find((t) => t.type === 'page' && t.url.startsWith('data:text/html'))
const tab = await connect(tabTarget.webSocketDebuggerUrl, port)
const scroll = (ms) =>
  tab(`new Promise((done) => {
  const end = performance.now() + ${ms}
  let frames = 0, dir = 1
  const step = () => {
    frames++
    if (scrollY + innerHeight >= document.body.scrollHeight - 40) dir = -1
    else if (scrollY <= 0) dir = 1
    scrollBy(0, 24 * dir)
    if (performance.now() < end) requestAnimationFrame(step)
    else done(frames)
  }
  requestAnimationFrame(step)
})`)

async function sample(action) {
  const t0 = cpuTimes()
  const started = Date.now()
  const frames = await action()
  const elapsed = (Date.now() - started) / 1000
  const t1 = cpuTimes()
  const cpu = Object.fromEntries(Object.entries(pids).map(([name, pid]) => [name, ((t1[pid] - t0[pid]) / elapsed) * 100]))
  return { cpu, fps: typeof frames === 'number' ? frames / elapsed : null }
}

const results = { glass: { idle: [], scroll: [] }, opaque: { idle: [], scroll: [] } }
try {
  for (let i = 0; i < rounds; i++) {
    for (const mode of ['glass', 'opaque']) {
      await setGlass(mode === 'glass')
      await sleep(1000)
      results[mode].idle.push(await sample(() => sleep(seconds * 1000)))
      results[mode].scroll.push(await sample(() => scroll(seconds * 1000)))
    }
  }
} finally {
  await setGlass(true)
  await main(`globalThis.__glassTab.loadURL(${JSON.stringify(before)})`)
}

const mean = (xs) => xs.reduce((a, x) => a + x, 0) / xs.length
const names = ['WindowServer', 'gpu', 'main', 'shell', 'page']
console.log(`CPU, % of one core (mean of ${rounds} × ${seconds} s)`)
console.log(`${''.padEnd(16)}${names.map((n) => n.padStart(13)).join('')}${'total'.padStart(9)}${'fps'.padStart(7)}   WindowServer per round`)
for (const mode of ['glass', 'opaque']) {
  for (const state of ['idle', 'scroll']) {
    const runs = results[mode][state]
    const cols = names.map((n) => mean(runs.map((r) => r.cpu[n] ?? 0)))
    const fps = state === 'scroll' ? mean(runs.map((r) => r.fps)).toFixed(0) : '-'
    console.log(`${`${mode} ${state}`.padEnd(16)}${cols.map((c) => c.toFixed(1).padStart(13)).join('')}${cols.reduce((a, c) => a + c, 0).toFixed(1).padStart(9)}${fps.padStart(7)}   ${runs.map((r) => r.cpu.WindowServer.toFixed(0)).join(', ')}`)
  }
}
process.exit(0)
