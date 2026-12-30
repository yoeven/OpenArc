// Most cases simulate page events. The optional process-loss case requires a dedicated loopback renderer.
const waitForStartup = require('./wait-for-startup.cjs')

module.exports = async req => {
  const { app, BaseWindow, webContents } = req('electron')
  if (app.isPackaged || !['user-data-dir', 'oa-isolated-test', 'use-mock-keychain'].every(flag => app.commandLine.hasSwitch(flag)) || !process.env.OA_TEST_WINDOW) throw Error('Requires an isolated development instance')
  const shell = webContents.getAllWebContents().find(wc => wc.getURL().includes('view=shell'))
  const win = BaseWindow.getAllWindows().find(w => w.contentView.children.some(v => v.webContents === shell))
  const act = (...args) => shell.executeJavaScript('window.openarc.invoke(...' + JSON.stringify(args) + ')')
  const state = () => act('state.get')
  const start = await state()
  if (!win || Object.keys(start.windows).length !== 1 || Object.keys(start.tabs).length || start.windows[win.id]?.kind !== 'main') throw Error('Start with one blank main window')
  const wait = ms => new Promise(resolve => setTimeout(resolve, ms))
  const until = async (label, read) => {
    const end = Date.now() + 4000
    do {
      const value = await read()
      if (value) return value
      await wait(25)
    } while (Date.now() < end)
    throw Error('Timed out waiting for ' + label)
  }
  const checks = {}
  const requests = new Map()
  let heldPath
  const server = req('node:http').createServer((request, response) => {
    requests.set(request.url, (requests.get(request.url) ?? 0) + 1)
    if (request.url === heldPath) return
    response.writeHead(200, { 'Content-Type': 'text/html', 'Cache-Control': 'no-store' })
    response.end('<!doctype html><title>Local recovery fixture</title><input id="draft"><button onclick="this.textContent=\'Ready\'">Test</button>')
  })
  await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve))
  const origin = 'http://127.0.0.1:' + server.address().port
  const attached = wc => win.contentView.children.find(v => v.webContents === wc && v.getVisible())
  const tab = async id => (await state()).tabs[id]
  const ready = async (id, path) => {
    const t = await tab(id)
    const wc = webContents.fromId(t?.webContentsId ?? -1)
    return wc && !t.crashed && !t.failure && !wc.isDestroyed() && !wc.isLoadingMainFrame() && wc.getURL() === origin + path && attached(wc) && wc
  }
  const card = () => shell.executeJavaScript('!!document.querySelector("[data-page-failure]")')
  const failure = (id, kind) => until(kind + ' state', async () => {
    const t = await tab(id)
    return t?.failure?.kind === kind && Number.isInteger(t.failure.id) && t.crashed === (kind !== 'unresponsive') && t.failure
  })
  const cdp = shell.debugger
  // CDP can click through an attached native page. Check both the DOM and native stacking order.
  const click = async (action, wc = shell) => {
    const selector = wc === shell ? `[data-page-failure] [data-recovery-action="${action}"]` : 'button'
    const point = await until('reachable ' + action + ' button', async () => {
      const p = await wc.executeJavaScript(`(() => {
        const button = document.querySelector('${selector}')
        if (!button || button.disabled) return null
        const r = button.getBoundingClientRect()
        const x = Math.round(r.left + r.width / 2)
        const y = Math.round(r.top + r.height / 2)
        return button.contains(document.elementFromPoint(x, y)) && { x, y }
      })()`)
      const bounds = attached(wc)?.getBounds()
      if (!p || !bounds) return
      const x = bounds.x + p.x
      const y = bounds.y + p.y
      const front = win.contentView.children.findLast(view => {
        const b = view.getBounds()
        return view.getVisible() && x >= b.x && x < b.x + b.width && y >= b.y && y < b.y + b.height
      })
      return front?.webContents === wc && p
    })
    if (wc !== shell) wc.debugger.attach('1.3')
    try {
      for (const type of ['mouseMoved', 'mousePressed', 'mouseReleased']) await wc.debugger.sendCommand('Input.dispatchMouseEvent', {
        type, ...point, button: type === 'mouseMoved' ? 'none' : 'left', buttons: type === 'mousePressed' ? 1 : 0, clickCount: type === 'mouseMoved' ? 0 : 1
      })
    } finally {
      if (wc !== shell && !wc.isDestroyed() && wc.debugger.isAttached()) wc.debugger.detach()
    }
  }
  const throttled = shell.getBackgroundThrottling()
  try {
    win.setSize(1160, 740)
    shell.setBackgroundThrottling(false)
    cdp.attach('1.3')
    await act('settings.update', { developerModeOnLocalhost: false, searchSuggestions: false })
    const survivor = await act('tab.new', { url: origin + '/survivor' })
    const healthy = await waitForStartup('first recovery document', () => ready(survivor, '/survivor'))
    await healthy.executeJavaScript('draft.value = "untouched"')
    const intact = async () => !healthy.isDestroyed() && (await tab(survivor))?.webContentsId === healthy.id &&
      requests.get('/survivor') === 1 && healthy.executeJavaScript('draft.value === "untouched"')
    const tabId = await act('tab.new', { url: origin + '/first' })
    const original = await until('second document', () => ready(tabId, '/first'))
    await original.executeJavaScript('draft.value = "unfinished"')
    const preserved = async () => !original.isDestroyed() && (await tab(tabId))?.webContentsId === original.id &&
      requests.get('/first') === 1 && original.executeJavaScript('draft.value === "unfinished"')
    const staleExit = event => act('tab.recover', { tabId, failureId: event.id, action: 'exit' })
    const hang = async wc => {
      wc.emit('unresponsive')
      const event = await failure(tabId, 'unresponsive')
      await until('hang controls', card)
      return event
    }
    const loss = async (wc, reason) => {
      wc.emit('render-process-gone', {}, { reason, exitCode: 1 })
      await failure(tabId, reason)
      checks[reason] = true
    }
    const reload = async path => {
      const before = requests.get(path)
      await click('reload')
      return until('fresh document at ' + path, async () => requests.get(path) > before && !await card() && ready(tabId, path))
    }

    await hang(original)
    const memory = async () => (await act('browser.tabMemory')).tabs.find(t => t.tabId === tabId)
    checks.visibleRecovery = (await memory())?.visible === true
    await click('wait')
    await until('Wait to reveal the same page', async () => attached(original) && !await card())
    checks.waitKeepsDraft = await preserved()
    await act('tab.activate', { tabId: survivor })
    await until('healthy tab during Wait', () => attached(healthy) && !attached(original))
    checks.waitProtected = (await memory())?.sleepBlocker === 'page recovery'
    checks.waitSurvivesUnload = await act('browser.unloadTab', {}) === 0 && await preserved()
    if (!checks.waitSurvivesUnload) return { checks, failed: Object.keys(checks).filter(k => !checks[k]) }
    original.emit('responsive')
    await until('recovery protection released', async () => (await memory())?.sleepBlocker === null)
    await act('tab.activate', { tabId })
    await until('responsive state after Wait', () => ready(tabId, '/first'))

    const previous = await hang(original)
    original.emit('responsive')
    await until('automatic recovery', async () => !await card() && ready(tabId, '/first'))
    await staleExit(previous)
    checks.staleAfterRecovery = !!attached(original) && await preserved()
    const current = await hang(original)
    await staleExit(previous)
    checks.staleDuringNextHang = current.id !== previous.id && (await tab(tabId)).failure?.id === current.id && await preserved()
    await click('exit')
    await until('only the hung document to exit', async () => original.isDestroyed() && (await tab(tabId))?.crashed)
    checks.exitKeepsOtherPage = await intact()
    await act('tab.activate', { tabId: survivor })
    await until('healthy tab after Exit', async () => !await card() && attached(healthy))
    await act('tab.activate', { tabId })
    await until('failure after reselection', card)
    const exited = await tab(tabId)
    checks.noAutomaticReload = exited.crashed && !exited.webContentsId && requests.get('/first') === 1
    const restarted = await reload('/first')
    checks.explicitReload = restarted !== original && await intact()

    // Reload from the middle of a real navigation stack to exercise both history directions.
    await restarted.loadURL(origin + '/middle')
    await restarted.loadURL(origin + '/last')
    await act('tab.back', { tabId })
    await until('middle history entry', () => ready(tabId, '/middle'))
    // Exit Page retires the original WebContents. Back and Forward must still work
    // from the error screen without first reloading that document.
    let middle = restarted
    for (const [action, path, reverse] of [['back', '/first', 'forward'], ['forward', '/last', 'back']]) {
      const before = requests.get('/middle')
      await hang(middle)
      await click('exit')
      await until('exit from middle', async () => middle.isDestroyed() && (await tab(tabId))?.crashed)
      await act('tab.' + action, { tabId })
      const target = await until(action + ' from Exit Page', () => ready(tabId, path))
      checks[action + 'AfterExit'] = requests.get('/middle') === before && !await card() && await intact()
      await act('tab.' + reverse, { tabId })
      middle = await until(reverse + ' to middle', () => ready(tabId, '/middle'))
      checks[reverse + 'AfterReturn'] = middle === target && middle.navigationHistory.canGoBack() && middle.navigationHistory.canGoForward()
    }
    // A keyboard reload can reach a stalled renderer without ever committing a new document.
    const stalled = await hang(middle)
    const attempts = requests.get('/middle')
    heldPath = '/middle'
    try {
      await act('tab.reload', { tabId })
      await until('reload without a commit', () => requests.get('/middle') > attempts && middle.isLoadingMainFrame())
      checks.reloadKeepsHangControls = (await tab(tabId)).failure?.id === stalled.id && !attached(middle) && await card() && await intact()
      await act('tab.stop', { tabId })
      await until('stop before recovery', () => !middle.isLoadingMainFrame())
    } finally {
      heldPath = undefined
    }
    middle.emit('responsive')
    await until('recovered after interrupted reload', () => ready(tabId, '/middle'))

    // Process loss and WebContents destruction are separate events. The latter must not
    // dismiss the original incident, drop history, or silently request the failed URL.
    await loss(middle, 'crashed')
    const incident = (await tab(tabId)).failure
    const beforeClose = requests.get('/middle')
    middle.close()
    const retired = await until('destroyed failed contents', async () => {
      const current = await tab(tabId)
      return middle.isDestroyed() && current && !current.webContentsId && current
    })
    checks.teardownKeepsIncident = retired.failure?.id === incident.id && retired.failure?.kind === 'crashed' && retired.crashed &&
      requests.get('/middle') === beforeClose && await card() && await intact()
    middle = await reload('/middle')
    checks.teardownKeepsHistory = middle.navigationHistory.canGoBack() && middle.navigationHistory.canGoForward() && await intact()
    await loss(middle, 'oom')
    const restored = await reload('/middle')
    const nav = restored.navigationHistory
    checks.history = nav.canGoBack() && nav.canGoForward()
    if (checks.history) {
      for (const [action, path] of [['back', '/first'], ['forward', '/middle'], ['forward', '/last']]) {
        await act('tab.' + action, { tabId })
        await until('restored ' + action + ' to ' + path, () => ready(tabId, path))
      }
    }
    const path = checks.history ? '/last' : '/middle'
    await act('tab.activate', { tabId: survivor })
    await until('unaffected foreground tab', () => attached(healthy) && !attached(restored))
    await loss(restored, 'killed')
    const after = await state()
    checks.backgroundLoss = after.windows[win.id].focusedTabId === survivor && !!attached(healthy) && !await card() && await intact()
    await act('tab.activate', { tabId })
    const peer = await reload(path)

    await act('split.add', { tabId: survivor, withTabId: tabId, direction: 'row' })
    const panes = wc => attached(healthy) && attached(wc) && attached(healthy).getBounds().x + attached(healthy).getBounds().width <= attached(wc).getBounds().x
    await until('two native split panes', () => panes(peer))
    const width = attached(healthy).getBounds().width
    await loss(peer, 'crashed')
    await until('split recovery controls', card)
    await click('unaffected split pane', healthy)
    checks.otherPaneUsable = await intact() && await healthy.executeJavaScript('document.querySelector("button").textContent === "Ready"')
    const recovered = await reload(path)
    checks.splitRestored = await until('two restored panes', () => panes(recovered))
    await hang(recovered)
    checks.protectedSplit = await act('browser.unloadTab', { tabId }) === 0 && !recovered.isDestroyed() && await card()
    await act('tab.close', { tabId })
    await until('closing the hung split pane', async () => !(await tab(tabId)) && !await card() && attached(healthy)?.getBounds().width > width)
    checks.closeHung = recovered.isDestroyed() && !(await tab(survivor)).splitId && await intact()
    if (process.env.OA_PAGE_PROCESS_LOSS === '1') {
      const url = origin + '/isolated'
      const id = await act('tab.new', { url })
      const victim = await until('isolated document', () => ready(id, '/isolated'))
      await victim.loadURL(origin + '/isolated-next')
      const pid = victim.getOSProcessId()
      const owners = webContents.getAllWebContents().filter(wc =>
        wc.getOSProcessId() === pid || wc.mainFrame.framesInSubtree.some(frame => frame.osProcessId === pid))
      if (pid <= 0 || pid === process.pid || owners.length !== 1 || owners[0] !== victim ||
          victim.getURL() !== origin + '/isolated-next' || victim.mainFrame.frames.length || !attached(victim)) throw Error('Refusing to terminate a shared or unexpected renderer')
      victim.forcefullyCrashRenderer()
      await until('renderer exit', async () => victim.isCrashed() && (await tab(id)).crashed && await card())
      checks.actualLoss = !attached(victim) && await intact()
      await click('reload')
      const replacement = await until('replacement renderer', () => ready(id, '/isolated-next'))
      checks.actualReload = replacement.getOSProcessId() > 0 && replacement.getOSProcessId() !== pid && await intact()
      await act('tab.back', { tabId: id })
      checks.realHistory = !!await until('navigation history after renderer exit', () => ready(id, '/isolated'))
    }
    return { checks, failed: Object.keys(checks).filter(k => !checks[k]) }
  } finally {
    if (!shell.isDestroyed()) {
      if (cdp.isAttached()) cdp.detach()
      shell.setBackgroundThrottling(throttled)
    }
    server.close()
    server.closeAllConnections()
  }
}
