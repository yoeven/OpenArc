// Compresses generated code over and over beside a real browser that keeps loading pages, then reopens it. Loopback data only.
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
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
const source = key => `window.keys = (window.keys || []).concat('${key}')\n` + Array.from({ length: 2000 }, (_, i) => `function f${i}(a) { return a + ${i} }; window.sum = (window.sum || 0) + f${i}(1)`).join('\n')
const SUM = Array.from({ length: 2000 }, (_, i) => i + 1).reduce((a, b) => a + b)
const server = createServer((req, res) => {
  const url = new URL(req.url, 'http://x')
  const script = url.pathname.match(/^\/js\/(.+)/)
  const page = url.pathname.slice(1)
  // Pages 0 to 5 keep their scripts. Each "new" page brings its own, so the cache also gains entries.
  const html = '<!doctype html><link rel="icon" href="data:,">' + Array.from({ length: 20 }, (_, i) => `<script src="/js/${page}-${i}"></script>`).join('')
  res.setHeader('Content-Type', script ? 'text/javascript' : 'text/html')
  res.setHeader('Cache-Control', script ? 'public, max-age=86400, immutable' : 'no-store')
  res.end(script ? source(script[1]) : html)
})
const listen = socket => new Promise((ok, fail) => socket.once('error', fail).listen(0, '127.0.0.1', () => ok(socket.address().port)))
const freePort = async () => { const s = createServer(); const port = await listen(s); await new Promise(ok => s.close(ok)); return String(port) }

// A new tab per visit starts a new page process, which has to read the stored code from disk.
async function visit({ webContents }, base, pages) {
  const shell = webContents.getAllWebContents().find(w => w.getURL().includes('view=shell'))
  const invoke = (...args) => shell.executeJavaScript('window.openarc.invoke(...' + JSON.stringify(args) + ')')
  const results = []
  for (const page of pages) {
    const id = await invoke('tab.new', { url: 'about:blank' })
    const wc = webContents.fromId((await invoke('state.get')).tabs[id].webContentsId)
    const errors = []
    wc.on('console-message', event => { if (event.level === 'error') errors.push(event.message) })
    await wc.loadURL(base + page)
    results.push({ page, errors, ...await wc.executeJavaScript(`({ keys: window.keys.join(), sum: window.sum, load: performance.getEntriesByType('navigation')[0].domContentLoadedEventEnd })`) })
    await new Promise(ok => setTimeout(ok, 100))
    await invoke('tab.close', { tabId: id })
  }
  return results
}

const root = await mkdtemp(join(tmpdir(), 'oa-compress-live-'))
const profile = join(root, 'profile')
const base = 'http://127.0.0.1:' + await listen(server) + '/'
const store = join(profile, 'Partitions/profile-default/Code Cache')
const packed = async () => (await run('find', [store, '-type', 'f', '-flags', '+compressed'])).stdout.split('\n').filter(Boolean).length
// Chromium deletes an entry it cannot read and writes a new one, which gets a new inode.
const entries = async () => {
  const names = (await readdir(join(store, 'js'))).filter(name => name.endsWith('_0'))
  return new Map(await Promise.all(names.map(async name => [name, (await stat(join(store, 'js', name))).ino])))
}
const settled = ['0', '1', '2', '3', '4', '5']
async function session(work) {
  const [cdp, inspect] = [await freePort(), await freePort()]
  const env = { ...process.env, OA_PROFILE: profile, OA_INSPECT: inspect, OA_PORT: cdp, OA_LOOPBACK_ONLY: '1' }
  const node = async (script, ...args) => (await run(process.execPath, [join(import.meta.dirname, script + '.mjs'), ...args], { env, timeout: 60000 })).stdout
  const main = async code => { const raw = await node('main-eval', code); if (raw.startsWith('ERROR')) throw Error(raw); return JSON.parse(raw) }
  const load = async pages => {
    const results = await main(`return (${visit})(require('electron'), '${base}', ${JSON.stringify(pages)})`)
    for (const r of results) {
      assert.deepEqual(r.errors, [])
      assert.equal(r.keys, Array.from({ length: 20 }, (_, i) => r.page + '-' + i).join())
      assert.equal(r.sum, SUM * 20)
    }
    return results.map(r => r.load)
  }
  try {
    await node('bg-instance', 'start', cdp, inspect, profile)
    const pid = await main('return process.pid')
    await work(load, pid)
    await main('setTimeout(() => require("electron").app.quit(), 200); return 1')
    for (let i = 0; i < 100 && testProcess({ profile }); i++) await new Promise(ok => setTimeout(ok, 100))
    assert.ok(!testProcess({ profile }), 'Test browser did not quit')
  } finally {
    if (testProcess({ profile })) await node('bg-instance', 'stop', profile)
  }
}
const median = list => Math.round([...list].sort((a, b) => a - b)[Math.floor(list.length / 2)])
try {
  await mkdir(profile)
  await writeFile(join(profile, 'state.json'), JSON.stringify({ settings: { onboarded: true, warnBeforeQuit: false, restoreSession: false } }))
  const times = { quiet: [], compressing: [] }
  let runs = 0
  let most = 0
  await session(async (load, pid) => {
    // V8 stores compiled code from the second and third visits on.
    for (let i = 0; i < 3; i++) await load(settled)
    await new Promise(ok => setTimeout(ok, 2000))
    for (let round = 0; round < 6; round++) {
      const live = round % 2 === 1
      let on = live
      const loop = (async () => {
        while (on) {
          await rm(join(profile, '.compressed-live'), { force: true })
          // With no idle days it takes every entry, including those the browser has just written or is about to read.
          await run('/bin/zsh', ['-f', '-c', api.COMPRESS_SCRIPT, 'openarc-compress-caches', String(pid), profile, '0', 'live'])
          runs++
          most = Math.max(most, await packed())
        }
      })()
      times[live ? 'compressing' : 'quiet'].push(...(await load(settled)))
      await load(['new' + round, 'new' + round, 'new' + round])
      on = false
      await loop
    }
  })
  assert.ok(runs >= 6 && most > 30, `${runs} runs, ${most} compressed files`)
  const left = await packed()
  const before = await entries()
  let reopened
  await session(async load => { reopened = await load([...settled, 'new1', 'new3', 'new5']) })
  const after = await entries()
  const replaced = [...before].filter(([name, inode]) => after.get(name) !== inode).length
  // Reading an entry expands it, so entries in use are no longer compressed.
  const read = left - await packed()
  await rm(store, { recursive: true })
  let cleared
  await session(async load => { cleared = await load(settled) })
  assert.ok(before.size > 100 && !replaced, `${replaced} of ${before.size} entries were thrown away`)
  assert.ok(read > 100, `Only ${read} compressed entries were read`)
  console.log(JSON.stringify({ runs, mostCompressed: most, compressedAtRestart: left, quietMs: median(times.quiet), compressingMs: median(times.compressing), entries: before.size, replaced, readAfterReopening: read, reopenedMs: median(reopened), clearedMs: median(cleared) }))
} finally {
  server.close()
  if (!testProcess({ profile })) await rm(root, { recursive: true, force: true, maxRetries: 5 })
}
