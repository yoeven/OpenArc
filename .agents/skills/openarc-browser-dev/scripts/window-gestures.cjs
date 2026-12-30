// Trusted wheel inputs on loopback content, including non-focused split panes, popovers and other windows.
module.exports = async (req, dir) => {
  const { app, BaseWindow, webContents } = req('electron')
  if (app.isPackaged || !app.commandLine.hasSwitch('user-data-dir') || !process.env.OA_TEST_WINDOW) throw Error('Requires an isolated development instance')
  const wait = ms => new Promise(resolve => setTimeout(resolve, ms))
  const until = async (predicate, label) => {
    for (let i = 0; i < 100; i++) {
      const result = await predicate()
      if (result) return result
      await wait(60)
    }
    throw Error('Timed out waiting for ' + label)
  }
  const ui = (kind, id) => webContents.getAllWebContents().find(wc => {
    const params = URL.parse(wc.getURL())?.searchParams
    return params?.get('view') === kind && (!id || params.get('windowId') === String(id))
  })
  const view = (win, wc) => win.contentView.children.find(v => v.webContents === wc && v.getVisible() && v.getBounds().x >= 0)
  const invoke = (wc, ...args) => wc.executeJavaScript('window.openarc.invoke(...' + JSON.stringify(args) + ')')
  const shell = ui('shell')
  const main = BaseWindow.getAllWindows().find(w => view(w, shell))
  const act = (...args) => invoke(shell, ...args)
  const state = () => act('state.get')
  const initial = await state()
  if (!main || Object.keys(initial.windows).length !== 1 || Object.keys(initial.tabs).length) throw Error('Requires an empty window and profile')
  const overlay = await until(() => ui('overlay', main.id), 'main overlay')
  const server = req('node:http').createServer((request, response) => {
    response.writeHead(200, { 'Content-Type': 'text/html' })
    response.end(`<!doctype html><title>Matrix ${request.url}</title><script>
      window.ticks = 0
      addEventListener('wheel', e => { if (e.isTrusted) window.ticks++ }, { passive: true })
    </script><p>${request.url}</p>`)
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const base = 'http://127.0.0.1:' + server.address().port
  const checks = {}
  const children = []
  const attached = []
  const attach = async wc => {
    wc.setBackgroundThrottling(false)
    if (!wc.debugger.isAttached()) {
      wc.debugger.attach('1.3')
      attached.push(wc)
    }
    return require('./capture-view.cjs')(wc)
  }
  const mouse = (wc, payload) => wc.debugger.sendCommand('Input.dispatchMouseEvent', payload)
  const wheel = async (wc, deltaX, x = 80, y = 90) => {
    await mouse(wc, { type: 'mouseMoved', x, y })
    await mouse(wc, { type: 'mouseWheel', x, y, deltaX, deltaY: 0 })
    await wait(550)
  }
  const open = async (action, kind) => {
    const before = new Set(BaseWindow.getAllWindows())
    await action()
    const win = await until(() => BaseWindow.getAllWindows().find(w => !before.has(w) && w.isVisible() && ui(kind, w.id)), kind)
    children.push(win)
    return win
  }
  const prepare = async (win, path) => {
    const url = base + '/' + path
    const page = await until(() => webContents.getAllWebContents().find(wc => wc.getURL() === url && view(win, wc)), path)
    await until(() => page.executeJavaScript('document.readyState === "complete" && document.visibilityState === "visible"'), path + ' visibility')
    const frame = await attach(page)
    if (dir && path === 'peek') req('node:fs').writeFileSync(dir + '/peek.png', frame)
    await page.executeJavaScript("history.pushState(null, '', '#second')", true)
    await until(() => page.navigationHistory.canGoBack(), path + ' back entry')
    return { page, path, url }
  }
  const exercise = async ({ page, path, url }) => {
    await wheel(page, -340)
    checks[path + 'Back'] = page.getURL() === url && page.navigationHistory.canGoForward()
    await wheel(page, 340)
    checks[path + 'Forward'] = page.getURL() === url + '#second' && await page.executeJavaScript('window.ticks >= 2')
  }
  // Exercise the macOS three-finger event handler separately from Chromium's wheel stream.
  const swipe = async (win, direction) => {
    win.emit('swipe', {}, direction)
    await wait(250)
  }
  const threeFinger = async (win, { page, path, url }) => {
    await swipe(win, 'right')
    checks[path + 'ThreeBack'] = page.getURL() === url && page.navigationHistory.canGoForward()
    await swipe(win, 'left')
    checks[path + 'ThreeForward'] = page.getURL() === url + '#second'
  }
  try {
    await act('settings.update', { searchSuggestions: false })
    const leftId = await act('tab.new', { url: base + '/left' })
    const rightId = await act('tab.new', { url: base + '/right', background: true })
    await act('split.add', { tabId: leftId, withTabId: rightId })
    const left = await prepare(main, 'left')
    const right = await prepare(main, 'right')
    await exercise(left)
    checks.rightStill = right.page.getURL() === right.url + '#second' && await right.page.executeJavaScript('window.ticks === 0')
    await exercise(right)
    checks.leftStill = left.page.getURL() === left.url + '#second' && !!view(main, left.page)
    await act('tab.focusPane', { tabId: rightId })
    await threeFinger(main, right)
    await act('overlay.open', { kind: 'deviceChooser', tabId: rightId, chooser: { requestId: 'gesture-usb', origin: base, kind: 'usb', devices: [] } })
    await until(() => view(main, overlay), 'chooser shown')
    await swipe(main, 'right')
    checks.modalBlocksSwipe = !!view(main, overlay) && [left, right].every(t => t.page.getURL() === t.url + '#second')
    await act('overlay.close')
    await until(() => !view(main, overlay), 'chooser dismissed')
    await act('peek.open', { url: base + '/peek' })
    const peek = await prepare(main, 'peek')
    await exercise(peek)
    await threeFinger(main, peek)
    checks.peekIndependent = !!(await state()).windows[main.id].peekTabId && [left, right].every(t => t.page.getURL() === t.url + '#second')
    await act('overlay.close')
    await until(() => peek.page.isDestroyed() && !view(main, overlay), 'Peek dismissed')
    checks.splitRestored = !!view(main, left.page) && !!view(main, right.page)

    const little = await open(() => act('app.openLittleArc', { url: base + '/little' }), 'little')
    const mini = await prepare(little, 'little')
    await exercise(mini)
    await threeFinger(little, mini)
    const inc = await open(() => act('command.run', { id: 'window.incognito' }), 'shell')
    const priv = ui('shell', inc.id)
    const privateBar = await until(() => ui('overlay', inc.id), 'private overlay')
    await until(() => privateBar.executeJavaScript('document.activeElement?.tagName === "INPUT"'), 'private picker')
    await attach(privateBar)
    await wheel(privateBar, -80, 40, 220)
    checks.privateSidebar = !!view(inc, privateBar) && await privateBar.executeJavaScript('document.activeElement?.tagName === "INPUT"') &&
      await priv.executeJavaScript('!document.querySelector(\'[aria-label="Close Library"]\')')
    await invoke(priv, 'overlay.close')
    await until(() => !view(inc, privateBar), 'private picker dismissed')
    await invoke(priv, 'tab.new', { url: base + '/private' })
    const privatePage = await prepare(inc, 'private')
    await exercise(privatePage)
    await threeFinger(inc, privatePage)
    // Model a hidden native view during layout. A gesture must not navigate it.
    const hidden = view(inc, privatePage.page)
    try {
      hidden.setVisible(false)
      await swipe(inc, 'right')
      checks.threeHidden = !hidden.getVisible() && privatePage.page.getURL() === privatePage.url + '#second'
    } finally {
      hidden.setVisible(true)
    }
    checks.windows = !!view(little, mini.page) && mini.page.getURL() === mini.url + '#second' && [left, right].every(t => !!view(main, t.page) && t.page.getURL() === t.url + '#second')
    checks.noPrivateRows = !Object.values((await state()).tabs).some(t => t.url.startsWith(privatePage.url))

    const recent = await act('tab.new', { url: base + '/recent' })
    await until(async () => (await state()).tabs[recent]?.title === 'Matrix /recent', 'recent row')
    const current = await act('tab.new', { url: base + '/current' })
    const switcher = async () => {
      await act('command.run', { id: 'tab.switcher' })
      await until(() => view(main, overlay) && overlay.executeJavaScript('document.body.innerText.includes("Matrix /recent")'), 'switcher')
      await wait(300)
      await attach(overlay)
    }
    await switcher()
    // Release Control immediately after Escape while the switcher can still be exiting.
    await overlay.executeJavaScript(`window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }))`)
    await wait(45)
    if (view(main, overlay)) await overlay.executeJavaScript(`window.dispatchEvent(new KeyboardEvent('keyup', { key: 'Control' }))`)
    await wait(350)
    checks.switcherCancel = (await state()).windows[main.id].focusedTabId === current && !view(main, overlay)
    if (!checks.switcherCancel) await act('tab.activate', { tabId: current })
    await switcher()
    const point = await overlay.executeJavaScript(`(() => {
      const r = [...document.querySelectorAll('button')].find(b => b.innerText.includes('Matrix /recent')).getBoundingClientRect()
      return { x: r.x + r.width / 2, y: r.y + r.height / 2 }
    })()`)
    await mouse(overlay, { type: 'mouseMoved', ...point })
    await mouse(overlay, { type: 'mousePressed', ...point, button: 'left', clickCount: 1 })
    await wait(250)
    checks.switcherHeld = !!view(main, overlay)
    if (checks.switcherHeld) await mouse(overlay, { type: 'mouseReleased', ...point, button: 'left', clickCount: 1 })
    await wait(400)
    checks.switcherClick = (await state()).windows[main.id].focusedTabId === recent && !view(main, overlay)
    return { checks, failed: Object.keys(checks).filter(key => !checks[key]) }
  } finally {
    for (const wc of attached) if (!wc.isDestroyed() && wc.debugger.isAttached()) wc.debugger.detach()
    for (const w of children) if (!w.isDestroyed()) w.close()
    server.close()
  }
}
