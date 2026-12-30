// Isolated main-process fixture. Intercept the native menu, clipboard and confirmation inside the test process only.
module.exports = async req => {
  const { app, webContents, Menu, clipboard, dialog } = req('electron')
  if (app.isPackaged || !app.commandLine.hasSwitch('user-data-dir') || !process.env.OA_TEST_WINDOW) throw Error('Requires an isolated development instance')
  const shell = webContents.getAllWebContents().find(w => w.getURL().includes('view=shell'))
  const act = (...args) => shell.executeJavaScript('window.openarc.invoke(...' + JSON.stringify(args) + ')')
  const state = () => act('state.get')
  const initial = await state()
  if (Object.keys(initial.windows).length !== 1 || Object.keys(initial.tabs).length || Object.keys(initial.folders).length) throw Error('Start in a single blank window')
  const [winId] = Object.keys(initial.windows)
  const spaceId = initial.windows[winId].activeSpaceId
  const checks = {}
  const popup = Menu.prototype.popup
  const writeText = clipboard.writeText
  const showMessageBox = dialog.showMessageBox
  let last, copied, confirmation, answer
  const capture = function (opts) {
    last = this
    opts?.callback?.()
  }
  const copy = value => { copied = value }
  const ask = (_win, options) => {
    confirmation = options
    return new Promise(resolve => { answer = response => resolve({ response }) })
  }
  const server = req('node:http').createServer((_request, response) => response.writeHead(200, { 'Content-Type': 'text/html' }).end('<title>Mixed menu</title>'))
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  try {
    Menu.prototype.popup = capture
    clipboard.writeText = copy
    dialog.showMessageBox = ask
    if (Menu.prototype.popup !== capture || clipboard.writeText !== copy || dialog.showMessageBox !== ask) throw Error('Unable to intercept native operations safely')
    const base = 'http://127.0.0.1:' + server.address().port
    const add = name => act('tab.new', { url: base + '/' + name })
    const other = await act('space.new', { name: 'Destination' })
    const destinationPage = await add('destination')
    await act('space.activate', { spaceId })
    const keep = await add('keep')
    const root = await act('folder.new', { spaceId, name: 'Root' })
    const child = await act('folder.new', { spaceId, parentId: root, name: 'Child' })
    const leaf = await add('leaf')
    await act('tab.pin', { tabId: leaf, folderId: child })
    const pinned = await add('pinned')
    await act('tab.pin', { tabId: pinned })
    const today = await add('today')
    const ids = [root, child, leaf, pinned, today]
    const menu = async (tabIds = ids) => {
      last = undefined
      await act('tabs.menu', { tabIds })
      if (!last) throw Error('Expected a native selection menu')
      return last.items
    }
    const item = async name => (await menu()).find(i => i.label === name)
    const group = 'New Folder with 5 Items'
    const items = await menu()
    checks.labels = JSON.stringify(items.map(i => i.type === 'separator' ? '-' : i.label)) === JSON.stringify([
      'Copy Links', 'Share 5 Items…', '-', 'Open in Split View', 'Move to', group, '-', 'Delete'
    ])
    checks.enabled = items[1].enabled && !items[3].enabled && items[4].enabled
    items[0].click()
    checks.copyOnce = copied === ['leaf', 'pinned', 'today'].map(path => base + '/' + path).join('\n')
    checks.justFolders = (await menu([root, child])).some(i => i.label === 'New Folder with 2 Items')
    checks.justTabs = (await menu([pinned, today])).some(i => i.label === 'Duplicate')
    const intact = s => s.folders[root]?.spaceId === spaceId && s.folders[root]?.parentId === null && s.folders[child]?.parentId === root &&
      s.tabs[leaf]?.folderId === child && s.tabs[pinned]?.folderId === null && s.tabs[today]?.location === 'today' && !!s.tabs[keep]
    const create = await item(group)
    create.click()
    const grouped = await state()
    const folderId = grouped.folders[root].parentId
    checks.group = !!folderId && grouped.tabs[pinned].folderId === folderId && grouped.tabs[today].folderId === folderId && grouped.tabs[today].location === 'pinned'
    checks.order = grouped.folders[root].order < grouped.tabs[pinned].order && grouped.tabs[pinned].order < grouped.tabs[today].order
    checks.subtree = grouped.folders[child].parentId === root && grouped.tabs[leaf].folderId === child
    await act('tab.undo')
    const undone = await state()
    checks.undoGroup = intact(undone) && !undone.folders[folderId]
    const destination = (await item('Move to')).submenu.items.find(i => i.label.includes('Destination'))
    destination.click()
    const moved = await state()
    checks.move = [root, child].every(id => moved.folders[id].spaceId === other) && [leaf, pinned, today].every(id => moved.tabs[id].spaceId === other)
    await act('tab.undo')
    checks.undoMove = intact(await state())
    await act('tab.activate', { tabId: today })
    const requestDelete = async () => {
      answer = undefined
      const remove = await item('Delete')
      remove.click()
      if (!answer) throw Error('Expected native confirmation for live tabs')
      return answer
    }
    const cancel = await requestDelete()
    checks.safeDefault = confirmation.buttons[confirmation.defaultId] === 'Cancel' && confirmation.cancelId === confirmation.defaultId
    cancel(1)
    checks.cancel = intact(await state())
    const stale = await requestDelete()
    const extra = await act('folder.new', { spaceId, parentId: child })
    stale(0)
    const unchanged = await state()
    checks.stale = intact(unchanged) && !!unchanged.folders[extra]
    await act('tab.undo')
    const accept = await requestDelete()
    accept(0)
    const deleted = await state()
    checks.delete = [root, child].every(id => !deleted.folders[id]) && [leaf, pinned, today].every(id => !deleted.tabs[id]) && !!deleted.tabs[keep]
    checks.focus = deleted.windows[winId].focusedTabId === keep
    await act('tab.undo')
    checks.undoDelete = intact(await state())
    const left = await add('left')
    const right = await add('right')
    await act('split.add', { tabId: left, withTabId: right })
    const splitId = (await state()).tabs[left].splitId
    const splitMenu = async () => {
      last = undefined
      await act('split.menu', { splitId })
      if (!last) throw Error('Expected a native split menu')
      return last.items
    }
    const moveTo = (items, name = 'Destination') => items.find(i => i.label === 'Move to').submenu.items.find(i => i.label.includes(name))
    const matchesSplit = (s, target, panes, sizes) => {
      const split = s.splits[splitId]
      const profile = s.spaces.find(sp => sp.id === target).profileId
      return split?.tabIds.join() === panes.join() && split.sizes.join() === sizes.join() && split.direction === 'column' && split.title === 'Together' &&
        panes.every(id => s.tabs[id]?.spaceId === target && s.tabs[id].profileId === profile && s.tabs[id].splitId === splitId)
    }
    const keptSelection = s => {
      const w = s.windows[winId]
      return w.activeSpaceId === spaceId && w.focusedTabId === keep && w.activeTabBySpace[spaceId] === keep && w.activeTabBySpace[other] === destinationPage
    }
    const moveSplit = async (panes, sizes, active) => {
      const name = 'split' + panes.length
      await act('split.resize', { splitId, sizes })
      await act('tab.activate', { tabId: keep })
      if (active) await act('tab.activate', { tabId: panes.at(-1) })
      const before = await state()
      const moved = s => matchesSplit(s, other, panes, sizes) && keptSelection(s) &&
        panes.every(id => s.tabs[id].location === 'today' && s.tabs[id].webContentsId === before.tabs[id].webContentsId)
      moveTo(await splitMenu()).click()
      checks[name + 'Move'] = moved(await state())
      await act('tab.undo')
      checks[name + 'Undo'] = matchesSplit(await state(), spaceId, panes, sizes)
      await act('tab.redo')
      checks[name + 'Redo'] = moved(await state())
      await act('tab.undo')
    }
    await act('split.rename', { splitId, title: 'Together' })
    await act('split.setDirection', { splitId, direction: 'column' })
    const pair = [left, right]
    const pairSizes = [0.375, 0.625]
    await moveSplit(pair, pairSizes, true)
    for (const [name, otherId, path] of [['tabs', keep, 'keep'], ['mixed', root, 'leaf']]) {
      const rows = await menu([otherId, left])
      rows.find(i => i.label === 'Copy Links').click()
      checks[name + 'SplitCopy'] = copied === [path, 'left', 'right'].map(path => base + '/' + path).join('\n')
      checks[name + 'SplitCount'] = rows.some(i => i.label === 'Share 2 Items…')
      const groupedRows = await menu([otherId, left])
      groupedRows.find(i => i.label === 'New Folder with 2 Items').click()
      const grouped = await state()
      const parent = grouped.tabs[left].folderId
      checks[name + 'SplitGrouped'] = !!parent && grouped.tabs[right].folderId === parent &&
        (otherId === root ? grouped.folders[root].parentId : grouped.tabs[keep].folderId) === parent &&
        grouped.splits[splitId]?.tabIds.join() === [left, right].join()
      await act('tab.undo')
      const back = await state()
      checks[name + 'SplitUndo'] = !back.folders[parent] && [left, right].every(id => back.tabs[id].location === 'today' && back.tabs[id].splitId === splitId)
      const companion = otherId === root ? root : pinned
      moveTo(await menu([companion, left])).click()
      const transferred = await state()
      checks[name + 'SplitMove'] = matchesSplit(transferred, other, pair, pairSizes) && keptSelection(transferred) &&
        (companion === root ? transferred.folders[root].spaceId === other && transferred.tabs[leaf].spaceId === other : transferred.tabs[pinned].spaceId === other)
      await act('tab.undo')
      const restored = await state()
      checks[name + 'SplitMoveUndo'] = intact(restored) && matchesSplit(restored, spaceId, pair, pairSizes)
    }
    const third = await add('third')
    const fourth = await add('fourth')
    await act('split.add', { tabId: left, withTabId: third })
    await act('split.add', { tabId: left, withTabId: fourth })
    checks.paneLimit = (await menu([keep, left])).find(i => i.label === 'Open in Split View')?.enabled === false
    const panes = [left, right, third, fourth]
    const sizes = [0.125, 0.25, 0.25, 0.375]
    await moveSplit(panes, sizes, false)
    const profileId = await act('profile.new', { name: 'Work' })
    const work = await act('space.new', { name: 'Work', profileId })
    await act('space.activate', { spaceId })
    await act('settings.update', { confirmProfileMove: true })
    const overlay = webContents.getAllWebContents().find(w => w.getURL().includes('view=overlay'))
    await overlay.executeJavaScript('window.endWatch = window.openarc.on("overlay", s => { window.move = s?.kind === "moveTab" ? s : null }); true')
    const answerMove = async (ok, during) => {
      const item = moveTo(await splitMenu(), 'Work')
      await overlay.executeJavaScript('window.move = null')
      item.click()
      let request
      for (let i = 0; i < 80; i++) {
        request = await overlay.executeJavaScript('window.move')
        if (request) break
        await new Promise(resolve => setTimeout(resolve, 40))
      }
      if (request?.spaceId !== work || request.count !== panes.length) throw Error('Expected a profile confirmation for the entire split')
      if (during) await during()
      const args = { requestId: request.moveRequestId, ok, dontAsk: false }
      await overlay.executeJavaScript('window.openarc.invoke("tab.answerMove", ' + JSON.stringify(args) + ')')
      return state()
    }
    checks.splitCancel = matchesSplit(await answerMove(false), spaceId, panes, sizes)
    const changed = await answerMove(true, () => act('tab.moveToSpace', { tabId: fourth, spaceId: other }))
    checks.splitChanged = changed.tabs[fourth].spaceId === other && panes.slice(0, 3).every(id => changed.tabs[id].spaceId === spaceId) &&
      changed.splits[splitId]?.tabIds.join() === panes.slice(0, 3).join()
    await act('tab.undo')
    const personal = initial.windows[winId].profileId
    const reassigned = await answerMove(true, () => act('space.update', { spaceId: work, profileId: personal }))
    checks.destinationChanged = matchesSplit(reassigned, spaceId, panes, sizes)
    await act('space.update', { spaceId: work, profileId })
    const approved = await answerMove(true)
    checks.splitProfileMove = matchesSplit(approved, work, panes, sizes) && keptSelection(approved) && panes.every(id => !approved.tabs[id].live)
    await act('tab.undo')
    checks.splitProfileUndo = matchesSplit(await state(), spaceId, panes, sizes)
    await overlay.executeJavaScript('window.endWatch()')

    // A shared Today row can show a different document in each regular window.
    const until = require('./wait-for-startup.cjs')
    const shared = await add('original')
    const loaded = (read, path) => until(path, async () => {
      const wc = webContents.fromId((await read()).tabs[shared]?.webContentsId ?? -1)
      return wc && !wc.isLoading() && wc.getURL() === base + '/' + path && wc
    })
    const original = await loaded(state, 'original')
    await act('command.run', { id: 'window.new' })
    const sibling = await until('second shell', () => webContents.getAllWebContents().find(w => w !== shell && w.getURL().includes('view=shell') && !w.isLoading()))
    const local = (...args) => sibling.executeJavaScript('window.openarc.invoke(...' + JSON.stringify(args) + ')')
    const read = () => local('state.get')
    await local('tab.activate', { tabId: shared })
    if (await loaded(read, 'original') === original) throw Error('Second window did not create a separate document')
    await local('tab.navigate', { tabId: shared, input: base + '/second' })
    const second = await loaded(read, 'second')
    if (original === second || original.getURL() !== base + '/original') throw Error('Expected independent pages')
    const choose = async (name, args, label) => {
      last = undefined
      await local(name, args)
      const row = last?.items.find(i => i.label === label)
      if (!row) throw Error('Missing second-window menu action ' + label)
      return row
    }
    const copyLinks = async (ids, first) => {
      copied = undefined
      const entry = await choose('tabs.menu', { tabIds: ids }, 'Copy Links')
      entry.click()
      return copied === base + '/' + first + '\n' + base + '/second'
    }
    checks.sharedLinks = await copyLinks([keep, shared], 'keep')
    checks.sharedMixedLinks = await copyLinks([root, shared], 'leaf')
    await local('tab.mute', { tabId: shared })
    await choose('tabs.menu', { tabIds: [keep, shared] }, 'Copy Links')
    const unmute = last.items.find(i => i.label === 'Unmute')
    checks.localMuted = !!unmute?.enabled && !!(await read()).tabs[shared].muted && !(await state()).tabs[shared].muted
    if (unmute?.enabled) unmute.click()
    checks.localUnmuted = !(await read()).tabs[shared].muted && !(await state()).tabs[shared].muted

    // Today is newest first, the opposite of object insertion order. Both destination lists prepend.
    const existingFolder = await local('folder.new', { spaceId: other, name: 'Already there' })
    const selected = [leaf, pinned, today, keep]
    const layout = s => selected.map(id => {
      const t = s.tabs[id]
      return [t.spaceId, t.folderId, t.location, t.order]
    })
    const priorLayout = layout(await read())
    const moveSelection = await choose('tabs.menu', { tabIds: selected }, 'Move to')
    moveSelection.submenu.items.find(item => item.label.includes('Destination')).click()
    const inOrder = s => selected.every(id => s.tabs[id].spaceId === other && !s.tabs[id].folderId) &&
      s.tabs[leaf].order < s.tabs[pinned].order && s.tabs[pinned].order < s.folders[existingFolder].order &&
      s.tabs[today].order < s.tabs[keep].order && s.tabs[keep].order < s.tabs[destinationPage].order
    checks.moveOrder = inOrder(await read())
    await local('tab.undo')
    checks.undoMoveOrder = JSON.stringify(layout(await read())) === JSON.stringify(priorLayout)
    await local('tab.redo')
    checks.redoMoveOrder = inOrder(await read())
    await local('tab.undo')

    const partner = await local('tab.new', { url: base + '/partner', background: true })
    await local('split.add', { tabId: shared, withTabId: partner })
    const split = (await read()).tabs[shared].splitId
    const duplicate = await choose('split.menu', { splitId: split }, 'Duplicate')
    const before = (await read()).tabs
    duplicate.click()
    const added = Object.values((await read()).tabs).filter(t => !before[t.id])
    checks.localSplitCopy = added.length === 2 && added.some(t => t.url === base + '/second') && added.some(t => t.url === base + '/partner')
    checks.originalIntact = !original.isDestroyed() && original.getURL() === base + '/original'
    await local('split.remove', { tabId: shared })
    const mixed = { tabIds: [root, shared] }
    const removeLocal = async () => {
      answer = undefined
      const remove = await choose('tabs.menu', mixed, 'Delete')
      remove.click()
      if (!answer) throw Error('Expected a confirmation for second-window delete')
      return answer
    }
    const staleLocal = await removeLocal()
    await local('tab.navigate', { tabId: shared, input: base + '/final' })
    await loaded(read, 'final')
    staleLocal(0)
    checks.staleLocal = !!(await read()).folders[root] && (await read()).tabs[shared]?.url === base + '/final'
    if (checks.staleLocal) {
      // A third window can acquire its own document while the second has the delete sheet.
      const prior = await removeLocal()
      await act('command.run', { id: 'window.new' })
      const third = await until('third shell', () => webContents.getAllWebContents().find(w =>
        w !== shell && w !== sibling && w.getURL().includes('view=shell') && !w.isLoading()))
      const peer = (...args) => third.executeJavaScript('window.openarc.invoke(...' + JSON.stringify(args) + ')')
      await peer('tab.activate', { tabId: shared })
      const copy = await loaded(() => peer('state.get'), 'original')
      prior(0)
      checks.stalePeer = copy !== original && !copy.isDestroyed() && !!(await read()).folders[root]
      if (!checks.stalePeer) throw Error('Stale confirmation closed a newly opened document')
      const confirmed = await removeLocal()
      confirmed(0)
      const archived = await read()
      checks.localArchive = !archived.folders[root] && !archived.tabs[shared] &&
        archived.archive.filter(entry => entry.reopen?.id === shared && entry.url === base + '/final').length === 1
      await local('tab.undo')
      const restored = await read()
      checks.localUndo = !!restored.folders[root] && restored.tabs[shared]?.url === base + '/final'
    }
    return { checks, failed: Object.keys(checks).filter(key => !checks[key]) }
  } finally {
    Menu.prototype.popup = popup
    clipboard.writeText = writeText
    dialog.showMessageBox = showMessageBox
    server.close()
    server.closeAllConnections()
  }
}
