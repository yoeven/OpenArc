// CPU-profiles a target of an OpenArc test instance and prints where the time went.
// Usage: OA_PORT=9333 node cdp-profile.mjs <url-substring> <ms> [reload | "<js expression to run>"]
//        OA_INSPECT=9462 node cdp-profile.mjs main <ms> ["<js expression>"]     (main process, started with --inspect)
// Prints busy time, the top functions by self time and the top source files. Readable names need an unminified build.
const [, , match, msArg = '2000', action] = process.argv
const main = match === 'main'
import { inspectTest } from './test-profile.mjs'
const port = main ? process.env.OA_INSPECT ?? '9462' : process.env.OA_PORT ?? '9333'
const { targets, connect } = await inspectTest(port, main)
const t = main ? targets[0] : targets.find((x) => x.url.includes(match))
if (!t) {
  console.error('no target for', match)
  process.exit(1)
}
const ws = connect(t)
await new Promise((r) => ws.addEventListener('open', r))
let id = 0
const pending = new Map()
ws.addEventListener('message', (m) => {
  const d = JSON.parse(m.data)
  pending.get(d.id)?.(d.result)
  pending.delete(d.id)
})
const send = (method, params = {}) =>
  new Promise((r) => {
    pending.set(++id, r)
    ws.send(JSON.stringify({ id, method, params }))
  })

await send('Profiler.enable')
await send('Profiler.setSamplingInterval', { interval: 200 })
await send('Profiler.start')
if (action === 'reload') await send('Page.reload')
else if (action) send('Runtime.evaluate', { expression: action, awaitPromise: true, userGesture: true })
await new Promise((r) => setTimeout(r, Number(msArg)))
const { profile } = await send('Profiler.stop')

const self = new Map()
const dt = profile.timeDeltas
profile.samples.forEach((nodeId, i) => self.set(nodeId, (self.get(nodeId) ?? 0) + (dt[i] ?? 0) / 1000))
const byFn = new Map()
const byFile = new Map()
let busy = 0
for (const node of profile.nodes) {
  const ms = self.get(node.id) ?? 0
  const { functionName, url, lineNumber } = node.callFrame
  if (functionName === '(idle)' || functionName === '(root)' || functionName === '(program)') continue
  busy += ms
  const file = url.split('/').pop() || '(native)'
  const key = `${functionName || '(anonymous)'}  ${file}:${lineNumber + 1}`
  byFn.set(key, (byFn.get(key) ?? 0) + ms)
  byFile.set(file, (byFile.get(file) ?? 0) + ms)
}
const top = (map, n) => [...map].sort((a, b) => b[1] - a[1]).slice(0, n)
console.log(`busy ${busy.toFixed(0)} ms of ${((profile.endTime - profile.startTime) / 1000).toFixed(0)} ms`)
console.log('\nby function (self ms)')
for (const [k, v] of top(byFn, 25)) console.log(`  ${v.toFixed(1).padStart(7)}  ${k}`)
console.log('\nby file (self ms)')
for (const [k, v] of top(byFile, 12)) console.log(`  ${v.toFixed(1).padStart(7)}  ${k}`)
process.exit(0)
