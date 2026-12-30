// Evaluates JS in an OpenArc test instance target.
// Usage: OA_PORT=9333 node cdp-eval.mjs <url-substring> "<js expression>"
// Targets: "view=shell", "view=overlay", "hud=toast", or part of a page URL.
// Shell/overlay/internal pages expose window.openarc.invoke(action, payload).
const [, , match, expr] = process.argv
import { inspectTest } from './test-profile.mjs'
const port = process.env.OA_PORT ?? '9333'
const { targets, connect } = await inspectTest(port)
const t = targets.find((x) => x.url.includes(match))
if (!t) {
  console.error('no target for', match, targets.map((x) => x.url.slice(0, 100)))
  process.exit(1)
}
const ws = connect(t)
await new Promise((r) => ws.addEventListener('open', r))
ws.send(JSON.stringify({ id: 1, method: 'Runtime.evaluate', params: { expression: expr, awaitPromise: true, returnByValue: true, userGesture: true } }))
ws.addEventListener('message', (m) => {
  const d = JSON.parse(m.data)
  if (d.id !== 1) return
  console.log(JSON.stringify(d.result?.result?.value ?? d.result)?.slice(0, 4000))
  process.exit(0)
})
