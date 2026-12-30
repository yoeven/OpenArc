// Run in a fresh bg-instance. Exercise the bundled Chromium frontend without using a real site or menu.
module.exports = async (req) => {
  const { app, BaseWindow, Menu, webContents } = req('electron')
  if (app.isPackaged || !app.commandLine.hasSwitch('user-data-dir') || !app.commandLine.hasSwitch('use-mock-keychain') || !app.commandLine.hasSwitch('oa-isolated-test') || !process.env.OA_TEST_WINDOW) throw Error('Requires an isolated development profile')
  const checks = {}
  const wait = ms => new Promise(resolve => setTimeout(resolve, ms))
  const until = async (read, label) => {
    for (let i = 0; i < 100; i++) {
      const value = await read()
      if (value) return value
      await wait(50)
    }
    throw Error('Timeout waiting for ' + label)
  }
  const ui = (kind, id) => webContents.getAllWebContents().find(wc => {
    const params = URL.parse(wc.getURL())?.searchParams
    return params?.get('view') === kind && (!id || params.get('windowId') === String(id))
  })
  const shell = ui('shell')
  const invoke = (wc, ...args) => wc.executeJavaScript('window.openarc.invoke(...' + JSON.stringify(args) + ')')
  const main = (...args) => invoke(shell, ...args)
  const command = (wc, id) => invoke(wc, 'command.run', { id })
  const initial = await main('state.get')
  if (Object.keys(initial.tabs).length) throw Error('Requires an empty profile')
  const server = req('node:http').createServer((_q, r) => r.writeHead(200, { 'Content-Type': 'text/html' }).end('<!doctype html><style>body{margin:0}main{width:300px;height:140px}</style><main id="target">Inspect</main>'))
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const base = 'http://127.0.0.1:' + server.address().port
  const page = async (owner, path, tabId) => {
    const url = base + path
    const id = tabId ?? await invoke(owner, 'tab.new', { url })
    const wc = await until(async () => webContents.fromId((await invoke(owner, 'state.get')).tabs[id]?.webContentsId ?? -1), 'page')
    await until(() => wc.getURL() === url && !wc.isLoadingMainFrame() && BaseWindow.getAllWindows().some(w => w.contentView.children.some(v => v.webContents === wc && v.getVisible())), path)
    return { id, wc }
  }
  const panel = wc => wc.devToolsWebContents?.executeJavaScript("import('./ui/legacy/legacy.js').then(ui=>ui.InspectorView.InspectorView.instance().tabbedPane.selectedTabId)").catch(() => null)
  const picker = wc => wc.devToolsWebContents?.executeJavaScript("import('./ui/legacy/legacy.js').then(ui=>ui.ActionRegistry.ActionRegistry.instance().getAction('elements.toggle-element-search').toggled())").catch(() => null)
  const selected = (wc, id) => until(async () => await panel(wc) === id, id)
  const close = async wc => {
    if (wc.isDevToolsOpened()) wc.closeDevTools()
    await until(() => !wc.isDevToolsOpened() && !wc.devToolsWebContents, 'DevTools close')
  }
  const menuInspect = wc => {
    const popup = Menu.prototype.popup
    let item
    try {
      Menu.prototype.popup = function () { item = this.items.find(entry => entry.label === 'Inspect') }
      wc.emit('context-menu', {}, { x: 90, y: 85, pageURL: wc.getURL(), linkURL: '', srcURL: '', mediaType: 'none', isEditable: false, selectionText: '', editFlags: {} })
    } finally {
      Menu.prototype.popup = popup
    }
    if (!item) throw Error('Missing Inspect')
    return () => item.click()
  }
  const newWindow = async (kind, run) => {
    const known = new Set(BaseWindow.getAllWindows())
    await run()
    const win = await until(() => BaseWindow.getAllWindows().find(w => !known.has(w) && ui(kind, w.id)), kind)
    const owner = ui(kind, win.id)
    await until(() => !owner.isLoadingMainFrame() && owner.executeJavaScript('!!window.openarc'), 'window bridge')
    return { owner, win }
  }
  try {
    const first = await page(shell, '/first')
    const { id, wc } = await page(shell, '/second')
    const tools = panel => main('site.devtools', { tabId: id, panel })
    const listenerCounts = () => ['devtools-opened', 'devtools-closed', 'destroyed'].map(name => wc.listenerCount(name)).join('/')
    await until(() => shell.executeJavaScript("document.querySelector('.oa-dev-address')?.innerText.endsWith('/second')"), 'developer toolbar')
    const before = listenerCounts()
    for (const [name, panels] of [['doubleConsole', ['console', 'console']], ['doubleToggle', [null, null]], ['toggleDuringOpen', ['network', null]]]) {
      let opened = false
      wc.once('devtools-opened', () => { opened = true })
      await Promise.all(panels.map(p => tools(p ?? undefined)))
      await until(() => opened, name)
      await wait(220)
      checks[name] = !wc.isDevToolsOpened()
      await close(wc)
    }
    checks.listenersReleased = listenerCounts() === before
    await Promise.all([tools('console'), tools('network')])
    checks.lastPanelWins = await selected(wc, 'network')
    await command(shell, 'devtools.inspect')
    await selected(wc, 'elements')
    checks.picker = await until(() => picker(wc), 'picker')
    await tools('network')
    await selected(wc, 'network')
    await wait(170)
    checks.releasePicker = await picker(wc) === false
    await wc.devToolsWebContents.executeJavaScript('DevToolsAPI.showPanel("console")')
    await selected(wc, 'console')
    await command(shell, 'devtools.console')
    await wait(300)
    checks.manualSelectionToggles = !wc.isDevToolsOpened()
    await close(wc)
    await main('site.devtools', { tabId: first.id, panel: 'console' })
    await tools('invalid')
    await wait(450)
    checks.backgroundIgnored = !first.wc.isDevToolsOpened()
    checks.invalidIgnored = !wc.isDevToolsOpened()
    await close(first.wc)
    await close(wc)
    await main('split.add', { tabId: first.id, withTabId: id, direction: 'row' })
    await main('tab.focusPane', { tabId: first.id })
    await until(() => shell.executeJavaScript("document.querySelector('.oa-dev-address')?.innerText.endsWith('/first')"), 'first pane')
    await tools('console')
    await shell.executeJavaScript('document.querySelector(\'button[title="Toggle Network Panel"]\').click()')
    await selected(first.wc, 'network')
    checks.stalePaneIgnored = !wc.isDevToolsOpened()
    await close(wc)
    await main('tab.focusPane', { tabId: id })
    await command(shell, 'devtools.console')
    checks.independentPanels = await selected(wc, 'console') && await panel(first.wc) === 'network'
    await close(first.wc)
    await close(wc)
    const inspect = menuInspect(wc)
    inspect()
    await selected(wc, 'elements')
    checks.contextTarget = await until(() => wc.devToolsWebContents.executeJavaScript("import('./panels/elements/elements.js').then(ui => ui.ElementsPanel.ElementsPanel.instance().selectedDOMNode()?.getAttribute('id') === 'target')"), 'element under pointer')
    await close(wc)
    await wc.loadURL(base + '/replacement')
    inspect()
    await wait(400)
    checks.navigatedMenu = !wc.isDevToolsOpened()
    await close(wc)
    const late = menuInspect(wc)
    await main('tab.close', { tabId: id })
    await until(() => wc.isDestroyed(), 'tab close')
    try {
      late()
      checks.removedMenu = true
    } catch {
      checks.removedMenu = false
    }
    const priv = await newWindow('shell', () => command(shell, 'window.incognito'))
    await invoke(priv.owner, 'overlay.close')
    const isolated = await page(priv.owner, '/private')
    await invoke(priv.owner, 'site.devtools', { tabId: first.id, panel: 'console' })
    await main('site.devtools', { tabId: isolated.id, panel: 'network' })
    await wait(450)
    checks.privateScope = !first.wc.isDevToolsOpened() && !isolated.wc.isDevToolsOpened()
    await close(first.wc)
    await close(isolated.wc)
    await command(priv.owner, 'devtools.network')
    checks.privatePanel = await selected(isolated.wc, 'network') && !isolated.wc.session.isPersistent()
    await command(priv.owner, 'site.devMode')
    await until(() => priv.owner.executeJavaScript("!document.querySelector('.oa-dev-toolbar')"), 'private toolbar disabled')
    checks.privateMode = await shell.executeJavaScript("!!document.querySelector('.oa-dev-toolbar')") && JSON.stringify((await main('state.get')).settings.localDevModeOverrides) === JSON.stringify(initial.settings.localDevModeOverrides)
    const privTools = isolated.wc.devToolsWebContents
    priv.win.close()
    checks.privateClose = await until(() => isolated.wc.isDestroyed() && privTools.isDestroyed(), 'private close')
    const little = await newWindow('little', () => main('app.openLittleArc', { url: base + '/little' }))
    const s = (await main('state.get')).windows[little.win.id]
    const child = await page(little.owner, '/little', s.activeTabBySpace[s.activeSpaceId])
    await command(little.owner, 'devtools.console')
    checks.littlePanel = await selected(child.wc, 'console') && !first.wc.isDevToolsOpened()
    const littleTools = child.wc.devToolsWebContents
    little.win.close()
    checks.littleClose = await until(() => child.wc.isDestroyed() && littleTools.isDestroyed(), 'Little OpenArc close')
    return { checks, failed: Object.keys(checks).filter(k => !checks[k]) }
  } finally {
    server.close()
  }
}
