// Loopback pages exercise actual document PiP with synthetic call state. No capture devices or live calls.
module.exports = async (req, dir) => {
  const { app, ipcMain, webContents, BaseWindow } = req('electron')
  if (app.isPackaged || !process.env.OA_TEST_WINDOW || !['oa-isolated-test', 'use-mock-keychain', 'user-data-dir'].every(name => app.commandLine.hasSwitch(name))) throw Error('Requires an isolated bg-instance')
  const shell = webContents.getAllWebContents().find(w => w.getURL().includes('view=shell'))
  const invoke = (owner, ...args) => owner.executeJavaScript('window.openarc.invoke(...' + JSON.stringify(args) + ')')
  const state = owner => invoke(owner, 'state.get')
  if (Object.keys((await state(shell)).tabs).length) throw Error('Empty profile required')
  const wait = ms => new Promise(resolve => setTimeout(resolve, ms))
  const until = async (read, label) => {
    for (let i = 0; i < 100; i++) {
      const value = await read()
      if (value) return value
      await wait(50)
    }
    throw Error('Timed out waiting for ' + label)
  }
  const html = `<!doctype html><title>PiP settings test</title><body><button>Open manually</button>
    <script>
    window.reasons = []
    async function openPanel() {
      try {
        const child = await documentPictureInPicture.requestWindow({width:340, height:360})
        child.document.body.innerHTML = '<p>Local call panel</p>'
        return 'opened'
      } catch (error) {
        return error.name
      }
    }
    document.querySelector('button').onclick = () => openPanel()
    navigator.mediaSession.setActionHandler('enterpictureinpicture', event => {
      reasons.push(event.enterPictureInPictureReason)
      if (window.delay) window.resume = openPanel
      else void openPanel()
    })
    window.ready = true
    </script>`
  const servers = []
  const origin = async () => {
    const server = req('node:http').createServer((_q, r) => r.writeHead(200, { 'Content-Type': 'text/html', 'Cache-Control': 'no-store' }).end(html))
    servers.push(server)
    await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve))
    return 'http://127.0.0.1:' + server.address().port
  }
  const permission = 'automaticPictureInPicture'
  const setting = async ({ owner, id }) => (await invoke(owner, 'site.permissions', { tabId: id })).find(p => p.permission === permission)?.setting
  const set = ({ owner, id }, value) => invoke(owner, 'site.setPermission', { tabId: id, permission, setting: value })
  const panel = () => BaseWindow.getAllWindows().find(w => w.contentView.children.some(v => v.webContents?.getURL().includes('view=pip')))
  const loaded = (wc, url) => until(() => !wc.isLoading() && wc.getURL() === url && wc.executeJavaScript('window.ready'), 'test page')
  const open = async (owner, url) => {
    globalThis.__testWindowVisibility(BaseWindow.getAllWindows().find(win => win.contentView.children.some(view => view.webContents === owner)))
    const blank = await invoke(owner, 'tab.new', { url: 'about:blank' })
    const id = await invoke(owner, 'tab.new', { url })
    const wc = await until(async () => webContents.fromId((await state(owner)).tabs[id]?.webContentsId ?? -1), 'tab')
    await loaded(wc, url)
    return { owner, id, blank, wc }
  }
  const call = (wc, active) => {
    ipcMain.emit('tab-live-state', { sender: wc, senderFrame: wc.mainFrame }, { capturing: active, camera: active, microphone: active, sharing: false, device: false, pip: false, formEdited: false })
  }
  const leave = async ({ owner, wc, blank }) => {
    call(wc, true)
    await invoke(owner, 'tab.activate', { tabId: blank })
  }
  const back = async ({ owner, wc, id }) => {
    call(wc, false)
    await invoke(owner, 'tab.activate', { tabId: id })
    await until(() => !panel(), 'close on return')
  }
  const blocked = async page => {
    const before = await page.wc.executeJavaScript('reasons.length')
    await leave(page)
    await wait(550)
    const passed = !panel() && await page.wc.executeJavaScript('reasons.length') === before
    await back(page)
    return passed
  }
  const allowed = async (page, capture) => {
    await leave(page)
    await until(() => panel()?.isVisible(), 'automatic panel')
    const ok = await page.wc.executeJavaScript('reasons.at(-1) === "contentoccluded" && !!documentPictureInPicture.window')
    if (capture && dir) {
      const child = webContents.getAllWebContents().find(w => w.getURL().startsWith('blob:' + page.wc.mainFrame.origin + '/'))
      req('node:fs').writeFileSync(req('node:path').join(dir, 'automatic.png'), await require('./capture-view.cjs')(child))
    }
    await back(page)
    return ok
  }
  const checks = {}
  try {
    const url = await origin() + '/call'
    const other = await origin() + '/call'
    await invoke(shell, 'settings.update', { autoPip: true })
    const regular = await open(shell, url)
    checks.defaultEnabled = await setting(regular) === 'allow'
    await set(regular, 'block')
    checks.blockOverride = await setting(regular) === 'block' && await blocked(regular)
    await regular.wc.loadURL(other)
    await loaded(regular.wc, other)
    checks.otherPort = await setting(regular) === 'allow' && await allowed(regular, true)
    await regular.wc.loadURL(url)
    await loaded(regular.wc, url)
    checks.backToBlockedOrigin = await setting(regular) === 'block' && await blocked(regular)
    await invoke(shell, 'settings.update', { autoPip: false })
    await set(regular, 'allow')
    checks.allowOverride = await setting(regular) === 'allow' && await allowed(regular)
    await set(regular, 'ask')
    checks.inheritOff = await setting(regular) === 'block' && await blocked(regular)
    await set(regular, 'allow')
    await regular.wc.executeJavaScript('window.delay = true')
    await leave(regular)
    await until(() => regular.wc.executeJavaScript('typeof window.resume === "function"'), 'delayed request')
    await set(regular, 'block')
    checks.revoked = await regular.wc.executeJavaScript('window.resume()') === 'NotAllowedError' && !panel()
    await back(regular)
    // Supply the same activation marker that the page receives on a mouse press.
    regular.wc.emit('input-event', {}, { type: 'mouseDown' })
    const result = await regular.wc.executeJavaScript('openPanel()', true)
    checks.manualWhileBlocked = result === 'opened' && !!await until(() => panel()?.isVisible(), 'manual panel')
    await regular.wc.executeJavaScript('documentPictureInPicture.window?.close()')
    await until(() => !panel(), 'close manual panel')
    await invoke(shell, 'settings.update', { autoPip: true })
    await set(regular, 'allow')
    const prior = new Set(webContents.getAllWebContents())
    await invoke(shell, 'command.run', { id: 'window.incognito' })
    const owner = await until(() => webContents.getAllWebContents().find(w => !prior.has(w) && w.getURL().includes('view=shell') && !w.isLoading()), 'private shell')
    await until(() => owner.executeJavaScript('!!window.openarc'), 'private bridge')
    await invoke(owner, 'overlay.close')
    const first = await open(owner, url)
    checks.privateDefault = !first.wc.session.isPersistent() && await setting(first) === 'block' && await blocked(first)
    await set(regular, 'block')
    await set(first, 'allow')
    checks.privateOverride = await setting(first) === 'allow' && await allowed(first)
    checks.regularUnchanged = await setting(regular) === 'block' && (await state(shell)).settings.autoPip === true
    await set(first, 'ask')
    checks.privateReset = await setting(first) === 'block' && await blocked(first)
    const prefs = async owner => {
      const id = await invoke(owner, 'tab.new', { url: 'chrome://settings/content/autoPictureInPicture' })
      const wc = await until(async () => webContents.fromId((await state(owner)).tabs[id]?.webContentsId ?? -1), 'settings')
      wc.setBackgroundThrottling(false)
      await until(() => !wc.isLoadingMainFrame() && wc.executeJavaScript('document.querySelector("main h3")?.innerText === "Automatic picture-in-picture"'), 'settings title')
      return wc
    }
    const privatePage = await prefs(owner)
    const read = code => privatePage.executeJavaScript(code)
    const remove = 'document.querySelector("main button[title=Remove]")'
    const add = '[...document.querySelectorAll("main button")].filter(b => b.innerText === "Add")'
    await until(() => read(add + '.length === 2'), 'exception buttons')
    checks.privateUI = await read('!document.querySelector("main [role=switch]") && document.body.innerText.includes("Blocked by default in Incognito") && document.body.innerText.includes("last Incognito window") && !' + remove)
    await read(add + '[1].click()')
    await until(() => read('!!document.querySelector("dialog[open] input")'), 'add permitted site')
    await privatePage.insertText(url)
    checks.pathDenied = await read('[...document.querySelectorAll("dialog button")].at(-1).disabled')
    await read('document.querySelector("dialog input").select()')
    await privatePage.insertText(new URL(url).origin)
    await read('[...document.querySelectorAll("dialog button")].find(b => b.innerText === "Add").click()')
    await until(async () => await read('!!' + remove) && await setting(first) === 'allow', 'private exception')
    checks.privateAdd = await setting(regular) === 'block'
    if (dir) req('node:fs').writeFileSync(dir + '/private-pip.png', await require('./capture-view.cjs')(privatePage))
    await read(remove + '.click()')
    await until(async () => await read('!' + remove) && await setting(first) === 'block', 'private remove')
    checks.privateRemove = await setting(regular) === 'block'
    const page = await prefs(shell)
    const toggle = 'document.querySelector("main [role=switch]")'
    const checked = () => page.executeJavaScript(toggle + '.getAttribute("aria-checked") === "true"')
    await until(() => page.executeJavaScript('!!' + remove + ' && !!' + toggle), 'regular exceptions')
    checks.regularUI = await checked()
    await page.executeJavaScript(remove + '.click()')
    await until(async () => await setting(regular) === 'allow', 'regular default restored')
    await page.executeJavaScript(toggle + '.click()')
    await until(async () => !(await state(shell)).settings.autoPip && !await checked(), 'toggle global default')
    checks.globalToggle = await setting(regular) === 'block'
    await page.executeJavaScript(toggle + '.click()')
    await until(async () => (await state(shell)).settings.autoPip && await checked() && await setting(regular) === 'allow', 're-enable regular default')
    // Read on the same IPC channel after both clicks, then give the last patch a chance to paint.
    const afterPair = await page.executeJavaScript(`(async () => {
      const control = ${toggle}
      control.click()
      control.click()
      const enabled = (await window.openarc.invoke('state.get')).settings.autoPip
      await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))
      return enabled
    })()`)
    checks.rapidToggle = afterPair && await until(async () => (await state(shell)).settings.autoPip && await checked() && await setting(regular) === 'allow', 'rapid toggle in regular settings')
    checks.globalSeparate = await setting(first) === 'block'
    await invoke(privatePage, 'settings.toggle', { key: 'autoPip' })
    checks.privateCannotToggle = (await state(shell)).settings.autoPip
    await invoke(shell, 'settings.toggle', { key: 'autoPip' })
    checks.settingsPageOnly = (await state(shell)).settings.autoPip
    const sidebarUrl = (await state(page)).settings.showUrlInSidebar
    await invoke(page, 'settings.toggle', { key: 'showUrlInSidebar' })
    checks.onlyAllowedKeys = (await state(page)).settings.showUrlInSidebar === sidebarUrl
    return { checks, failed: Object.keys(checks).filter(key => !checks[key]) }
  } finally {
    for (const server of servers) server.close()
  }
}
