// Find on an isolated loopback page. No system keyboard, clipboard or permission changes.
module.exports = async (req, dir) => {
  const { app, BaseWindow, webContents } = req('electron')
  if (app.isPackaged || !app.commandLine.hasSwitch('user-data-dir') || !process.env.OA_TEST_WINDOW) throw Error('Requires an isolated development instance')
  const wait = ms => new Promise(resolve => setTimeout(resolve, ms))
  const until = async (fn, label) => {
    for (let i = 0; i < 100; i++) {
      const value = await fn()
      if (value) return value
      await wait(50)
    }
    throw Error('Timed out waiting for ' + label)
  }
  const contents = () => webContents.getAllWebContents()
  const ui = (name, win) => contents().find(w => {
    const params = URL.parse(w.getURL())?.searchParams
    return params?.get('view') === name && (!win || params.get('windowId') === String(win.id))
  })
  const view = (win, wc) => win.contentView.children.find(v => v.webContents === wc && v.getVisible())
  const main = BaseWindow.getAllWindows().find(w => view(w, ui('shell')))
  const act = (win, ...args) => ui('shell', win).executeJavaScript('window.openarc.invoke(...' + JSON.stringify(args) + ')')
  const initial = await act(main, 'state.get')
  if (Object.keys(initial.windows).length !== 1 || Object.keys(initial.tabs).length) throw Error('Requires an empty window and profile')
  const checks = {}
  const samples = {}
  const server = req('node:http').createServer((request, response) => {
    response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
    response.end('<!doctype html><title>Find ' + request.url + '</title><button style="position:absolute;top:25px;right:55px">rose</button><span>rose</span><p>indigo indigo indigo</p><p>藍色 藍色</p>')
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const base = 'http://127.0.0.1:' + server.address().port
  const page = async (win, path) => {
    const wc = await until(() => contents().find(w => w.getURL() === base + path && view(win, w)), path)
    await until(() => wc.executeJavaScript('document.readyState === "complete"'), 'load ' + path)
    return wc
  }
  const open = async (win = main) => {
    await act(win, 'command.run', { id: 'find.open' })
    const hud = await until(() => contents().find(w => URL.parse(w.getURL())?.searchParams.get('hud') === 'find' && view(win, w)), 'visible Find')
    await until(() => hud.executeJavaScript('document.activeElement?.tagName === "INPUT"'), 'Find focus')
    return hud
  }
  const escape = wc => {
    for (const type of ['keyDown', 'keyUp']) wc.sendInputEvent({ type, keyCode: 'Escape' })
  }
  const count = hud => hud.executeJavaScript('document.body.innerText.trim()')
  const matches = (hud, value) => until(async () => (await count(hud)) === value, 'match ' + value)
  const query = (hud, text) => hud.executeJavaScript('document.querySelector("input").select()').then(() => hud.insertText(text))
  const composingKey = (hud, key) => hud.executeJavaScript(`document.activeElement.dispatchEvent(new KeyboardEvent("keydown", {key: ${JSON.stringify(key)}, isComposing: true, bubbles: true}))`)
  let hud
  let incognito
  try {
    await act(main, 'settings.update', { searchSuggestions: false, developerModeOnLocalhost: false })
    const id = await act(main, 'tab.new', { url: base + '/main' })
    const page1 = await page(main, '/main')
    hud = await open()
    hud.debugger.attach('1.3')
    await query(hud, 'indigo')
    await matches(hud, '1/3')
    await open()
    checks.refocusSelects = await hud.executeJavaScript('document.activeElement.selectionStart === 0 && document.activeElement.selectionEnd === 6')
    await composingKey(hud, 'Enter')
    await wait(200)
    checks.imeEnter = await count(hud) === '1/3'
    await composingKey(hud, 'Escape')
    await wait(200)
    checks.imeEscape = !!view(main, hud)
    await open()
    const original = page1.findInPage
    const calls = []
    try {
      page1.findInPage = function (...args) {
        calls.push(args[0])
        return original.apply(this, args)
      }
      await hud.debugger.sendCommand('Input.imeSetComposition', { text: '藍', selectionStart: 1, selectionEnd: 1 })
      await wait(150)
      checks.noPreedit = !calls.length
      await hud.debugger.sendCommand('Input.insertText', { text: '藍色' })
      await matches(hud, '1/2')
      checks.singleCommit = calls.length === 1 && calls[0] === '藍色'
    } finally {
      page1.findInPage = original
    }
    const position = () => view(main, hud).getBounds()
    const normal = position()
    await query(hud, 'rose')
    await matches(hud, '1/2')
    const match = await page1.executeJavaScript('document.querySelector("button").getBoundingClientRect().toJSON()')
    const pane = view(main, page1).getBounds()
    const first = position()
    samples.match = { normal, first, pane, match }
    checks.matchExposed = first.x + first.width <= pane.x + match.x || first.y >= pane.y + match.bottom
    await act(main, 'command.run', { id: 'find.next' })
    await matches(hud, '2/2')
    checks.advanced = await count(hud) === '2/2'
    await query(hud, 'indigo')
    await matches(hud, '1/3')
    checks.clearPosition = position().x === normal.x && position().y === normal.y
    await page1.executeJavaScript('history.pushState(null, "", "#marker")')
    await wait(190)
    checks.hashPreserved = !!view(main, hud) && await count(hud) === '1/3'
    escape(page1)
    await wait(260)
    checks.escapeInPage = !view(main, hud)
    checks.escapeSelectsMatch = await page1.executeJavaScript('String(getSelection()).toLowerCase() === "indigo"')
    await act(main, 'command.run', { id: 'find.next' })
    await wait(150)
    checks.closedStaysClosed = !view(main, hud)
    await open()
    checks.newSearchEmpty = await hud.executeJavaScript('document.activeElement.value === ""')
    await act(main, 'command.run', { id: 'tab.new' })
    await wait(380)
    checks.pickerFocus = !!view(main, ui('overlay', main)) && !view(main, hud)
    await act(main, 'overlay.close')
    await wait(300)
    await open()
    await act(main, 'overlay.open', { kind: 'permission', permission: { requestId: 'find-test', origin: base, permission: 'camera' } })
    await wait(300)
    checks.permissionWins = !view(main, hud)
    await act(main, 'command.run', { id: 'find.open' })
    await wait(180)
    checks.permissionBlocksFind = !!view(main, ui('overlay', main)) && !view(main, hud)
    await act(main, 'find.stop')
    await act(main, 'overlay.close')
    await wait(260)
    await act(main, 'peek.open', { url: base + '/peek' })
    const peek = await page(main, '/peek')
    await open()
    await query(hud, 'rose')
    await matches(hud, '1/2')
    escape(peek)
    await wait(500)
    checks.peekEsc = !view(main, hud) && !!view(main, peek)
    if (view(main, peek)) escape(peek)
    await until(() => peek.isDestroyed(), 'Peek closed by second Escape')
    await open()
    await query(hud, 'indigo')
    await matches(hud, '1/3')
    await act(main, 'command.run', { id: 'window.incognito' })
    incognito = await until(() => BaseWindow.getAllWindows().find(w => w !== main && ui('shell', w) && w.isVisible()), 'private window')
    await until(() => ui('overlay', incognito), 'private window picker')
    await act(incognito, 'overlay.close')
    await act(incognito, 'tab.new', { url: base + '/private' })
    await page(incognito, '/private')
    const privateHud = await open(incognito)
    checks.privateEmpty = await privateHud.executeJavaScript('!document.querySelector("input").value')
    await query(privateHud, 'rose')
    await matches(privateHud, '1/2')
    checks.privateAndRegular = privateHud !== hud && await count(hud) === '1/3' && !!view(main, hud)
    await act(incognito, 'find.stop')
    checks.privateOnlyClosed = !view(incognito, privateHud) && !!view(main, hud)
    incognito.close()
    await until(() => incognito.isDestroyed(), 'private window closed')
    await page1.loadURL(base + '/changed')
    checks.navigation = !view(main, hud)
    const other = await act(main, 'tab.new', { url: base + '/right', background: true })
    await act(main, 'split.add', { tabId: id, withTabId: other, direction: 'row' })
    const right = await page(main, '/right')
    await act(main, 'tab.focusPane', { tabId: other })
    await open()
    await query(hud, 'indigo')
    await matches(hud, '1/3')
    main.setSize(...main.getMinimumSize())
    await act(main, 'settings.update', { sidebarWidth: 420 })
    await until(() => view(main, right)?.getBounds().width < 130, 'narrow pane')
    await until(() => hud.executeJavaScript('innerWidth === ' + position().width), 'HUD width')
    await wait(300)
    samples.compact = await hud.executeJavaScript(`(() => {
      const input = document.querySelector('input')
      const close = document.querySelector('button[aria-label="Close find"]')
      const r = close.getBoundingClientRect()
      return { field: input.offsetWidth, width: innerWidth, close: r.right, hit: close.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2)) }
    })()`)
    checks.compact = samples.compact.field > 0 && samples.compact.close <= samples.compact.width && samples.compact.hit
    if (dir) req('node:fs').writeFileSync(dir + '/narrow.png', await require('./capture-view.cjs')(hud))
    await act(main, 'tab.focusPane', { tabId: id })
    await wait(250)
    checks.splitFocus = !view(main, hud)
    await act(main, 'settings.update', { sidebarPosition: 'right' })
    const paneBounds = () => [view(main, page1).getBounds(), view(main, right).getBounds()]
    const positions = await until(async () => {
      const dom = await ui('shell', main).executeJavaScript(`[...document.querySelectorAll('[data-slot]')].map(el => el.getBoundingClientRect().x)`)
      return dom.length === 2 && dom.every(x => x < main.getContentSize()[0] - 420) && dom
    }, 'right sidebar layout')
    await wait(270)
    samples.opposite = paneBounds()
    checks.nativePanesMoved = positions.every((x, i) => Math.abs(samples.opposite[i].x - x) <= 1)
    await open()
    await query(hud, '藍色')
    await matches(hud, '1/2')
    const rect = position()
    samples.rightHUD = rect
    const opposite = samples.opposite.reduce((a, b) => a.x > b.x ? a : b)
    checks.rightSidebar = rect.x >= 0 && rect.x + rect.width <= opposite.x + opposite.width && await hud.executeJavaScript('document.querySelector("input").offsetWidth > 0')
    return { checks, samples, failed: Object.keys(checks).filter(key => !checks[key]) }
  } finally {
    if (hud && !hud.isDestroyed() && hud.debugger.isAttached()) hud.debugger.detach()
    if (incognito && !incognito.isDestroyed()) incognito.close()
    server.close()
  }
}
