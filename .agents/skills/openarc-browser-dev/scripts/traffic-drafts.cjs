// Exercise URL routing across native windows without sending a real Apple event.
module.exports = async (req, dir) => {
  const { app, webContents, BaseWindow } = req('electron')
  if (app.isPackaged || !process.env.OA_TEST_WINDOW || !['oa-isolated-test', 'user-data-dir', 'use-mock-keychain'].every(k => app.commandLine.hasSwitch(k))) throw Error('Expected isolated browser')
  const open = require('./open-test-window.cjs')
  const wait = ms => new Promise(resolve => setTimeout(resolve, ms))
  const until = async (fn, label) => {
    for (let i = 0; i < 100; i++) {
      const value = await fn()
      if (value) return value
      await wait(50)
    }
    throw Error('Timed out waiting for ' + label)
  }
  const call = (wc, ...args) => wc.executeJavaScript('window.openarc.invoke(...' + JSON.stringify(args) + ')')
  const shell = webContents.getAllWebContents().find(w => w.getURL().includes('view=shell'))
  const invoke = (...args) => call(shell, ...args)
  const first = await invoke('state.get')
  const regular = BaseWindow.getAllWindows().find(w => w.contentView.children.some(v => v.webContents === shell))
  if (Object.keys(first.windows).length !== 1 || Object.keys(first.tabs).length) throw Error('Start with one blank window')
  const checks = {}
  const server = req('node:http').createServer((_q, r) => r.end('<title>Window fixture</title>'))
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const base = 'http://127.0.0.1:' + server.address().port
  const deliver = path => app.emit('open-url', { preventDefault() {} }, base + path)
  const loaded = path => until(async () => {
    const s = await invoke('state.get')
    const rows = Object.values(s.tabs).filter(t => t.url === base + path)
    const tab = rows[0]
    const wc = tab && webContents.fromId(tab.webContentsId ?? -1)
    if (!wc || wc.getTitle() !== 'Window fixture' || wc.isLoading()) return
    const owner = Object.values(s.windows).find(w => w.activeTabBySpace[w.activeSpaceId] === tab.id)
    return { owner, tab, wc, s, count: rows.length }
  }, path)
  const visible = async (wc, owner) => {
    const win = BaseWindow.fromId(owner.id)
    return until(() => {
      const view = win.contentView.children.find(v => v.webContents === wc && v.getVisible())
      return !!view && view.getBounds().width > 100 && view.getBounds().height > 100
    }, 'visible destination view')
  }
  const close = async w => {
    w.close()
    await until(() => w.isDestroyed(), 'window close')
  }
  try {
    const home = first.spaces[0].id
    const profileId = await invoke('profile.new', { name: 'Team' })
    const work = await invoke('space.new', { name: 'Work', icon: '★', profileId })
    const workTab = await invoke('tab.new', { url: base + '/one' })
    const workSession = (await loaded('/one')).wc.session
    await invoke('settings.update', { searchSuggestions: false, openExternalLinksInLittleArc: false, linkRouting: { routes: [
      { mode: 'all', conditions: [{ match: 'contains', value: '/work/' }], destination: 'space:' + work }
    ] } })
    const sibling = await open(req, 'main', () => invoke('app.newWindow', {}))
    await call(sibling.shell, 'overlay.close')
    await call(sibling.shell, 'space.activate', { spaceId: home })
    await call(sibling.shell, 'tab.new', { url: base + '/survivor' })
    const source = await loaded('/survivor')
    const listenerCount = source.wc.listenerCount('tab-updated')
    await source.wc.executeJavaScript('window.fixtureEdit = "unsaved"')
    await close(sibling.win)
    await invoke('tab.activate', { tabId: source.tab.id })
    const again = await loaded('/survivor')
    checks.survivingTab = again.owner?.id === regular.id && again.wc === source.wc &&
      await again.wc.executeJavaScript('window.fixtureEdit === "unsaved"') && await visible(again.wc, again.owner)
    checks.singleRegistration = listenerCount > 0 && again.wc.listenerCount('tab-updated') === listenerCount
    await invoke('space.activate', { spaceId: home })
    const homeAddress = await invoke('tab.new', { url: base + '/editing' })
    await loaded('/editing')
    const picker = webContents.getAllWebContents().find(w => w.getURL().includes('view=overlay') && URL.parse(w.getURL()).searchParams.get('windowId') === String(regular.id))
    const editing = () => regular.contentView.children.some(v => v.webContents === picker && v.getVisible())
    const value = () => picker.executeJavaScript('document.activeElement?.value')
    let prior
    for (const [name, command, path] of [['new', 'tab.new', '/incoming-default'], ['address', 'tab.openLocation', '/work/incoming-address'], ['cleared', 'tab.new', '/work/cleared']]) {
      const original = name === 'address' ? homeAddress : workTab
      await invoke('tab.activate', { tabId: original })
      await invoke('command.run', { id: command })
      await until(async () => editing() && typeof await value() === 'string', name + ' picker')
      const query = 'unfinished ' + name
      await picker.executeJavaScript('document.activeElement.select()')
      await picker.insertText(query)
      await until(async () => await value() === query, name + ' draft')
      const overlayId = await picker.executeJavaScript('Number(document.querySelector("[data-scroll-behind]")?.dataset.scrollBehind)')
      if (!overlayId || overlayId === prior) throw Error('Missing fresh picker ID')
      if (prior) await call(picker, 'overlay.commandDraft', { overlayId: prior, pending: false })
      await invoke('overlay.commandDraft', { overlayId, pending: false })
      prior = overlayId
      if (name === 'cleared') {
        await picker.executeJavaScript("document.activeElement.select(); document.execCommand('delete')")
        await until(async () => await value() === '', 'empty field')
      }
      await wait(160)
      deliver(path)
      const delivery = await loaded(path)
      checks[name + 'Delivery'] = delivery.count === 1 && delivery.owner?.activeSpaceId === work && delivery.wc.session === workSession
      if (name === 'cleared') {
        checks.reuseEmpty = delivery.owner?.id === regular.id && !editing()
      } else {
        checks[name + 'Protection'] = delivery.owner?.id !== regular.id && delivery.s.windows[regular.id].focusedTabId === original &&
          editing() && await value() === query
        if (dir && editing()) req('node:fs').writeFileSync(dir + '/' + name + '-draft.png', await require('./capture-view.cjs')(picker))
      }
      if (delivery.owner && delivery.owner.id !== regular.id) await close(BaseWindow.fromId(delivery.owner.id))
      if (editing()) await invoke('overlay.close')
      await wait(250)
    }
    const key = key => picker.executeJavaScript('document.activeElement.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, cancelable: true, key: ' + JSON.stringify(key) + ' }))')
    const label = () => picker.executeJavaScript('document.activeElement?.getAttribute("aria-label")')
    for (const mode of ['site', 'actions', 'picked', 'exitSite', 'exitActions']) {
      await invoke('tab.activate', { tabId: workTab })
      await invoke('command.run', { id: 'tab.new' })
      await until(async () => editing() && await value() === '', mode + ' new picker')
      const site = mode === 'site' || mode === 'exitSite'
      if (mode === 'picked') {
        await until(() => picker.executeJavaScript('!!document.querySelector("[role=option]")'), 'recent tab')
        await key('ArrowDown')
        await until(value, 'explicit selection')
      } else {
        if (site) await picker.insertText('google')
        await key('Tab')
        await until(async () => await label() === (site ? 'Search Google' : 'Search actions') && await value() === '', mode + ' filter')
      }
      const exited = mode.startsWith('exit')
      if (exited) {
        await key('Backspace')
        await until(async () => await label() === 'Search or Enter URL', mode + ' unfiltered')
      }
      const originalLabel = await label()
      const originalValue = await value()
      await wait(150)
      const path = '/work/' + mode
      deliver(path)
      const result = await loaded(path)
      const delivered = result.count === 1 && result.owner?.activeSpaceId === work && result.wc.session === workSession
      checks[mode] = delivered && (exited
        ? result.owner.id === regular.id && !editing()
        : result.owner.id !== regular.id && result.s.windows[regular.id].focusedTabId === workTab &&
          editing() && await label() === originalLabel && await value() === originalValue)
      if (editing() && dir) req('node:fs').writeFileSync(dir + '/' + mode + '.png', await require('./capture-view.cjs')(picker))
      if (result.owner && result.owner.id !== regular.id) await close(BaseWindow.fromId(result.owner.id))
      if (editing()) await invoke('overlay.close')
      await wait(250)
    }
    await invoke('tab.activate', { tabId: homeAddress })
    if ((await invoke('state.get')).windows[regular.id].sidebarCollapsed) await invoke('sidebar.toggle')
    await wait(300)
    await invoke('command.run', { id: 'tab.rename' })
    const inline = 'document.querySelector(\'[data-tab-row="' + homeAddress + '"] input[aria-label="Rename"]\')'
    await until(() => shell.executeJavaScript(inline + ' === document.activeElement'), 'inline tab rename')
    await shell.executeJavaScript("document.execCommand('insertText', false, 'still editing')")
    await until(() => shell.executeJavaScript(inline + '?.value === "still editing"'), 'inline draft')
    await wait(120)
    await invoke('sidebar.editing', { active: false, editId: 0 })
    await call(picker, 'sidebar.editing', { active: false, editId: 1 })
    deliver('/work/inline')
    const incoming = await loaded('/work/inline')
    checks.inlineProtected = incoming.owner?.id !== regular.id && incoming.wc.session === workSession &&
      incoming.s.windows[regular.id].focusedTabId === homeAddress && await shell.executeJavaScript(inline + '?.value === "still editing"')
    if (dir) req('node:fs').writeFileSync(dir + '/inline.png', await require('./capture-view.cjs')(shell))
    if (incoming.owner && incoming.owner.id !== regular.id) await close(BaseWindow.fromId(incoming.owner.id))
    await shell.executeJavaScript(inline + '?.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }))')
    await wait(180)
    deliver('/work/after-rename')
    const afterRename = await loaded('/work/after-rename')
    checks.inlineReleased = afterRename.owner?.id === regular.id && !afterRename.s.tabs[homeAddress].customTitle
    if (afterRename.owner && afterRename.owner.id !== regular.id) await close(BaseWindow.fromId(afterRename.owner.id))
    await invoke('tab.activate', { tabId: homeAddress })
    await invoke('sidebar.toggle')
    await wait(400)
    const { screen } = req('electron')
    const cursor = screen.getCursorScreenPoint
    const bounds = regular.getContentBounds()
    try {
      screen.getCursorScreenPoint = () => ({ x: bounds.x + 25, y: bounds.y + 120 })
      await invoke('layout.edgeHover')
      const row = '[data-tab-row="' + homeAddress + '"] .oa-tab-label'
      await until(() => picker.executeJavaScript(`!!document.querySelector('${row}')`), 'floating tab')
      await picker.executeJavaScript(`document.querySelector('${row}').dispatchEvent(new MouseEvent('dblclick', { bubbles: true, detail: 2 }))`)
      await until(() => picker.executeJavaScript(inline + ' === document.activeElement'), 'floating rename')
      await picker.insertText('floating edit')
      await until(async () => await value() === 'floating edit', 'floating draft')
      screen.getCursorScreenPoint = () => ({ x: bounds.x + bounds.width / 2, y: bounds.y + 120 })
      await wait(300)
      deliver('/work/floating')
      const floating = await loaded('/work/floating')
      checks.floatingProtected = floating.count === 1 && floating.owner?.id !== regular.id && floating.wc.session === workSession &&
        floating.s.windows[regular.id].focusedTabId === homeAddress && editing() && await value() === 'floating edit'
      if (dir && editing()) req('node:fs').writeFileSync(dir + '/floating.png', await require('./capture-view.cjs')(picker))
      if (floating.owner && floating.owner.id !== regular.id) await close(BaseWindow.fromId(floating.owner.id))
      await key('Enter')
      await until(() => !editing(), 'hover dismissal')
      checks.floatingCommitted = (await invoke('state.get')).tabs[homeAddress].customTitle === 'floating edit'
    } finally {
      screen.getCursorScreenPoint = cursor
    }
    await invoke('sidebar.toggle')
    await wait(300)
    await invoke('tab.activate', { tabId: workTab })
    const target = (await invoke('state.get')).windows[regular.id].focusedTabId
    await invoke('overlay.open', { kind: 'rename', tabId: target })
    await until(async () => editing() && typeof await value() === 'string', 'rename field')
    await picker.insertText('important edit')
    const before = await value()
    deliver('/work/during-rename')
    const rename = await loaded('/work/during-rename')
    checks.rename = rename.owner?.id !== regular.id && rename.wc.session === workSession &&
      editing() && before.includes('important edit') && await value() === before
    if (rename.owner && rename.owner.id !== regular.id) await close(BaseWindow.fromId(rename.owner.id))
    const mini = await open(req, 'little', () => invoke('app.openLittleArc', { url: base + '/transfer' }))
    const transfer = await loaded('/transfer')
    void call(mini.shell, 'little.moveToSpace', { spaceId: work }).catch(() => {})
    await until(() => mini.win.isDestroyed(), 'Little OpenArc transfer')
    const moved = await loaded('/transfer')
    checks.transferDraft = moved.owner?.id !== regular.id && moved.s.windows[regular.id].focusedTabId === target &&
      editing() && await value() === before
    checks.transferPage = moved.count === 1 && moved.owner?.activeSpaceId === work && moved.wc === transfer.wc &&
      moved.wc.session === workSession && await visible(moved.wc, moved.owner)
    if (dir && editing()) req('node:fs').writeFileSync(dir + '/transfer.png', await require('./capture-view.cjs')(picker))
    return { checks, failed: Object.keys(checks).filter(k => !checks[k]) }
  } finally {
    server.close()
    server.closeAllConnections()
  }
}
