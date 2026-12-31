// Compare Chromium's automatic HTTP cache with 512 MiB. Only synthetic, loopback data.
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { testProcess } from './test-profile.mjs'

const run = promisify(execFile)
const mb = 1024 ** 2
const payload = Buffer.alloc(mb, 42)
const image = '<svg xmlns="http://www.w3.org/2000/svg" width="120" height="80"><rect width="120" height="80" fill="teal"/></svg>'.padEnd(mb / 4)
const script = 'window.loaded = (window.loaded || 0) + 1\n' + Array.from({ length: 4000 }, (_, i) => 'function test' + i + '(){return ' + i + '}').join('\n')
let transferred = 0
const server = createServer((req, res) => {
  const path = req.url
  const [type, data] = path.startsWith('/fill/') ? ['application/octet-stream', payload]
    : path.startsWith('/image/') ? ['image/svg+xml', image]
    : path.startsWith('/js/') ? ['text/javascript', script]
    : path === '/style' ? ['text/css', 'body { color: teal }'.padEnd(32768)]
    : ['text/html', '<!doctype html><link rel="icon" href="data:,"><link rel="stylesheet" href="/style">' +
        (path === '/app' ? Array.from({ length: 8 }, (_, i) => '<script src="/js/' + i + '"></script>').join('') : '') +
        '<h1>OpenArc</h1>' + (path === '/media' ? Array.from({ length: 24 }, (_, i) => '<img src="/image/' + i + '">').join('') : '')]
  transferred += data.length
  res.setHeader('Content-Type', type)
  res.setHeader('Cache-Control', type === 'text/html' ? 'no-store' : 'public, max-age=86400, immutable')
  if (path.startsWith('/fill/')) res.end(data)
  else setTimeout(() => res.end(data), 30)
})
const listen = async socket => {
  await new Promise((ok, fail) => socket.once('error', fail).listen(0, '127.0.0.1', ok))
  return socket.address().port
}
const freePort = async () => {
  const socket = createServer()
  const port = await listen(socket)
  await new Promise(ok => socket.close(ok))
  return String(port)
}

async function measure({ session, webContents, app }, url, seed, cap) {
  const assert = process.getBuiltinModule('node:assert/strict')
  const shell = webContents.getAllWebContents().find(w => w.getURL().includes('view=shell'))
  const invoke = (...args) => shell.executeJavaScript('window.openarc.invoke(...' + JSON.stringify(args) + ')')
  const primary = session.fromPartition('persist:profile-default')
  assert.equal(app.commandLine.getSwitchValue('disk-cache-size'), String(cap * 1024 ** 2))
  const start = performance.getEntriesByName('oa:shell-loaded')[0].startTime
  if (seed) await invoke('profile.new', { name: 'Second' })
  const other = session.fromPartition((await invoke('state.get')).profiles[1].partition)
  if (seed) {
    assert.equal(await primary.getCacheSize(), 0)
    for (let i = 0; i < 8; i++) await (await other.fetch(url + '/fill/' + i)).arrayBuffer()
  }
  const id = await invoke('tab.new', { url: url + '/' })
  const page = webContents.fromId((await invoke('state.get')).tabs[id].webContentsId)
  assert.equal(page.session, primary)
  const visits = []
  for (let round = 0; round < (seed ? 1 : 2); round++) {
    for (const route of ['ordinary', 'app', 'media']) {
      await page.loadURL(url + '/' + route)
      const result = await page.executeJavaScript(`new Promise((resolve, reject) => {
        if (!document.querySelector('h1') || (location.pathname === '/app' && window.loaded !== 8) ||
          (location.pathname === '/media' && [...document.images].filter(i => i.naturalWidth).length !== 24)) return reject(Error('Invalid page'))
        const observer = new PerformanceObserver(list => {
          const paint = list.getEntries().find(e => e.name === 'first-contentful-paint')
          if (!paint) return
          observer.disconnect()
          const resources = performance.getEntriesByType('resource').filter(r => r.name.startsWith(location.origin))
          resolve({ paint: paint.startTime, load: performance.getEntriesByType('navigation')[0].loadEventEnd,
            hits: resources.filter(r => !r.transferSize).length, requests: resources.length })
        })
        observer.observe({ type: 'paint', buffered: true })
      })`)
      visits.push({ route, ...result })
    }
  }
  if (seed) {
    await page.executeJavaScript(`(async () => {
      for (let i = 0; i < 640; i += 5) await Promise.all(Array.from({ length: 5 }, async (_, j) => {
        const data = await (await fetch('/fill/' + (i + j))).arrayBuffer()
        if (data.byteLength !== 1048576) throw Error('Incomplete cache fill')
      }))
    })()`)
    await new Promise(ok => setTimeout(ok, 1500))
  } else {
    // A media feed can revisit older items too. Sample the entire fill, including the newest assets.
    visits.push(await page.executeJavaScript(`(async () => {
      performance.clearResourceTimings()
      for (let i = 0; i < 640; i += 32) {
        const data = await (await fetch('/fill/' + i)).arrayBuffer()
        if (data.byteLength !== 1048576) throw Error('Incomplete media response')
      }
      const assets = performance.getEntriesByType('resource').filter(r => r.name.includes('/fill/'))
      return { route: 'feed', hits: assets.filter(r => !r.transferSize).length, requests: assets.length }
    })()`))
  }
  const second = await other.getCacheSize()
  assert.ok(second >= 8 * 1024 ** 2 && second < 10 * 1024 ** 2, 'Independent second cache: ' + second)
  const size = await primary.getCacheSize()
  setTimeout(() => app.quit(), 200)
  return { start, size, visits }
}

const root = await mkdtemp(join(tmpdir(), 'oa-cache-pressure-'))
const url = 'http://127.0.0.1:' + await listen(server)
const results = { 0: [], 512: [] }
async function launch(cap, seed) {
  const profile = join(root, String(cap))
  if (seed) {
    await mkdir(profile)
    await writeFile(join(profile, 'state.json'), JSON.stringify({ settings: { onboarded: true, warnBeforeQuit: false, restoreSession: false } }))
  }
  const cdp = await freePort()
  const inspect = await freePort()
  const env = { ...process.env, OA_PROFILE: profile, OA_INSPECT: inspect, OA_PORT: cdp, OA_LOOPBACK_ONLY: '1', OA_TEST_CACHE_MIB: String(cap) }
  const node = async (script, ...args) => (await run(process.execPath, [join(import.meta.dirname, script + '.mjs'), ...args], { env, timeout: 90000 })).stdout
  try {
    await node('bg-instance', 'start', cdp, inspect, profile)
    transferred = 0
    const raw = await node('main-eval', `return (${measure})(require('electron'), '${url}', ${seed}, ${cap})`)
    if (raw.startsWith('ERROR')) throw Error(raw)
    const result = JSON.parse(raw)
    result.transferred = transferred
    for (let i = 0; i < 100 && testProcess({ profile }); i++) await new Promise(ok => setTimeout(ok, 100))
    assert.ok(!testProcess({ profile }), 'Test browser did not quit')
    const disk = parseInt((await run('du', ['-sk', join(profile, 'Partitions/profile-default/Cache')])).stdout) * 1024
    console.log({ cap, seed, diskMiB: Math.round(disk / mb), indexedMiB: Math.round(result.size / mb), transferred, startup: Math.round(result.start) })
    result.disk = disk
    if (seed) assert.ok(result.size > (cap ? 400 : 630) * mb && (!cap || result.size <= 515 * mb), 'Unexpected cache size')
    else results[cap].push(result)
  } finally {
    if (testProcess({ profile })) await node('bg-instance', 'stop', profile)
  }
}
function summarize(runs) {
  const visits = runs.flatMap(r => r.visits)
  const percentile = (a, p = 0.5) => a.sort((a, b) => a - b)[Math.ceil(a.length * p) - 1]
  const pages = visits.filter(v => v.route !== 'feed')
  assert.equal(pages.length, 30)
  return {
    median: percentile(pages.map(v => v.paint)), p95: percentile(pages.map(v => v.paint), 0.95),
    startup: percentile(runs.map(r => r.start)), transfer: runs.reduce((n, r) => n + r.transferred, 0),
    hits: visits.reduce((n, v) => n + v.hits, 0), requests: visits.reduce((n, v) => n + v.requests, 0),
    load: percentile(pages.map(v => v.load)), disk: runs.at(-1).disk
  }
}
try {
  for (let i = 0; i <= 5; i++) for (const cap of i % 2 ? [512, 0] : [0, 512]) await launch(cap, i === 0)
  const a = summarize(results[0])
  const b = summarize(results[512])
  console.table({ automatic: a, limited: b })
  const failed = Object.entries({ median: 1.05, p95: 1.1, startup: 1.05, transfer: 1.1 }).filter(([key, ratio]) => b[key] > a[key] * ratio).map(([key]) => key)
  console.log(failed.length ? 'Keep automatic cache. Failed thresholds: ' + failed.join(', ') : '512 MiB meets the thresholds')
} finally {
  server.close()
  if ([0, 512].every(cap => !testProcess({ profile: join(root, String(cap)) }))) await rm(root, { recursive: true })
}
