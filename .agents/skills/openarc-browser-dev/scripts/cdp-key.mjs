// Presses a key chord in an OpenArc test instance target; goes through before-input-event like a real keypress.
// Usage: OA_PORT=9333 node cdp-key.mjs <url-substring> [--burst] "Meta+Shift+KeyZ" ["Ctrl+Tab" ...]
// Keys are KeyboardEvent.code values (KeyZ, Digit1, Tab, ArrowLeft, Backspace, Equal, Minus, BracketLeft...).
const [, , match, ...chords] = process.argv
const burst = chords[0] === '--burst'
if (burst) chords.shift()
import { inspectTest } from './test-profile.mjs'
const port = process.env.OA_PORT ?? '9333'
const { targets, connect } = await inspectTest(port)
const t = targets.find((x) => x.url.includes(match))
if (!t) {
  console.error('no target for', match, targets.map((x) => x.url.slice(0, 100)))
  process.exit(1)
}
const MODS = { Alt: 1, Ctrl: 2, Meta: 4, Shift: 8 }
const NAMED = { Tab: 9, Enter: 13, Escape: 27, Backspace: 8, Space: 32, ArrowLeft: 37, ArrowUp: 38, ArrowRight: 39, ArrowDown: 40, Equal: 187, Minus: 189, Comma: 188, Period: 190, Slash: 191, BracketLeft: 219, BracketRight: 221 }
const ws = connect(t)
await new Promise((r) => ws.addEventListener('open', r))
// A chord like ⌘W can close the target itself.
ws.addEventListener('close', () => {
  console.log('target closed')
  process.exit(0)
})
let id = 0
const send = (method, params) =>
  new Promise((resolve) => {
    const n = ++id
    const onMessage = (m) => {
      const d = JSON.parse(m.data)
      if (d.id !== n) return
      ws.removeEventListener('message', onMessage)
      resolve(d)
    }
    ws.addEventListener('message', onMessage)
    ws.send(JSON.stringify({ id: n, method, params }))
  })
for (const chord of chords) {
  const parts = chord.split('+')
  const code = parts.pop()
  const modifiers = parts.reduce((m, p) => m | (MODS[p] ?? 0), 0)
  const letter = /^Key([A-Z])$/.exec(code)?.[1]
  const digit = /^Digit(\d)$/.exec(code)?.[1]
  const key = letter ? letter.toLowerCase() : digit ?? code
  const keyCode = letter ? letter.charCodeAt(0) : digit ? 48 + Number(digit) : NAMED[code] ?? 0
  const base = { modifiers, code, key, windowsVirtualKeyCode: keyCode, nativeVirtualKeyCode: keyCode }
  await send('Input.dispatchKeyEvent', { type: 'rawKeyDown', ...base })
  await send('Input.dispatchKeyEvent', { type: 'keyUp', ...base })
  if (!burst) await new Promise((r) => setTimeout(r, 250))
}
console.log('sent', chords.join(' '))
process.exit(0)
