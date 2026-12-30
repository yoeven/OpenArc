// Run with the isolated main-process runner on macOS. Only opens loopback pages.
module.exports = async (req, dir) => {
  const { app, BaseWindow, nativeImage, webContents } = req('electron')
  if (!app.commandLine.hasSwitch('user-data-dir') || !process.env.OA_TEST_WINDOW || !app.dock) throw Error('Requires an isolated macOS instance')
  const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
  const until = async (predicate) => {
    for (let i = 0; i < 80; i++) {
      const result = await predicate()
      if (result) return result
      await wait(60)
    }
    throw Error('Timed out ' + predicate)
  }
  const get = (view, id) => webContents.getAllWebContents().find((wc) => {
    const params = URL.parse(wc.getURL())?.searchParams
    return params?.get('view') === view && (!id || params.get('windowId') === String(id))
  })
  const invoke = (wc, ...args) => wc.executeJavaScript('window.openarc.invoke(...' + JSON.stringify(args) + ')')
  const state = (wc) => invoke(wc, 'state.get')
  const shell = get('shell')
  const main = (...args) => invoke(shell, ...args)
  if (Object.keys((await state(shell)).tabs).length) throw Error('Requires blank profile')
  const checks = {}
  const dock = () => app.dock.getMenu().items
  const click = (i) => dock()[i].click()
  const create = (fn, kind = 'main') => require('./open-test-window.cjs')(req, kind, fn)
  const incognito = async () => {
    const { win, shell: owner } = await create(() => click(1), 'incognito')
    const bar = await until(() => {
      const wc = get('overlay', win.id)
      return wc && !wc.isDestroyed() && !wc.isLoading() && wc.session === owner.session && wc
    })
    await until(() => bar.executeJavaScript('document.activeElement?.tagName === "INPUT"'))
    return { win, owner, bar }
  }
  const server = req('node:http').createServer((request, response) => {
    response.writeHead(200, { 'Content-Type': 'text/html' })
    response.end('<title>' + request.url + '</title><body>Local test</body>')
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const base = 'http://127.0.0.1:' + server.address().port
  const loaded = (owner, id, path) => {
    const read = async () => {
      const tab = (await state(owner)).tabs[id]
      const wc = webContents.fromId(tab?.webContentsId ?? -1)
      return wc && !wc.isDestroyed() && !wc.isLoading() && wc.getURL() === base + path && wc.getTitle() === path && wc
    }
    return owner === shell ? require('./wait-for-startup.cjs')(path, read) : until(read)
  }
  try {
    await main('settings.update', { searchSuggestions: false })
    checks.labels = dock().map((i) => i.label).join('|') === 'New Window|New Incognito Window|Show Little OpenArc Windows|Close Little OpenArc Windows'
    checks.disabled = !dock()[2].enabled && !dock()[3].enabled
    const { win: other } = await create(() => click(0))
    checks.regular = (await state(shell)).windows[other.id]?.kind === 'main'
    other.close()
    const little = async () => (await create(() => main('app.openLittleArc', { url: base + '/little' }), 'little')).win
    const mini = [await little(), await little()]
    checks.enabled = dock()[2].enabled && dock()[3].enabled
    for (const w of mini) w.hide()
    click(2)
    await wait(200)
    checks.show = mini.every((w) => w.isVisible())
    click(3)
    await wait(500)
    checks.close = mini.every((w) => w.isDestroyed()) && !dock()[2].enabled && !dock()[3].enabled && !shell.isDestroyed()

    const regularId = await main('tab.new', { url: base + '/regular' })
    const regular = await loaded(shell, regularId, '/regular')
    await regular.executeJavaScript('localStorage.marker="normal";document.cookie="test=normal"')
    await shell.executeJavaScript('window.leak=false;window.openarc.on("statePatch",p=>{if(JSON.stringify(p).includes("private-marker"))window.leak=true});true')
    const { win: inc, owner: priv, bar } = await incognito()
    const run = (...args) => invoke(priv, ...args)
    const snapshot = () => state(priv)
    const initial = await bar.executeJavaScript(`({
      focused: document.activeElement.tagName === 'INPUT',
      rows: [...document.querySelectorAll('[data-cmd-index]')].map(row => row.innerText.trim())
    })`)
    checks.open = (await snapshot()).windows[inc.id]?.kind === 'incognito' && initial.focused && initial.rows.length === 4
    checks.privateShortcuts = ['Privacy and security', 'Downloads', 'Site settings', 'Third-party cookies'].every((label, i) => initial.rows[i]?.startsWith(label))
    await wait(900)
    checks.newTab = await priv.executeJavaScript(`(() => {
      const row = document.querySelector('.oa-row[data-active="true"]')
      const rect = row.getBoundingClientRect()
      return rect.height === 36 && rect.top === 129 && rect.top >= row.closest('.oa-scroll').getBoundingClientRect().top && getComputedStyle(row).boxShadow === 'none'
    })()`)
    for (const [key, wc] of Object.entries({ shell: priv, overlay: bar })) {
      const png = await require('./capture-view.cjs')(wc)
      if (nativeImage.createFromBuffer(png).isEmpty()) throw Error('Empty Incognito screenshot: ' + key)
      req('node:fs').writeFileSync(dir + '/' + key + '.png', png)
    }
    const showInfo = async wc => {
      await wc.executeJavaScript(`window.originalInput = document.activeElement; document.querySelector('[aria-label="About Incognito search"]').click()`)
      await until(() => wc.executeJavaScript(`!!document.querySelector('[aria-label="Incognito search"]')`))
    }
    const press = (wc, label) => wc.executeJavaScript(`[...document.querySelectorAll('[aria-label="Incognito search"] button')].find(el => el.innerText === ${JSON.stringify(label)}).click()`)
    const size = inc.getSize()
    inc.setSize(640, 420)
    await until(() => bar.executeJavaScript('innerWidth === 640 && innerHeight === 420'))
    await bar.executeJavaScript(`document.activeElement.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true }))`)
    await until(() => bar.executeJavaScript(`document.activeElement?.getAttribute('aria-label') === 'Search actions'`))
    checks.actionList = await bar.executeJavaScript(`!!document.querySelector('[role=option]') && !document.body.innerText.includes('Third-party cookies')`)
    checks.actionCapsule = await bar.executeJavaScript(`(() => {
      const pill = document.querySelector('[aria-label="Exit action search"]')
      const rect = pill.getBoundingClientRect()
      return document.activeElement.placeholder === 'Search…' && !pill.querySelector('svg') && getComputedStyle(pill).boxShadow !== 'none'
        && rect.height === 24 && Math.abs(rect.width - 67) < 3 && !document.querySelector('[aria-label="About Incognito search"]')
    })()`)
    checks.actionOrder = await bar.executeJavaScript(`['New Google Doc', 'Open Task Manager', 'Restore Data', 'New Notion Page', 'Open Profile Preferences']
      .every((title, i) => document.querySelectorAll('[role=option]')[i]?.innerText.startsWith(title))`)
    req('node:fs').writeFileSync(dir + '/actions.png', await require('./capture-view.cjs')(bar))
    const { Menu, dialog } = req('electron')
    const originalDialog = dialog.showMessageBox
    const originalPopup = Menu.prototype.popup
    const windowIds = () => BaseWindow.getAllWindows().map(w => w.id).sort().join(',')
    const windowsBefore = windowIds()
    let opened = false, question
    try {
      Menu.prototype.popup = () => { opened = true }
      dialog.showMessageBox = async (_win, opts) => {
        question = opts
        return { response: opts.cancelId }
      }
      if (dialog.showMessageBox === originalDialog || Menu.prototype.popup === originalPopup) throw Error('Could not intercept recovery prompt')
      await invoke(priv, 'command.run', { id: 'app.restoreData' })
      await wait(90)
      checks.restorePrivacy = !opened && question?.message === 'Restore data in a regular window?' &&
        question.defaultId === 1 && question.cancelId === 1 && windowIds() === windowsBefore
    } finally {
      dialog.showMessageBox = originalDialog
      Menu.prototype.popup = originalPopup
    }
    await bar.insertText('manage passwords')
    await wait(220)
    checks.noVaultAction = await bar.executeJavaScript(`!document.querySelector('[role=option]') && document.querySelector('[role=status]')?.textContent === 'No matching actions'`)
    checks.emptyActionHeight = await bar.executeJavaScript(`document.querySelector('[role=status]')?.getBoundingClientRect().height <= 1 && !document.querySelector('[role=listbox]')`)
    req('node:fs').writeFileSync(dir + '/empty-actions.png', await require('./capture-view.cjs')(bar))
    await bar.executeJavaScript(`document.querySelector('[aria-label="Exit action search"]').click()`)
    await until(() => bar.executeJavaScript(`document.activeElement?.getAttribute('aria-label') === 'Search or Enter URL' && !document.activeElement.value`))
    checks.privateRowsRestored = await bar.executeJavaScript(`document.querySelectorAll('[role=option]').length === 4 && document.body.innerText.includes('Third-party cookies')`)
    await bar.insertText('window')
    await until(() => bar.executeJavaScript('document.querySelectorAll("[data-cmd-index]").length >= 5'))
    for (let i = 0; i < 4; i++) await bar.executeJavaScript('document.activeElement.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true, cancelable: true }))')
    await until(() => bar.executeJavaScript(`!!document.querySelector('[data-cmd-index="4"][aria-selected="true"]')`))
    const selectedVisible = () => bar.executeJavaScript(`(() => {
      const list = document.querySelector('[role=listbox]').getBoundingClientRect()
      const row = document.querySelector('[data-cmd-index="4"][aria-selected="true"]')?.getBoundingClientRect()
      return !!row && list.height < 250 && row.top >= list.top - 1 && row.bottom <= list.bottom + 1
    })()`)
    await showInfo(bar)
    checks.infoFocus = await bar.executeJavaScript('document.activeElement === originalInput')
    checks.infoSelected = await selectedVisible()
    inc.setSize(640, 620)
    await until(() => bar.executeJavaScript('innerHeight === 620 && document.querySelector("[role=listbox]").clientHeight === 250'))
    inc.setSize(640, 420)
    await until(() => bar.executeJavaScript('innerHeight === 420 && document.querySelector("[role=listbox]").clientHeight < 250'))
    checks.infoResized = await selectedVisible()
    await bar.executeJavaScript('originalInput.select()')
    await bar.insertText('window')
    checks.smallInfo = await bar.executeJavaScript(`(() => {
      const group = document.querySelector('[aria-label="Incognito search"]')
      const rect = group.getBoundingClientRect()
      return rect.bottom <= innerHeight && rect.top >= document.querySelector('[role=listbox]').getBoundingClientRect().bottom &&
        [...group.querySelectorAll('button')].every(el => el.getBoundingClientRect().right <= rect.right)
    })()`)
    req('node:fs').writeFileSync(dir + '/search-info.png', await require('./capture-view.cjs')(bar))
    await press(bar, 'Dismiss')
    await until(() => bar.executeJavaScript(`!document.querySelector('[aria-label="Incognito search"]')`))
    checks.infoDismiss = await bar.executeJavaScript(`document.activeElement === originalInput && originalInput.value === "window" && !document.querySelector('[aria-label="About Incognito search"]')`)
    inc.setSize(...size)
    await run('overlay.close')
    const marker = { origin: base, permission: 'geolocation', setting: 'block' }
    const hasMarker = async (wc) => (await invoke(wc, 'browser.permissions')).some(p => p.origin === base && p.permission === marker.permission && p.setting === 'block')
    await run('browser.setPermission', marker)
    checks.privateSettings = await hasMarker(priv) && await hasMarker(bar) && !(await hasMarker(shell))
    const id = await run('tab.new', { url: base + '/private-marker' })
    const page = await loaded(priv, id, '/private-marker')
    checks.uiPartition = !priv.session.isPersistent() && bar.session === priv.session && priv.session !== page.session && priv.session !== shell.session
    checks.partition = !page.session.isPersistent() && page.session !== regular.session && !page.session.extensions.getAllExtensions().length
    checks.noPrivateNotifications = await page.executeJavaScript(`(async () => Notification.permission === 'default' &&
      (await navigator.permissions.query({name:'notifications'})).state === 'prompt' &&
      (await Notification.requestPermission()) === 'denied' && Notification.permission === 'denied')()`, true)
    checks.clean = await page.executeJavaScript('!localStorage.marker && !document.cookie')
    await page.executeJavaScript('localStorage.marker="private";document.cookie="test=private"')
    // ArcMod's Incognito "+" opens New Tab at once. Regular windows get the menu.
    await priv.executeJavaScript(`document.querySelector('button[title="New Tab"], button[title="New…"]').click()`)
    await wait(300)
    checks.plus = await priv.executeJavaScript(`!document.querySelector('body > div.fixed')`) && await until(() => bar.executeJavaScript(`document.activeElement?.getAttribute('aria-label') === 'Search or Enter URL' && !document.activeElement.value`))
    await run('overlay.close')
    await run('command.run', { id: 'zoom.in' })
    await run('site.toggleDevMode', { tabId: id })
    await run('site.setPermission', { tabId: id, permission: 'popups', setting: 'allow' })
    const allowed = async (wc, tabId) => (await invoke(wc, 'site.permissions', { tabId })).some((row) => row.permission === 'popups' && row.setting === 'allow')
    checks.permission = await allowed(priv, id) && !(await allowed(shell, regularId))
    const locationState = () => page.executeJavaScript('navigator.permissions.query({name:"geolocation"}).then(p=>p.state)')
    checks.privateSite = (await locationState()) === 'denied' && (await run('browser.permissions')).some(p => p.origin === base && p.permission === 'popups' && p.setting === 'allow')
    await run('browser.setPermission', { ...marker, setting: 'ask' })
    await until(async () => (await locationState()) === 'prompt')
    await run('browser.setPermission', marker)
    const second = await run('tab.new', { url: base + '/private-marker-two' })
    const child = await loaded(priv, second, '/private-marker-two')
    checks.shared = page.session === child.session && await child.executeJavaScript('localStorage.marker==="private" && document.cookie==="test=private"')
    checks.zoom = child.getZoomFactor() > 1 && regular.getZoomFactor() === 1 && !(await state(shell)).settings.siteZoom['127.0.0.1']
    await run('tabs.move', { tabIds: [id], location: 'today', anchorId: second, index: 0 })
    await run('tab.pin', { tabId: id })
    await run('tab.favorite', { tabId: id })
    const s = await snapshot()
    checks.move = s.tabs[id].location === 'today' && s.tabs[id].order < s.tabs[second].order
    checks.dev = s.windows[inc.id].privateDevMode?.['127.0.0.1'] === false && (await state(shell)).settings.developerModeOnLocalhost
    await run('split.add', { tabId: id, withTabId: second })
    const split = (await snapshot()).tabs[id].splitId
    checks.split = !!split && (await snapshot()).tabs[second].splitId === split && !(await state(shell)).splits[split]
    checks.state = !(await state(shell)).tabs[id] && !s.tabs[regularId] && !(await state(shell)).windows[inc.id] && !s.archive.length && await shell.executeJavaScript('window.leak===false')
    checks.search = !(await main('search.query', { text: 'private-marker' })).some((r) => r.tabId || r.kind === 'history') && !(await run('search.suggest', { text: 'private-marker' })).length
    await run('tab.close', { tabId: second })
    checks.remaining = !!(await snapshot()).tabs[id] && !(await snapshot()).tabs[id].splitId
    const retired = page.session
    const downloads = retired.listenerCount('will-download')
    await run('tab.close', { tabId: id })
    await until(() => inc.isDestroyed())
    checks.privateCleanup = downloads > 0 && retired.listenerCount('will-download') === downloads - 1
    const { win: again, owner: fresh, bar: freshBar } = await incognito()
    checks.freshSettings = !(await hasMarker(fresh)) && !(await hasMarker(shell))
    await showInfo(freshBar)
    await press(freshBar, 'Search Settings…')
    const searchUrl = 'openarc://browser-settings/search'
    const searchPage = await until(() => webContents.getAllWebContents().find(wc => wc.getURL() === searchUrl && !wc.isLoading()))
    const searchTab = Object.values((await state(fresh)).tabs).find(t => t.webContentsId === searchPage.id)
    checks.privateSearchSettings = !searchPage.session.isPersistent() && searchTab?.windowScope === again.id && !(await state(shell)).tabs[searchTab.id]
    const freshId = await invoke(fresh, 'tab.new', { url: base + '/fresh' })
    const clean = await loaded(fresh, freshId, '/fresh')
    checks.reset = clean.getZoomFactor() === 1 && !(await allowed(fresh, freshId)) && await clean.executeJavaScript('!document.cookie && !localStorage.marker')
    again.close()
    await wait(950)
    checks.regularUnchanged = await regular.executeJavaScript('localStorage.marker==="normal" && document.cookie==="test=normal"')
    checks.history = !(await main('history.list', {})).some((r) => r.url.includes('private-marker')) && !(await state(shell)).archive.some((r) => r.url.includes('private-marker'))
    const fs = req('fs')
    checks.disk = !fs.readFileSync(app.getPath('userData') + '/state.json', 'utf8').includes('private-marker')

    // Standalone Preferences still opens the regular Library when only Incognito remains.
    const { win: only, owner: privateShell } = await incognito()
    await invoke(privateShell, 'overlay.close')
    const kept = await invoke(privateShell, 'tab.new', { url: base + '/kept' })
    const keptPage = await loaded(privateShell, kept, '/kept')
    BaseWindow.getAllWindows().find(w => w.contentView.children.some(v => v.webContents === shell)).close()
    await until(() => shell.isDestroyed())
    let preferences
    const hidePreferences = (_event, win) => {
      preferences = win
      win.show = () => {}
    }
    app.once('browser-window-created', hidePreferences)
    try {
      await invoke(privateShell, 'settings.open', { section: 'profiles' })
      const prefs = await until(() => preferences?.webContents)
      const downloadsButton = `Array.from(document.querySelectorAll('button')).find(b => !b.disabled && b.innerText.trim() === 'Downloads')`
      await until(() => prefs.executeJavaScript(`document.body.innerText.includes('Your Profiles') && !!${downloadsButton}`))
      checks.preferencesOnlyPrivate = prefs.session.isPersistent() && !Object.values((await state(prefs)).windows).some(w => w.kind === 'main')
      const { win: reopened, shell: regularShell } = await create(() => prefs.executeJavaScript(`${downloadsButton}.click()`))
      await until(() => regularShell.executeJavaScript(`!!document.querySelector('input[placeholder="Search Downloads…"]') && document.body.innerText.includes('No Downloads Yet')`))
      const normal = await state(regularShell)
      const after = await state(privateShell)
      checks.preferencesDownloads = normal.windows[reopened.id]?.kind === 'main' && !normal.tabs[kept] && !normal.windows[only.id]
      checks.preferencesPrivateUnchanged = Object.keys(after.tabs).length === 1 && after.windows[only.id]?.focusedTabId === kept &&
        !keptPage.isDestroyed() && after.tabs[kept]?.webContentsId === keptPage.id && keptPage.getURL() === base + '/kept'
    } finally {
      app.removeListener('browser-window-created', hidePreferences)
      if (preferences && !preferences.isDestroyed()) preferences.close()
      if (!only.isDestroyed()) only.close()
    }
    return { checks, failed: Object.keys(checks).filter((key) => !checks[key]) }
  } finally {
    server.close()
  }
}
