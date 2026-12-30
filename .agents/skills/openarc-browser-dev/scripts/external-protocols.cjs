const waitForStartup = require('./wait-for-startup.cjs')

// A unique unregistered scheme and intercepted app lookup. Never approve a website launch.
module.exports = async (req, dir) => {
  const { app, BaseWindow, BrowserWindow, dialog, shell, webContents } = req('electron')
  if (app.isPackaged || !app.commandLine.hasSwitch('user-data-dir') || !process.env.OA_TEST_WINDOW) throw Error('Requires an isolated development instance')
  const view = kind => webContents.getAllWebContents().find(w => w.getURL().includes('view=' + kind))
  const chrome = view('shell')
  const invoke = (...args) => chrome.executeJavaScript('window.openarc.invoke(...' + JSON.stringify(args) + ')')
  const state = () => invoke('state.get')
  const ui = expression => overlay.executeJavaScript(expression)
  const wait = ms => new Promise(resolve => setTimeout(resolve, ms))
  const until = async (test, reason) => {
    for (let i = 0; i < 90; i++) {
      const result = await test()
      if (result) return result
      await wait(45)
    }
    throw Error('Timed out waiting for ' + reason)
  }
  const overlay = await until(() => view('overlay'), 'overlay')
  await until(() => !overlay.isLoading(), 'overlay document')
  if (Object.keys((await state()).tabs).length) throw Error('Must start blank')
  const checks = {}
  const scheme = 'oa-fixture-' + req('node:crypto').randomUUID()
  const target = scheme + '://test/private-payload?token=example'
  if (app.getApplicationNameForProtocol(target)) throw Error('Expected an unregistered scheme')
  const launches = []
  const launch = async url => { launches.push(url) }
  const external = shell.openExternal
  const lookup = app.getApplicationNameForProtocol
  const show = dialog.showMessageBox
  const sheets = []
  const sheet = (owner, options) => new Promise(finish => {
    const cancel = () => finish({ response: 0, checkboxChecked: false })
    const entry = { owner, options, cancel, finish, deferAbort: false }
    options.signal.addEventListener('abort', () => { if (!entry.deferAbort) cancel() }, { once: true })
    sheets.push(entry)
  })
  let handler = 'Test Receiver'
  let lookups = 0
  const resolve = value => {
    if (value !== scheme + ':') return ''
    lookups++
    return handler
  }
  let page
  const server = req('node:http').createServer((_, response) => {
    response.writeHead(200, { 'Content-Type': 'text/html' })
    response.end(`<!doctype html><title>Fixture</title><style>body{height:6000px}a{display:block;height:45px}</style>
      <a href="${target}">Current</a><a href="${target}" target="_blank">New</a>
      <a href="${target}" target="_blank" rel="opener">Opener</a>`)
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const origin = 'http://127.0.0.1:' + server.address().port
  const visible = () => ui('!!document.getElementById("permission-heading")')
  const controls = () => ui(`(() => {
    const panel = document.querySelector('[aria-modal=true]:not([inert])')
    return { title: document.getElementById('permission-heading')?.innerText, text: panel?.innerText, remember: !!panel?.querySelector('input[type=checkbox]'), overflow: panel?.scrollWidth > panel?.offsetWidth }
  })()`)
  const cancel = async () => {
    if (!await ui(`(() => {
      const button = Array.from(document.querySelectorAll('[aria-modal=true]:not([inert]) button')).find(b => b.innerText.trim() === 'Cancel')
      button?.click()
      return !!button
    })()`)) throw Error('Missing Cancel')
    await until(async () => !await visible(), 'dismissal')
  }
  const click = async (i, source = page) => {
    for (const type of ['mousePressed', 'mouseReleased']) await source.debugger.sendCommand('Input.dispatchMouseEvent', { type, button: 'left', x: 30, y: 22 + 45 * i, clickCount: 1 })
  }
  const type = async value => {
    await invoke('command.run', { id: 'tab.new' })
    await until(() => ui('!!document.querySelector("input")'), 'command bar')
    await ui('document.querySelector("input").focus()')
    await overlay.insertText(value)
    await until(() => ui('document.querySelector("[data-cmd-index]")?.innerText.includes("private-payload")'), 'direct result')
    await ui(`document.querySelector('input').dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }))`)
  }
  try {
    shell.openExternal = launch
    app.getApplicationNameForProtocol = resolve
    dialog.showMessageBox = sheet
    if (shell.openExternal !== launch || app.getApplicationNameForProtocol !== resolve || dialog.showMessageBox !== sheet) throw Error('Could not isolate app lookup and launch')
    await invoke('settings.update', { searchSuggestions: false })
    const id = await invoke('tab.new', { url: origin + '/' })
    page = webContents.fromId((await state()).tabs[id].webContentsId)
    const requests = []
    page.session.protocol.handle('https', request => {
      requests.push(request.url)
      return new Response('<title>Unexpected network request</title>', { headers: { 'Content-Type': 'text/html' } })
    })
    await waitForStartup(origin, () => page.getURL() === origin + '/' && page.getTitle() === 'Fixture' && !page.isLoading())
    page.setBackgroundThrottling(false)
    overlay.setBackgroundThrottling(false)
    page.debugger.attach('1.3')
    overlay.debugger.attach('1.3')
    await wait(400)
    const listeners = () => [page.listenerCount('destroyed'), page.listenerCount('did-start-navigation')].join()
    const baseline = listeners()
    const before = new Set(webContents.getAllWebContents().map(w => w.id))
    for (let i = 0; i < 3; i++) {
      await click(i)
      await until(visible, 'external link ' + i)
      await wait(220)
      const result = await controls()
      checks['verifiedApplication' + i] = result.title === 'Open Test Receiver?' && result.text.includes(origin) && !result.text.includes('private-payload') && result.remember
      if (!i) {
        await overlay.debugger.sendCommand('Input.dispatchMouseEvent', { type: 'mouseWheel', x: 670, y: 420, deltaX: 0, deltaY: 140 })
        await wait(300)
        checks.modalWheel = await page.executeJavaScript('scrollY === 0') && await visible()
        if (dir) req('node:fs').writeFileSync(req('node:path').join(dir, 'site.png'), await require('./capture-view.cjs')(overlay))
        await ui("document.querySelector('input[type=checkbox]').click()")
      }
      await cancel()
      const snapshot = await state()
      checks['noEmptyTab' + i] = Object.keys(snapshot.tabs).length === 1 && snapshot.tabs[id]?.url === origin + '/'
      checks['noStoredLink' + i] = !JSON.stringify(snapshot).includes('private-payload')
      checks['noGrantOnCancel' + i] = !(await invoke('site.permissions', { tabId: id })).some(p => p.permission === 'openExternal:' + scheme)
      checks['listeners' + i] = listeners() === baseline
    }
    checks.noTransientChild = !webContents.getAllWebContents().some(w => !before.has(w.id) && !w.getURL())
    await page.executeJavaScript('document.querySelector("a").click()')
    await wait(350)
    checks.noRepeatUntilInput = !await visible()
    await click(0)
    await until(visible, 'fresh gesture')
    await page.loadURL(origin + '/next')
    await until(async () => !await visible(), 'navigation dismiss')
    checks.navigationCleanup = listeners() === baseline && launches.length === 0
    const query = async text => (await invoke('search.query', { text, limit: 10 }))[0]
    checks.directApp = (await query(target)).url === target
    checks.directEmail = (await query('mailto:fixture@example.invalid')).url === 'mailto:fixture@example.invalid'
    checks.webPort = (await query('localhost:8080')).url === 'http://localhost:8080'
    checks.searchOperator = (await query('site:example.test')).kind === 'search'
    if (!checks.directApp) throw Error('No direct result for external address')
    await type(target)
    await until(visible, 'address confirmation')
    await wait(230)
    const prompt = await controls()
    checks.noInheritedGrant = prompt.title === 'Open Test Receiver?' && !prompt.remember && !prompt.text.includes(origin) && !prompt.text.includes('private-payload')
    if (dir) req('node:fs').writeFileSync(req('node:path').join(dir, 'address.png'), await require('./capture-view.cjs')(overlay))
    await cancel()
    checks.noLaunchOnCancel = !launches.length
    await type(target)
    await until(visible, 'address after cancellation')
    handler = 'A different app'
    const approveMock = () => ui(`document.querySelector('[aria-modal=true]:not([inert]) button[title="Open Test Receiver"]').click()`)
    await approveMock()
    await until(async () => !await visible(), 'changed handler')
    checks.changedHandler = !launches.length
    handler = 'Test Receiver'
    await type(target)
    await until(visible, 'typed app')
    await approveMock()
    await until(() => launches.length, 'substitute recipient')
    await until(async () => !await visible(), 'address dismissal')
    checks.typedConfirmation = launches.length === 1 && launches[0] === target
    checks.noSearchOrHistory = !requests.some(url => url.includes('private-payload')) && !JSON.stringify(await state()).includes('private-payload')
    await invoke('command.run', { id: 'tab.new' })
    await until(() => ui('!!document.querySelector("input")'), 'fresh command bar')
    const overlayId = await ui('Number(document.querySelector("[data-scroll-behind]").dataset.scrollBehind)')
    const active = (await state()).windows[new URL(chrome.getURL()).searchParams.get('windowId')]
    const choice = { overlayId, url: target, kind: 'open', route: true, spaceId: active.activeSpaceId, spaceRevision: active.spaceRevision ?? 0, profileId: active.profileId }
    await invoke('overlay.choose', choice)
    await ui('window.openarc.invoke("overlay.choose", ' + JSON.stringify({ ...choice, overlayId: overlayId - 1 }) + ')')
    await wait(120)
    checks.noShellOrStaleBypass = overlayId > 1 && !await visible() && launches.length === 1
    await invoke('overlay.close')
    await wait(270)
    const permission = 'openExternal:' + scheme
    // Site Controls can cycle an existing app row back through Ask and Block.
    const setApp = setting => invoke('site.setPermission', { tabId: id, permission, setting })
    await page.executeJavaScript(`document.querySelector('a').onclick = e => {
      e.preventDefault()
      window.open('/popup', '_blank', 'popup,width=460,height=420')
    }; true`)
    await click(0)
    const popup = await until(() => webContents.getAllWebContents().find(w => w.getURL() === origin + '/popup' && !w.isLoading()), 'website popup')
    const owner = BrowserWindow.fromWebContents(popup)
    await until(() => owner?.isVisible(), 'popup visibility')
    popup.setBackgroundThrottling(false)
    popup.debugger.attach('1.3')
    const paint = () => popup.executeJavaScript('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve(true))))')
    const events = () => [popup.listenerCount('destroyed'), popup.listenerCount('did-start-navigation'), popup.listenerCount('render-process-gone'), owner.listenerCount('hide'), owner.listenerCount('minimize'), owner.listenerCount('closed')].join()
    const previous = events()
    try {
      await paint()
      await click(0, popup)
      const first = await until(() => sheets[0], 'popup sheet')
      checks.ownedPopupSheet = first.owner === owner && !await visible() && first.options.detail.includes(origin) && !JSON.stringify(first.options).includes('private-payload')
      checks.cancelDefault = first.options.cancelId === 0 && first.options.defaultId === 0 && first.options.buttons[0] === 'Cancel'
      first.cancel()
      await until(() => events() === previous, 'popup dismissal')
      await click(1, popup)
      const second = await until(() => sheets[1], 'popup new target')
      await popup.loadURL(origin + '/next-popup')
      await paint()
      checks.popupNavigation = second.options.signal.aborted && events() === previous
      await click(0, popup)
      const third = await until(() => sheets[2], 'popup after navigation')
      // Simulate a native result already in flight when a sibling changes the rule.
      third.deferAbort = true
      await setApp('block')
      await until(() => third.options.signal.aborted, 'popup sheet aborted on block')
      checks.popupBlock = events() === previous && (await invoke('site.permissions', { tabId: id })).some(p => p.permission === permission && p.setting === 'block')
      await setApp('ask')
      handler = ''
      const beforeReply = lookups
      third.finish({ response: 1, checkboxChecked: true })
      await new Promise(setImmediate)
      checks.popupLateAnswer = lookups === beforeReply && launches.length === 1 && events() === previous && !(await invoke('site.permissions', { tabId: id })).some(p => p.permission === permission)
      handler = 'Test Receiver'
      await click(0, popup)
      const fourth = await until(() => sheets[3], 'new popup request after reset')
      owner.hide()
      await until(() => fourth.options.signal.aborted, 'hidden popup cancellation')
      checks.hiddenPopup = events() === previous && !(await invoke('site.permissions', { tabId: id })).some(p => p.permission === permission)
    } finally {
      if (!popup.isDestroyed() && popup.debugger.isAttached()) popup.debugger.detach()
      if (!owner.isDestroyed()) owner.close()
    }
    await page.executeJavaScript('document.querySelector("a").onclick = null')
    const another = await invoke('tab.new', { url: origin + '/foreground' })
    await wait(350)
    await page.executeJavaScript('document.querySelector("a").click()')
    await wait(250)
    checks.backgroundDenied = !await visible()
    await invoke('tab.close', { tabId: another })
    await invoke('tab.activate', { tabId: id })
    await wait(320)
    await ui('window.openarc.on("overlay", state => { window.appRequest = state?.permission?.requestId ?? null }); true')
    const idle = listeners()
    await click(0)
    await until(visible, 'app prompt before settings change')
    const requestId = await until(() => ui('window.appRequest'), 'app request ID')
    await setApp('block')
    await until(async () => !await visible() && await ui('window.appRequest === null'), 'app prompt dismissed on block')
    checks.blockDuringPrompt = listeners() === idle && launches.length === 1
    await setApp('ask')
    // Disable even the mocked lookup before replaying a stale answer.
    handler = ''
    const beforeReply = lookups
    await ui('window.openarc.invoke("permission.respond", ' + JSON.stringify({ requestId, allow: true, remember: true }) + ')')
    checks.lateAnswer = lookups === beforeReply && !await visible() && launches.length === 1 && !(await invoke('site.permissions', { tabId: id })).some(p => p.permission === permission)
    handler = 'Test Receiver'
    await setApp('block')
    await click(0)
    await wait(380)
    checks.regularBlock = !await visible() && (await invoke('site.permissions', { tabId: id })).some(p => p.permission === permission && p.setting === 'block')
    const existing = new Set(BaseWindow.getAllWindows())
    await invoke('command.run', { id: 'window.incognito' })
    const inc = await until(() => BaseWindow.getAllWindows().find(w => !existing.has(w) && w.isVisible()), 'private window')
    const privateView = name => webContents.getAllWebContents().find(w => {
      const params = URL.parse(w.getURL())?.searchParams
      return params?.get('view') === name && params.get('windowId') === String(inc.id) && !w.isLoading()
    })
    const privateShell = await until(() => privateView('shell'), 'private shell')
    const privateOverlay = await until(() => privateView('overlay'), 'private bar')
    const privateInvoke = (...args) => privateShell.executeJavaScript('window.openarc.invoke(...' + JSON.stringify(args) + ')')
    await wait(350)
    await privateInvoke('overlay.close')
    const privateId = await privateInvoke('tab.new', { url: origin + '/private' })
    const privatePage = webContents.fromId((await privateInvoke('state.get')).tabs[privateId].webContentsId)
    await until(() => privatePage.getTitle() === 'Fixture' && !privatePage.isLoading(), 'private site')
    await privatePage.executeJavaScript('document.querySelector("a").click()')
    await until(() => privateOverlay.executeJavaScript('!!document.getElementById("permission-heading")'), 'private prompt')
    checks.privateIndependent = !(await privateInvoke('site.permissions', { tabId: privateId })).some(p => p.permission === permission)
    checks.privateOwner = !await visible() && !privatePage.session.isPersistent()
    inc.close()
    await until(() => inc.isDestroyed(), 'private dismissal')
    checks.privateCleanup = launches.length === 1 && (await invoke('site.permissions', { tabId: id })).some(p => p.permission === permission && p.setting === 'block')
    // Seed a saved choice directly. Never confirm a website's native app launch.
    const allowed = scheme + '-allowed'
    await invoke('site.setPermission', { tabId: id, permission: 'openExternal:' + allowed, setting: 'allow' })
    await invoke('site.setPermission', { tabId: id, permission: 'camera', setting: 'block' })
    const detailsId = await invoke('tab.new', { url: 'openarc://browser-settings/privacy/content/site/' + encodeURIComponent(origin) })
    const details = await until(async () => webContents.fromId((await state()).tabs[detailsId]?.webContentsId ?? -1), 'site details')
    await until(() => details.getURL().startsWith('openarc://browser-settings/') && !details.isLoading(), 'site details load')
    const reset = name => `[...document.querySelectorAll('button')].find(b => b.title === ${JSON.stringify('Reset app permission for ' + name + ' on ' + origin)})`
    const rowText = name => details.executeJavaScript(reset(name) + '?.parentElement.parentElement.innerText')
    const label = await until(() => rowText(allowed), 'external app permission')
    checks.savedAppRows = label.includes('Open app for ' + allowed) && label.includes('Allowed') && (await rowText(scheme))?.includes('Blocked') === true
    if (dir) req('node:fs').writeFileSync(req('node:path').join(dir, 'app-permissions.png'), await require('./capture-view.cjs')(details))
    await details.executeJavaScript(reset(allowed) + '.click()')
    await until(async () => !await rowText(allowed), 'removed external app permission')
    const entries = await details.executeJavaScript('window.openarc.invoke("browser.permissions")')
    const saved = key => entries.find(p => p.origin === origin && p.permission === key)?.setting
    checks.resetOneApp = !saved('openExternal:' + allowed) && saved(permission) === 'block' && saved('camera') === 'block' && launches.length === 1
    return { checks, failed: Object.keys(checks).filter(key => !checks[key]) }
  } finally {
    if (overlay.debugger.isAttached()) overlay.debugger.detach()
    if (page && !page.isDestroyed() && page.debugger.isAttached()) page.debugger.detach()
    app.getApplicationNameForProtocol = lookup
    shell.openExternal = external
    dialog.showMessageBox = show
    server.close()
  }
}
