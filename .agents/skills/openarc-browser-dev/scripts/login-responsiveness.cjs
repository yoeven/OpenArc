// Local verification step, with a deliberately stalled page and delayed layout messages.
const waitForStartup = require('./wait-for-startup.cjs')

module.exports = async (req, dir) => {
  const { app, BaseWindow, webContents, screen } = req('electron')
  if (app.isPackaged || !['user-data-dir', 'oa-isolated-test', 'use-mock-keychain'].every(flag => app.commandLine.hasSwitch(flag)) || !process.env.OA_TEST_WINDOW) throw Error('Requires an isolated development instance')
  const cycles = Number(process.env.OA_LOGIN_CYCLES ?? 0)
  if (!Number.isInteger(cycles) || cycles < 0 || cycles > 100) throw Error('Expected 0 to 100 profile round trips')
  const ui = name => webContents.getAllWebContents().find(wc => wc.getURL().includes('view=' + name))
  const shell = ui('shell')
  const bar = ui('overlay')
  const win = BaseWindow.getAllWindows().find(w => w.contentView.children.some(v => v.webContents === shell))
  const act = (...args) => shell.executeJavaScript('window.openarc.invoke(...' + JSON.stringify(args) + ')')
  const state = async () => (await act('state.get')).windows[win.id]
  const start = await act('state.get')
  if (!win || Object.keys(start.windows).length !== 1 || Object.keys(start.tabs).length || start.spaces.length !== 1) throw Error('Start with one blank main window')
  const wait = ms => new Promise(resolve => setTimeout(resolve, ms))
  const until = async (read, ms = 1500) => {
    const end = Date.now() + ms
    do {
      if (await read()) return true
      await wait(25)
    } while (Date.now() < end)
    return false
  }
  let holdFrame = false
  const pendingFrames = []
  const pendingImages = []
  const server = req('node:http').createServer((request, response) => {
    if (request.url === '/start') return response.writeHead(302, { Location: '/verify' }).end()
    if (request.url === '/delayed-image') {
      response.writeHead(200, { 'Content-Type': 'image/svg+xml', 'Cache-Control': 'no-store' })
      pendingImages.push(response)
      return
    }
    response.writeHead(200, { 'Content-Type': 'text/html', 'Cache-Control': 'no-store' })
    if (request.url === '/delayed-frame') {
      pendingFrames.push(response)
      return
    }
    response.write('<!doctype html><title>Local test page</title><h1>Check your details</h1><input id="draft"><button onclick="this.textContent=\'Ready\'">Continue</button><form><input autocomplete="name" id="contact"><input autocomplete="address-level2"></form>')
    if (holdFrame && request.url === '/verify') response.write('<iframe src="/delayed-frame"></iframe><img src="/delayed-image" alt="">')
    response.end()
  })
  await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve))
  const origin = 'http://127.0.0.1:' + server.address().port
  const attached = wc => win.contentView.children.find(v => v.webContents === wc && v.getVisible())
  const checks = {}
  const samples = {}
  const stub = () => {}
  const display = screen.on('display-added', stub)
  display.off('display-added', stub)
  const cursor = display.getCursorScreenPoint
  const addPage = async path => {
    const tabId = await act('tab.new', { url: origin + path })
    const wc = await waitForStartup('local navigation', async () => {
      const tab = (await act('state.get')).tabs[tabId]
      const target = tab.webContentsId && webContents.fromId(tab.webContentsId)
      return target && attached(target) && !target.isLoadingMainFrame() && target.getURL() === origin + (path === '/start' ? '/verify' : path) && target
    })
    return { wc, tabId }
  }
  const activate = async spaceId => {
    await act('space.activate', { spaceId })
    await wait(340)
  }
  const show = async () => {
    await act('layout.edgeHover')
    if (!await until(() => attached(bar) && bar.executeJavaScript("!!document.elementFromPoint(80, 180)?.closest('[data-sidebar]')"))) throw Error('Hover sidebar missing')
    await wait(220)
  }
  // CDP can deliver input directly to a covered renderer. Check native view order first.
  const topmost = (wc, point) => {
    const rect = attached(wc)?.getBounds()
    if (!rect) return false
    const x = rect.x + point.x
    const y = rect.y + point.y
    const top = win.contentView.children.findLast(view => {
      const b = view.getBounds()
      return view.getVisible() && x >= b.x && x < b.x + b.width && y >= b.y && y < b.y + b.height
    })
    return top?.webContents === wc
  }
  const click = async (wc, id) => {
    const point = await wc.executeJavaScript(`(() => {
      const r = document.querySelector('[data-space-dot="${id}"]').getBoundingClientRect()
      return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) }
    })()`)
    if (!topmost(wc, point)) throw Error('A native view covers the Space button')
    for (const type of ['mouseMoved', 'mousePressed', 'mouseReleased']) await wc.debugger.sendCommand('Input.dispatchMouseEvent', {
      type, ...point, button: type === 'mouseMoved' ? 'none' : 'left', buttons: type === 'mousePressed' ? 1 : 0, clickCount: type === 'mouseMoved' ? 0 : 1
    })
  }
  const swipe = async (wc, deltaX) => {
    if (!topmost(wc, { x: 80, y: 180 })) throw Error('A native view covers the sidebar list')
    for (const target of [shell, bar]) target.send('sidebarPhase', 'begin')
    await wc.debugger.sendCommand('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 80, y: 180 })
    await wc.debugger.sendCommand('Input.dispatchMouseEvent', { type: 'mouseWheel', x: 80, y: 180, deltaX, deltaY: 0 })
    await wait(65)
    for (const target of [shell, bar]) target.send('sidebarPhase', 'end')
  }
  let pausedPage
  try {
    win.setSize(1160, 740)
    const b = win.getContentBounds()
    display.getCursorScreenPoint = () => ({ x: b.x + 80, y: b.y + 180 })
    for (const wc of [shell, bar]) {
      wc.setBackgroundThrottling(false)
      wc.debugger.attach('1.3')
    }
    await act('settings.update', { sidebarPosition: 'left', searchSuggestions: false, developerModeOnLocalhost: false })
    const first = start.spaces[0].id
    const settingsId = await act('tab.new', { url: 'openarc://browser-settings/autofill' })
    const settings = await waitForStartup('isolated settings', async () => {
      const wc = webContents.fromId((await act('state.get')).tabs[settingsId]?.webContentsId ?? -1)
      return wc && wc.getURL() === 'openarc://browser-settings/autofill' && !wc.isLoadingMainFrame() && wc
    })
    await settings.executeJavaScript('window.openarc.invoke("autofill.saveAddress", { name: "Avery Example", city: "Example City" })')
    await act('tab.close', { tabId: settingsId })
    const login = await addPage('/start')
    await login.wc.executeJavaScript('draft.value = "unsent draft"')
    const profileId = await act('profile.new', { name: 'Work' })
    const second = await act('space.new', { name: 'Work', icon: '★', profileId })
    const other = await addPage('/work')
    const blank = await act('space.new', { name: 'Blank', icon: '☆' })
    await activate(first)
    if (!(await state()).sidebarCollapsed) await act('sidebar.toggle')
    await wait(320)
    const suggestions = () => win.contentView.children.some(v => v.getVisible() && v.webContents?.getURL().includes('hud=autofill'))
    const field = async () => {
      const point = await login.wc.executeJavaScript('(() => { const r = contact.getBoundingClientRect(); return { x: Math.round(r.x + 8), y: Math.round(r.y + 8) } })()')
      for (const type of ['mouseDown', 'mouseUp']) login.wc.sendInputEvent({ type, ...point, button: 'left', clickCount: 1 })
    }
    await field()
    checks.hasSuggestions = await until(suggestions)
    const hoverLink = () => login.wc.emit('update-target-url', {}, origin + '/long-link-to-check-the-space-buttons')
    const statusVisible = () => win.contentView.children.some(v => v.getVisible() && v.webContents?.getURL().includes('hud=status'))
    hoverLink()
    checks.linkPreview = await until(statusVisible)
    await show()
    checks.sidebarOverLink = !statusVisible()
    checks.sidebarOverSuggestions = !suggestions()
    hoverLink()
    await field()
    await wait(90)
    checks.lateLink = !statusVisible()
    checks.lateSuggestions = !suggestions()
    const old = [{ tabId: login.tabId, rect: attached(login.wc).getBounds(), radius: 10 }]
    const current = async (space, page, hidden) => {
      const w = await state()
      return w.activeSpaceId === space && w.focusedTabId === (page?.tabId ?? null) && (!page || !!attached(page.wc)) && !attached(hidden.wc)
    }

    // Pause only this loopback page. Keep checking native attachment, not just the selected dot.
    pausedPage = login.wc
    const cdp = pausedPage.debugger
    cdp.attach('1.3')
    await cdp.sendCommand('Debugger.enable')
    let paused = false
    cdp.on('message', (_event, method) => {
      if (method === 'Debugger.paused') paused = true
      if (method === 'Debugger.resumed') paused = false
    })
    const suspended = login.wc.executeJavaScript('debugger\ntrue')
    if (!await until(() => paused)) throw Error('Fixture page did not pause')
    const startClick = Date.now()
    await click(bar, second)
    checks.clickWhilePaused = await until(() => current(second, other, login)) && paused
    samples.clickMs = Date.now() - startClick
    await wait(400)
    await swipe(bar, -48)
    checks.returnWhilePaused = await until(() => current(first, login, other)) && paused
    await wait(400)
    const startSwipe = Date.now()
    await swipe(bar, 48)
    checks.swipeWhilePaused = await until(() => current(second, other, login)) && paused
    samples.swipeMs = Date.now() - startSwipe
    if (cycles) {
      const elapsed = []
      for (let i = 0; i < cycles; i++) {
        for (const returning of [true, false]) {
          await wait(25 + (i % 5) * 20)
          const start = performance.now()
          const target = returning ? first : second
          if ((i % 2 === 0) === returning) await click(bar, target)
          else await swipe(bar, returning ? -48 : 48)
          const active = () => returning ? current(first, login, other) : current(second, other, login)
          if (!await until(active)) throw Error('Profile switch failed at round trip ' + (i + 1))
          await act('layout.slots', { slots: returning ? [] : old })
          if (!paused || !await active()) throw Error('Late measurement replaced a page during repeated switches')
          elapsed.push(performance.now() - start)
        }
      }
      samples.switches = elapsed.length
      samples.longestSwitchMs = Math.round(Math.max(...elapsed))
      checks.repeatedSwitches = elapsed.length === cycles * 2
    }
    await cdp.sendCommand('Debugger.resume')
    await suspended
    cdp.detach()
    pausedPage = null
    await wait(400)
    if (dir) req('node:fs').writeFileSync(dir + '/switched.png', await require('./capture-view.cjs')(bar))
    checks.otherPageUsable = await other.wc.executeJavaScript('document.querySelector("button").click(), document.querySelector("button").textContent === "Ready"')

    // Late shell reports must never cover the current Space with the previous profile.
    await act('layout.slots', { slots: old })
    await wait(180)
    checks.latePrevious = await current(second, other, login)
    await act('layout.slots', { slots: [] })
    checks.lateEmpty = await current(second, other, login)
    await activate(first)
    checks.draft = await login.wc.executeJavaScript('draft.value === "unsent draft"')
    await show()
    const frames = await act('layout.freeze', { hold: true })
    await act('layout.hideViews')
    checks.inTransition = frames.length === 1 && !attached(login.wc)
    await click(bar, second)
    await wait(420)
    checks.clickDuringFreeze = await current(second, other, login)
    await act('layout.unfreeze', { slots: old })
    await wait(120)
    checks.lateRestore = await current(second, other, login)
    await activate(first)
    await act('layout.freeze', { hold: true })
    await act('layout.hideViews')
    await activate(blank)
    await act('layout.unfreeze', { slots: old })
    checks.blank = await current(blank, null, login) && !attached(other.wc)
    await click(shell, first)
    checks.blankReturn = await until(() => current(first, login, other))
    await wait(340)
    // A slow capture can complete after a new selection, even if the user never dragged.
    const capture = login.wc.capturePage
    const snapshot = await capture.call(login.wc)
    let release
    try {
      let attempts = 0
      login.wc.capturePage = () => {
        attempts++
        return new Promise(resolve => { release = () => resolve(snapshot) })
      }
      const freezing = act('layout.freeze', { hold: true })
      if (!await until(() => !!release, 300)) throw Error('The capture did not start')
      const redundant = await Promise.all(Array.from({ length: 5 }, () => act('layout.freeze', { hold: false })))
      checks.boundedCapture = attempts === 1 && redundant.every(value => value === null)
      await act('space.activate', { spaceId: second })
      release()
      await freezing
      await act('layout.hideViews')
      await wait(300)
      checks.captureAfterSwitch = await current(second, other, login)
    } finally {
      login.wc.capturePage = capture
      release?.()
      await act('layout.unfreeze', { slots: old })
    }
    await activate(first)
    const sibling = await act('tab.new', { url: origin + '/sibling', background: true })
    release = undefined
    try {
      login.wc.capturePage = () => new Promise(resolve => { release = () => resolve(snapshot) })
      const pending = act('layout.freeze', { hold: true })
      if (!await until(() => !!release, 300)) throw Error('Split capture did not start')
      await act('split.add', { tabId: login.tabId, withTabId: sibling, direction: 'row' })
      const peer = await waitForStartup('split sibling', async () => {
        const wc = webContents.fromId((await act('state.get')).tabs[sibling]?.webContentsId ?? -1)
        return wc && attached(wc) && wc
      })
      release()
      const frames = await pending
      await act('layout.hideViews')
      checks.captureAfterSplit = frames === null && !!attached(login.wc) && !!attached(peer)
    } finally {
      login.wc.capturePage = capture
      release?.()
      await act('layout.unfreeze', { slots: old })
      await act('tab.close', { tabId: sibling })
      await wait(420)
    }
    // A stalled image decoder must not stop the next sidebar command.
    await shell.executeJavaScript(`window.savedDecode = HTMLImageElement.prototype.decode
      HTMLImageElement.prototype.decode = function () {
        if (!this.src.startsWith('data:image/jpeg')) return window.savedDecode.call(this)
        window.attemptedDecode = true
        return new Promise(resolve => { window.finishDecode = resolve })
      }
      true`)
    try {
      await act('command.run', { id: 'sidebar.toggle' })
      checks.decodeStarted = await until(() => shell.executeJavaScript('!!window.attemptedDecode'))
      checks.stalledDecode = await until(async () => !(await state()).sidebarCollapsed && attached(login.wc), 2200)
    } finally {
      await shell.executeJavaScript('HTMLImageElement.prototype.decode = window.savedDecode, window.finishDecode?.()')
    }
    await wait(550)
    await activate(blank)
    checks.switchAfterDecode = await current(blank, null, login)
    await activate(first)
    // Simulate Electron's renderer-loss events. Only browser controls should be rebuilt.
    const lost = async (wc, ready, timeout = 3000) => {
      let loaded = false
      const didLoad = () => { loaded = true }
      wc.once('did-finish-load', didLoad)
      try {
        wc.emit('render-process-gone', {}, { reason: 'crashed', exitCode: 1 })
        return await until(() => loaded && wc.executeJavaScript(ready), timeout)
      } finally {
        wc.off('did-finish-load', didLoad)
      }
    }
    await act('layout.freeze', { hold: true })
    await act('layout.hideViews')
    shell.emit('unresponsive')
    checks.shellStall = !!attached(login.wc)
    shell.emit('responsive')
    await act('layout.unfreeze', { slots: old })
    checks.shellRecovery = await lost(shell, '!!document.querySelector("[data-sidebar]")') && await current(first, login, other)
    if (!(await state()).sidebarCollapsed) await act('sidebar.toggle')
    await show()
    await act('sidebar.resizing', { active: true })
    checks.expanded = attached(bar)?.getBounds().width === win.getContentBounds().width
    const load = bar.loadURL
    bar.loadURL = () => {
      bar.loadURL = load
      return Promise.reject(new Error('Transient control navigation failure'))
    }
    try {
      checks.overlayRecovery = await lost(bar, '!!document.querySelector("[data-sidebar]")')
    } finally {
      bar.loadURL = load
    }
    await wait(320)
    checks.noInputBlocker = !attached(bar) || attached(bar).getBounds().width < win.getContentBounds().width
    await show()
    await click(bar, second)
    checks.clickAfterRecovery = await until(() => current(second, other, login))
    await activate(first)
    await act('command.run', { id: 'tab.new' })
    if (!await until(() => bar.executeJavaScript('document.activeElement?.tagName === "INPUT"'))) throw Error('Missing picker')
    const recovering = lost(bar, '!!document.querySelector("[data-sidebar]")')
    checks.noCrashedPicker = !attached(bar)
    await act('command.run', { id: 'tab.new' })
    checks.repeatOverlay = await recovering
    if (checks.repeatOverlay && await until(() => attached(bar) && bar.executeJavaScript('document.activeElement?.tagName === "INPUT"'))) {
      await bar.debugger.sendCommand('Input.insertText', { text: 'sample.test' })
      checks.pickerUsable = await until(() => bar.executeJavaScript('document.activeElement?.value === "sample.test"'))
    } else checks.pickerUsable = false
    await act('overlay.close')
    checks.repeatShell = await lost(shell, '!!document.querySelector("[data-sidebar]")')
    checks.sameDocument = await login.wc.executeJavaScript('draft.value === "unsent draft"')
    // Throw inside a React layout effect. Chromium still considers this renderer healthy.
    const mounted = '!!document.querySelector("[data-sidebar]") && !!document.querySelector("[data-slot]")'
    await shell.executeJavaScript(`const bounds = Element.prototype.getBoundingClientRect
      Element.prototype.getBoundingClientRect = function () {
        if (this.dataset?.slot === "${other.tabId}") throw Error('Fixture layout failure')
        return bounds.call(this)
      }
      window.beforeFailure = true`)
    await bar.executeJavaScript(`window.openarc.invoke('space.activate', {spaceId: "${second}"})`)
    await wait(250)
    checks.renderRecovery = await until(() => shell.executeJavaScript('!window.beforeFailure && ' + mounted).catch(() => false), 3500)
    if (!checks.renderRecovery) return { checks, samples, failed: Object.keys(checks).filter(k => !checks[k]) }
    const blocked = lost(shell, mounted)
    await wait(170)
    win.emit('focus')
    checks.recoverOnFocus = await blocked
    await activate(first)
    checks.afterRenderFailure = await current(first, login, other) && await login.wc.executeJavaScript('draft.value === "unsent draft"')

    // A reload that never settles must not swallow all subsequent recovery signals.
    const navigate = shell.loadURL
    let lateFailure
    shell.loadURL = () => {
      shell.loadURL = navigate
      return new Promise((_, reject) => { lateFailure = reject })
    }
    try {
      checks.stalledRestart = await lost(shell, mounted, 9500) && !!lateFailure
    } finally {
      shell.loadURL = navigate
      lateFailure?.(new Error('Retired control navigation'))
    }
    if (!checks.stalledRestart) return { checks, samples, failed: Object.keys(checks).filter(k => !checks[k]) }
    await shell.executeJavaScript('window.recoveredControl = true')
    win.emit('focus')
    await wait(400)
    checks.retiredRestart = await shell.executeJavaScript('!!window.recoveredControl') && await current(first, login, other) && await login.wc.executeJavaScript('draft.value === "unsent draft"')

    // Closing and reopening a verification page must release any held snapshot and drop its late restore.
    await act('layout.freeze', { hold: true })
    await act('layout.hideViews')
    await act('tab.close', { tabId: login.tabId })
    checks.closeDuringFreeze = await until(() => login.wc.isDestroyed())
    holdFrame = true
    await act('command.run', { id: 'tab.reopenClosed' })
    const reopened = await waitForStartup('reopened document', async () => {
      const w = await state()
      const tab = (await act('state.get')).tabs[w.focusedTabId]
      const wc = tab?.webContentsId && webContents.fromId(tab.webContentsId)
      return wc && wc !== login.wc && attached(wc) && wc.getURL() === origin + '/verify' && pendingFrames.length && { wc, tabId: tab.id }
    })
    await act('layout.unfreeze', { slots: old })
    checks.returnedPage = await current(first, reopened, other)
    await show()
    await click(bar, second)
    checks.afterReopenClick = await until(() => current(second, other, reopened))
    await wait(400)
    await swipe(bar, -48)
    checks.afterReopenSwipe = await until(() => current(first, reopened, other))
    checks.pendingFrame = reopened.wc.isLoading() && pendingFrames.length === 1 && !pendingFrames[0].destroyed
    for (const frame of pendingFrames) frame.end('<!doctype html><title>Ready</title>')
    // A sign-in form can be interactive even while a single image holds the load event.
    const read = code => reopened.wc.mainFrame.executeJavaScript(code)
    const interactive = 'document.readyState === "interactive" && document.querySelector("iframe")?.contentDocument?.title === "Ready" && !!draft.offsetWidth && !document.images[0]?.complete'
    checks.imageOnly = await until(() => pendingImages.length === 1 && read(interactive), 2500)
    await read('draft.value = "local edit"')
    await wait(400)
    await show()
    await click(bar, second)
    checks.imageClick = await until(() => current(second, other, reopened))
    await wait(400)
    await swipe(bar, -48)
    checks.imageSwipe = await until(() => current(first, reopened, other))
    checks.imageStillPending = reopened.wc.isLoading() && pendingImages.length === 1 && !pendingImages[0].destroyed &&
      await read(interactive + ' && draft.value === "local edit"')
    for (const image of pendingImages) image.end('<svg xmlns="http://www.w3.org/2000/svg" width="12" height="10"/>')
    checks.loadedAfterSwitch = await until(() => !reopened.wc.isLoading(), 2500) && pendingFrames.length === 1 && pendingImages.length === 1 &&
      await read('document.readyState === "complete" && document.images[0]?.naturalWidth === 12 && document.querySelector("iframe")?.contentDocument?.title === "Ready" && draft.value === "local edit"')
    return { checks, samples, failed: Object.keys(checks).filter(k => !checks[k]) }
  } finally {
    display.getCursorScreenPoint = cursor
    for (const wc of [pausedPage, shell, bar]) if (wc && !wc.isDestroyed() && wc.debugger.isAttached()) wc.debugger.detach()
    server.close()
    server.closeAllConnections()
  }
}
