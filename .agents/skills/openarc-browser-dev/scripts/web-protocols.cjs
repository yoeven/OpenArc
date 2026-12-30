// Browser-level protocol registration. All links use a unique synthetic scheme and loopback providers.
// The OS resolver and shell are intercepted before the fixture creates any pages.
module.exports = async (req, dir) => {
  const { app, shell, webContents } = req('electron')
  if (app.isPackaged || !process.env.OA_TEST_WINDOW || !['oa-isolated-test', 'user-data-dir', 'use-mock-keychain'].every(key => app.commandLine.hasSwitch(key))) throw Error('Requires a disposable mock-Keychain instance')
  const wait = ms => new Promise(resolve => setTimeout(resolve, ms))
  const until = async (test, description) => {
    for (let attempt = 0; attempt < 100; attempt++) {
      const value = await test()
      if (value) return value
      await wait(50)
    }
    throw Error('Timed out waiting for ' + description)
  }
  const view = (kind, except) => webContents.getAllWebContents().find(w => w !== except && w.getURL().includes('view=' + kind) && !w.isLoading())
  const chrome = await until(() => view('shell'), 'shell')
  const overlay = await until(() => view('overlay'), 'overlay')
  const action = (wc, ...args) => wc.executeJavaScript('window.openarc.invoke(...' + JSON.stringify(args) + ')')
  const invoke = (...args) => action(chrome, ...args)
  const state = () => invoke('state.get')
  if (Object.keys((await state()).tabs).length) throw Error('Must start with an empty profile')
  const checks = {}
  const lookup = app.getApplicationNameForProtocol
  const launch = shell.openExternal
  let nativeAttempts = 0
  const noLookup = () => { nativeAttempts++; return '' }
  const noLaunch = async () => { nativeAttempts++ }
  const scheme = 'web+openarctest' + req('node:crypto').randomBytes(12).toString('hex').replace(/[0-9]/g, '')
  const link = flow => scheme + ':fixture?one=a%20b&two=2&flow=' + flow
  const requestPath = flow => '/receive?link=' + encodeURIComponent(link(flow))
  const received = []
  const servers = []
  const attached = new Set()
  const attach = page => {
    page.setBackgroundThrottling(false)
    page.debugger.attach('1.3')
    attached.add(page)
  }
  const serve = async () => {
    const server = req('node:http').createServer((request, response) => {
      if (request.url.startsWith('/receive')) received.push([request.headers.host, request.url])
      response.writeHead(200, { 'Content-Type': 'text/html', 'Cache-Control': 'no-store', 'Content-Security-Policy': "default-src 'self';script-src 'unsafe-inline';style-src 'unsafe-inline'" })
      response.end(`<!doctype html><title>Web handler</title>
        <style>body{height:3000px;margin:0}nav{position:fixed;top:0}button,a{display:block;height:50px;width:200px}</style>
        <nav><button>Register</button><a href="${link('same')}">Same tab</a><a target="_blank" href="${link('new')}">New tab</a></nav>
        <script>
          function register() { navigator.registerProtocolHandler('${scheme}', '/receive?link=%s') }
          function unregister() { navigator.unregisterProtocolHandler('${scheme}', '/receive?link=%s') }
          document.querySelector('button').onclick = register
        </script>`)
    })
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
    servers.push(server)
    return 'http://127.0.0.1:' + server.address().port
  }
  const tab = async (url, owner = chrome) => {
    const id = await action(owner, 'tab.new', { url })
    const page = await until(async () => {
      const wc = webContents.fromId((await action(owner, 'state.get')).tabs[id].webContentsId)
      return wc && wc.getURL() && !wc.isLoading() && wc
    }, 'new tab')
    return { page, id }
  }
  const click = async (page, row = 0) => {
    const y = 14 + row * 50
    // did-finish-load can precede the first hit-testable compositor frame after a tab switch or navigation.
    await until(() => page.executeJavaScript(`document.readyState === 'complete' && !document.hidden && document.elementFromPoint(30, ${y}) === document.querySelector('nav')?.children[${row}]`), 'visible link or register button')
    await page.executeJavaScript('new Promise(done => requestAnimationFrame(() => requestAnimationFrame(() => done(true))))')
    for (const type of ['mousePressed', 'mouseReleased']) await page.debugger.sendCommand('Input.dispatchMouseEvent', { type, button: 'left', x: 30, y, clickCount: 1 })
  }
  const ui = code => overlay.executeJavaScript(code)
  const visible = () => ui('!!document.getElementById("permission-heading")')
  const prompt = async page => {
    await click(page)
    await until(visible, 'registration prompt')
    await wait(240)
    return ui('document.body.innerText')
  }
  const answer = async label => {
    if (!await ui(`(() => {
      const button = [...document.querySelectorAll('[aria-modal=true]:not([inert]) button')].find(b => (b.title || b.innerText.trim()) === ${JSON.stringify(label)})
      button?.click()
      return !!button
    })()`)) throw Error('Missing ' + label)
    await until(async () => !await visible(), 'dismissal')
  }
  try {
    shell.openExternal = noLaunch
    app.getApplicationNameForProtocol = noLookup
    if (shell.openExternal !== noLaunch || app.getApplicationNameForProtocol !== noLookup) throw Error('Unable to isolate app lookup')
    const a = await serve()
    const b = await serve()
    await invoke('settings.update', { searchSuggestions: false })
    const { page, id } = await tab(a)
    const blockedNetwork = []
    page.session.protocol.handle('https', request => {
      blockedNetwork.push(request.url)
      return new Response('Unexpected HTTPS request')
    })
    attach(page)
    attach(overlay)
    const errors = await page.executeJavaScript(`[
      () => navigator.registerProtocolHandler('bad', '/receive?link=%s'),
      () => navigator.registerProtocolHandler('${scheme}', '/missing'),
      () => navigator.registerProtocolHandler('${scheme}', '${b}/receive?link=%s'),
      () => navigator.unregisterProtocolHandler('${scheme}', '/missing'),
      () => Navigator.prototype.registerProtocolHandler.call({}, '${scheme}', '/receive?link=%s'),
      () => register()
    ].map(call => { try { return typeof call() } catch (e) { return e.name } })`)
    checks.nativeValidation = errors.join() === 'SecurityError,SyntaxError,SecurityError,SyntaxError,TypeError,undefined'
    await wait(200)
    checks.noGesture = !await visible()
    const listeners = () => [page.listenerCount('destroyed'), page.listenerCount('did-start-navigation')].join()
    const baseline = listeners()
    const text = await prompt(page)
    checks.prompt = text.includes(a) && text.includes(scheme) && !text.includes('/receive') && !text.includes('fixture?')
    checks.fit = await ui('(() => { const el=document.querySelector("[aria-modal=true]:not([inert])"); return el && el.offsetWidth === 320 && el.scrollWidth <= el.offsetWidth })()')
    if (dir) {
      const image = await overlay.debugger.sendCommand('Page.captureScreenshot', { format: 'png' })
      req('node:fs').writeFileSync(req('node:path').join(dir, 'register.png'), Buffer.from(image.data, 'base64'))
    }
    await overlay.debugger.sendCommand('Input.dispatchMouseEvent', { type: 'mouseWheel', x: 680, y: 420, deltaX: 0, deltaY: 140 })
    await until(() => page.executeJavaScript('scrollY > 0'), 'permission backdrop scroll')
    checks.backdropScroll = await visible()
    await answer('Close')
    checks.dismissed = listeners() === baseline && !received.length
    await prompt(page)
    await page.executeJavaScript('unregister()')
    await until(async () => !await visible(), 'unregistering an outstanding request')
    checks.withdrawn = listeners() === baseline
    await prompt(page)
    await answer('Block')
    await click(page)
    await wait(250)
    checks.blocked = !await visible()
    const settings = await tab('chrome://settings/handlers')
    const read = () => action(settings.page, 'browser.webProtocols', { action: 'list' })
    const selected = async origin => (await read()).entries.some(e => !e.blocked && e.scheme === scheme && e.origin === origin)
    const find = text => settings.page.executeJavaScript(`[...document.querySelectorAll('button')].some(b => (b.title || b.innerText.trim()) === ${JSON.stringify(text)})`)
    const press = text => settings.page.executeJavaScript(`[...document.querySelectorAll('button')].find(b => (b.title || b.innerText.trim()) === ${JSON.stringify(text)}).click()`)
    const remove = 'Remove ' + a + ' for ' + scheme
    await until(() => find(remove), 'blocked handler row')
    checks.setting = (await read()).entries.some(e => e.blocked && e.origin === a && e.scheme === scheme) && !JSON.stringify(await read()).includes('/receive')
    await press(remove)
    await until(async () => !(await read()).entries.length, 'removal')
    await press('Don’t allow sites to handle protocols')
    await until(async () => !(await read()).enabled, 'global block')
    await invoke('tab.activate', { tabId: id })
    await click(page)
    await wait(220)
    checks.globalBlock = !await visible()
    await invoke('tab.activate', { tabId: settings.id })
    await press('Sites can ask to handle protocols')
    await until(async () => (await read()).enabled, 'global allow')
    await invoke('tab.activate', { tabId: id })
    await prompt(page)
    await answer('Allow')
    await until(() => selected(a), 'approved web handler')
    const delivered = (origin, index, flow) => received[index]?.[0] === new URL(origin).host && received[index]?.[1] === requestPath(flow)
    const loadedTab = async flow => {
      const url = a + requestPath(flow)
      const entry = Object.values((await state()).tabs).find(t => t.id !== id && t.url === url)
      const wc = entry?.webContentsId && webContents.fromId(entry.webContentsId)
      return wc && wc.getURL() === url && !wc.isLoading() && entry
    }
    await click(page, 1)
    await until(() => page.getURL() === a + requestPath('same') && !page.isLoading(), 'same-tab delivery')
    checks.sameTab = delivered(a, 0, 'same') && received.length === 1
    await click(page, 2)
    const child = await until(() => loadedTab('new'), 'new-tab delivery')
    checks.newTab = delivered(a, 1, 'new') && page.getURL() === a + requestPath('same') && received.length === 2
    await invoke('tab.close', { tabId: child.id })
    await invoke('command.run', { id: 'tab.new' })
    await until(() => ui('!!document.querySelector("input")'), 'command bar')
    await ui('document.querySelector("input").focus()')
    await overlay.insertText(link('typed'))
    await until(() => ui('document.querySelector("[data-cmd-index]")?.innerText.includes("fixture")'), 'typed custom address')
    await ui('document.querySelector("input").dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }))')
    const typed = await until(() => loadedTab('typed'), 'typed link delivery')
    checks.typed = delivered(a, 2, 'typed') && !nativeAttempts && !blockedNetwork.length
    await invoke('tab.close', { tabId: typed.id })
    const other = await tab(b)
    attach(other.page)
    const replacement = await prompt(other.page)
    checks.replacement = replacement.includes(a) && replacement.includes(b) && replacement.includes(scheme) && !replacement.includes('fixture?')
    await answer('Close')
    checks.stillSelected = await selected(a) && !await selected(b)
    await prompt(other.page)
    await answer('Replace')
    await until(() => selected(b), 'replacement')
    await invoke('tab.activate', { tabId: id })
    await page.executeJavaScript('unregister()')
    await wait(150)
    if (!await selected(b)) throw Error('Another origin could unregister the provider')
    await click(page, 1)
    await until(() => page.getURL() === b + requestPath('same') && !page.isLoading(), 'selected provider only')
    checks.replaced = delivered(b, 3, 'same') && received.length === 4 && !await selected(a)
    await page.executeJavaScript('unregister()')
    await until(async () => !(await read()).entries.length, 'exact unregister')
    await prompt(page)
    await page.loadURL(a)
    await until(async () => !await visible(), 'navigation cancellation')
    checks.stale = !(await read()).entries.length
    await prompt(page)
    await answer('Allow')
    await until(() => selected(a), 'new registration')
    const allSites = 'openarc://browser-settings/privacy/content/all'
    const trash = 'Delete data for 127.0.0.1'
    const siteRow = 'document.querySelector(\'main button[title="Delete data for 127.0.0.1"]\')?.previousElementSibling'
    const openSites = async () => {
      await invoke('tab.activate', { tabId: settings.id })
      await settings.page.loadURL(allSites)
      await until(() => find(trash), 'handler in All sites')
    }
    await openSites()
    checks.handlerOnly = await settings.page.executeJavaScript(siteRow + '?.innerText.includes("1 permission")')
    await settings.page.executeJavaScript(siteRow + '.click()')
    await until(() => find(remove), 'registered handler in site details')
    await press('Reset permissions')
    await until(async () => !(await read()).entries.length && !await find(remove), 'site details reset')
    checks.handlerOnlyReset = !await selected(a)

    await invoke('tab.activate', { tabId: id })
    await prompt(page)
    await answer('Allow')
    await until(() => selected(a), 'handler after site reset')
    await invoke('tab.activate', { tabId: other.id })
    await prompt(other.page)
    await answer('Block')
    const blocked = async () => (await read()).entries.some(e => e.blocked && e.origin === b && e.scheme === scheme)
    await until(blocked, 'other port blocked')
    const cookie = { url: a, name: 'handler', value: 'synthetic' }
    const noCookie = async () => !(await page.session.cookies.get({ url: a, name: cookie.name })).length
    await page.session.cookies.set(cookie)
    await openSites()
    await until(() => settings.page.executeJavaScript(siteRow + '?.innerText.includes("2 permissions")'), 'both port decisions')
    await settings.page.executeJavaScript(siteRow + '.click()')
    await until(() => find('Remove ' + b + ' for ' + scheme), 'blocked handler in site details')
    await until(() => settings.page.executeJavaScript('[...document.querySelectorAll("main button")].some(b => !b.disabled && b.innerText === "Delete domain data")'), 'domain data')
    await press('Delete domain data')
    await until(() => find('Delete'), 'data-only confirmation')
    await press('Delete')
    await until(async () => await noCookie() && !await find('Cancel'), 'data-only deletion')
    checks.dataOnly = await selected(a) && await blocked()
    await page.session.cookies.set(cookie)
    await press('Back')
    await until(() => find(trash), 'return to All sites')
    await press(trash)
    await until(() => find('Cancel'), 'site deletion confirmation')
    await press('Cancel')
    checks.cancelled = !await noCookie() && await selected(a) && await blocked()
    await press(trash)
    await until(() => find('Delete'), 'combined deletion confirmation')
    // A different tab can change a decision while the confirmation is open.
    const keep = 'https://unrelated.invalid'
    for (const origin of [a, keep]) await action(settings.page, 'browser.setPermission', { origin, permission: 'camera', setting: 'block' })
    await press('Delete')
    await until(async () => !await find('Cancel') && !await find(trash), 'combined site deletion')
    const camera = (await action(settings.page, 'browser.permissions')).filter(entry => entry.permission === 'camera')
    checks.domainReset = await noCookie() && !(await read()).entries.length && !camera.some(entry => entry.origin === a) && camera.some(entry => entry.origin === keep)

    await invoke('tab.activate', { tabId: id })
    await prompt(page)
    await answer('Allow')
    await until(() => selected(a), 'registration after domain reset')
    await invoke('app.newWindow', { incognito: true })
    const incognito = await until(() => view('shell', chrome), 'private shell')
    const privateSettings = await tab('chrome://settings/handlers', incognito)
    checks.private = await action(privateSettings.page, 'browser.webProtocols', { action: 'list' }) === null && await selected(a)
    await action(settings.page, 'browser.resetPermissions', { origin: a })
    checks.originReset = !(await read()).entries.length
    checks.noExternal = nativeAttempts === 0 && blockedNetwork.length === 0 && !globalThis.__prompts.length
    checks.noRawTabs = !Object.values((await state()).tabs).some(t => t.url?.startsWith(scheme + ':'))
    return { checks, failed: Object.keys(checks).filter(key => checks[key] !== true) }
  } finally {
    for (const page of attached) if (!page.isDestroyed() && page.debugger.isAttached()) page.debugger.detach()
    for (const server of servers) server.close()
    app.getApplicationNameForProtocol = lookup
    shell.openExternal = launch
  }
}
