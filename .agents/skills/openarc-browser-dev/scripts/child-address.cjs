// Part of security.cjs. The opener owns a new window's empty document until a page commits in it.
module.exports = async ({ req, checks, invoke, state, wait, open, shell, webContents, local, held }) => {
  const { app, Menu } = req('electron')
  const fs = req('node:fs')
  const path = req('node:path')
  const until = async (label, read, limit = 6000) => {
    for (const end = Date.now() + limit; Date.now() < end; await wait(50)) {
      const value = await read(await state())
      if (value) return value
    }
    throw Error('Timed out waiting for ' + label)
  }
  const other = local.replace('127.0.0.1', 'localhost')
  const { id, wc } = await open(local)
  const [windowId] = Object.keys((await state()).windows)
  const pill = () => shell.executeJavaScript(`document.querySelector('[data-sidebar] .oa-sidebar-tile [data-address]')?.textContent`)
  await wc.executeJavaScript(`document.body.innerHTML = '<button id=go>Open</button><br><a id=link target=_blank href="${other}never">Link</a><br><a id=inside href="openarc://browser-settings/privacy">Settings</a>'; 0`)
  const click = async (selector, options = {}) => {
    const point = await wc.executeJavaScript(`(() => { const r = document.querySelector('${selector}').getBoundingClientRect(); return { x: Math.round(r.x + 5), y: Math.round(r.y + 6) } })()`)
    for (const type of ['mouseMove', 'mouseDown', 'mouseUp']) wc.sendInputEvent({ type, ...point, button: 'left', clickCount: 1, ...options })
  }
  const launch = async (route, modifiers = []) => {
    const before = (await state()).tabs
    await wc.executeJavaScript(`go.onclick = () => { window.child = window.open('${other}${route}') }; 0`)
    await click('#go', { modifiers })
    const tab = await until(route + ' child', s => Object.values(s.tabs).find(t => !before[t.id]))
    return { tab, page: webContents.fromId(tab.webContentsId) }
  }
  const write = () => wc.executeJavaScript(`child.document.write('<title>Trusted page</title><h1>Written by the opener</h1>'); child.document.body.innerText`)
  const close = async tabId => {
    await invoke('tab.close', { tabId })
    await until('closed child', s => !s.tabs[tabId])
    await invoke('tab.activate', { tabId: id })
    await wait(150)
  }
  const saved = async tabId => JSON.parse(fs.readFileSync(path.join(app.getPath('userData'), 'state.json'), 'utf8')).tabs[tabId]

  const slow = await launch('slow')
  checks.slowPending = slow.tab.url === 'about:blank' && slow.tab.loading
  const loaded = await until('slow page', s => s.tabs[slow.tab.id]?.title === 'Slow page' && s.tabs[slow.tab.id].favicon && s.tabs[slow.tab.id])
  checks.slowAddress = loaded.url === other + 'slow' && loaded.favicon === other + 'icon.png' && await pill() === 'localhost'
  checks.slowHistory = JSON.stringify(await invoke('history.list', { query: 'slow', limit: 20 })).includes(other + 'slow')
  const location = async tabId => (await invoke('site.permissions', { tabId })).find(row => row.permission === 'geolocation')?.setting
  await invoke('site.setPermission', { tabId: slow.tab.id, permission: 'geolocation', setting: 'block' })
  checks.slowPermissions = await location(slow.tab.id) === 'block'
  await close(slow.tab.id)

  for (const route of ['empty', 'never']) for (const background of [false, true]) {
    const key = route + (background ? 'Background' : 'Tab')
    const { tab, page } = await launch(route, background ? ['meta'] : [])
    const early = tab.url
    const written = await write()
    if (background) await invoke('tab.activate', { tabId: tab.id })
    await wait(500)
    const shown = (await state()).tabs[tab.id]
    checks[key + 'Address'] = written === 'Written by the opener' && page.getURL() === '' && early === 'about:blank' && shown.url === 'about:blank' && await pill() === 'about:blank'
    checks[key + 'Permissions'] = await location(tab.id) === 'ask'
    if (route === 'never' && !background) {
      // The request survives for a restart, a copy and a reload, which all load it without the opener.
      const row = await until('saved request', () => saved(tab.id))
      checks.savedRequest = row.url === other + 'never' && !('uncommitted' in row)
      const requests = held.length
      await invoke('tab.duplicate', { tabId: tab.id })
      const copy = await until('duplicate', s => Object.values(s.tabs).find(t => t.id !== tab.id && t.id !== id && t.url === other + 'never'))
      await invoke('tab.activate', { tabId: copy.id })
      checks.duplicateRequest = await until('duplicate request', () => held.length > requests)
      await close(copy.id)
      await invoke('tab.activate', { tabId: tab.id })
      await invoke('tab.reload', { tabId: tab.id })
      checks.reloadRequest = await until('fresh request', s => held.length > requests + 1 && s.tabs[tab.id].url === other + 'never')
    }
    await close(tab.id)
    if (route === 'never' && !background) {
      await invoke('tab.reopenClosed')
      const again = await until('reopened request', s => Object.values(s.tabs).find(t => t.id !== id && t.url === other + 'never'))
      checks.reopenRequest = !!again
      await close(again.id)
    }
  }

  // Nobody can write into a tab without an opener. Its address shows while it loads, as in Chrome.
  const before = (await state()).tabs
  await click('#link')
  const link = await until('link child', s => Object.values(s.tabs).find(t => !before[t.id]))
  await wait(300)
  checks.linkPending = link.url === other + 'never' && await pill() === 'localhost' && !webContents.fromId(link.webContentsId).opener
  await close(link.id)

  // The request stays hidden everywhere else that shows, copies or shares the address of this tab.
  const { BaseWindow, clipboard } = req('electron')
  const overlay = webContents.getAllWebContents().find(page => page.getURL().includes('view=overlay'))
  const field = 'document.querySelector("input[role=combobox]:not([inert] input)")'
  const request = other + 'never'
  const barText = async command => {
    await invoke('command.run', { id: command })
    let value = null
    for (let i = 0; i < 60 && value === null; i++) {
      await wait(50)
      value = await overlay.executeJavaScript(`${field}?.value ?? null`)
    }
    return value
  }
  const closeBar = async () => {
    await invoke('overlay.close')
    await until('closed Command Bar', () => overlay.executeJavaScript('!' + field))
  }
  const popupMenu = Menu.prototype.popup
  const copied = []
  let shownMenu
  clipboard.writeText = async text => { copied.push(text) }
  Menu.prototype.popup = function () { shownMenu = this.items }
  try {
    if (Menu.prototype.popup === popupMenu || await clipboard.writeText('test') || copied.pop() !== 'test') throw Error('Could not isolate menus and the clipboard')
    const { tab: waiting } = await launch('never')
    await wc.executeJavaScript(`child.document.write('<h1>Written by the opener</h1>'); 0`)
    const { showUrlInSidebar, developerModeOnLocalhost } = (await state()).settings
    for (const [key, patch, hide] of [
      ['barNoPill', { showUrlInSidebar: false, developerModeOnLocalhost: false }],
      ['barHiddenSidebar', { showUrlInSidebar: true, developerModeOnLocalhost: false }, true],
      ['barDeveloper', { developerModeOnLocalhost: true }, true]
    ]) {
      await invoke('settings.update', patch)
      if (hide) await invoke('sidebar.toggle')
      await wait(350)
      checks[key] = await barText('tab.openLocation') === ''
      await closeBar()
      if (hide) await invoke('sidebar.toggle')
    }
    await invoke('settings.update', { showUrlInSidebar, developerModeOnLocalhost })
    await wait(350)

    const item = label => shownMenu?.find(entry => entry.label === label)
    await invoke('command.run', { id: 'tab.copyUrl' })
    checks.copyAddress = copied.pop() === 'about:blank'
    await invoke('command.run', { id: 'tab.copyMarkdown' })
    checks.copyMarkdown = copied.pop() === '[about:blank](about:blank)'
    await invoke('tab.menu', { tabId: waiting.id })
    checks.tabMenuShare = !!item('Copy Link') && !item('Share')
    // Site Controls still opens here, but it has no site to act on.
    await invoke('overlay.open', { kind: 'siteControls', tabId: waiting.id, anchor: { x: 20, y: 60, width: 20, height: 20 } })
    const controlsId = await until('Site Controls', () => overlay.executeJavaScript('Number(document.querySelector("[data-scroll-behind]")?.dataset.scrollBehind) || null'))
    const siteAction = action => overlay.executeJavaScript('window.openarc.invoke("site.action", ' + JSON.stringify({ tabId: waiting.id, overlayId: controlsId, action, anchor: { x: 20, y: 60, width: 20, height: 20 } }) + ')')
    await siteAction('menu')
    checks.siteMenu = item('Clear Cookies')?.enabled === false && item('Clear Cache')?.enabled === false
    await siteAction('settings')
    const siteSettings = await until('site settings', s => Object.values(s.tabs).find(t => t.url.startsWith('openarc://browser-settings/privacy/content')))
    checks.siteSettings = siteSettings.url === 'openarc://browser-settings/privacy/content'
    await close(siteSettings.id)
    await invoke('tab.activate', { tabId: waiting.id })
    await invoke('tabs.menu', { tabIds: [id, waiting.id] })
    item('Copy Links').click()
    checks.copyLinks = copied.pop() === local + '\nabout:blank'
    const title = BaseWindow.fromId(Number(windowId)).getTitle()
    checks.windowTitle = !!title && !title.includes('localhost')
    const usage = (await invoke('browser.tabMemory')).tabs.find(row => row.tabId === waiting.id)
    checks.memoryAddress = usage?.url === 'about:blank' && !usage.title.includes('localhost')
    await wc.executeJavaScript(`child.document.title = 'Trusted page'; 0`)
    await until('written title', s => s.tabs[waiting.id].title === 'Trusted page')
    const found = async text => (await invoke('search.query', { text, limit: 15 })).find(row => row.tabId === waiting.id)
    const row = await found('trusted page')
    checks.searchRow = row?.url === 'about:blank' && row.subtitle === 'about:blank' && !await found('localhost')
    await invoke('tab.activate', { tabId: id })
    await barText('tab.new')
    const { activeSpaceId: spaceId, spaceRevision = 0, profileId } = (await state()).windows[windowId]
    const overlayId = await overlay.executeJavaScript('Number(document.querySelector("[data-scroll-behind]").dataset.scrollBehind)')
    await overlay.executeJavaScript('window.openarc.invoke("overlay.choose", ' + JSON.stringify({ kind: 'select', tabId: waiting.id, url: 'about:blank', destination: spaceId, spaceId, spaceRevision, profileId, overlayId }) + ')')
    await wait(300)
    checks.searchSelects = (await state()).windows[windowId].focusedTabId === waiting.id
    if (!checks.searchSelects) await closeBar()

    await invoke('tab.activate', { tabId: waiting.id })
    await invoke('split.add', { tabId: waiting.id, withTabId: id, direction: 'row' })
    const splitId = await until('split', s => s.tabs[waiting.id].splitId)
    await wc.executeJavaScript(`child.document.title = ''; 0`)
    await until('no title', s => !s.tabs[waiting.id].title)
    await invoke('split.menu', { splitId })
    checks.splitMenu = shownMenu.some(entry => entry.label === 'Tab Options') && !shownMenu.some(entry => entry.label.includes('localhost'))
    await invoke('split.remove', { tabId: waiting.id })
    await until('separate tabs', s => !s.tabs[waiting.id].splitId)
    await invoke('folder.new', { spaceId, tabIds: [waiting.id] })
    const folderId = await until('folder', s => s.tabs[waiting.id].folderId)
    await invoke('folder.menu', { folderId })
    item('Copy All Links').click()
    checks.copyFolder = copied.pop() === 'about:blank'
    await invoke('tab.unpin', { tabId: waiting.id })
    await close(waiting.id)
  } finally {
    Menu.prototype.popup = popupMenu
  }

  const opened = []
  const note = (_event, page) => opened.push(page)
  app.on('web-contents-created', note)
  await wc.executeJavaScript(`go.onclick = () => { window.child = window.open('${other}file') }; 0`)
  await click('#go')
  checks.downloadTab = await until('download tab removed', s => s.downloads.some(d => d.url === other + 'file' && d.state === 'completed') && opened.length > 0 && opened.every(page => page.isDestroyed()) && Object.keys(s.tabs).every(tabId => before[tabId]))
  app.off('web-contents-created', note)
  await invoke('tab.activate', { tabId: id })

  await invoke('tab.pin', { tabId: id })
  const { tab: peek } = await launch('empty')
  checks.peekAddress = await write() === 'Written by the opener' && (await state()).windows[windowId].peekTabId === peek.id && (await state()).tabs[peek.id].url === 'about:blank'
  checks.barOverPeek = await barText('tab.openLocation') === ''
  await closeBar()
  await invoke('peek.close')
  await wait(400)

  // A click on these addresses is refused. The menu opens them for the browser, which nothing refuses.
  const popup = Menu.prototype.popup
  let labels
  try {
    Menu.prototype.popup = function () { labels = this.items.map(item => item.label) }
    if (Menu.prototype.popup === popup) throw Error('Could not isolate the context menu')
    const menu = async href => {
      labels = undefined
      await wc.executeJavaScript(`inside.href = ${JSON.stringify(href)}; 0`)
      await click('#inside', { button: 'right' })
      return until('context menu', () => labels)
    }
    const allowed = await menu(other)
    checks.menuWebLink = allowed.includes('Open Link in New Tab') && allowed.includes('Save Link As…')
    checks.menuLocalLink = true
    for (const href of ['openarc://browser-settings/privacy', 'file:///etc/hosts', 'chrome-extension://' + 'a'.repeat(32) + '/page.html']) {
      const items = await menu(href)
      if (items.some(label => /^(Open|Peek|Save) Link/.test(label)) || !items.includes('Copy Link Address')) checks.menuLocalLink = false
    }
  } finally {
    Menu.prototype.popup = popup
  }

  // A website may ask for an extension's icon by name.
  const folder = path.join(app.getPath('userData'), 'icon-extension')
  fs.mkdirSync(folder)
  fs.writeFileSync(path.join(folder, 'icon.png'), Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64'))
  fs.writeFileSync(path.join(folder, 'manifest.json'), JSON.stringify({ name: 'Icon fixture', version: '1', manifest_version: 3, action: { default_icon: 'icon.png' }, icons: { 32: 'icon.png' } }))
  const extension = await wc.session.extensions.loadExtension(folder)
  const { wc: manager } = await open('openarc://extensions/')
  await manager.executeJavaScript('window.openarc.invoke("extension.list")')
  const { icon } = await until('extension row', s => Object.values(s.extensions).flat().find(e => e.id === extension.id && e.icon))
  const loads = (target, url) => target.executeJavaScript(`new Promise(done => { const image = new Image(); image.onload = () => done(true); image.onerror = () => done(false); image.src = ${JSON.stringify(url)} })`)
  checks.iconInBrowser = await loads(shell, icon) && await loads(manager, icon)
  const address = 'crx://extension-icon/' + extension.id + '/32/2'
  checks.iconHidden = !await loads(wc, address) && !await loads(wc, address + '?partition=' + encodeURIComponent('persist:profile-default'))
  await loads(wc, address + '?partition=persist%3Amade-up-by-a-page')
  await wait(200)
  checks.iconSessions = !fs.existsSync(path.join(app.getPath('userData'), 'Partitions', 'made-up-by-a-page'))
  wc.session.extensions.removeExtension(extension.id)
}
