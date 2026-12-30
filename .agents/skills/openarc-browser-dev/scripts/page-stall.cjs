// One finite renderer stall, no debugger on that renderer and no synthetic hang events.
const waitForStartup = require('./wait-for-startup.cjs')

module.exports = async (req, dir) => {
  const { app, BaseWindow, webContents } = req('electron')
  if (app.isPackaged || !process.env.OA_TEST_WINDOW || !['oa-isolated-test', 'user-data-dir', 'use-mock-keychain'].every(flag => app.commandLine.hasSwitch(flag))) throw Error('Requires an isolated development instance')
  const shell = webContents.getAllWebContents().find(wc => wc.getURL().includes('view=shell'))
  const win = BaseWindow.getAllWindows().find(w => w.contentView.children.some(v => v.webContents === shell))
  const act = (...args) => shell.executeJavaScript('window.openarc.invoke(...' + JSON.stringify(args) + ')')
  const state = () => act('state.get')
  const initial = await state()
  if (!win || initial.windows[win.id]?.kind !== 'main' || Object.keys(initial.windows).length !== 1 || Object.keys(initial.tabs).length) throw Error('Expected one blank main window')

  const wait = ms => new Promise(resolve => setTimeout(resolve, ms))
  const until = async (label, read, timeout = 2500) => {
    const end = performance.now() + timeout
    do {
      const value = await read()
      if (value) return value
      await wait(25)
    } while (performance.now() < end)
    throw Error('Timed out waiting for ' + label)
  }
  const requests = new Map()
  const server = req('node:http').createServer((request, response) => {
    requests.set(request.url, (requests.get(request.url) ?? 0) + 1)
    if (request.url === '/started') return response.writeHead(204).end()
    response.writeHead(200, { 'Content-Type': 'text/html', 'Cache-Control': 'no-store' })
    response.end('<!doctype html><title>Local page</title><button style="width:150px;height:60px" onclick="this.textContent=\'Clicked\'">Continue</button><input id="draft" autocomplete="off">')
  })
  await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve))
  const attached = wc => win.contentView.children.find(v => v.webContents === wc && v.getVisible())
  const open = async (host, path) => {
    const url = 'http://' + host + ':' + server.address().port + path
    const id = await act('tab.new', { url })
    const wc = await waitForStartup('local page ' + path, async () => {
      const target = webContents.fromId((await state()).tabs[id]?.webContentsId ?? -1)
      return target && attached(target) && !target.isLoadingMainFrame() && target.getURL() === url && target
    })
    return { id, wc, pid: wc.getOSProcessId() }
  }
  const point = (wc, selector, timeout) => until('uncovered ' + selector, async () => {
    const bounds = attached(wc)?.getBounds()
    if (!bounds) return
    const p = await wc.executeJavaScript(`(() => {
      const el = document.querySelector(${JSON.stringify(selector)})
      if (!el) return
      const r = el.getBoundingClientRect()
      const x = Math.round(r.left + r.width / 2)
      const y = Math.round(r.top + r.height / 2)
      return el.contains(document.elementFromPoint(x, y)) && { x, y }
    })()`)
    if (!p) return
    // A direct CDP click could reach a page even behind a native sibling.
    const x = bounds.x + p.x
    const y = bounds.y + p.y
    const top = win.contentView.children.findLast(v => {
      const r = v.getBounds()
      return v.getVisible() && x >= r.x && x < r.x + r.width && y >= r.y && y < r.y + r.height
    })
    return top?.webContents === wc && p
  }, timeout)
  const click = async (wc, selector) => {
    const p = await point(wc, selector)
    for (const type of ['mousePressed', 'mouseReleased']) await wc.debugger.sendCommand('Input.dispatchMouseEvent', {
      type, ...p, button: 'left', clickCount: 1, buttons: type === 'mousePressed' ? 1 : 0
    })
  }
  const select = async ({ id, wc }) => {
    await click(shell, '[data-tab-row="' + id + '"]')
    await until('selected page', async () => attached(wc) && (await state()).windows[win.id].focusedTabId === id)
  }
  const checks = {}
  const gaps = []
  const timing = {}
  const events = []
  const debuggers = []
  const watch = wc => {
    wc.debugger.attach('1.3')
    debuggers.push(wc)
  }
  let blocked
  try {
    win.setSize(1160, 740)
    await act('settings.update', { developerModeOnLocalhost: false, searchSuggestions: false })
    if (initial.windows[win.id].sidebarCollapsed) await act('sidebar.toggle')
    const healthy = await open('localhost', '/healthy')
    const stalled = await open('127.0.0.1', '/stall')
    const wc = stalled.wc
    const pids = [shell.getOSProcessId(), healthy.pid, stalled.pid]
    if (pids.some(pid => pid <= 0 || pid === process.pid) || new Set(pids).size !== pids.length) throw Error('Expected independent live renderer processes')
    checks.independentRenderers = healthy.wc.session === wc.session && shell.session !== wc.session
    watch(shell)
    watch(healthy.wc)
    if (wc.debugger.isAttached() || wc.isDevToolsOpened()) throw Error('Stalled renderer must have no debugger')
    await wc.executeJavaScript('draft.value = "unsent draft"')
    const button = await point(wc, 'button')
    const start = performance.now()
    const elapsed = () => Math.round(performance.now() - start)
    for (const name of ['unresponsive', 'responsive', 'render-process-gone']) wc.on(name, () => events.push({ name, ms: elapsed() }))
    let finished = false
    blocked = wc.executeJavaScript(`(() => {
      navigator.sendBeacon('/started')
      const start = performance.now()
      while (performance.now() - start < 20000) {}
      return Math.round(performance.now() - start)
    })()`).finally(() => { finished = true })
    // Report a lost renderer from the awaited promise even if it exits before the switch.
    blocked.catch(() => {})
    await until('local stall to start', () => requests.has('/started'))
    // Chromium's hang monitor watches unacknowledged input. Debugging this page can suppress it.
    for (const type of ['mouseDown', 'mouseUp']) wc.sendInputEvent({ type, ...button, button: 'left', clickCount: 1 })
    // Desktop Chromium allows 15s for the input acknowledgement, then a further 1s for a ping.
    while (!events.length && !finished && elapsed() < 17500) await wait(25)
    if (events.some(e => e.name === 'unresponsive')) {
      checks.hangReported = await until('unresponsive tab state', async () => (await state()).tabs[stalled.id]?.failure?.kind === 'unresponsive', 1000).catch(() => false)
      if (checks.hangReported) {
        await point(shell, '[data-page-failure="unresponsive"] [data-recovery-action="wait"]', 1000)
        await point(shell, '[data-page-failure="unresponsive"] [data-recovery-action="exit"]', 1000)
        checks.recoveryReachable = !attached(wc)
        req('node:fs').writeFileSync(dir + '/stalled-card.png', (await shell.capturePage()).toPNG())
      }
    } else gaps.push('Chromium did not report an unresponsive page before switching')

    const switchStart = elapsed()
    await select(healthy)
    timing.switchMs = elapsed() - switchStart
    await click(healthy.wc, '#draft')
    await healthy.wc.debugger.sendCommand('Input.insertText', { text: 'healthy draft' })
    checks.typedDuringStall = await healthy.wc.executeJavaScript('document.activeElement === draft && draft.value === "healthy draft"') && !finished
    timing.typedAtMs = elapsed()
    timing.blockedMs = await blocked
    checks.realStall = timing.blockedMs >= 19999 && timing.typedAtMs < timing.blockedMs
    await until('responsive page state', async () => !(await state()).tabs[stalled.id]?.failure)
    const after = await state()
    checks.noFocusTheft = after.windows[win.id].focusedTabId === healthy.id && !!attached(healthy.wc) && !attached(wc) &&
      await healthy.wc.executeJavaScript('document.activeElement === draft && draft.value === "healthy draft"')
    await select(stalled)
    checks.draftPreserved = await wc.executeJavaScript('draft.value === "unsent draft"')
    checks.inputProcessed = await until('queued click', () => wc.executeJavaScript('document.querySelector("button").textContent === "Clicked"')).catch(() => false)
    checks.noReplacement = [healthy, stalled].every(t => !t.wc.isDestroyed() && after.tabs[t.id].webContentsId === t.wc.id && t.pid === t.wc.getOSProcessId()) &&
      requests.get('/healthy') === 1 && requests.get('/stall') === 1 && !events.some(e => e.name === 'render-process-gone')
    if (events.some(e => e.name === 'unresponsive')) checks.responsive = events.at(-1).name === 'responsive'
    return { checks, events, timing, gaps, failed: Object.keys(checks).filter(k => !checks[k]) }
  } finally {
    if (blocked) await blocked.catch(() => {})
    for (const wc of debuggers) if (!wc.isDestroyed() && wc.debugger.isAttached()) wc.debugger.detach()
    server.close()
    server.closeAllConnections()
  }
}
