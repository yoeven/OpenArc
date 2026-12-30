// Exercise a shared Favorite across independent blank and selected Spaces in two windows.
module.exports = async (req, dir) => {
  const { app, BaseWindow, webContents, screen } = req('electron')
  if (app.isPackaged || !app.commandLine.hasSwitch('user-data-dir') || !process.env.OA_TEST_WINDOW || !app.dock) throw Error('Requires an isolated macOS development instance')
  const wait = ms => new Promise(resolve => setTimeout(resolve, ms))
  const until = async (predicate, diagnostic) => {
    for (let i = 0; i < 100; i++) {
      const value = await predicate()
      if (value) return value
      await wait(60)
    }
    throw Error('Timed out ' + (diagnostic ? diagnostic() : predicate))
  }
  const ui = (kind, id) => webContents.getAllWebContents().find(wc => {
    const params = URL.parse(wc.getURL())?.searchParams
    return params?.get('view') === kind && (!id || params.get('windowId') === String(id))
  })
  const invoke = (wc, ...args) => wc.executeJavaScript('window.openarc.invoke(...' + JSON.stringify(args) + ')')
  const attached = (win, wc) => win.contentView.children.some(v => v.webContents === wc && v.getVisible() && v.getBounds().width > 0 && v.getBounds().height > 0)
  const shell = ui('shell')
  const source = BaseWindow.getAllWindows().find(win => attached(win, shell))
  const state = () => invoke(shell, 'state.get')
  const initial = await state()
  if (!source || Object.keys(initial.windows).length !== 1 || Object.keys(initial.tabs).length) throw Error('Requires one blank window')
  await invoke(shell, 'settings.update', { searchSuggestions: false })
  const server = req('node:http').createServer((request, response) => {
    response.writeHead(200, { 'Content-Type': 'text/html', 'Cache-Control': 'no-store' })
    response.end('<title>' + request.url + '</title><input>')
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const base = 'http://127.0.0.1:' + server.address().port
  const checks = {}
  const stub = () => {}
  const display = screen.on('display-added', stub)
  display.off('display-added', stub)
  const cursor = display.getCursorScreenPoint
  let secondWindow
  try {
    const first = initial.windows[source.id].activeSpaceId
    const favorite = await invoke(shell, 'tab.new', { url: base + '/source', location: 'favorite' })
    const page = await until(async () => webContents.fromId((await state()).tabs[favorite].webContentsId))
    await until(() => page.getTitle() === '/source' && attached(source, page))
    await page.executeJavaScript('document.querySelector("input").value = "draft"')
    const work = await invoke(shell, 'profile.new', { name: 'Work' })
    const second = await invoke(shell, 'space.new', { name: 'Two', icon: '★', profileId: work })
    await invoke(shell, 'space.activate', { spaceId: first })
    await until(() => attached(source, page))
    await invoke(shell, 'command.run', { id: 'window.new' })
    const win = await until(() => BaseWindow.getAllWindows().find(w => w !== source && w.isVisible() && ui('overlay', w.id)))
    secondWindow = win
    const other = ui('shell', win.id)
    const bar = ui('overlay', win.id)
    const bounds = win.getContentBounds()
    display.getCursorScreenPoint = () => ({ x: bounds.x + 75, y: bounds.y + 210 })
    for (const wc of [other, bar]) {
      wc.debugger.attach('1.3')
      wc.setBackgroundThrottling(false)
    }
    const act = (...args) => invoke(other, ...args)
    const current = async () => (await state()).windows[win.id]
    const visible = wc => attached(win, wc) && wc.executeJavaScript('!!document.elementFromPoint(75, 210)?.closest("[data-sidebar]")')
    const wheel = async (wc, deltaX) => {
      for (const view of [other, bar]) view.send('sidebarPhase', 'begin')
      for (const type of ['mouseMoved', 'mouseWheel']) {
        await wc.debugger.sendCommand('Input.dispatchMouseEvent', { type, x: 75, y: 210, deltaX, deltaY: 0 })
      }
      await wait(350)
      for (const view of [other, bar]) view.send('sidebarPhase', 'end')
      await wait(180)
    }
    const hasDraft = () => !page.isDestroyed() && page.executeJavaScript('document.querySelector("input")?.value === "draft"')
    const owns = async owner => (await state()).windows[source.id].focusedTabId === favorite &&
      attached(owner, page) && !attached(owner === win ? source : win, page) && await hasDraft()
    await until(() => bar.executeJavaScript('document.activeElement.tagName === "INPUT"'))
    await act('overlay.close')
    if (!(await current()).sidebarCollapsed) await act('sidebar.toggle')
    await wait(450)
    checks.blank = !(await current()).focusedTabId && await visible(other) && await owns(source)
    await wheel(other, 55)
    checks.enterWork = (await current()).activeSpaceId === second && await visible(other) && await owns(source)
    const tab = await act('tab.new', { url: base + '/work' })
    const workPage = await until(async () => webContents.fromId((await state()).tabs[tab].webContentsId))
    await until(() => attached(win, workPage) && workPage.getTitle() === '/work')
    await act('layout.edgeHover')
    await wait(400)
    await wheel(bar, -55)
    checks.backToBlank = (await current()).activeSpaceId === first && !(await current()).focusedTabId && await visible(other) && await owns(source)
    const temporary = await act('tab.new', { url: 'about:blank' })
    await wait(300)
    await act('tab.close', { tabId: temporary })
    await wait(400)
    checks.closeFallback = !(await current()).focusedTabId && await visible(other) && await owns(source)
    await wheel(other, 55)
    checks.recalled = (await current()).focusedTabId === tab && attached(win, workPage) && await visible(bar) && await owns(source)
    await wheel(bar, -55)
    await act('tab.activate', { tabId: favorite })
    await wait(500)
    checks.explicitSelection = (await current()).focusedTabId === favorite && await owns(win)
    checks.preview = await shell.executeJavaScript(`!!document.querySelector('[data-slot] img[src^="data:image/jpeg"]')?.naturalWidth`)
    const loaded = req('node:events').once(shell, 'did-finish-load', { signal: AbortSignal.timeout(8000) })
    shell.reload()
    await loaded
    await until(() => shell.executeJavaScript('!!document.querySelector("[data-slot]")'))
    await wait(350)
    checks.previewAfterRecovery = await owns(win) && await shell.executeJavaScript(`!!document.querySelector('[data-slot] img[src^="data:image/jpeg"]')?.naturalWidth`)
    await act('layout.edgeHover')
    await wait(350)
    await wheel(bar, 55)
    checks.leaveShared = (await current()).focusedTabId === tab && attached(win, workPage) && await visible(bar)
    source.emit('focus')
    await wait(300)
    checks.resume = await owns(source) && attached(win, workPage)
    win.emit('focus')
    await wait(300)
    await act('layout.edgeHover')
    await wait(350)
    await wheel(bar, -55)
    checks.noImplicitTransfer = (await current()).activeSpaceId === first && !(await current()).focusedTabId && await visible(other) && await owns(source)
    // Closing a preview in one window must retire it even if another window reopens the same pin.
    const collapsed = (await state()).windows
    if (collapsed[source.id].sidebarCollapsed) await invoke(shell, 'sidebar.toggle')
    if (collapsed[win.id].sidebarCollapsed) await act('sidebar.toggle')
    const folderId = await invoke(shell, 'folder.new', { spaceId: first, name: 'Folded' })
    await invoke(shell, 'folder.toggle', { folderId, open: false })
    const pin = await invoke(shell, 'tab.new', { url: base + '/folded', location: 'pinned', folderId, background: true })
    const pinRow = (wc, name = 'Folded') => wc.executeJavaScript(`(() => {
      const list = document.querySelector('[data-sidebar] [data-space-page="${first}"]')
      const folder = list?.querySelector('[data-folder-row="${folderId}"][aria-expanded="false"][aria-label="${name}"]')
      if (!folder || folder.closest('[inert]')) return
      const rows = list.querySelectorAll('[data-tab-row="${pin}"]')
      if (!rows.length) return 'hidden'
      const row = rows[0]
      if (rows.length !== 1 || row.closest('[inert]') || row.closest('[data-folder-group]')?.dataset.folderGroup !== '${folderId}') return
      return row.getAttribute('aria-current') === 'page' ? 'selected' : 'preview'
    })()`)
    const foldedPage = await until(async () => webContents.fromId((await state()).tabs[pin]?.webContentsId ?? -1))
    await until(async () => foldedPage.getTitle() === '/folded' && await pinRow(shell) === 'hidden' && await pinRow(other) === 'hidden')
    await invoke(shell, 'tab.activate', { tabId: pin })
    await until(async () => attached(source, foldedPage) && await pinRow(shell) === 'selected')
    await invoke(shell, 'tab.activate', { tabId: favorite })
    const background = await current()
    checks.detachedFavoriteStaysLocal = !background.focusedTabId && !background.activeTabBySpace[first]
    await until(async () => await owns(source) && await pinRow(shell) === 'preview', () => 'return to Favorite ' + JSON.stringify(checks))
    checks.localPreview = await pinRow(other) === 'hidden'
    await invoke(shell, 'tab.close', { tabId: pin })
    await until(async () => foldedPage.isDestroyed() && (await state()).tabs[pin]?.live === false && await pinRow(shell) === 'hidden')
    await act('tab.activate', { tabId: pin })
    const reopened = await until(async () => webContents.fromId((await state()).tabs[pin]?.webContentsId ?? -1))
    await until(async () => attached(win, reopened) && reopened.getTitle() === '/folded' && await pinRow(other) === 'selected')
    // Wait for the first shell to render a later patch before checking that its row stayed gone.
    await act('folder.rename', { folderId, name: 'Reopened' })
    checks.previewRetired = await until(() => pinRow(shell, 'Reopened')) === 'hidden'
    checks.previewReopened = await until(() => pinRow(other, 'Reopened')) === 'selected'
    // Neither the Favorite in the source window nor the Work tab is an eligible fallback here.
    const checkFoldedWindows = expected => {
      const role = id => !id ? null : id === favorite ? 'favorite' : id === pin ? 'pin' : id === tab ? 'work' : 'other'
      const selection = w => ({ first: w.activeSpaceId === first, selected: role(w.activeTabBySpace[first]), focused: role(w.focusedTabId), mru: w.mru.map(role) })
      let last
      return until(async () => {
        const s = await state()
        const a = s.windows[source.id]
        const b = s.windows[win.id]
        const draft = await hasDraft()
        const inSource = attached(source, page)
        const inSecond = attached(win, page)
        last = { source: selection(a), second: selection(b), folder: !!s.folders[folderId], pin: !!s.tabs[pin], draft, destroyed: page.isDestroyed(), inSource, inSecond }
        return a.activeSpaceId === first && a.activeTabBySpace[first] === favorite && a.focusedTabId === favorite &&
          b.activeSpaceId === first && b.activeTabBySpace[first] === expected && b.focusedTabId === expected &&
          last.folder === !!expected && last.pin === !!expected && draft && inSource && !inSecond
      }, () => 'folded pin ' + (expected ? 'before' : 'after') + ' deletion ' + JSON.stringify({ ...last, checks }))
    }
    await checkFoldedWindows(pin)
    await act('folder.delete', { folderId })
    await checkFoldedWindows(null)
    if (collapsed[source.id].sidebarCollapsed) await invoke(shell, 'sidebar.toggle')
    if (collapsed[win.id].sidebarCollapsed) await act('sidebar.toggle')

    // Remove from Favorites in the other window without first activating the tab there.
    const sibling = await act('space.new', { name: 'Same profile' })
    const former = await act('tab.new', { url: base + '/former', location: 'favorite' })
    const formerPage = await until(async () => webContents.fromId((await state()).tabs[former].webContentsId))
    await until(() => attached(win, formerPage) && formerPage.getTitle() === '/former')
    const beforeRemoval = await state()
    await invoke(shell, 'tab.unfavorite', { tabId: former })
    const removed = await state()
    const previous = removed.windows[win.id]
    await until(() => !attached(win, formerPage))
    checks.removeOrdinaryFavorite = beforeRemoval.windows[win.id].focusedTabId === former && beforeRemoval.lastSession.activeTabBySpace[sibling] === former &&
      removed.tabs[former].location === 'pinned' && removed.tabs[former].spaceId === first && previous.activeSpaceId === sibling &&
      !previous.focusedTabId && !previous.activeTabBySpace[sibling] && !removed.lastSession.activeTabBySpace[sibling]
    checks.preserveOtherSelections = previous.activeTabBySpace[second] === tab && previous.mru.includes(former) && await owns(source)
    await act('space.activate', { spaceId: first })
    await wait(350)
    // An audio Mini Player can still activate a Favorite from another profile.
    await wheel(other, 55)
    const inWork = (await current()).profileId === work && attached(win, workPage)
    await act('tab.activate', { tabId: favorite })
    await wait(450)
    const after = await current()
    checks.favoriteProfile = inWork && after.focusedTabId === favorite && after.activeSpaceId === first &&
      after.profileId === initial.windows[source.id].profileId && after.activeTabBySpace[second] === tab && await owns(win)
    await until(() => attached(win, page))
    win.close()
    await until(() => win.isDestroyed())
    checks.closed = attached(source, page) && await page.executeJavaScript('document.querySelector("input")?.value === "draft"')
    // A delayed Open as Tab click must not promote a Peek into another profile.
    await invoke(shell, 'peek.open', { url: base + '/peek' })
    const peekId = (await state()).windows[source.id].peekTabId
    const peek = await until(async () => webContents.fromId((await state()).tabs[peekId].webContentsId))
    await until(() => peek.getTitle() === '/peek' && source.contentView.children.some(v => v.webContents === peek && v.getVisible() && v.getBounds().x >= 0 && v.getBounds().width > 0))
    await invoke(shell, 'command.run', { id: 'space.select', arg: 2 })
    await invoke(shell, 'peek.expand')
    await wait(450)
    const switched = await state()
    const target = switched.windows[source.id]
    checks.peekProfile = target.activeSpaceId === second && target.profileId === work && !target.peekTabId && !target.focusedTabId &&
      target.activeTabBySpace[first] === favorite && !switched.tabs[peekId] && peek.isDestroyed() && !attached(source, ui('overlay', source.id))
    await invoke(shell, 'tab.duplicate', { tabId: favorite })
    const copied = await state()
    const currentWindow = copied.windows[source.id]
    const copy = copied.tabs[currentWindow.focusedTabId]
    checks.duplicateProfile = currentWindow.activeSpaceId === first && copy?.spaceId === first && copy.profileId === copied.tabs[favorite].profileId &&
      copy.location === 'today' && copy.url === copied.tabs[favorite].url

    const main = (...args) => invoke(shell, ...args)
    const selected = async () => (await state()).windows[source.id]
    await main('space.activate', { spaceId: sibling })
    await main('tab.activate', { tabId: favorite })
    await until(() => attached(source, page))
    checks.ordinaryFavorite = (await selected()).activeSpaceId === sibling
    await main('space.activate', { spaceId: first })
    await main('split.add', { tabId: copy.id, withTabId: favorite })
    const paired = await state()
    const splitId = paired.tabs[favorite].splitId
    const copyPage = await until(async () => webContents.fromId((await state()).tabs[copy.id].webContentsId))
    await until(() => attached(source, page) && attached(source, copyPage))
    checks.splitAssignment = paired.splits[splitId]?.tabIds.join() === [copy.id, favorite].join() &&
      !paired.windows[source.id].activeTabBySpace[sibling] && !paired.lastSession.activeTabBySpace[sibling]
    await main('space.activate', { spaceId: sibling })
    await until(() => !attached(source, page) && !attached(source, copyPage))
    checks.noImplicitSplit = !(await selected()).focusedTabId
    const empty = await main('tab.new', { url: 'about:blank' })
    await main('tab.close', { tabId: empty })
    await until(async () => !(await state()).tabs[empty])
    const fallback = await selected()
    checks.noSplitFallback = fallback.activeSpaceId === sibling && !fallback.focusedTabId
    await main('tab.duplicate', { tabId: favorite })
    const duplicated = await state()
    const duplicate = Object.values(duplicated.tabs).find(t => !paired.tabs[t.id])
    checks.splitDuplicate = duplicate?.spaceId === first && !duplicated.windows[source.id].focusedTabId
    await main('tab.activate', { tabId: favorite })
    await until(() => attached(source, page) && attached(source, copyPage))
    const routed = await selected()
    checks.splitFavorite = routed.activeSpaceId === first && routed.focusedTabId === favorite &&
      await page.executeJavaScript('document.querySelector("input")?.value === "draft"')
    await main('split.remove', { tabId: copy.id })
    const separated = await state()
    checks.splitEditable = !separated.splits[splitId] && separated.windows[source.id].focusedTabId === copy.id
    await main('tab.favorite', { tabId: copy.id })
    await main('split.add', { tabId: favorite, withTabId: copy.id })
    await main('space.activate', { spaceId: sibling })
    await main('tab.activate', { tabId: favorite })
    const shared = await state()
    const allFavorites = shared.tabs[favorite].splitId
    checks.allFavorites = shared.windows[source.id].activeSpaceId === sibling && shared.splits[allFavorites]?.tabIds.join() === [favorite, copy.id].join()
    await main('tab.unfavorite', { tabId: copy.id })
    await main('space.activate', { spaceId: first })
    await main('tab.unfavorite', { tabId: favorite })
    const pinned = await state()
    checks.removeFavorite = [favorite, copy.id].every(id => pinned.tabs[id].spaceId === sibling && pinned.tabs[id].splitId === allFavorites)
    await main('tab.favorite', { tabId: favorite })
    await main('tabs.move', { tabIds: [favorite, copy.id], spaceId: first, location: 'today', index: 0 })
    const dragged = await state()
    checks.dragFavoriteSplit = dragged.splits[allFavorites]?.tabIds.join() === [favorite, copy.id].join() &&
      [favorite, copy.id].every(id => dragged.tabs[id].spaceId === first && dragged.tabs[id].splitId === allFavorites)
    await main('tab.favorite', { tabId: favorite })
    await main('tab.activate', { tabId: favorite })
    await main('sidebar.move', { ids: [favorite, copy.id], spaceId: first, parentId: null })
    checks.groupFavoriteFocus = (await selected()).focusedTabId === favorite
    return { checks, failed: Object.keys(checks).filter(key => !checks[key]) }
  } finally {
    display.getCursorScreenPoint = cursor
    if (secondWindow && !secondWindow.isDestroyed()) secondWindow.close()
    server.close()
  }
}
