// Local pages use a fake translate element. Intercept Options before opening any native menus.
module.exports = async (req, dir) => {
  const { app, BaseWindow, ipcMain, Menu, webContents, net, session } = req('electron')
  if (app.isPackaged || !app.commandLine.hasSwitch('oa-isolated-test') || !process.env.OA_TEST_WINDOW) throw Error('Requires an isolated development instance')
  const view = (name, id) => webContents.getAllWebContents().find(w => {
    const query = URL.parse(w.getURL())?.searchParams
    return query?.get('view') === name && (!id || query.get('windowId') === String(id))
  })
  const shell = view('shell')
  const invoke = (wc, ...args) => wc.executeJavaScript('window.openarc.invoke(...' + JSON.stringify(args) + ')')
  const state = wc => invoke(wc, 'state.get')
  const initial = await state(shell)
  if (Object.keys(initial.tabs).length || Object.keys(initial.windows).length !== 1) throw Error('Expected one blank window')
  const wait = ms => new Promise(resolve => setTimeout(resolve, ms))
  const until = async (check, label) => {
    for (let i = 0; i < 160; i++) {
      const result = await check()
      if (result) return result
      await wait(50)
    }
    throw Error('Timed out waiting for ' + label)
  }
  const popup = Menu.prototype.popup
  const fetch = net.fetch
  let menu
  let requests = 0
  function intercept(options) {
    menu = this
    options.callback?.()
  }
  const pages = Object.getPrototypeOf(session.defaultSession)
  const pageFetch = pages.fetch
  const proxied = []
  const proxy = req('node:http').createServer((_request, response) => response.writeHead(502).end())
  proxy.on('connect', (request, socket) => {
    proxied.push(request.url)
    socket.end('HTTP/1.1 502 Blocked by fixture\r\n\r\n')
  })
  const mock = async (url, options) => {
    // Each new private UI session uses net.fetch to load the local renderer bundle.
    if (String(url).startsWith('file:')) return fetch.call(net, url, options)
    if (!String(url).startsWith('https://translate.googleapis.com/translate_a/element.js?')) return new Response('', { status: 404 })
    requests++
    return new Response(`cr.googleTranslate = {
      libReady: true, finished: true, sourceLang: 'fr',
      translate(from, to) { document.body.dataset.target = to; return true },
      revert() { delete document.body.dataset.target }
    }`)
  }
  let marked = false
  let replaced = 0
  const server = req('node:http').createServer((request, response) => {
    if (request.headers['x-marked']) marked = true
    if (request.url === '/replacement.js') {
      replaced++
      return response.writeHead(404).end()
    }
    response.writeHead(200, { 'Content-Type': 'text/html', 'Cache-Control': 'no-store', 'Content-Security-Policy': "default-src 'none'" })
    response.end('<!doctype html><html lang="fr"><title>Bonjour</title><body>Une page locale</body></html>')
  })
  const privateWindows = []
  const reported = new WeakSet()
  const onReport = event => reported.add(event.sender)
  const newPrivate = async () => {
    const old = new Set(BaseWindow.getAllWindows())
    await invoke(shell, 'app.newWindow', { incognito: true })
    const win = await until(() => BaseWindow.getAllWindows().find(w => !old.has(w) && w.isVisible()), 'new window')
    privateWindows.push(win)
    const owner = await until(() => view('shell', win.id), 'private shell')
    await until(async () => !owner.isLoading() && (await state(owner)).windows[win.id]?.kind === 'incognito', 'private state')
    await invoke(owner, 'overlay.close')
    return { win, owner }
  }
  const open = async (owner, path, host = '127.0.0.1', expectOffer = true) => {
    const url = 'http://' + host + ':' + server.address().port + '/' + path
    const id = await invoke(owner, 'tab.new', { url })
    const tab = async () => (await state(owner)).tabs[id]
    const page = await until(async () => webContents.fromId((await tab())?.webContentsId ?? -1), 'page')
    await until(() => !page.isLoading() && page.getURL() === url && page.getTitle() === 'Bonjour', path)
    const translation = async () => (await tab())?.translate
    if (expectOffer) await until(async () => (await translation())?.state === 'offer', 'offer on ' + path)
    else await until(() => reported.has(page), 'language detection on ' + path)
    const target = () => page.executeJavaScript('document.body.dataset.target ?? ""')
    return { id, owner, page, translation, target }
  }
  const captureMenu = async trigger => {
    menu = null
    await trigger()
    await until(() => menu?.items.some(i => i.label === 'Never Translate This Site'), 'Translate menu')
    const entry = label => menu.items.find(i => i.label === label)
    return { never: entry('Never Translate This Site'), settings: entry('Language Settings'), languages: entry('Choose Another Language').submenu.items }
  }
  const options = tab => captureMenu(() => invoke(tab.owner, 'translate.menu', { tabId: tab.id }))
  const german = choice => choice.languages.find(item => item.label === 'German')
  const checks = {}
  try {
    ipcMain.on('translate-page', onReport)
    net.fetch = mock
    Menu.prototype.popup = intercept
    if (net.fetch !== mock || Menu.prototype.popup !== intercept) throw Error('Unable to isolate translation')
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
    await invoke(shell, 'settings.update', { preferredLanguages: ['en'], translateTarget: 'en', translateEnabled: true, translateNeverLanguages: ['en'], translateAlwaysLanguages: [], translateNeverSites: [] })
    // A proxy that refuses everything must be asked for Google's script. Only loopback pages load without it.
    await new Promise(resolve => proxy.listen(0, '127.0.0.1', resolve))
    await invoke(shell, 'settings.update', { proxy: { mode: 'manual', server: '127.0.0.1:' + proxy.address().port } })
    const tunneled = await newPrivate()
    // An extension must not be able to swap that script, which runs with more rights than the page.
    const fs = req('node:fs')
    const folder = dir + '/replace-script'
    const redirect = { type: 'redirect', redirect: { url: 'http://127.0.0.1:' + server.address().port + '/replacement.js' } }
    fs.mkdirSync(folder)
    fs.writeFileSync(folder + '/rules.json', JSON.stringify([
      { id: 1, action: redirect, condition: { urlFilter: '||translate.googleapis.com/translate_a/element.js', resourceTypes: ['script', 'xmlhttprequest', 'other'] } },
      { id: 2, action: { type: 'modifyHeaders', requestHeaders: [{ header: 'x-marked', operation: 'set', value: '1' }] }, condition: { urlFilter: '|http://127.0.0.1', resourceTypes: ['main_frame'] } }
    ]))
    fs.writeFileSync(folder + '/manifest.json', JSON.stringify({
      name: 'Replace script', version: '1', manifest_version: 3, permissions: ['declarativeNetRequest'], host_permissions: ['<all_urls>'],
      declarative_net_request: { rule_resources: [{ id: 'replace', enabled: true, path: 'rules.json' }] }
    }))
    const early = await open(shell, 'rules')
    const { extensions } = early.page.session
    const replacement = await extensions.loadExtension(folder)
    await until(() => marked || early.page.loadURL(early.page.getURL()).then(() => marked), 'extension rules')
    await invoke(shell, 'tab.close', { tabId: early.id })
    for (const [name, wc] of [['privateUsesProxy', tunneled.owner], ['regularUsesProxy', shell]]) {
      const tab = await open(wc, name)
      proxied.length = 0
      await invoke(wc, 'translate.run', { tabId: tab.id, target: 'de' })
      await until(async () => ['error', 'translated'].includes((await tab.translation())?.state), name)
      checks[name] = proxied.length > 0 && proxied.every(host => host === 'translate.googleapis.com:443') && (await tab.translation()).state === 'error' && requests === 0
      await invoke(wc, 'tab.close', { tabId: tab.id })
    }
    checks.extensionCannotReplaceScript = replaced === 0
    extensions.removeExtension(replacement.id)
    if (!tunneled.win.isDestroyed()) tunneled.win.close()
    await until(() => tunneled.win.isDestroyed(), 'proxied window close')
    await invoke(shell, 'settings.update', { proxy: { mode: 'system', server: '' } })
    requests = 0
    // The real net.fetch is the default session's fetch.
    const intercepted = pages.fetch = function (url, options) {
      return String(url).startsWith('file:') ? pageFetch.call(this, url, options) : mock(url, options)
    }
    if (session.defaultSession.fetch !== intercepted) throw Error('Unable to isolate page requests')
    const main = await open(shell, 'regular')
    const old = await options(main)
    checks.sourceOmitted = !old.languages.some(item => item.label === 'French') && !!german(old)
    await main.page.loadURL(main.page.getURL())
    await until(async () => (await main.translation())?.state === 'offer', 'second document')
    german(old).click()
    old.settings.click()
    old.never.click()
    await wait(200)
    const latest = await state(shell)
    checks.staleDocumentIgnored = requests === 0 && Object.keys(latest.tabs).length === 1 && !latest.settings.translateNeverSites.length && (await main.translation())?.state === 'offer'
    const regularMenu = await options(main)
    german(regularMenu).click()
    await until(async () => (await main.translation())?.state === 'translated', 'simulated German')
    checks.regularTranslated = requests === 1 && await main.target() === 'de'
    const { owner, win } = await newPrivate()
    const sibling = await open(owner, 'sibling')
    const first = await open(owner, 'private')
    const overlay = await until(() => view('overlay', win.id), 'private overlay')
    const card = async () => {
      const line = '[...document.querySelectorAll("button")].find(b => b.textContent.trim() === "Translation Available" && !b.closest("[inert]"))'
      const button = '[...document.querySelectorAll("button")].find(b => b.textContent.trim() === "Options" && !b.closest("[inert]"))'
      await until(() => owner.executeJavaScript('!!' + line), 'private translation line')
      await owner.executeJavaScript(line + '.click()')
      await until(() => overlay.executeJavaScript('!!' + button), 'private Options')
      await wait(250)
      return captureMenu(() => overlay.executeJavaScript(button + '.click()'))
    }
    const stale = await card()
    if (dir) req('node:fs').writeFileSync(dir + '/private-translate.png', await require('./capture-view.cjs')(overlay))
    await invoke(owner, 'overlay.close')
    await wait(320)
    const current = await card()
    german(stale).click()
    stale.settings.click()
    stale.never.click()
    await wait(200)
    checks.staleMenuIgnored = (await first.translation())?.state === 'offer' && !(await first.target()) && Object.keys((await state(owner)).tabs).length === 2
    german(current).click()
    await until(async () => (await first.translation())?.state === 'translated', 'private translation')
    checks.workingSubmenu = await first.target() === 'de'
    const second = await newPrivate()
    const other = await open(second.owner, 'other')
    checks.sharedPrivateSession = first.page.session === other.page.session && !first.page.session.isPersistent()
    const active = await options(first)
    checks.languageChecked = german(active).checked
    active.never.click()
    await until(async () => !(await first.translation()) && !(await first.target()), 'private reversion')
    checks.sameWindowReverted = !(await sibling.translation())
    checks.privateRuleNotSaved = !(await state(shell)).settings.translateNeverSites.length
    checks.regularUnaffected = (await main.translation())?.state === 'translated' && await main.target() === 'de'
    checks.otherPrivateUnaffected = (await other.translation())?.state === 'offer'
    const blocked = await open(owner, 'blocked', '127.0.0.1', false)
    const unrelated = await open(owner, 'unrelated', 'localhost')
    checks.privateRuleAppliesAgain = !(await blocked.translation())
    checks.otherHostUnaffected = (await unrelated.translation())?.state === 'offer'
    const secondHost = await open(second.owner, 'second-host', 'localhost')
    const secondMenu = await options(secondHost)
    secondMenu.never.click()
    await until(async () => !(await secondHost.translation()), 'second private rule')
    await invoke(shell, 'settings.update', { translateTarget: 'es' })
    checks.independentRefresh = (await other.translation())?.target === 'es' && (await unrelated.translation())?.target === 'es' &&
      !(await blocked.translation()) && !(await secondHost.translation()) && await main.target() === 'de'
    win.close()
    await until(() => win.isDestroyed(), 'private close')
    const stillBlocked = await open(second.owner, 'still-blocked', 'localhost', false)
    checks.survivingRule = !(await stillBlocked.translation())
    const fresh = await newPrivate()
    const next = await open(fresh.owner, 'fresh')
    checks.ruleExpires = next.page.session === other.page.session && (await next.translation())?.state === 'offer'
    const global = await options(main)
    global.never.click()
    await until(async () => !(await main.target()) && !(await main.translation()), 'regular reversion')
    checks.regularRuleSaved = (await state(shell)).settings.translateNeverSites.join() === '127.0.0.1'
    checks.privateInheritsRegular = !(await other.translation()) && !(await next.translation())
    await invoke(shell, 'settings.update', { translateNeverSites: [] })
    checks.ruleRemoval = (await other.translation())?.state === 'offer' && (await next.translation())?.state === 'offer' && !(await stillBlocked.translation())
    checks.oneMockScript = requests === 1
    return { checks, failed: Object.keys(checks).filter(name => !checks[name]), translationEngine: 'local mock' }
  } finally {
    ipcMain.off('translate-page', onReport)
    Menu.prototype.popup = popup
    for (const win of privateWindows) if (!win.isDestroyed()) win.close()
    net.fetch = fetch
    pages.fetch = pageFetch
    proxy.closeAllConnections()
    proxy.close()
    server.closeAllConnections()
    server.close()
  }
}
