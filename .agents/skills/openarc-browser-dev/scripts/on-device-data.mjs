// Run from the repository root with an optional packaged OpenArc.app. Never supply a profile.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { inspectPage, until } from './site-probe.mjs'
import { assertFreePorts, assertTestLaunch, assertTestProfile, testProcess, waitForTestWindow } from './test-profile.mjs'

assert.ok(process.argv.length <= 3, 'Expected only an optional packaged OpenArc.app')
const bundle = assertTestLaunch(process.argv[2])
const prefix = join(tmpdir(), 'oa-on-device-data-')
assertTestProfile(prefix)
const root = mkdtempSync(prefix)
const profile = join(root, 'profile')
assertTestProfile(profile)
process.env.OA_PROFILE = profile
const stateFile = join(profile, 'state.json')
const marker = join(profile, 'SessionRunning')
const settingsUrl = 'openarc://browser-settings/privacy/content/siteData'
const defaults = { mode: 'allow', domains: [] }
const keepLocal = { mode: 'clear', domains: ['localhost'] }
const removeLocal = { mode: 'allow', domains: ['localhost'] }
const hosts = ['127.0.0.1', 'localhost']
const profiles = ['default', 'control'].map(id => ({ id, name: id, partition: 'persist:profile-' + id }))
const spaces = profiles.map(({ id }) => ({
  id: 'space-' + id, profileId: id, name: id, icon: '★', theme: { colors: ['#453967'], mode: 'dark', grain: 0, intensity: 0.6 }
}))
const settings = {
  onboarded: true, warnBeforeQuit: false, restoreSession: false, autoUpdate: false, autoPip: false,
  searchSuggestions: false, littleArcGlobalShortcut: false, developerModeOnLocalhost: false, archiveAfter: 'never',
  // Skip the Web Store in both synthetic profiles.
  defaultExtensionsInstalled: Object.fromEntries(profiles.map(({ id }) => [id, ['ddkjiahejlhfcafbddmgiahcphecmpfh']]))
}
mkdirSync(profile)
writeFileSync(stateFile, JSON.stringify({ settings, profiles, spaces, tabs: {} }), { flag: 'wx' })
console.log(root)

const receivedChoice = new Map()
const server = createServer((req, res) => {
  if (/^\/consent\/(first|new-tab|private|other-profile|restart)$/.test(req.url)) {
    const rejected = (req.headers.cookie ?? '').split('; ').includes('oa_choice=reject')
    receivedChoice.set(req.url, rejected)
    res.writeHead(200, { 'Content-Type': 'text/html', 'Cache-Control': 'no-store' })
    // Only the incoming cookie suppresses the banner. The page never chooses on load.
    return res.end(`<!doctype html><title>Consent fixture</title><main>Local cookie check</main>` + (rejected ? '' : `
      <aside><button>Reject optional cookies</button></aside>
      <script>
        document.querySelector('button').onclick = () => {
          document.cookie = 'oa_choice=reject; Max-Age=3600; Path=/consent; SameSite=Lax'
          document.querySelector('aside').remove()
        }
      </script>`))
  }
  if (req.url === '/embedded') {
    res.writeHead(200, { 'Content-Type': 'text/html', 'Cache-Control': 'no-store' })
    return res.end(`<!doctype html><script>
      window.onmessage = async e => {
        if (e.source !== parent) return
        const result = await (${storage})(e.data)
        parent.postMessage(result, e.origin)
      }
    </script>`)
  }
  if (!/^\/(default|control)$/.test(req.url)) return res.writeHead(404).end()
  res.writeHead(200, { 'Content-Type': 'text/html', 'Cache-Control': 'no-store' })
  res.end('<!doctype html><title>Storage fixture</title><main>OpenArc site data fixture</main>')
})
async function listen(socket) {
  await new Promise((ok, fail) => socket.once('error', fail).listen(0, '127.0.0.1', ok))
  return socket.address().port
}

const bridge = page => (...args) => page.evaluate('window.openarc.invoke(...' + JSON.stringify(args) + ')')
async function launch(stage, run) {
  assertTestProfile(profile)
  assert.ok(!testProcess({ profile }) && !existsSync(marker), 'Expected a stopped, clean test profile')
  const listener = createServer()
  const port = String(await listen(listener))
  await new Promise(done => listener.close(done))
  await assertFreePorts(port)
  const sockets = []
  const args = bundle ? [assertTestLaunch(bundle), '--args'] : [resolve('node_modules/electron/dist/Electron.app'), '--args', resolve('out/main/index.js')]
  const stop = () => execFileSync(process.execPath, [join(import.meta.dirname, 'bg-instance.mjs'), 'stop', profile], { timeout: 15000 })
  const interrupt = () => {
    stop()
    process.exit(130)
  }
  process.once('SIGINT', interrupt)
  process.once('SIGTERM', interrupt)
  try {
    execFileSync('open', ['-g', '-n', '--env', 'OA_TEST_WINDOW=desktop', '--stderr', join(root, stage + '.log'), '-a', ...args,
      '--oa-isolated-test', '--use-mock-keychain', '--user-data-dir=' + profile, '--remote-debugging-port=' + port,
      '--disable-backgrounding-occluded-windows', '--disable-renderer-backgrounding', '--mute-audio', '--disable-background-networking',
      '--host-resolver-rules=MAP localhost 127.0.0.1, MAP * ~NOTFOUND, EXCLUDE 127.0.0.1', '--proxy-server=http://127.0.0.1:1'], { timeout: 15000 })
    const instance = await waitForTestWindow(port)
    const page = matches => inspectPage(instance, sockets, matches)
    const shell = await page(url => url.startsWith('openarc://ui/?view=shell'))
    await until('shell ready', () => shell.evaluate('!!window.openarc && !!document.querySelector("[data-new-tab]")'))
    const invoke = bridge(shell)
    const state = () => invoke('state.get')
    assert.equal((await state()).settings.warnBeforeQuit, false)
    assert.ok(existsSync(marker))
    const open = async (url, profileId, owner = invoke) => {
      const tabId = await owner('tab.new', { url })
      const doc = await page(target => target === url)
      await until('fixture loaded', () => doc.evaluate('document.readyState === "complete"'))
      assert.equal((await owner('state.get')).tabs[tabId].profileId, profileId)
      return { doc, tabId }
    }
    await run({ invoke, open, state, page, shell })
    await shell.evaluate('setTimeout(() => window.openarc.invoke("command.run", {id:"app.quit"}), 100)')
    await until('clean test app exit', instance.exited, 20000)
    assertTestProfile(profile)
    assert.ok(!existsSync(marker), 'The test app did not quit cleanly')
  } catch (error) {
    stop()
    throw error
  } finally {
    for (const socket of sockets) socket.close()
    process.off('SIGINT', interrupt)
    process.off('SIGTERM', interrupt)
  }
}

async function consent(ctx, visit, expected, owner = ctx.invoke) {
  const path = '/consent/' + visit
  const url = 'http://127.0.0.1:' + server.address().port + path
  const { doc, tabId } = await ctx.open(url, visit === 'other-profile' ? 'control' : 'default', owner)
  assert.equal(await doc.evaluate('document.title'), 'Consent fixture')
  assert.equal(receivedChoice.get(path), expected, 'Server received the expected opt-out on ' + visit)
  assert.equal(await doc.evaluate('document.querySelector("aside button")?.innerText ?? null'), expected ? null : 'Reject optional cookies')
  if (visit === 'first') {
    await doc.evaluate('document.querySelector("aside button").click()')
    assert.equal(await doc.evaluate('!!document.querySelector("aside")'), false)
    assert.equal(await doc.evaluate('document.cookie'), 'oa_choice=reject')
  }
  // Leave the private window open through Quit to exercise session teardown.
  if (visit === 'private') return
  await owner('tab.close', { tabId })
  await until('closed consent tab', async () => !(await ctx.state()).tabs[tabId])
}

async function firstParty(ctx) {
  await ctx.invoke('space.activate', { spaceId: 'space-default' })
  await consent(ctx, 'first', false)
  await consent(ctx, 'new-tab', true)
  const regular = await ctx.shell.evaluate('location.href')
  await ctx.invoke('app.newWindow', { incognito: true })
  const shell = await ctx.page(url => url.startsWith('openarc://ui/?view=shell') && url !== regular)
  await until('Incognito bridge', () => shell.evaluate('!!window.openarc'))
  const owner = bridge(shell)
  assert.equal(Object.values((await owner('state.get')).windows)[0].kind, 'incognito')
  await consent(ctx, 'private', false, owner)
}

// The pages never write on load. The same origins hold distinct values in the two profiles.
async function storage(value) {
  if (value) {
    if (self === top) document.cookie = 'qa=' + value + '; Max-Age=3600; Path=/; SameSite=Lax'
    localStorage.setItem('qa', value)
    const cache = await caches.open('qa')
    await cache.put('/marker', new Response(value))
    await new Promise((ok, fail) => {
      const request = indexedDB.open('qa-' + value)
      request.onerror = () => fail(request.error)
      request.onsuccess = () => {
        request.result.close()
        ok()
      }
    })
  }
  const response = await caches.match('/marker')
  const databases = (await indexedDB.databases()).map(db => db.name)
  return { cookie: document.cookie, local: localStorage.getItem('qa'), cache: response ? await response.text() : null, databases }
}
const values = value => ({ cookie: value ? 'qa=' + value : '', local: value, cache: value, databases: value ? ['qa-' + value] : [] })
async function partitioned({ open, invoke }, profileId, before, write) {
  const { doc, tabId } = await open('http://127.0.0.1:' + server.address().port + '/' + profileId, profileId)
  const read = value => doc.evaluate(`new Promise(resolve => {
    const frame = document.createElement('iframe')
    frame.src = 'http://localhost:${server.address().port}/embedded'
    const origin = new URL(frame.src).origin
    window.onmessage = event => {
      if (event.source !== frame.contentWindow || event.origin !== origin) return
      window.onmessage = null
      frame.remove()
      resolve(event.data)
    }
    frame.onload = () => frame.contentWindow.postMessage(${JSON.stringify(value)}, origin)
    document.body.append(frame)
  })`)
  for (const value of write ? [null, write] : [null]) {
    const { local, cache, databases } = await read(value)
    const expected = value ?? before
    assert.deepEqual({ local, databases, cache }, { local: expected, databases: expected ? ['qa-' + expected] : [], cache: expected }, profileId + ' embedded site')
  }
  await invoke('tab.close', { tabId })
}

async function checkSite({ invoke, open, state }, profileId, host, before, write) {
  const url = 'http://' + host + ':' + server.address().port + '/' + profileId
  const { doc, tabId } = await open(url, profileId)
  assert.equal(await doc.evaluate('document.title'), 'Storage fixture')
  const read = value => doc.evaluate('(' + storage + ')(' + JSON.stringify(value) + ')')
  assert.deepEqual(await read(null), values(before), profileId + ' ' + host + ' on arrival')
  if (write) assert.deepEqual(await read(write), values(write), profileId + ' ' + host + ' seeded')
  // Exercise closed known origins, including this non-default port.
  await invoke('tab.close', { tabId })
  await until('closed fixture tab', async () => !(await state()).tabs[tabId])
}

async function policy(doc, stage, before, after) {
  const request = change => bridge(doc)('browser.cookieSettings', change)
  const current = async () => (await request({ action: 'list' })).onExit
  const ready = expected => until('displayed ' + expected.mode + ' policy', () => doc.evaluate(`(() => {
    const radios = document.querySelectorAll('[role="radio"]')
    const listed = !!document.querySelector('button[aria-label="Remove localhost"]')
    return !document.querySelector('dialog[open]') && radios.length === 2 && radios[${expected.mode === 'clear' ? 1 : 0}].getAttribute('aria-checked') === 'true' && listed === ${!!expected.domains.length}
  })()`))
  await until('On-device site data page', () => doc.evaluate(`!!window.openarc && [...document.querySelectorAll('h3')].some(h => h.textContent.includes('On-device site data'))`))
  assert.deepEqual(await current(), before)
  await ready(before)
  if (after === keepLocal) {
    const click = async (label, scope = '') => {
      const target = `[...document.querySelectorAll('${scope}button')].find(b => !b.disabled && b.getClientRects().length && b.innerText.trim() === ${JSON.stringify(label)})`
      await until('button ' + label, () => doc.evaluate('!!' + target))
      await doc.evaluate(target + '.click()')
    }
    await doc.evaluate(`document.querySelectorAll('[role="radio"]')[1].click()`)
    await until('opt-in confirmation', () => doc.evaluate('!!document.querySelector("dialog[open]")'))
    assert.deepEqual(await current(), defaults, 'Opening the confirmation must not opt in')
    await click('Delete on quit', 'dialog ')
    await ready({ mode: 'clear', domains: [] })
    await click('Add')
    const input = `document.querySelector('input[aria-label="Site"]')`
    await until('site input', () => doc.evaluate('!!' + input))
    await doc.evaluate(input + '.focus()')
    await doc.send('Input.insertText', { text: 'localhost' })
    await click('Add', 'dialog ')
  } else if (after !== before) {
    assert.deepEqual((await request({ action: 'exit', ...after, previous: (await request({ action: 'list' })).onExit })).onExit, after)
  }
  await ready(after)
  assert.deepEqual(await current(), after)
  const { data } = await doc.send('Page.captureScreenshot', { format: 'png' })
  writeFileSync(join(root, stage + '.png'), Buffer.from(data, 'base64'))
}

async function stage(name, before, after, expected, writes = []) {
  await launch(name, async ctx => {
    await ctx.invoke('space.activate', { spaceId: 'space-control' })
    if (before === defaults) await consent(ctx, 'other-profile', false)
    for (const host of hosts) {
      const value = host === 'localhost' ? 'controlLocal' : 'controlIP'
      await checkSite(ctx, 'control', host, before === defaults ? null : value, before === defaults ? value : null)
    }
    await partitioned(ctx, 'control', before === defaults ? null : 'work', before === defaults ? 'work' : null)
    await ctx.invoke('space.activate', { spaceId: 'space-default' })
    await partitioned(ctx, 'default', before === keepLocal ? 'third' : null, before === defaults ? 'third' : null)
    if (before === defaults) {
      await consent(ctx, 'restart', true)
      console.log('The server received the first-party opt-out in a new tab and after a clean restart. Incognito and the other profile started without it.')
    }
    for (const [i, host] of hosts.entries()) await checkSite(ctx, 'default', host, expected[i], writes[i])
    const { doc, tabId } = await ctx.open(settingsUrl, 'default')
    await policy(doc, name, before, after)
    await ctx.invoke('tab.close', { tabId })
    await until('closed settings', async () => !(await ctx.state()).tabs[tabId])
    // Changing a policy must not delete anything before the actual Quit command.
    if (before !== after) {
      for (const [i, host] of hosts.entries()) await checkSite(ctx, 'default', host, writes[i] ?? expected[i])
    }
  })
  const saved = JSON.parse(readFileSync(stateFile, 'utf8')).profiles
  const rule = id => saved.find(p => p.id === id).cookieRules?.onExit ?? defaults
  assert.deepEqual(rule('default'), after)
  assert.deepEqual(rule('control'), defaults)
  console.log('Passed', name)
}

try {
  await listen(server)
  await launch('first-party', firstParty)
  const saved = JSON.parse(readFileSync(stateFile, 'utf8'))
  assert.deepEqual(saved.profiles.find(p => p.id === 'default').cookieRules?.onExit ?? defaults, defaults)
  assert.ok(!JSON.stringify(saved).includes('/consent/private'))
  await stage('opt-in', defaults, keepLocal, [null, null], ['firstIP', 'firstLocal'])
  await stage('keep-exception', keepLocal, removeLocal, [null, 'firstLocal'], ['secondIP'])
  await stage('delete-exception', removeLocal, removeLocal, ['secondIP', null])
  console.log('Both quit policies preserved the control profile and cleared only the selected cookies, localStorage, IndexedDB and Cache Storage.')
} finally {
  server.close()
}
