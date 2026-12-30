// Turns on "Allow User Scripts" for the conformance extension in the ground-truth Chrome (chrome.userScripts is undefined until then).
// Usage: node chrome-allow-user-scripts.mjs <cdp-port>
import { fixtureDebugger } from './debugger.mjs'
const [, , port] = process.argv
const { cdp } = fixtureDebugger(port, 'ext', { chrome: true })
const ID = 'ejidapkgigbacobnbihiaegifkojmedb'
const tab = await (await cdp.request('new?chrome://extensions/', 'PUT')).json()
await new Promise((r) => setTimeout(r, 1200))
const ws = cdp.connect(tab.webSocketDebuggerUrl)
await new Promise((r) => (ws.onopen = r))
const expression = `(async () => { await chrome.developerPrivate.updateProfileConfiguration({ inDeveloperMode: true }); await chrome.developerPrivate.updateExtensionConfiguration({ extensionId: '${ID}', userScriptsAccess: true }); return JSON.stringify((await chrome.developerPrivate.getExtensionInfo('${ID}')).userScriptsAccess) })()`
ws.send(JSON.stringify({ id: 1, method: 'Runtime.evaluate', params: { expression, awaitPromise: true, returnByValue: true } }))
ws.onmessage = async (m) => {
  const msg = JSON.parse(m.data)
  if (msg.id !== 1) return
  console.log('userScriptsAccess', msg.result.result?.value ?? msg.result.exceptionDetails?.exception?.description)
  ws.close()
  await cdp.request('close/' + tab.id)
}
