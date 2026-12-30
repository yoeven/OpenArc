// Run via main-eval.mjs in a fresh isolated instance.
module.exports = async (require, dir) => {
  const { app, webContents } = require('electron')
  if (!app.commandLine.hasSwitch('user-data-dir') || !process.env.OA_TEST_WINDOW) throw Error('must isolate')
  const shell = webContents.getAllWebContents().find((wc) => wc.getURL().includes('view=shell'))
  const invoke = (...args) => shell.executeJavaScript('window.openarc.invoke(...' + JSON.stringify(args) + ')')
  const state = () => invoke('state.get')
  const start = await state()
  if (Object.keys(start.tabs).length) throw Error('must start blank')
  const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
  const until = async (condition, attempts = 75) => {
    for (let i = 0; i < attempts; i++) {
      if (await condition()) return true
      await delay(40)
    }
    return false
  }
  const page = async (id) => webContents.fromId((await state()).tabs[id].webContentsId ?? -1)
  const checks = {}
  let noContentRequested = false
  let otherSubmitted = false
  let stalled = false
  let offline = true
  const server = require('node:http').createServer((req, res) => {
    if (req.url === '/retry' && offline) return req.socket.destroy()
    if (req.url === '/stall') {
      stalled = true
      return
    }
    if (req.url === '/other-submit' && req.method === 'POST') {
      otherSubmitted = true
      return res.writeHead(204).end()
    }
    if (req.url === '/no-content') {
      noContentRequested = true
      return res.writeHead(204).end()
    }
    const forms = '<form><textarea></textarea></form><form method="post" action="/other-submit"></form>'
    res.writeHead(200, { 'Content-Type': 'text/html' }).end('<title>Test ' + req.url + '</title><h1>' + req.url + '</h1>' + forms)
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const base = 'http://127.0.0.1:' + server.address().port
  const add = (path) => invoke('tab.new', { url: base + path })
  const loaded = async (id, path) => {
    const ready = await until(async () => {
      const wc = await page(id)
      return wc && !wc.isDestroyed() && !wc.isLoading() && wc.getURL() === base + path
    }, 180)
    if (!ready) throw Error('Timed out loading lifecycle fixture ' + path)
  }
  try {
    const first = await add('/first_one%20two')
    await loaded(first, '/first_one%20two')
    const second = await add('/second')
    const matches = await invoke('search.query', { text: '_one%20' })
    checks.openTab = matches.some((r) => r.kind === 'tab' && r.tabId === first)
    await loaded(second, '/second')
    checks.unloaded = await invoke('browser.unloadTab', { tabId: first }) === 1
    checks.alreadyAsleep = await invoke('browser.unloadTab', { tabId: first }) === 0
    await invoke('tab.navigate', { tabId: first, input: base + '/destination' })
    await loaded(first, '/destination')
    checks.destination = (await page(first)).getURL() === base + '/destination'
    checks.back = (await page(first)).navigationHistory.getEntryAtIndex(0)?.url === base + '/first_one%20two'
    const history = await invoke('search.query', { text: '_one%20' })
    checks.literalHistory = history.some((r) => r.kind === 'history' && r.url === base + '/first_one%20two')
    await invoke('tab.back', { tabId: first })
    await delay(400)
    checks.backNavigation = (await page(first)).getURL() === base + '/first_one%20two'
    await invoke('tab.forward', { tabId: first })
    await delay(400)
    checks.forwardNavigation = (await page(first)).getURL() === base + '/destination'
    const editor = await page(second)
    await editor.executeJavaScript('document.querySelector("textarea").focus()')
    await editor.insertText('draft')
    await delay(200)
    await invoke('tab.activate', { tabId: first })
    await delay(400)
    const blocker = async () => (await invoke('browser.tabMemory')).tabs.find((t) => t.tabId === second)?.sleepBlocker
    checks.dirty = await blocker() === 'unsaved form'
    const cancelled = await editor.executeJavaScript(`(() => {
      const form = document.forms[0]
      let prevented = false
      form.addEventListener('submit', (event) => {
        event.preventDefault()
        prevented = event.defaultPrevented
      }, { once: true })
      form.requestSubmit()
      return prevented
    })()`)
    await delay(100)
    checks.cancelledSubmit = cancelled && await blocker() === 'unsaved form'
    await editor.executeJavaScript('document.forms[1].requestSubmit()')
    for (let i = 0; i < 50 && !otherSubmitted; i++) await delay(40)
    checks.otherSubmit = otherSubmitted && await blocker() === 'unsaved form'
    await invoke('tab.navigate', { tabId: second, input: base + '/no-content' })
    checks.noContent = await until(() => noContentRequested && !editor.isLoading()) && editor.getURL() === base + '/second' && await blocker() === 'unsaved form'
    checks.noContentAddress = (await state()).tabs[second].url === base + '/second'
    await invoke('tab.navigate', { tabId: second, input: base + '/stall' })
    const pending = await until(() => stalled && editor.isLoading())
    await invoke('tab.stop', { tabId: second })
    checks.stopAddress = pending && await until(() => !editor.isLoading()) && editor.getURL() === base + '/second' && (await state()).tabs[second].url === editor.getURL()
    await invoke('browser.unloadTab', {})
    checks.draft = !editor.isDestroyed() && await editor.executeJavaScript('document.querySelector("textarea").value') === 'draft'
    await invoke('split.add', { tabId: first, withTabId: second })
    await delay(400)
    const other = await invoke('space.new', { name: 'Other' })
    const before = await state()
    await delay(100)
    await invoke('space.activate', { spaceId: start.spaces[0].id })
    await delay(500)
    const after = await state()
    checks.splitActivity = [first, second].every((id) => after.tabs[id].lastActiveAt > before.tabs[id].lastActiveAt)
    checks.session = after.lastSession.activeSpaceId !== other && [first, second].includes(after.lastSession.activeTabBySpace[start.spaces[0].id])
    require('node:fs').writeFileSync(dir + '/shell.png', (await shell.capturePage()).toPNG())
    const settings = await invoke('tab.new', { url: 'openarc://browser-settings/performance' })
    await delay(800)
    const settingsPage = await page(settings)
    await settingsPage.executeJavaScript('window.scrollTo(0, document.body.scrollHeight)')
    await delay(300)
    checks.memory = await settingsPage.executeJavaScript('document.body.innerText.includes("Kept active")')
    require('node:fs').writeFileSync(dir + '/memory.png', (await settingsPage.capturePage()).toPNG())
    if (!editor.isDestroyed()) await editor.loadURL(base + '/replacement')
    checks.replaced = !editor.isDestroyed() && await blocker() === null
    const retry = await add('/working')
    await until(() => page(retry))
    const wc = await page(retry)
    const at = (path) => !wc.isLoading() && wc.getURL() === base + path
    await until(() => at('/working'))
    await invoke('tab.navigate', { tabId: retry, input: base + '/retry' })
    checks.networkError = await until(() => at('/retry') && wc.mainFrame.executeJavaScript(`!!document.querySelector('[data-action="reload"]')`).catch(() => false))
    checks.failedAddress = (await state()).tabs[retry].url === base + '/retry'
    offline = false
    await invoke('tab.reload', { tabId: retry })
    checks.reloadRecovery = await until(() => at('/retry') && wc.getTitle() === 'Test /retry')
    await invoke('tab.back', { tabId: retry })
    checks.backAfterRetry = await until(() => at('/working')) && (await state()).tabs[retry].url === base + '/working'
    return { checks, failed: Object.keys(checks).filter((k) => !checks[k]) }
  } finally {
    server.close()
    server.closeAllConnections()
  }
}
