// Usage: node main-eval.mjs '<expression>'   (evaluated in the test instance's main process; `require` is process.mainModule.require)
import { inspectTest } from './test-profile.mjs'
const port = process.env.OA_INSPECT || 9378
const { pid, targets, connect } = await inspectTest(port, true)
const ws = connect(targets[0])
await new Promise((r) => (ws.onopen = r))
const expression = `(async () => { if (process.pid !== ${pid}) throw Error('Wrong isolated process'); const require = process.mainModule.require; ${process.argv[2]} })()`
ws.send(JSON.stringify({ id: 1, method: 'Runtime.evaluate', params: { expression, awaitPromise: true, returnByValue: true } }))
ws.onmessage = (m) => {
  const msg = JSON.parse(m.data)
  if (msg.id !== 1) return
  const r = msg.result
  console.log(r.exceptionDetails ? 'ERROR ' + (r.exceptionDetails.exception?.description || r.exceptionDetails.text) : JSON.stringify(r.result.value))
  ws.close()
}
