// Each URL gets a new process and an empty profile. Usage: node perf-site.mjs dev [--interact] <url>...
// This needs the main-process inspector. For a signed build use packaged-sites.mjs.
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const [, , target, ...urls] = process.argv
const active = urls[0] === '--interact'
if (active) urls.shift()
if (!urls.length || urls.some((url) => !/^https?:$/.test(new URL(url).protocol))) throw new Error('Pass a build and at least one HTTP(S) URL')
const scripts = dirname(fileURLToPath(import.meta.url))
const instance = join(scripts, 'bg-instance.mjs')
const port = async () => {
  const server = createServer()
  await new Promise((r, reject) => server.once('error', reject).listen(0, '127.0.0.1', r))
  const number = server.address().port
  await new Promise((r) => server.close(r))
  return String(number)
}

// Runs in the test instance's main process via main-eval.mjs.
async function measure(electron, url, journey, capture, settleSite) {
  const shell = electron.webContents.getAllWebContents().find((wc) => wc.getURL().includes('view=shell'))
  const invoke = (...args) => shell.executeJavaScript('window.openarc.invoke(...' + JSON.stringify(args) + ')')
  const ses = electron.session.fromPartition('persist:profile-default')
  const cacheBytes = await ses.getCacheSize()
  if (cacheBytes) throw new Error('New profile already has cached data')
  const start = performance.timeOrigin + performance.now()
  const id = await invoke('tab.new', { url })
  const tab = (await invoke('state.get')).tabs[id]
  const page = electron.webContents.fromId(tab.webContentsId)
  if (page.session !== ses) throw new Error('Unexpected tab session')
  const read = () => new Promise((resolve) => {
    const observer = new PerformanceObserver((list) => {
      const paint = list.getEntriesByName('first-contentful-paint')[0]
      if (!paint) return
      observer.disconnect()
      const nav = performance.getEntriesByType('navigation')[0]
      const blocking = performance.getEntriesByType('resource')
        .filter((resource) => resource.renderBlockingStatus === 'blocking' && resource.responseEnd <= paint.startTime)
        .reduce((last, resource) => Math.max(last, resource.responseEnd), 0)
      resolve({ origin: performance.timeOrigin, response: nav.responseStart, blocking, paint: paint.startTime, status: nav.responseStatus, protocol: location.protocol })
    })
    observer.observe({ type: 'paint', buffered: true })
  })
  let timer, failed, gone, result
  try {
    const failure = new Promise((_, reject) => {
      failed = (_event, code, reason, _url, main) => {
        if (main && code !== -3) reject(Error('Cold navigation failed: ' + reason + ' (' + code + ')'))
      }
      gone = (_event, details) => reject(Error('Renderer lost: ' + details.reason))
      page.on('did-fail-load', failed)
      page.on('render-process-gone', gone)
      timer = setTimeout(() => {
        const stage = page.isDestroyed() ? 'tab closed' : !page.getURL() ? 'before commit' : page.isLoadingMainFrame() ? 'main document loading' : 'waiting for paint'
        reject(Error('No first paint within 45 seconds (' + stage + ')'))
      }, 45000)
    })
    result = await Promise.race([page.executeJavaScript('(' + read.toString() + ')()'), failure])
  } finally {
    clearTimeout(timer)
    page.off('did-fail-load', failed)
    page.off('render-process-gone', gone)
  }
  if (!/^https?:$/.test(result.protocol) || !result.status) throw new Error('Navigation did not reach a site')
  const ms = (value) => Math.round(result.origin + value - start)
  return {
    url, cacheBytes, status: result.status,
    firstByteMs: ms(result.response),
    lastBlockingResourceMs: result.blocking ? ms(result.blocking) : null,
    firstContentfulPaintMs: ms(result.paint),
    beforePicker: journey ? await settleSite(url, result.origin, js => page.executeJavaScript(js)) : undefined,
    interaction: journey ? await journey(electron, id, capture) : undefined
  }
}

// Opt in only for public, non-sensitive pages. This opens and dismisses browser UI and sends one wheel, without activating site controls.
async function interact(electron, id, capture) {
  if (process.env.OA_TEST_WINDOW !== 'desktop' || !electron.app.commandLine.hasSwitch('user-data-dir')) throw Error('Requires a disposable test profile')
  const all = electron.webContents.getAllWebContents()
  const ui = name => all.find(w => w.getURL().startsWith('openarc://ui/?view=' + name))
  const shell = ui('shell')
  const bar = ui('overlay')
  const win = electron.BaseWindow.getAllWindows().find(w => w.contentView.children.some(v => v.webContents === shell))
  const invoke = (...args) => shell.executeJavaScript('window.openarc.invoke(...' + JSON.stringify(args) + ')')
  const tab = async () => (await invoke('state.get')).tabs[id]
  const page = electron.webContents.fromId((await tab()).webContentsId)
  const view = wc => win.contentView.children.find(v => v.webContents === wc && v.getVisible())
  const wait = ms => new Promise(resolve => setTimeout(resolve, ms))
  const until = async (read, label, timeout = 6000) => {
    const start = performance.now()
    while (performance.now() - start < timeout) {
      if (await read()) return
      await wait(80)
    }
    throw new Error('Timeout waiting for ' + label)
  }
  await until(() => view(page), 'attached website')
  await invoke('settings.update', { searchSuggestions: false })
  const url = page.getURL()
  const documentStart = await page.executeJavaScript('performance.timeOrigin')
  const pos = () => page.executeJavaScript('[scrollX,scrollY]')
  const demo = ['threejs.org', 'webglsamples.org', 'playground.babylonjs.com'].includes(new URL(url).hostname)
  if (demo) {
    await until(() => page.executeJavaScript('[...document.querySelectorAll("canvas")].some(c => c.offsetWidth >= 300 && c.offsetHeight >= 180)'), 'main demo canvas', 16000)
    await wait(2100)
  }
  const probe = await page.executeJavaScript(`(async () => {
    const times = []
    await Promise.race([
      new Promise(resolve => {
        const record = t => { times.push(t)
          if (times.length < 31) requestAnimationFrame(record)
          else resolve()
        }
        requestAnimationFrame(record)
      }),
      new Promise(resolve => setTimeout(resolve, 3500))
    ])
    const el = document.scrollingElement
    const canvas = [...document.querySelectorAll('canvas')].filter(c => c.offsetWidth > 10).sort((a, b) => b.offsetWidth * b.offsetHeight - a.offsetWidth * a.offsetHeight)[0]
    return {
      secure: isSecureContext,
      frameSample: times.length,
      intervalMs: times.length > 1 ? Math.round((times.at(-1) - times[0]) * 10 / (times.length - 1)) / 10 : null,
      body: !!document.body?.getBoundingClientRect().width,
      canvas: canvas && [canvas.width, canvas.height],
      scrollable: !!el && el.scrollHeight > innerHeight + 120 && getComputedStyle(el).overflowY !== 'hidden',
      moduleShape: { app: !!window.openarc, require: typeof window.require, node: typeof window.process?.versions?.node, electron: typeof window.process?.versions?.electron, resolve: typeof window.require?.resolve, main: !!window.require?.main, cache: !!window.require?.cache, amd: !!window.define?.amd },
      // Sites can install their own require(). Check for the Node loader and privileged bridges.
      exposed: !!(window.openarc || window.process?.versions?.electron || window.process?.versions?.node ||
        (window.require?.main && window.require?.cache && typeof window.require?.resolve === 'function'))
    }
  })()`)
  const shot = () => capture(page)
  const start = await shot()
  if (probe.canvas) {
    probe.changedFrames = false
    for (let i = 0; i < (demo ? 8 : 1) && !probe.changedFrames; i++) {
      await wait(500)
      probe.changedFrames = !start.equals(await shot())
    }
  }
  const before = await pos()
  const bounds = view(page).getBounds()
  bar.debugger.attach('1.3')
  const send = (type, options) => bar.debugger.sendCommand('Input.' + type, options)
  try {
    await invoke('command.run', { id: 'tab.new' })
    const focused = () => bar.executeJavaScript('document.activeElement?.tagName === "INPUT"')
    await until(async () => view(bar) && await focused(), 'Command Bar')
    await wait(280)
    const x = bounds.x + Math.floor(bounds.width / 2)
    const y = bounds.y + 39
    await send('dispatchMouseEvent', { type: 'mouseMoved', x, y })
    await send('dispatchMouseEvent', { type: 'mouseWheel', x, y, deltaX: 0, deltaY: 149 })
    await wait(480)
    const after = await pos()
    probe.wheel = after[1] - before[1]
    probe.keptFocus = !!view(bar) && await focused()
    await send('insertText', { text: 'localhost:12345/fixture' })
    await until(() => bar.executeJavaScript('document.activeElement?.value === "localhost:12345/fixture"'), 'stable input')
    await wait(280)
    probe.stable = await bar.executeJavaScript('document.activeElement?.value === "localhost:12345/fixture"')
    for (const type of ['rawKeyDown', 'keyUp']) await send('dispatchKeyEvent', { type, code: 'Escape', key: 'Escape', windowsVirtualKeyCode: 27 })
    await until(() => !view(bar), 'dismissal')
    // A same-URL reload loses the user's document too. Report each condition without logging redirect targets.
    const alive = !page.isDestroyed() && !page.isCrashed()
    const afterEscape = {
      alive,
      visible: alive && !!view(page),
      sameURL: alive && page.getURL() === url,
      sameTab: alive && (await tab())?.webContentsId === page.id,
      sameDocument: alive && (await page.executeJavaScript('performance.timeOrigin')) === documentStart
    }
    probe.resumed = Object.values(afterEscape).every(Boolean)
    if (!probe.resumed) probe.afterEscape = afterEscape
  } finally {
    if (bar.debugger.isAttached()) bar.debugger.detach()
  }
  const destination = new Map([
    ['https://developer.mozilla.org/en-US/docs/Web/API', 'https://developer.mozilla.org/en-US/docs/Web/API/Fetch_API'],
    ['https://www.iana.org/domains/reserved', 'https://www.iana.org/domains']
  ]).get(url)
  if (destination) {
    await invoke('tab.navigate', { tabId: id, input: destination })
    await until(() => page.getURL() !== url && !page.isLoadingMainFrame(), 'public child', 20000)
    const child = page.getURL()
    await invoke('tab.back', { tabId: id })
    await until(() => page.getURL() === url && !page.isLoadingMainFrame(), 'back to public parent', 20000)
    await invoke('tab.forward', { tabId: id })
    await until(() => page.getURL() === child && !page.isLoadingMainFrame(), 'forward to public child', 20000)
    probe.history = child.startsWith('https:') && !page.isCrashed()
  }
  return probe
}

for (const url of urls) {
  const [cdp, inspect] = await Promise.all([port(), port()])
  const root = mkdtempSync('/tmp/oa-cold-')
  const profile = join(root, 'profile')
  mkdirSync(profile)
  writeFileSync(join(profile, 'state.json'), JSON.stringify({ settings: { onboarded: true, autoPip: false, warnBeforeQuit: false } }))
  try {
    execFileSync(process.execPath, [instance, 'start', cdp, inspect, profile, ...(target === 'dev' ? [] : [resolve(target)])], { timeout: 30000 })
    const extra = active ? `, (${interact}), require(${JSON.stringify(join(scripts, 'capture-view.cjs'))}), require(${JSON.stringify(join(scripts, 'settle-site.cjs'))})` : ''
    const code = `return (${measure})(require('electron'), ${JSON.stringify(url)}${extra})`
    const result = execFileSync(process.execPath, [join(scripts, 'main-eval.mjs'), code], {
      env: { ...process.env, OA_INSPECT: inspect, OA_PROFILE: profile }, timeout: active ? 120000 : 30000, encoding: 'utf8'
    })
    if (result.startsWith('ERROR')) throw new Error(result)
    console.log(result.trim())
    if (active) {
      const { interaction: p, status } = JSON.parse(result)
      if (status < 200 || status >= 400 || !p?.body || !p.keptFocus || !p.stable || !p.resumed || p.exposed || p.history === false) process.exitCode = 1
    }
  } finally {
    execFileSync(process.execPath, [instance, 'stop', profile])
    rmSync(root, { recursive: true, force: true })
  }
}
