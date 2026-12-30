// Screenshots one OpenArc view (each view is a separate WebContents, so shell, pages, overlay and HUDs are captured separately).
// Usage: OA_PORT=9333 node cdp-shot.mjs <url-substring> <out.png>
import { writeFileSync } from 'node:fs'
const [, , match, out] = process.argv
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
ws.send(JSON.stringify({ id: 1, method: 'Page.captureScreenshot', params: { format: 'png' } }))
ws.addEventListener('message', (m) => {
  const d = JSON.parse(m.data)
  if (d.id !== 1) return
  writeFileSync(out, Buffer.from(d.result.data, 'base64'))
  console.log(out)
  process.exit(0)
})
