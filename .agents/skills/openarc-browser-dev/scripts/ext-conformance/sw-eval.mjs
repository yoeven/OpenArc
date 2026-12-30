// Evaluates an async function body in the conformance worker. Usage: node sw-eval.mjs <cdp-port> '<body using await, return>'
import { fixtureDebugger } from './debugger.mjs'
const [, , port, body] = process.argv
const { cdp } = fixtureDebugger(port, 'ext')
const list = await cdp.list()
const sw = list.find((t) => t.type === 'service_worker' && t.url === 'chrome-extension://ejidapkgigbacobnbihiaegifkojmedb/sw.js')
if (!sw) throw new Error('the conformance worker is not running')
const ws = cdp.connect(sw.webSocketDebuggerUrl)
await new Promise((r) => (ws.onopen = r))
ws.send(JSON.stringify({ id: 1, method: 'Runtime.evaluate', params: { expression: `(async () => { ${body} })().then((v) => JSON.stringify(v === undefined ? '(undefined)' : v), (e) => 'REJECTED ' + ((e && e.message) || e))`, awaitPromise: true, returnByValue: true } }))
ws.onmessage = (m) => {
  const msg = JSON.parse(m.data)
  if (msg.id !== 1) return
  console.log(msg.result.exceptionDetails ? 'THREW ' + (msg.result.exceptionDetails.exception?.description ?? msg.result.exceptionDetails.text) : msg.result.result.value)
  ws.close()
}
