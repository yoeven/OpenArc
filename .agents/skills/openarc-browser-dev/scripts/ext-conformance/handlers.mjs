// node handlers.mjs <inspector-port>: the names of every extension API handler the main process has registered (found among its Maps).
import { assertTestDebugger } from '../test-profile.mjs'
const port = process.argv[2]
assertTestDebugger(port, true)
const list = await (await fetch(`http://127.0.0.1:${port}/json/list`, { redirect: 'error' })).json()
if (new URL(list[0].webSocketDebuggerUrl).origin !== 'ws://127.0.0.1:' + port) throw Error('Unexpected extension inspector')
const ws = new WebSocket(list[0].webSocketDebuggerUrl)
await new Promise((r) => (ws.onopen = r))
let n = 0
const waiting = new Map()
ws.onmessage = (m) => { const msg = JSON.parse(m.data); waiting.get(msg.id)?.(msg); waiting.delete(msg.id) }
const send = (method, params) => new Promise((resolve, reject) => { const id = ++n; waiting.set(id, (msg) => (msg.error ? reject(new Error(msg.error.message)) : resolve(msg.result))); ws.send(JSON.stringify({ id, method, params })) })
const proto = await send('Runtime.evaluate', { expression: 'Map.prototype' })
const all = await send('Runtime.queryObjects', { prototypeObjectId: proto.result.objectId })
const got = await send('Runtime.callFunctionOn', { objectId: all.objects.objectId, returnByValue: true, functionDeclaration: 'function () { const out = []; for (const m of this) { try { if (m.has("tabs.get") && m.has("windows.get")) out.push([...m.keys()].filter((k) => typeof k === "string")) } catch (e) {} } return out }' })
console.log(JSON.stringify(got.result.value))
ws.close()
