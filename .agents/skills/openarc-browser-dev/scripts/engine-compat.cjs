// (import "env" "memory" (memory 1 1 shared))
// work(n) accumulates splat(n) ... splat(1) with i32x4.add, atomically
// contributes lane 0 to shared memory at byte 0, and returns that lane.
const work = [
  1, 1, 0x7b,                     // local v128
  3, 0x40,                        // loop
  0x20, 1, 0x20, 0, 0xfd, 0x11,   // accumulator, i32x4.splat(n)
  0xfd, 0xae, 1, 0x21, 1,         // i32x4.add, local.set 1
  0x20, 0, 0x41, 1, 0x6b, 0x22, 0,
  0x0d, 0, 0x0b,                  // br_if (--n), end loop
  0x41, 0, 0x20, 1, 0xfd, 0x1b, 0,
  0xfe, 0x1e, 2, 0, 0x1a,         // i32.atomic.rmw.add, drop
  0x20, 1, 0xfd, 0x1b, 0, 0x0b
]
const wasm = Buffer.from([
  0, 97, 115, 109, 1, 0, 0, 0,
  1, 6, 1, 0x60, 1, 0x7f, 1, 0x7f,
  2, 16, 1, 3, ...Buffer.from('env'), 6, ...Buffer.from('memory'), 2, 3, 1, 1,
  3, 2, 1, 0,
  7, 8, 1, 4, ...Buffer.from('work'), 0, 0,
  10, work.length + 2, 1, work.length, ...work
])

const workerSource = `
  import { iterations } from './params.js'
  self.onmessage = async ({ data: { module, memory, canvas } }) => {
    const { exports } = await WebAssembly.instantiate(module, { env: { memory } })
    exports.work(100000)
    const trials = []
    const results = []
    for (let i = 0; i < 5; i++) {
      const start = performance.now()
      const sum = exports.work(iterations)
      trials.push(performance.now() - start)
      results.push(sum)
    }
    const ctx = canvas.getContext('2d')
    ctx.fillStyle = '#1767dc'
    ctx.fillRect(0, 0, 8, 8)
    const bitmap = canvas.transferToImageBitmap()
    self.postMessage({ isolated: self.crossOriginIsolated, trials, results, bitmap }, [bitmap])
  }
`

async function testEngine() {
  const checks = { isolated: crossOriginIsolated && isSecureContext }
  const workers = []
  const errors = []
  const metrics = {}
  try {
    const { iterations } = await import('./params.js')
    checks.modernJS = [1, 2, 3].values().map(v => v * 2).toArray().join() === '2,4,6' &&
      Object.groupBy([1, 2, 3], n => n % 2)[1].join() === '1,3' && 5n ** 3n === 125n
    const source = new Blob(['compressed engine asset']).stream()
    const stream = source.pipeThrough(new CompressionStream('gzip')).pipeThrough(new DecompressionStream('gzip'))
    checks.compression = await new Response(stream).text() === 'compressed engine asset'
    const module = await WebAssembly.compileStreaming(fetch('/work.wasm'))
    const memory = new WebAssembly.Memory({ initial: 1, maximum: 1, shared: true })
    const run = () => new Promise((resolve, reject) => {
      const worker = new Worker('/worker.js', { type: 'module' })
      workers.push(worker)
      worker.onmessage = ({ data }) => resolve(data)
      worker.onerror = e => reject(Error(e.message || 'Worker failed to load'))
      const canvas = new OffscreenCanvas(8, 8)
      worker.postMessage({ module, memory, canvas }, [canvas])
    })
    const runs = await Promise.all([run(), run()])
    const sum = n => (n * (n + 1) / 2) | 0
    checks.moduleWorkers = runs.every(run => run.isolated)
    checks.simd = runs.every(run => run.results.length === 5 && run.results.every(n => n === sum(iterations)))
    checks.wasmThreads = Atomics.load(new Int32Array(memory.buffer), 0) === ((2 * (sum(100000) + 5 * sum(iterations))) | 0)
    const ctx = document.createElement('canvas').getContext('2d', { willReadFrequently: true })
    checks.offscreen = runs.every(({ bitmap }) => {
      ctx.clearRect(0, 0, 8, 8)
      ctx.drawImage(bitmap, 0, 0)
      bitmap.close()
      return ctx.getImageData(3, 3, 1, 1).data.join() === '23,103,220,255'
    })
    metrics.iterations = iterations
    metrics.workerMedianMs = runs.map(run => run.trials.toSorted((a, b) => a - b)[2])
  } catch (e) {
    errors.push(String(e))
  } finally {
    workers.forEach(worker => worker.terminate())
  }
  const failed = Object.keys(checks).filter(name => !checks[name])
  if (errors.length) failed.push('engine')
  window.engineResult = { checks, metrics, errors, failed }
  document.querySelector('pre').textContent = JSON.stringify(window.engineResult, null, 2)
}

function createServer(graphics) {
  const main = 'await (' + testEngine.toString() + ')()' + (graphics ? `
    while (document.hidden) await new Promise(resolve => document.addEventListener('visibilitychange', resolve, { once: true }))
    const report = document.querySelector('pre')
    report.hidden = true
    window.graphicsResult = await (${graphics.toString()})()
    report.textContent += '\\n' + JSON.stringify(window.graphicsResult, null, 2)
    report.hidden = false
    document.title = 'Bench complete'
  ` : '')
  return require('node:http').createServer((request, response) => {
    response.setHeader('Cross-Origin-Opener-Policy', 'same-origin')
    response.setHeader('Cross-Origin-Embedder-Policy', 'require-corp')
    response.setHeader('Content-Security-Policy', "default-src 'self'; script-src 'self' 'wasm-unsafe-eval'")
    const serve = (type, body) => response.writeHead(200, { 'Content-Type': type }).end(body)
    switch (request.url) {
      case '/': return serve('text/html', '<!doctype html><title>Engine checks</title><pre>Testing...</pre><script type="module" src="/main.js"></script>')
      case '/main.js': return serve('text/javascript', main)
      case '/params.js': return serve('text/javascript', 'export const iterations = 10000000')
      case '/worker.js': return serve('text/javascript', workerSource)
      case '/work.wasm': return serve('application/wasm', wasm)
      default: return response.writeHead(404).end()
    }
  })
}

module.exports = async req => {
  const { app, webContents } = req('electron')
  if (app.isPackaged || !app.commandLine.hasSwitch('user-data-dir') || !process.env.OA_TEST_WINDOW) throw Error('Requires an isolated development instance')
  const shell = webContents.getAllWebContents().find(w => w.getURL().includes('view=shell'))
  const invoke = (...args) => shell.executeJavaScript('window.openarc.invoke(...' + JSON.stringify(args) + ')')
  if (Object.keys((await invoke('state.get')).tabs).length) throw Error('Start with a fresh blank window')
  const server = createServer()
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  try {
    const url = 'http://127.0.0.1:' + server.address().port + '/'
    const tabId = await invoke('tab.new', { url })
    const page = webContents.fromId((await invoke('state.get')).tabs[tabId].webContentsId)
    for (let step = 0; step < 150; step++) {
      await new Promise(resolve => setTimeout(resolve, 80))
      if (page.getURL() !== url || page.isLoadingMainFrame()) continue
      const result = await page.executeJavaScript('window.engineResult')
      if (result) return result
    }
    throw Error('Engine checks timed out')
  } finally {
    server.close()
  }
}

module.exports.createServer = createServer

if (require.main === module) {
  const server = createServer(require('./graphics.cjs').exercise)
  server.listen(0, '127.0.0.1', () => console.log('http://127.0.0.1:' + server.address().port + '/'))
}
