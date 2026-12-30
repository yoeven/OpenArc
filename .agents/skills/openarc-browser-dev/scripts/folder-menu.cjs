// Exercise real menu callbacks without opening system menus or writing to the user's clipboard.
module.exports = async req => {
  const { app, Menu, clipboard, webContents } = req('electron')
  if (app.isPackaged || !app.commandLine.hasSwitch('user-data-dir') || !process.env.OA_TEST_WINDOW) throw Error('Requires an isolated development instance')
  const shell = webContents.getAllWebContents().find(w => w.getURL().includes('view=shell'))
  const act = (...args) => shell.executeJavaScript('window.openarc.invoke(...' + JSON.stringify(args) + ')')
  const state = () => act('state.get')
  const start = await state()
  if (Object.keys(start.windows).length !== 1 || Object.keys(start.tabs).length || Object.keys(start.folders).length) throw Error('Start with one blank window')
  const [w] = Object.values(start.windows)
  const spaceId = w.activeSpaceId
  const server = req('node:http').createServer((_request, response) => response.end('<title>Folder test</title>'))
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const base = 'http://127.0.0.1:' + server.address().port
  const add = name => act('tab.new', { url: base + '/' + name })
  const checks = {}
  const popup = Menu.prototype.popup
  const write = clipboard.writeText
  let menu, copied
  const menuFor = async folderId => {
    menu = null
    await act('folder.menu', { folderId })
    if (!menu) throw Error('Expected folder menu')
    return menu.items
  }
  const lookup = (items, label) => items.find(i => i.label === label)
  try {
    const intercept = function (options) {
      menu = this
      options?.callback?.()
    }
    const capture = value => { copied = value }
    Menu.prototype.popup = intercept
    clipboard.writeText = capture
    if (Menu.prototype.popup !== intercept || clipboard.writeText !== capture) throw Error('Cannot intercept menu or clipboard')
    const other = await act('space.new', { name: 'Destination' })
    await act('space.activate', { spaceId })
    const first = await add('first')
    const second = await add('second')
    const third = await add('third')
    const last = await add('last')
    const root = await act('folder.new', { spaceId, name: 'Research & Notes', tabIds: [first] })
    const child = await act('folder.new', { spaceId, parentId: root, name: 'Nested', tabIds: [second, third] })
    await act('tab.pin', { tabId: last, folderId: root })
    await act('tab.rename', { tabId: first, title: 'First page' })
    await act('split.add', { tabId: second, withTabId: third })
    const splitId = (await state()).tabs[second].splitId
    await act('split.rename', { splitId, title: 'Together' })
    await act('folder.toggle', { folderId: child, open: false })
    const empty = await act('folder.new', { spaceId, name: 'Empty' })
    const blank = await menuFor(empty)
    checks.empty = !lookup(blank, 'Copy All Links').enabled && !lookup(blank, 'Share Links…').enabled
    const items = await menuFor(root)
    const labels = items.map(i => i.type === 'separator' ? '-' : i.label.replaceAll('&&', '&'))
    checks.order = labels.join('|') === 'Share Links…|-|New Nested Folder…|Turn “Research & Notes” into Space|Copy All Links|-|Change Icon…|Rename…|-|Duplicate|Move to|-|Delete'
    checks.sharingEnabled = lookup(items, 'Share Links…').enabled
    lookup(items, 'Copy All Links').click()
    checks.copyOrder = copied === ['first', 'second', 'third', 'last'].map(name => base + '/' + name).join('\n')

    lookup(items, 'Duplicate').click()
    const duplicated = await state()
    const folders = Object.values(duplicated.folders)
    const clone = folders.find(f => f.name === 'Research & Notes' && f.id !== root)
    const sub = folders.find(f => f.parentId === clone?.id)
    const pages = Object.values(duplicated.tabs).filter(t => t.folderId === clone?.id || t.folderId === sub?.id)
    checks.position = !!clone && clone.order > duplicated.folders[root].order && clone.order < duplicated.folders[empty].order
    checks.nested = sub?.name === 'Nested' && !sub.open && sub.id !== child
    checks.pins = pages.length === 4 && pages.every(t => !t.live && t.location === 'pinned' && t.savedUrl === t.url) && pages.some(t => t.customTitle === 'First page')
    const split = Object.values(duplicated.splits).find(s => s.id !== splitId)
    checks.split = split?.title === 'Together' && split.tabIds.length === 2 && split.tabIds.every(id => duplicated.tabs[id].folderId === sub?.id)
    await act('tab.undo')
    const undone = await state()
    checks.undoCopy = Object.keys(undone.tabs).length === 4 && Object.keys(undone.folders).length === 3 && !!undone.splits[splitId]

    const move = lookup(await menuFor(root), 'Move to').submenu.items
    checks.destinations = move.length === 1 && move[0].label.endsWith('Destination')
    move[0].click()
    const moved = await state()
    checks.movedTree = moved.folders[root].spaceId === other && moved.folders[child].spaceId === other && Object.values(moved.tabs).every(t => t.spaceId === other)
    checks.moveKeptSplit = moved.tabs[second].splitId === splitId && moved.splits[splitId]?.title === 'Together'
    await act('tab.undo')
    const back = await state()
    checks.undoMove = back.folders[root].spaceId === spaceId && back.tabs[second].splitId === splitId
    const promote = (await menuFor(root)).find(i => i.label?.startsWith('Turn '))
    promote.click()
    const after = await state()
    const target = after.spaces.find(sp => sp.name === 'Research & Notes')
    checks.promoted = target?.profileId === w.profileId && after.windows[w.id].activeSpaceId === target.id && !after.folders[root]
    checks.unwrapped = after.folders[child].parentId === null && after.folders[child].spaceId === target?.id && after.tabs[first].folderId === null &&
      after.tabs[second].folderId === child && Object.values(after.tabs).every(t => t.spaceId === target?.id)
    checks.splitKept = after.splits[after.tabs[second].splitId]?.title === 'Together'
    await act('tab.undo')
    const restored = await state()
    checks.undoPromote = !restored.spaces.some(sp => sp.id === target.id) && restored.windows[w.id].activeSpaceId === spaceId &&
      restored.folders[root]?.spaceId === spaceId && restored.folders[child].parentId === root && restored.tabs[first].folderId === root &&
      restored.tabs[second].splitId === splitId && restored.splits[splitId]?.title === 'Together'
    await act('tab.redo')
    const redone = await state()
    checks.redoPromote = redone.spaces.length === after.spaces.length && redone.spaces.at(-1)?.id === target.id &&
      !redone.folders[root] && redone.folders[child].parentId === null && redone.tabs[first].spaceId === target.id &&
      redone.splits[redone.tabs[second].splitId]?.title === 'Together'
    await act('space.update', { spaceId: target.id, name: 'Renamed after conversion' })
    await act('tab.undo')
    const kept = await state()
    checks.keepEditedSpace = kept.spaces.find(sp => sp.id === target.id)?.name === 'Renamed after conversion' && kept.folders[root]?.spaceId === spaceId
    await act('tab.redo')
    const reused = await state()
    checks.reuseEditedSpace = reused.spaces.length === after.spaces.length && reused.spaces.find(sp => sp.id === target.id)?.name === 'Renamed after conversion' &&
      reused.tabs[first].spaceId === target.id && !reused.folders[root]
    await act('space.activate', { spaceId })
    const nestedMenu = await menuFor(empty)
    lookup(nestedMenu, 'New Nested Folder…').click()
    const newChild = Object.values((await state()).folders).find(f => f.parentId === empty)
    checks.newChild = !!newChild
    lookup(await menuFor(empty), 'Delete').click()
    const removed = await state()
    checks.deleted = !removed.folders[empty] && !removed.folders[newChild?.id] && !!removed.folders[child]
    lookup(nestedMenu, 'Duplicate').click()
    checks.stale = Object.keys((await state()).folders).length === Object.keys(removed.folders).length
    return { checks, labels, failed: Object.keys(checks).filter(k => !checks[k]) }
  } finally {
    Menu.prototype.popup = popup
    clipboard.writeText = write
    server.close()
    server.closeAllConnections()
  }
}
