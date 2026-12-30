// Blink activation in both in-process and out-of-process frames, in an isolated loopback fixture.
module.exports = async req => {
  const { app, BaseWindow, BrowserWindow, dialog, screen, webContents } = req('electron')
  if (app.isPackaged || !app.commandLine.hasSwitch('user-data-dir') || !process.env.OA_TEST_WINDOW || !globalThis.__prompts) throw Error('Requires the patched isolated runner')
  const shell = webContents.getAllWebContents().find(wc => wc.getURL().includes('view=shell'))
  const invoke = (...args) => shell.executeJavaScript('window.openarc.invoke(...' + JSON.stringify(args) + ')')
  const state = () => invoke('state.get')
  const initial = await state()
  if (Object.keys(initial.windows).length !== 1 || Object.keys(initial.tabs).length) throw Error('Requires one empty window')
  const [win] = Object.keys(initial.windows)
  const wait = ms => new Promise(resolve => setTimeout(resolve, ms))
  const until = async (read, limit = 4000) => {
    const deadline = performance.now() + limit
    do {
      const result = await read(await state())
      if (result) return result
      await wait(40)
    } while (performance.now() < deadline)
    throw Error('Timed out ' + read)
  }
  let slowWidget = false
  const server = req('node:http').createServer(async (request, response) => {
    if (request.url === '/never') return
    if (slowWidget && request.url === '/widget') await wait(4500)
    response.writeHead(200, { 'Content-Type': 'text/html' })
    if (request.url === '/remote' || request.url === '/local') {
      const host = request.url === '/remote' ? 'localhost' : '127.0.0.1'
      return response.end('<title>Frames</title><iframe style="position:fixed;inset:0" src="http://' + host + ':' + server.address().port + '/widget"></iframe>')
    }
    response.end(`<!doctype html><title>Widget</title><button style="position:fixed;inset:0">Continue</button>
      <script>
        window.calls = []
        function attempt(reason) {
          const active = navigator.userActivation.isActive
          const opened = !!window.open('/first-' + reason)
          const duplicate = !!window.open('/second-' + reason)
          window.calls.push({reason, active, opened, duplicate})
        }
        onkeydown = e => { e.preventDefault(); if (e.key !== 'a') attempt(e.key) }
        onclick = () => attempt('click')
      </script>`)
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const base = 'http://127.0.0.1:' + server.address().port
  const checks = {}
  try {
    const tabId = await invoke('tab.new', { url: base + '/remote' })
    const page = await until(s => webContents.fromId(s.tabs[tabId]?.webContentsId ?? -1))
    const widget = () => until(() => !page.isLoading() && page.mainFrame.frames.find(frame => frame.url.endsWith('/widget')))
    const listeners = () => [page.ipc.listenerCount('openarc-frame-activation'), page.listenerCount('input-event'), page.listenerCount('did-navigate'), page.listenerCount('did-start-navigation')].join()
    const cdp = page.debugger
    cdp.attach('1.3')
    try {
      const key = async (key, code, windowsVirtualKeyCode) => {
        for (const type of ['keyDown', 'keyUp']) await cdp.sendCommand('Input.dispatchKeyEvent', { type, key, code, windowsVirtualKeyCode })
      }
      const click = async frame => until(async () => {
        if (await frame.executeJavaScript('calls.some(c => c.reason === "click")')) return true
        for (const type of ['mouseMoved', 'mousePressed', 'mouseReleased']) await cdp.sendCommand('Input.dispatchMouseEvent', { type, x: 32, y: 32, button: 'left', clickCount: 1 })
      })
      const check = async (frame, reason, expected) => {
        const call = await until(() => frame.executeJavaScript('calls.find(c => c.reason === ' + JSON.stringify(reason) + ')'))
        await wait(100)
        const children = Object.values((await state()).tabs).filter(t => t.id !== tabId)
        const ok = call.active === expected && call.opened === expected && !call.duplicate && children.length === Number(expected) &&
          children.every(t => t.url.endsWith('/first-' + reason))
        for (const tab of children) await invoke('tab.close', { tabId: tab.id })
        await until(s => s.windows[win].focusedTabId === tabId)
        return ok
      }
      // Only the first document can still be waiting on profile startup.
      await until(() => page.getURL() === base + '/remote', 8000)
      const remote = await widget()
      const before = listeners()
      checks.remoteFrame = remote.processId !== page.mainFrame.processId
      await remote.executeJavaScript(`
        document.querySelector('button').focus()
        window.dispatchEvent(new PointerEvent('pointerdown', {pointerType:'mouse'}))
        attempt('synthetic')
      `)
      checks.syntheticBlocked = await check(remote, 'synthetic', false)
      await key('Escape', 'Escape', 27)
      checks.escapeBlocked = await check(remote, 'Escape', false)
      await key('Enter', 'Enter', 13)
      checks.keyboard = await check(remote, 'Enter', true)
      await click(remote)
      checks.mouse = await check(remote, 'click', true)
      await remote.executeJavaScript("document.querySelector('button').focus()")
      await key('a', 'KeyA', 65)
      await until(() => remote.executeJavaScript('navigator.userActivation.isActive'))
      await remote.executeJavaScript('location.replace("/new-document")')
      const next = await until(() => !page.isLoading() && page.mainFrame.frames.find(frame => frame.url.endsWith('/new-document')))
      await next.executeJavaScript("attempt('stale')")
      checks.frameNavigation = await check(next, 'stale', false)
      await page.loadURL(base + '/local')
      const local = await widget()
      checks.sameProcess = local.processId === page.mainFrame.processId
      await click(local)
      checks.localMouse = await check(local, 'click', true)
      await page.loadURL(base + '/remote')
      await widget()
      checks.stableListeners = listeners() === before
      // A feature-bearing window.open uses a separate browser window with the prompt-only preload.
      slowWidget = process.env.OA_POPUP_STRESS === '1'
      await page.loadURL(base + '/launcher')
      await page.executeJavaScript(`void (onkeydown = e => {
        e.preventDefault()
        const active = navigator.userActivation.isActive
        const opened = !!window.open('/remote', '_blank', 'popup,innerWidth=460,innerHeight=420,left=-50000,top=50000,frame=no,movable=no,maxWidth=310')
        window.launch = { active, opened }
      })`)
      // After replacing the frame tree, wait for keyboard routing to return to the
      // launcher before sending exactly one Enter through Chromium.
      await until(async () => page.focusedFrame === page.mainFrame && await page.executeJavaScript('document.hasFocus() && document.readyState === "complete" && typeof onkeydown === "function"'))
      await key('Enter', 'Enter', 13)
      const launch = await until(() => page.executeJavaScript('window.launch'))
      if (!launch.active || !launch.opened) throw Error('Popup launcher received Enter but failed to open ' + JSON.stringify(launch))
      checks.popupLaunched = launch.active && launch.opened
    } finally {
      cdp.detach()
    }
    const popup = await until(() => webContents.getAllWebContents().find(w => w !== page && w.getURL() === base + '/remote' && BrowserWindow.fromWebContents(w)))
    const child = BrowserWindow.fromWebContents(popup)
    const area = screen.getDisplayMatching(BaseWindow.fromId(Number(win)).getBounds()).workArea
    const onScreen = () => {
      const rect = child.getBounds()
      return rect.x >= area.x && rect.y >= area.y && rect.x + rect.width <= area.x + area.width && rect.y + rect.height <= area.y + area.height
    }
    checks.popupTitle = child.getTitle() === '127.0.0.1 – Frames'
    checks.popupControls = child.isVisible() && child.isClosable() && child.isMovable() && child.isResizable() && child.isFocusable() && !child.isAlwaysOnTop() && child.getOpacity() === 1
    checks.popupViewport = child.getContentSize().join() === '460,420' && child.getBounds().height > 420
    checks.popupPlacement = onScreen()
    await popup.executeJavaScript(`document.title = 'Sign in – accounts.example'`)
    await wait(300)
    checks.popupTitleFirst = child.getTitle() === '127.0.0.1 – Sign in – accounts.example'
    // The native window can be open well before its cross-process child finishes loading.
    const nested = await until(() => !popup.isLoading() && popup.mainFrame.frames.find(frame => frame.url.endsWith('/widget')), 10000)
    popup.debugger.attach('1.3')
    try {
      await nested.executeJavaScript("document.querySelector('button').focus()")
      for (const type of ['keyDown', 'keyUp']) await popup.debugger.sendCommand('Input.dispatchKeyEvent', { type, key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 })
      const call = await until(() => nested.executeJavaScript('calls[0]'))
      checks.popupFrame = call.active && call.opened && !call.duplicate
      checks.popupIsolated = await nested.executeJavaScript('!window.require && !window.openarc')
      // Simulate a later native move request independently of Chromium's own clamping.
      let prevented = false
      popup.emit('content-bounds-updated', { preventDefault() { prevented = true } }, { x: area.x - 1000, y: area.y - 1000, width: 1, height: 1 })
      checks.popupMovePolicy = prevented && onScreen() && child.getBounds().width >= 100 && child.getBounds().height >= 100
    } finally {
      popup.debugger.detach()
    }
    const message = dialog.showMessageBox
    const focused = child.isFocused
    const sheets = []
    let foreground = false
    try {
      child.isFocused = () => foreground
      dialog.showMessageBox = (owner, options) => new Promise(resolve => sheets.push({ owner, options, resolve }))
      popup.emit('unresponsive')
      checks.backgroundDoesNotInterrupt = !sheets.length
      foreground = true
      child.emit('focus')
      popup.emit('unresponsive')
      const stalled = sheets.shift()
      checks.singleChildSheet = stalled?.owner === child && stalled.options.buttons.join() === 'Wait,Exit Page' && !sheets.length
      popup.emit('responsive')
      checks.sheetCancelled = stalled?.options.signal.aborted
      stalled?.resolve({ response: 1 })
      await wait(50)
      checks.lateExitIgnored = !child.isDestroyed() && !page.isDestroyed()
      popup.emit('unresponsive')
      sheets.shift()?.resolve({ response: 0 })
      await wait(50)
      popup.emit('responsive')
      checks.popupWait = !child.isDestroyed() && !sheets.length
      await popup.executeJavaScript('window.wasHere = true')
      popup.emit('render-process-gone', {}, { reason: 'crashed', exitCode: 1 })
      const lost = sheets.shift()
      checks.popupCrash = lost?.owner === child && lost.options.buttons[0] === 'Reload'
      lost?.resolve({ response: 0 })
      checks.popupReload = await until(() => !popup.isLoading() && popup.executeJavaScript('!window.wasHere').catch(() => false))
      popup.emit('unresponsive')
      sheets.shift()?.resolve({ response: 1 })
      checks.exitPopupOnly = await until(() => child.isDestroyed()) && !page.isDestroyed() && !shell.isDestroyed()
    } finally {
      dialog.showMessageBox = message
      if (!child.isDestroyed()) {
        child.isFocused = focused
        child.close()
      }
    }
    // The opener writes into a popup that never loads, then sends it to a site whose real domain is at the end of a long name.
    const trap = 'accounts.example.com.' + 'signin-'.repeat(7) + 'x.localhost'
    await page.executeJavaScript(`onclick = () => { window.trap = window.open('http://localhost:${server.address().port}/never', '', 'popup,width=460,height=420') }; 0`)
    const known = new Set(webContents.getAllWebContents())
    for (const type of ['mouseDown', 'mouseUp']) page.sendInputEvent({ type, x: 40, y: 40, button: 'left', clickCount: 1 })
    const fake = await until(() => webContents.getAllWebContents().find(w => !known.has(w) && BrowserWindow.fromWebContents(w)))
    const frame = BrowserWindow.fromWebContents(fake)
    const titled = (key, pattern) => until(() => pattern.test(frame.getTitle())).then(() => { checks[key] = true }, () => { checks[key] = false; console.log(key, frame.getTitle()) })
    try {
      await page.executeJavaScript(`trap.document.write('<title>Sign in – localhost</title><p>Written by the opener'); 0`)
      await titled('uncommittedTitle', /^about:blank – Sign in – localhost$/)
      await page.executeJavaScript(`trap.location = 'http://${trap}:${server.address().port}/remote'; 0`)
      await until(() => fake.getURL().includes(trap) && !fake.isLoading())
      await titled('longHostTitle', /^…[a-z.-]{20,}x\.localhost – Frames$/)
      frame.setContentSize(260, 420)
      await titled('narrowTitle', /^…[a-z-]{4,8}x\.localhost – Frames$/)
    } finally {
      frame.destroy()
    }
    return { checks, failed: Object.keys(checks).filter(key => !checks[key]) }
  } finally {
    server.close()
    server.closeAllConnections()
  }
}
