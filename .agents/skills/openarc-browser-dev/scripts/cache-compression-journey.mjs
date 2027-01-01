// A real browser cache, compressed between two launches. Compares repeat visits with and without it. Loopback data only.
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { testProcess } from './test-profile.mjs'

const run = promisify(execFile)
const ts = createRequire(process.cwd() + '/package.json')('typescript')
const api = {}
Function('exports', 'require', ts.transpileModule(await readFile('src/main/cacheCompression.ts', 'utf8'), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText)(api, name => name === 'electron' ? { app: {} } : createRequire(import.meta.url)(name))
const source = n => `window.loaded = (window.loaded || 0) + 1\n` + Array.from({ length: 3000 }, (_, i) => `function f${n}_${i}(a) { return a + ${i} }; window.sum = (window.sum || 0) + f${n}_${i}(1)`).join('\n')
let hits = 0
const server = createServer((req, res) => {
  hits++
  const script = req.url.match(/^\/js\/(\d+)/)
  const [type, data] = script ? ['text/javascript', source(script[1])]
    : req.url === '/sw.js' ? ['text/javascript', "addEventListener('fetch', e => { if (new URL(e.request.url).pathname.startsWith('/offline')) e.respondWith(caches.match(e.request)) }); addEventListener('activate', e => e.waitUntil(clients.claim()))"]
    : ['text/html', '<!doctype html><link rel="icon" href="data:,">' + Array.from({ length: 30 }, (_, i) => `<script src="/js/${i}"></script>`).join('') + '<h1>OpenArc</h1>']
  res.setHeader('Content-Type', type)
  res.setHeader('Cache-Control', script ? 'public, max-age=86400, immutable' : 'no-store')
  res.end(data)
})
const listen = socket => new Promise((ok, fail) => socket.once('error', fail).listen(0, '127.0.0.1', () => ok(socket.address().port)))
const freePort = async () => { const s = createServer(); const port = await listen(s); await new Promise(ok => s.close(ok)); return String(port) }

async function visit({ webContents, app }, url, seed) {
  const shell = webContents.getAllWebContents().find(w => w.getURL().includes('view=shell'))
  const invoke = (...args) => shell.executeJavaScript('window.openarc.invoke(...' + JSON.stringify(args) + ')')
  const id = await invoke('tab.new', { url: 'about:blank' })
  const wc = webContents.fromId((await invoke('state.get')).tabs[id].webContentsId)
  const page = async () => {
    await wc.loadURL(url)
    return wc.executeJavaScript(`({ loaded: window.loaded, sum: window.sum, load: performance.getEntriesByType('navigation')[0].domContentLoadedEventEnd, network: performance.getEntriesByType('resource').filter(r => r.transferSize).length })`)
  }
  let offline
  if (seed) {
    // V8 stores compiled code from the second and third visits on.
    for (let i = 0; i < 4; i++) { await page(); await new Promise(ok => setTimeout(ok, 400)) }
    await wc.executeJavaScript(`navigator.serviceWorker.register('/sw.js').then(() => navigator.serviceWorker.ready).then(() => caches.open('v1')).then(c => Promise.all(Array.from({ length: 20 }, (_, i) => c.put('/offline/' + i, new Response(('saved ' + i + ' ').repeat(30000))))))`)
    await new Promise(ok => setTimeout(ok, 1500))
  }
  const first = await page()
  if (!seed) offline = await wc.executeJavaScript(`Promise.all(Array.from({ length: 20 }, (_, i) => fetch('/offline/' + i).then(r => r.text()).then(t => t === ('saved ' + i + ' ').repeat(30000)))).then(r => r.every(Boolean))`)
  setTimeout(() => app.quit(), 200)
  return { ...first, offline }
}

const root = await mkdtemp(join(tmpdir(), 'oa-compress-journey-'))
const url = 'http://127.0.0.1:' + await listen(server) + '/'
async function launch(profile, seed = false) {
  const [cdp, inspect] = [await freePort(), await freePort()]
  const env = { ...process.env, OA_PROFILE: profile, OA_INSPECT: inspect, OA_PORT: cdp, OA_LOOPBACK_ONLY: '1' }
  const node = async (script, ...args) => (await run(process.execPath, [join(import.meta.dirname, script + '.mjs'), ...args], { env, timeout: 60000 })).stdout
  try {
    await node('bg-instance', 'start', cdp, inspect, profile)
    const raw = await node('main-eval', `return (${visit})(require('electron'), '${url}', ${seed})`)
    if (raw.startsWith('ERROR')) throw Error(raw)
    for (let i = 0; i < 100 && testProcess({ profile }); i++) await new Promise(ok => setTimeout(ok, 100))
    assert.ok(!testProcess({ profile }), 'Test browser did not quit')
    return JSON.parse(raw)
  } finally {
    if (testProcess({ profile })) await node('bg-instance', 'stop', profile)
  }
}
const stores = ['Code Cache', 'Partitions/profile-default/Code Cache', 'Partitions/profile-default/Service Worker']
const size = async profile => (await Promise.all(stores.map(s => run('du', ['-sk', join(profile, s)])))).reduce((n, r) => n + parseInt(r.stdout), 0)
const packed = async profile => (await Promise.all(stores.map(s => run('find', [join(profile, s), '-type', 'f', '-flags', '+compressed'])))).reduce((n, r) => n + r.stdout.split('\n').filter(Boolean).length, 0)
const profiles = []
try {
  const seed = join(root, 'seed')
  await mkdir(seed)
  await writeFile(join(seed, 'state.json'), JSON.stringify({ settings: { onboarded: true, warnBeforeQuit: false, restoreSession: false } }))
  await launch(seed, true)
  const rounds = { plain: [], compressed: [] }
  for (let i = 0; i < 3; i++) for (const arm of i % 2 ? ['compressed', 'plain'] : ['plain', 'compressed']) {
    const profile = join(root, arm + i)
    profiles.push(profile)
    await cp(seed, profile, { recursive: true, preserveTimestamps: true, verbatimSymlinks: true })
    const before = await size(profile)
    if (arm === 'compressed') {
      await run('/bin/zsh', ['-f', '-c', api.COMPRESS_SCRIPT, 'openarc-compress-caches', '999999', profile, '0'])
      assert.ok(await packed(profile) > 30, 'Nothing was compressed')
      assert.ok(await size(profile) < before * 0.8, 'No space saved')
    }
    const after = await size(profile)
    hits = 0
    const result = await launch(profile)
    assert.ok(result.loaded === 30 && result.offline && result.network === 0, JSON.stringify(result))
    rounds[arm].push({ load: result.load, hits, before, after })
  }
  const median = list => [...list].sort((a, b) => a - b)[Math.floor(list.length / 2)]
  console.table(Object.fromEntries(Object.entries(rounds).map(([arm, r]) => [arm, { 'first visit ms': Math.round(median(r.map(x => x.load))), 'requests': median(r.map(x => x.hits)), 'KB before': median(r.map(x => x.before)), 'KB on disk': median(r.map(x => x.after)) }])))
} finally {
  server.close()
  if (![...profiles, join(root, 'seed')].some(profile => testProcess({ profile }))) await rm(root, { recursive: true })
}
