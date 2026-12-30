// Real mouse input into one view via CDP (bypasses native view stacking, so it tests DOM logic only).
// Usage:
//   OA_PORT=9333 node cdp-mouse.mjs drag <url-substring> x0 y x1      left-drag horizontally
//   OA_PORT=9333 node cdp-mouse.mjs right <url-substring> x y         right-click (opens a native context menu)
// A native context menu blocks the main process until dismissed. Inspect only the test window
// or intercept Menu.popup in the fixture. Never chain more CDP calls after a right-click.
const [, , mode, match, a, b, c] = process.argv
import { inspectTest } from './test-profile.mjs'
const port = process.env.OA_PORT ?? '9333'
const { targets, connect } = await inspectTest(port)
const t = targets.find((x) => x.url.includes(match))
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
  pending.get(d.id)?.(d)
})
const send = (method, params) =>
  new Promise((r) => {
    const i = ++id
    pending.set(i, r)
    ws.send(JSON.stringify({ id: i, method, params }))
  })
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

if (mode === 'drag') {
  const [x0, y, x1] = [Number(a), Number(b), Number(c)]
  await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: x0, y })
  await send('Input.dispatchMouseEvent', { type: 'mousePressed', x: x0, y, button: 'left', buttons: 1, clickCount: 1 })
  for (let i = 1; i <= 12; i++) {
    await sleep(16)
    await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: x0 + ((x1 - x0) * i) / 12, y, button: 'left', buttons: 1 })
  }
  await send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: x1, y, button: 'left', buttons: 0, clickCount: 1 })
  process.exit(0)
} else if (mode === 'right') {
  const [x, y] = [Number(a), Number(b)]
  await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y })
  await send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'right', buttons: 2, clickCount: 1 })
  // No ack arrives while the menu's run loop holds the main process.
  ws.send(JSON.stringify({ id: 999, method: 'Input.dispatchMouseEvent', params: { type: 'mouseReleased', x, y, button: 'right', buttons: 0, clickCount: 1 } }))
  setTimeout(() => process.exit(0), 300)
} else {
  console.error('mode must be drag or right')
  process.exit(1)
}
