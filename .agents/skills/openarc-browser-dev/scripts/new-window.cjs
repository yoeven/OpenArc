// Exercise both New Window entry points with a live document in the original window.
module.exports = async (req, dir) => {
  const { app, BaseWindow, dialog, Menu, webContents } = req('electron')
  if (app.isPackaged || !app.commandLine.hasSwitch('user-data-dir') || !process.env.OA_TEST_WINDOW || !app.dock) throw Error('Requires an isolated macOS development instance')
  const wait = ms => new Promise(resolve => setTimeout(resolve, ms))
  const until = async (predicate, label = predicate) => {
    for (let i = 0; i < 100; i++) {
      const value = await predicate()
      if (value) return value
      await wait(60)
    }
    throw Error('Timed out ' + label)
  }
  const ui = (kind, id) => webContents.getAllWebContents().find(wc => {
    const params = URL.parse(wc.getURL())?.searchParams
    return params?.get('view') === kind && (!id || params.get('windowId') === String(id))
  })
  const invoke = (wc, ...args) => wc.executeJavaScript('window.openarc.invoke(...' + JSON.stringify(args) + ')')
  const attached = (win, wc) => win.contentView.children.some(v => v.webContents === wc && v.getVisible() && v.getBounds().width > 0 && v.getBounds().height > 0)
  const shell = ui('shell')
  const source = BaseWindow.getAllWindows().find(win => attached(win, shell))
  const state = (owner = shell) => invoke(owner, 'state.get')
  const regular = s => Object.values(s.tabs).filter(tab => tab.windowScope === null)
  const initial = await state()
  if (!source || Object.keys(initial.windows).length !== 1 || regular(initial).length || initial.spaces.length !== 1) throw Error('Requires one blank window with a single Space')
  await invoke(shell, 'settings.update', { searchSuggestions: false })
  const loads = new Map()
  const server = req('node:http').createServer((request, response) => {
    if (request.method === 'GET') loads.set(request.url, (loads.get(request.url) ?? 0) + 1)
    response.writeHead(200, { 'Content-Type': 'text/html', 'Cache-Control': 'no-store' })
    response.end('<title>' + request.url + '</title><input><a href="/child" target="_blank" style="display:block;padding:12px">Child</a>')
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const base = 'http://127.0.0.1:' + server.address().port
  const checks = {}
  const autoOpened = {}
  const blankSidebar = async (win, unpinned) => {
    const owner = ui('shell', win.id)
    const current = (await state(owner)).windows[win.id]
    if (current.focusedTabId || current.sidebarCollapsed !== unpinned) return false
    return owner.executeJavaScript(`(() => {
      const sidebar = document.querySelector('[data-sidebar]')
      const rect = sidebar?.getBoundingClientRect()
      const button = sidebar?.querySelector('button[title^="Toggle Sidebar"]')
      const inset = ${unpinned ? 5 : 0}
      return !!rect && !!button && !button.disabled && rect.left === inset && rect.top === inset &&
        innerHeight - rect.bottom === inset && rect.width > 0 && !document.querySelector('[data-slot]')
    })()`)
  }
  try {
    const id = await invoke(shell, 'tab.new', { url: base + '/source' })
    const page = await until(async () => webContents.fromId((await state()).tabs[id].webContentsId))
    await until(() => page.getTitle() === '/source' && attached(source, page))
    await page.executeJavaScript('document.querySelector("input").value = "unsaved draft"')
    const intact = async () => {
      const s = await state()
      const win = s.windows[source.id]
      return win.activeSpaceId === initial.spaces[0].id && win.focusedTabId === id && win.activeTabBySpace[win.activeSpaceId] === id &&
        !page.isDestroyed() && s.tabs[id]?.webContentsId === page.id && !s.tabs[id].asleep && attached(source, page) &&
        await page.executeJavaScript('document.querySelector("input")?.value === "unsaved draft"')
    }
    for (const method of ['command', 'dock']) {
      const before = await state()
      if (method === 'command') await invoke(shell, 'command.run', { id: 'window.new' })
      else app.dock.getMenu().items.find(item => item.label === 'New Window').click()
      const other = await until(() => BaseWindow.getAllWindows().find(win => win !== source && win.isVisible() && ui('shell', win.id)))
      const newShell = ui('shell', other.id)
      const bar = await until(() => ui('overlay', other.id))
      await wait(450)
      const s = await state(newShell)
      const win = s.windows[other.id]
      checks[method + 'Blank'] = win.kind === 'main' && win.activeSpaceId === before.windows[source.id].activeSpaceId && !win.focusedTabId && !win.activeTabBySpace[win.activeSpaceId] &&
        regular(s).length === regular(before).length && !attached(other, page) &&
        await newShell.executeJavaScript('!document.querySelector("[data-slot]")')
      checks[method + 'Source'] = await intact()
      autoOpened[method] = attached(other, bar) && await bar.executeJavaScript('document.activeElement.tagName === "INPUT"')
      checks[method + 'Picker'] = autoOpened[method] && await blankSidebar(other, false) && await bar.executeJavaScript('document.body.innerText.includes("/source")')
      if (dir && method === 'command') req('node:fs').writeFileSync(dir + '/picker.png', await require('./capture-view.cjs')(bar))
      if (dir && method === 'command') req('node:fs').writeFileSync(dir + '/blank.png', await require('./capture-view.cjs')(newShell))
      if (!autoOpened[method]) await invoke(newShell, 'command.run', { id: 'tab.new' })
      await until(() => bar.executeJavaScript('document.activeElement.tagName === "INPUT" && !document.activeElement.value'))
      const background = await invoke(method === 'command' ? shell : newShell, 'tab.new', { url: base + '/background', background: true })
      await wait(350)
      const after = (await state(newShell)).windows[other.id]
      checks[method + 'Background'] = !after.focusedTabId && !after.activeTabBySpace[after.activeSpaceId] &&
        await newShell.executeJavaScript('!document.querySelector("[data-slot]") && document.querySelector("[data-sidebar]").getBoundingClientRect().x === 0') &&
        await bar.executeJavaScript('document.activeElement.tagName === "INPUT"') && await intact()
      await invoke(shell, 'tab.close', { tabId: background })
      const url = base + '/' + method
      await bar.insertText(url)
      const unpinned = method === 'dock'
      for (const next of unpinned ? [true] : [true, false]) {
        await invoke(newShell, 'command.run', { id: 'sidebar.toggle' })
        await wait(400)
        checks[method + (next ? 'Unpin' : 'Repin')] = await blankSidebar(other, next) && attached(other, bar) &&
          await bar.executeJavaScript('document.activeElement?.value === ' + JSON.stringify(url)) &&
          !(await state()).windows[source.id].sidebarCollapsed && await intact()
        if (dir && next && method === 'command') req('node:fs').writeFileSync(dir + '/blank-unpinned.png', await require('./capture-view.cjs')(newShell))
      }
      await bar.executeJavaScript('document.activeElement.dispatchEvent(new KeyboardEvent("keydown", {key:"Enter", bubbles:true, cancelable:true}))')
      const target = await until(async () => {
        const next = await state(newShell)
        const tab = next.tabs[next.windows[other.id].focusedTabId]
        return tab?.url === url && tab.webContentsId && webContents.fromId(tab.webContentsId)
      })
      await until(() => target.getTitle() === '/' + method && attached(other, target))
      await wait(400)
      const selected = await state(newShell)
      const bounds = other.contentView.children.find(view => view.webContents === target)?.getBounds()
      checks[method + 'SelectedSidebar'] = selected.windows[other.id].sidebarCollapsed === unpinned &&
        bounds?.x === (unpinned ? selected.settings.frameGap ?? 7 : selected.settings.sidebarWidth)
      checks[method + 'Independent'] = target !== page && !attached(source, target) && await intact()
      await invoke(newShell, 'tab.close', { tabId: selected.windows[other.id].focusedTabId })
      await until(() => target.isDestroyed())
      await wait(400)
      checks[method + 'Fallback'] = await blankSidebar(other, unpinned) && await intact()
      let secondPage
      if (method === 'command') {
        const localPage = (owner, tabId, path) => until(async () => {
          const current = await state(ui('shell', owner.id))
          const local = current.windows[owner.id]
          if (local.activeSpaceId !== win.activeSpaceId || local.focusedTabId !== tabId || local.activeTabBySpace[win.activeSpaceId] !== tabId) return
          const wc = webContents.fromId(current.tabs[tabId]?.webContentsId ?? -1)
          return wc && attached(owner, wc) && wc.getTitle() === path && !wc.isLoadingMainFrame() && wc
        }, 'selecting ' + path + ' in ' + (owner === source ? 'original' : 'second') + ' window')
        const clickRow = tabId => until(() => newShell.executeJavaScript(`(() => {
          const row = document.querySelector('[data-sidebar] [data-space-page="${win.activeSpaceId}"] [data-tab-row="${tabId}"]')
          if (!row || row.closest('[inert]')) return false
          row.click()
          return true
        })()`))
        // ArcMod opens a second document for the same Today row. Neither window yields its draft on blur.
        other.emit('focus')
        await invoke(newShell, 'command.run', { id: 'tab.new' })
        await until(() => bar.executeJavaScript(`(() => {
          const row = [...document.querySelectorAll('[data-cmd-index]')].find(el => !el.closest('[inert]') && el.innerText.includes('/source') && el.innerText.includes('Switch to Tab'))
          if (!row) return false
          row.click()
          return true
        })()`))
        secondPage = await localPage(other, id, '/source')
        checks.switchToTab = secondPage !== page && loads.get('/source') === 2 && await intact() &&
          await secondPage.executeJavaScript('document.querySelector("input")?.value === ""')
        await secondPage.executeJavaScript('document.querySelector("input").value = "second draft"')
        const bothDrafts = async () => {
          const current = await state(newShell)
          const local = current.windows[other.id]
          return local.activeSpaceId === win.activeSpaceId && local.focusedTabId === id && local.activeTabBySpace[win.activeSpaceId] === id &&
            regular(current).length === 1 && !secondPage.isDestroyed() && current.tabs[id]?.webContentsId === secondPage.id &&
            attached(other, secondPage) && !attached(other, page) && !attached(source, secondPage) && loads.get('/source') === 2 &&
            await secondPage.executeJavaScript('document.querySelector("input")?.value === "second draft"') && await intact()
        }
        checks.sameRow = await bothDrafts()
        source.setSize(source.getSize()[0] - 20, source.getSize()[1])
        await wait(250)
        checks.resize = await bothDrafts()
        // The desktop-level test windows never take real system focus.
        source.emit('focus')
        await wait(250)
        checks.return = await bothDrafts()
        other.emit('focus')
        await wait(250)
        checks.again = await bothDrafts()
        // Before the next store flush, the shell never sees a different pane layout.
        // Restoring W1's detached page must explicitly request that window's slots.
        page.emit('unresponsive')
        const detached = !attached(source, page) && attached(other, secondPage)
        page.emit('responsive')
        await until(() => attached(source, page), 'original page after a transient stall while the peer has focus')
        checks.backgroundRecovery = detached && await bothDrafts()
        for (const command of [{ id: 'space.select', arg: 1 }, { id: 'space.next' }, { id: 'space.previous' }]) {
          await invoke(newShell, 'command.run', command)
          checks[command.id] = await bothDrafts()
        }
        const away = await invoke(newShell, 'space.new', { name: 'Round trip' })
        await until(() => !attached(other, secondPage))
        const moved = (await state(newShell)).windows[other.id]
        checks.leaveSpace = moved.activeSpaceId === away && !moved.focusedTabId && moved.activeTabBySpace[win.activeSpaceId] === id && await intact()
        await invoke(newShell, 'space.activate', { spaceId: win.activeSpaceId })
        checks.returnSpace = await localPage(other, id, '/source') === secondPage && await bothDrafts()

        // Back and close return to the local document even while another window shows the same row.
        for (const [name, owner, sender, opener] of [['original', source, shell, page], ['second', other, newShell, secondPage]]) {
          owner.emit('focus')
          const point = await opener.executeJavaScript('document.querySelector("a").getBoundingClientRect().toJSON()')
          for (const type of ['mouseMove', 'mouseDown', 'mouseUp']) {
            opener.sendInputEvent({ type, x: Math.round(point.x + 24), y: Math.round(point.y + 20), clickCount: 1, button: 'left' })
          }
          const child = await until(async () => regular(await state(sender)).find(t => t.url === base + '/child'), name + ' child')
          const childPage = await localPage(owner, child.id, '/child')
          checks[name + 'ChildBack'] = !childPage.navigationHistory.canGoBack() && (await state(sender)).tabs[child.id].canGoBack
          await invoke(sender, 'tab.back', { tabId: child.id })
          await until(() => childPage.isDestroyed(), name + ' child Back')
          checks[name + 'BackDraft'] = await localPage(owner, id, '/source') === opener && await bothDrafts()
        }
        source.emit('focus')
        const plain = await invoke(shell, 'tab.new', { url: base + '/plain' })
        await localPage(source, plain, '/plain')
        await invoke(shell, 'tab.close', { tabId: plain })
        checks.originalCloseDraft = await localPage(source, id, '/source') === page && await bothDrafts()

        const shared = await invoke(shell, 'tab.new', { url: base + '/both' })
        const firstB = await localPage(source, shared, '/both')
        other.emit('focus')
        await clickRow(shared)
        const secondB = await localPage(other, shared, '/both')
        checks.sidebarSelection = firstB !== secondB && attached(source, firstB) && loads.get('/both') === 2 &&
          regular(await state()).length === 2 && regular(await state(newShell)).length === 2
        await invoke(newShell, 'tab.navigate', { tabId: shared, input: base + '/local-only' })
        await localPage(other, shared, '/local-only')
        const secondUrl = base + '/local-only'
        checks.localNavigation = firstB.getURL() === base + '/both' && (await state()).tabs[shared].url === firstB.getURL() &&
          (await state(newShell)).tabs[shared].url === secondUrl && (await state(newShell)).tabs[shared].canGoBack
        // Search exposes the sidebar row once, with this window's document rather than its internal copy ID.
        const tabResults = async (sender, text) => (await invoke(sender, 'search.query', { text, limit: 15 })).filter(r => r.kind === 'tab')
        const localMatches = await tabResults(newShell, 'local-only')
        checks.localMatch = localMatches.length === 1 && localMatches[0].tabId === shared && localMatches[0].url === secondUrl
        checks.originalMatch = !(await tabResults(newShell, '/both')).length && !(await tabResults(shell, 'local-only')).length &&
          (await tabResults(shell, '/both')).some(r => r.tabId === shared && r.url === firstB.getURL())
        const sourceMatches = await tabResults(newShell, '/source')
        checks.noDuplicateMatches = sourceMatches.length === 1 && sourceMatches[0].tabId === id
        await clickRow(id)
        await localPage(other, id, '/source')
        checks.recentLocal = (await tabResults(newShell, '')).some(r => r.tabId === shared && r.url === secondUrl)
        await invoke(newShell, 'command.run', { id: 'tab.new' })
        await until(() => bar.executeJavaScript('document.activeElement?.matches("input[role=combobox]") && !document.activeElement.value'))
        await bar.insertText('local-only')
        await until(() => bar.executeJavaScript(`(() => {
          const rows = [...document.querySelectorAll('[data-cmd-index]')].filter(el => !el.closest('[inert]') && el.innerText.includes('Switch to Tab'))
          if (rows.length !== 1 || !rows[0].innerText.includes('/local-only')) return false
          rows[0].click()
          return true
        })()`), 'one local Switch to Tab row')
        checks.resumeSearch = await localPage(other, shared, '/local-only') === secondB && attached(source, firstB) && loads.get('/local-only') === 1
        await invoke(newShell, 'tab.duplicate', { tabId: shared })
        const copy = regular(await state()).find(tab => tab.url === secondUrl)
        checks.localDuplicate = !!copy && copy.id !== shared && copy.spaceId === win.activeSpaceId
        if (copy) await invoke(newShell, 'tab.close', { tabId: copy.id })
        await invoke(newShell, 'tab.back', { tabId: shared })
        checks.localBack = await localPage(other, shared, '/both') === secondB && attached(source, firstB) &&
          (await state(newShell)).tabs[shared].canGoForward && !(await state()).tabs[shared].canGoForward
        await invoke(newShell, 'tab.forward', { tabId: shared })
        checks.localForward = await localPage(other, shared, '/local-only') === secondB && firstB.getURL() === base + '/both'
        source.emit('focus')
        await invoke(shell, 'command.run', { id: 'tab.close' })
        await until(() => firstB.isDestroyed() && secondB.isDestroyed())
        await until(() => blankSidebar(other, false))
        const closed = await state()
        const peer = await state(newShell)
        const archive = closed.archive.filter(entry => entry.url === base + '/both')
        checks.closeEverywhere = !closed.tabs[shared] && !peer.tabs[shared] && !peer.windows[other.id].activeTabBySpace[win.activeSpaceId] &&
          await intact() && !webContents.getAllWebContents().some(wc => wc.getURL() === base + '/both')
        checks.archiveOnce = archive.length === 1 && archive[0].reopen?.id === shared && archive[0].reason === 'closed'
        other.emit('focus')
        await clickRow(id)
        checks.reselectDraft = await localPage(other, id, '/source') === secondPage && await bothDrafts()

        // Closing from the second window gives that window the fallback, regardless of creation order.
        const fromSecond = await invoke(shell, 'tab.new', { url: base + '/close-second' })
        const primary = await localPage(source, fromSecond, '/close-second')
        await clickRow(fromSecond)
        const sibling = await localPage(other, fromSecond, '/close-second')
        await invoke(newShell, 'command.run', { id: 'tab.close' })
        await until(() => primary.isDestroyed() && sibling.isDestroyed())
        await until(() => blankSidebar(source, false))
        checks.secondFallback = primary !== sibling && await localPage(other, id, '/source') === secondPage &&
          (await state()).archive.filter(entry => entry.reopen?.id === fromSecond).length === 1
        await invoke(shell, 'tab.activate', { tabId: id })
        await until(intact)
        checks.reselectOriginal = await bothDrafts()

        // The menu stays bound to the second window's documents even if focus changes before closing.
        const group = await invoke(shell, 'tab.new', { url: base + '/group' })
        await localPage(source, group, '/group')
        await clickRow(group)
        await localPage(other, group, '/group')
        await invoke(newShell, 'tab.navigate', { tabId: group, input: base + '/group-local' })
        await localPage(other, group, '/group-local')
        const localPin = async () => {
          const row = (await state()).tabs[group]
          return row.savedUrl === base + '/group-local' && row.savedTitle === '/group-local' && row.url === base + '/group'
        }
        await invoke(newShell, 'tab.move', { tabId: group, location: 'pinned', spaceId: win.activeSpaceId, index: 0 })
        checks.draggedLocalPin = await localPin()
        await invoke(newShell, 'tab.undo')
        await invoke(newShell, 'folder.new', { spaceId: win.activeSpaceId, tabIds: [group] })
        checks.groupedLocalPin = await localPin()
        await invoke(newShell, 'tab.undo')
        const extra = await invoke(newShell, 'tab.new', { url: base + '/group-extra', background: true })
        let archiveTabs
        const popup = Menu.prototype.popup
        try {
          Menu.prototype.popup = function (opts) {
            archiveTabs = this.items.find(item => item.label === 'Archive Tabs')
            opts?.callback?.()
          }
          await invoke(newShell, 'tabs.menu', { tabIds: [group, extra] })
        } finally {
          Menu.prototype.popup = popup
        }
        source.emit('focus')
        archiveTabs.click()
        await until(async () => !(await state()).tabs[group], 'archiving selected tabs')
        const archived = (await state()).archive.filter(entry => entry.reopen?.id === group)
        checks.groupArchive = archived.length === 1 && archived[0].url === base + '/group-local' && archived[0].reason === 'manual'
        await until(() => blankSidebar(source, false))
        checks.groupFallback = await localPage(other, id, '/source') === secondPage
        await invoke(newShell, 'tab.undo')
        const restored = await state()
        checks.groupUndo = restored.tabs[group]?.url === base + '/group-local' && restored.tabs[extra]?.url === base + '/group-extra'
        await invoke(newShell, 'tab.redo')
        await invoke(shell, 'tab.activate', { tabId: id })
        await until(intact)
        checks.groupRedo = await bothDrafts()
        // Window close loses only the second document. Closing the shared row here would lose both.
        other.emit('focus')
        await secondPage.executeJavaScript('document.querySelector("input").select()', true)
        await secondPage.insertText('edited second draft')
        await secondPage.executeJavaScript('void (window.onbeforeunload = event => event.preventDefault())')
        const original = dialog.showMessageBoxSync
        const owners = []
        const groupChoices = []
        let discard = false
        try {
          dialog.showMessageBoxSync = (parent, opts) => {
            if (['Close this window?', 'Close this tab in all windows?'].includes(opts?.message)) {
              groupChoices.push(parent === other && opts.defaultId === 0 && opts.cancelId === 0 && opts.buttons[1])
              return discard ? 1 : 0
            }
            if (opts?.message !== 'Leave site?') return original(parent, opts)
            owners.push(parent === other)
            return discard ? 0 : 1
          }
          other.close()
          other.close()
          await until(() => owners.length || other.isDestroyed(), 'second window unload check')
          checks.cancelWindowClose = owners.length === 1 && owners[0] && !other.isDestroyed() && !secondPage.isDestroyed() &&
            attached(other, secondPage) && await secondPage.executeJavaScript('document.querySelector("input").value === "edited second draft"') && await intact()
          // A second edited copy has no unload listener. Probing each page with close()
          // would discard it either before or after a sibling's cancellation.
          const draft = await invoke(shell, 'tab.new', { url: base + '/unprotected' })
          const firstCopy = await localPage(source, draft, '/unprotected')
          other.emit('focus')
          await clickRow(draft)
          const otherCopy = await localPage(other, draft, '/unprotected')
          await otherCopy.executeJavaScript('document.querySelector("input").focus()', true)
          await otherCopy.insertText('keep me')
          const retained = async () => !otherCopy.isDestroyed() && !secondPage.isDestroyed() &&
            await otherCopy.executeJavaScript('document.querySelector("input").value === "keep me"') &&
            await secondPage.executeJavaScript('document.querySelector("input").value === "edited second draft"')
          other.close()
          await until(() => groupChoices.length || other.isDestroyed(), 'multi-document window protection')
          checks.cancelMultipleDrafts = groupChoices[0] === 'Close Window' && await retained()
          await invoke(newShell, 'command.run', { id: 'tab.close' })
          checks.cancelSharedClose = groupChoices[1] === 'Close Tab' && !firstCopy.isDestroyed() && await retained()
          discard = true
          await invoke(newShell, 'command.run', { id: 'tab.close' })
          await until(() => otherCopy.isDestroyed() && firstCopy.isDestroyed(), 'approved shared close')
          checks.discardSharedClose = groupChoices[2] === 'Close Tab' && !secondPage.isDestroyed()
          await invoke(shell, 'tab.activate', { tabId: id })
          await until(intact)
          if (!other.isDestroyed()) other.close()
          await until(() => other.isDestroyed(), 'approved second window close')
          checks.discardWindowDraft = owners.length === 2 && owners.every(Boolean) && await intact()
        } finally {
          dialog.showMessageBoxSync = original
        }
      } else {
        other.close()
        await until(() => other.isDestroyed())
      }
      if (secondPage) {
        await until(() => secondPage.isDestroyed())
        checks.releaseSecondPage = webContents.getAllWebContents().filter(wc => wc.getURL() === base + '/source').length === 1 &&
          !(await state()).archive.some(entry => entry.url === base + '/source')
      }
      checks[method + 'Close'] = await intact()
      const final = await state()
      checks[method + 'Restore'] = final.lastSession.activeTabBySpace[win.activeSpaceId] === id
    }
    const rightId = await invoke(shell, 'tab.new', { url: base + '/right', background: true })
    await invoke(shell, 'split.add', { tabId: id, withTabId: rightId })
    const right = await until(async () => webContents.fromId((await state()).tabs[rightId].webContentsId))
    await until(() => attached(source, page) && attached(source, right))
    if (!(await state()).windows[source.id].sidebarCollapsed) await invoke(shell, 'sidebar.toggle')
    await wait(400)
    await invoke(shell, 'command.run', { id: 'window.new' })
    const win = await until(() => BaseWindow.getAllWindows().find(w => w !== source && w.isVisible() && ui('overlay', w.id)))
    await wait(500)
    const pair = (await state()).windows
    checks.split = attached(source, page) && attached(source, right) && !attached(win, page) && !attached(win, right)
    checks.sidebar = pair[source.id].sidebarCollapsed && await blankSidebar(win, true)
    const otherShell = ui('shell', win.id)
    await invoke(otherShell, 'overlay.close')
    // Split panes share live views. Rapid handoffs must not pile up captures on a stalled pane.
    {
      const capture = page.capturePage
      const image = width => req('electron').nativeImage.createFromBitmap(Buffer.alloc(width * 8, 255), { width, height: 2 })
      let release
      let attempts = 0
      try {
        page.capturePage = () => ++attempts === 1 ? new Promise(resolve => { release = () => resolve(image(2)) }) : Promise.resolve(image(4))
        await invoke(otherShell, 'tab.activate', { tabId: id })
        await until(() => release && attached(win, page) && attached(win, right), 'shared split handoff')
        for (let i = 0; i < 6; i++) {
          source.emit('focus')
          win.emit('focus')
        }
        checks.boundedSharedCapture = attempts === 1 && attached(win, page) && !attached(source, page)
        release()
        const width = await until(() => shell.executeJavaScript(`document.querySelector('[data-slot="${id}"] img')?.naturalWidth`), 'latest shared preview')
        checks.freshSharedCapture = attempts === 2 && width === 4
      } finally {
        page.capturePage = capture
        release?.()
      }
      source.emit('focus')
      await until(() => attached(source, page) && attached(source, right), 'return both shared panes')
      checks.sharedCaptureDraft = await page.executeJavaScript('document.querySelector("input").value === "unsaved draft"')
    }
    await invoke(otherShell, 'space.new', { name: 'New window only' })
    const differentSpace = (await state()).windows[win.id].activeSpaceId
    const originalSpace = pair[source.id].activeSpaceId
    if (differentSpace === originalSpace) throw Error('Second window did not switch Space')
    const create = async (owner, command, kind) => {
      const before = new Set(BaseWindow.getAllWindows())
      await invoke(ui('shell', owner.id), 'command.run', { id: command })
      const fresh = await until(() => BaseWindow.getAllWindows().find(w => !before.has(w) && ui(kind === 'little' ? 'little' : 'shell', w.id) && w.isVisible()))
      const activeShell = ui(kind === 'little' ? 'little' : 'shell', fresh.id)
      const created = await invoke(activeShell, 'state.get')
      if (created.windows[fresh.id]?.kind !== kind) throw Error('Unexpected ' + kind + ' window')
      return fresh
    }
    // A temporary window must not replace the most recently focused regular session.
    for (const [kind, owner, expected] of [['incognito', win, differentSpace], ['little', source, originalSpace]]) {
      owner.emit('focus')
      const transient = await create(owner, kind === 'incognito' ? 'window.incognito' : 'littleArc.open', kind)
      transient.emit('focus')
      const before = new Set(BaseWindow.getAllWindows())
      await invoke(ui(kind === 'little' ? 'little' : 'shell', transient.id), 'command.run', { id: 'window.new' })
      const next = await until(() => BaseWindow.getAllWindows().find(w => !before.has(w) && ui('shell', w.id) && w.isVisible()))
      checks[kind + 'Space'] = (await state()).windows[next.id]?.activeSpaceId === expected
      next.close()
      await until(() => next.isDestroyed())
      checks[kind + 'Restore'] = (await state()).lastSession.activeSpaceId === expected
      transient.close()
      await until(() => transient.isDestroyed())
    }
    win.close()
    await until(() => win.isDestroyed())
    // Simulate fullscreen bounds while closing the last main window. Keep macOS in its current Space.
    const normal = source.getNormalBounds()
    const full = req('electron').screen.getDisplayMatching(normal).bounds
    Object.defineProperties(source, {
      isFullScreen: { value: () => true },
      getBounds: { value: () => full }
    })
    source.close()
    await until(() => source.isDestroyed())
    app.emit('activate')
    const reopened = await until(() => BaseWindow.getAllWindows().find(w => w.isVisible() && ui('shell', w.id)))
    const restored = await invoke(ui('shell', reopened.id), 'state.get')
    const same = req('node:util').isDeepStrictEqual
    checks.normalBoundsAfterFullscreenClose = !same(full, normal) && same(restored.lastSession.bounds, normal) && same(reopened.getNormalBounds(), normal)
    // The app keeps running with no window, and its menu must still work.
    reopened.close()
    await until(() => reopened.isDestroyed())
    const item = (label, items = Menu.getApplicationMenu().items) => {
      for (const entry of items) {
        const found = entry.label === label ? entry : entry.submenu && item(label, entry.submenu.items)
        if (found) return found
      }
    }
    const opened = async (label, view) => {
      if (BaseWindow.getAllWindows().some(w => !w.isDestroyed())) throw Error('Expected no window before ' + label)
      item(label).click()
      const next = await until(() => BaseWindow.getAllWindows().find(w => w.isVisible()), label).catch(() => undefined)
      const result = !!next && await until(() => view(next), label + ' content').then(() => true, () => false)
      for (const w of BaseWindow.getAllWindows()) w.close()
      await until(() => !BaseWindow.getAllWindows().length)
      return result
    }
    const settings = section => () => webContents.getAllWebContents().find(wc => wc.getURL().startsWith('openarc://settings/' + section) && !wc.isLoading())
    const tab = url => async next => {
      const current = ui('shell', next.id) && await state(ui('shell', next.id))
      return current && Object.values(current.tabs).some(t => t.url.startsWith(url))
    }
    checks.menuSettings = await opened('Settings…', settings(''))
    checks.menuImport = await opened('Import from Another Browser…', settings('#import'))
    checks.menuShortcuts = await opened('Keyboard Shortcuts', settings('#shortcuts'))
    checks.menuLittle = await opened('New Little OpenArc Window', next => ui('little', next.id))
    checks.menuHistory = await opened(item('Archive').submenu.items.find(entry => /History/.test(entry.label)).label, tab('openarc://history'))
    checks.menuExtensions = await opened(item('Extensions').submenu.items[0].label, tab('openarc://extensions'))
    const panel = text => async next => ui('shell', next.id)?.executeJavaScript('document.body.innerText.includes(' + JSON.stringify(text) + ')')
    const library = item('Archive').submenu.items
    checks.menuArchive = await opened(library.find(entry => /Archive$/.test(entry.label) && /View|Open|Show/.test(entry.label))?.label ?? library[3].label, panel('Archive'))
    checks.menuDownloads = await opened(library.at(-1).label, panel('Downloads'))
    return { checks, autoOpened, failed: Object.keys(checks).filter(key => !checks[key]) }
  } finally {
    server.close()
  }
}
