// Run with the isolated Electron runner in testing.md.
module.exports = async (req) => {
  const { app, webContents } = req('electron')
  if (app.isPackaged || !app.commandLine.hasSwitch('user-data-dir') || !process.env.OA_TEST_WINDOW) throw Error('Requires an isolated development instance')
  const shell = webContents.getAllWebContents().find(w => w.getURL().includes('view=shell'))
  const act = (...args) => shell.executeJavaScript('window.openarc.invoke(...' + JSON.stringify(args) + ')')
  const state = () => act('state.get')
  const initial = await state()
  if (Object.keys(initial.windows).length !== 1 || Object.keys(initial.tabs).length || Object.keys(initial.folders).length) throw Error('Start in a single blank window')
  const [winId] = Object.keys(initial.windows)
  const spaceId = initial.windows[winId].activeSpaceId
  const add = () => act('tab.new', { url: 'about:blank' })
  const checks = {}
  const keep = await add()
  const first = await add()
  const second = await add()
  const root = await act('folder.new', { spaceId, name: 'Projects' })
  const rename = name => act('folder.rename', { folderId: root, name })
  await rename('')
  await rename('   ')
  checks.preserveName = (await state()).folders[root]?.name === 'Projects'
  await rename('  New & Updated  ')
  await rename('New & Updated')
  await act('folder.toggle', { folderId: root, open: false })
  await act('tab.undo')
  const undo = (await state()).folders[root]
  checks.undoRename = undo?.name === 'Projects' && !undo.open
  await act('tab.redo')
  checks.redoRename = (await state()).folders[root]?.name === 'New & Updated'
  await act('space.togglePinned', { spaceId, open: false })
  const child = await act('folder.new', { spaceId, parentId: root, tabIds: [second, first, second] })
  const grouped = await state()
  checks.revealChild = grouped.spaces.find(sp => sp.id === spaceId)?.pinnedOpen && grouped.folders[root]?.open && grouped.folders[child]?.parentId === root
  checks.dedupedOrder = grouped.tabs[second].folderId === child && grouped.tabs[second].order === 0 && grouped.tabs[first].order === 1
  const subfolder = await act('folder.new', { spaceId, parentId: child })
  const last = await add()
  await act('tab.pin', { tabId: last, folderId: child })
  const pinned = await state()
  checks.pinPlacement = pinned.tabs[last].order > pinned.folders[subfolder].order
  await act('folder.move', { folderId: root, parentId: subfolder, index: 0 })
  checks.noCycle = (await state()).folders[root].parentId === null
  const profileId = await act('profile.new', { name: 'Folder testing' })
  const other = await act('space.new', { name: 'Elsewhere', profileId })
  const otherFolder = await act('folder.new', { spaceId: other })
  checks.missingParent = await act('folder.new', { spaceId, parentId: 'missing' }) === ''
  checks.wrongParent = await act('folder.new', { spaceId, parentId: otherFolder }) === ''
  checks.wrongProfile = await act('folder.new', { spaceId: other, tabIds: [first] }) === ''
  await act('tab.pin', { tabId: keep, spaceId, folderId: otherFolder })
  await act('tab.move', { tabId: keep, location: 'pinned', spaceId, folderId: 'missing', index: 0 })
  await act('folder.move', { folderId: root, parentId: otherFolder, spaceId, index: 0 })
  const untouched = await state()
  checks.invalidTargets = untouched.tabs[keep]?.location === 'today' && untouched.folders[root]?.spaceId === spaceId && untouched.tabs[first]?.folderId === child
  await act('space.activate', { spaceId })
  for (const tabId of [keep, first, second]) await act('tab.activate', { tabId })
  await act('folder.move', { folderId: root, parentId: otherFolder, spaceId: other, index: 0 })
  const moved = await state()
  checks.moveSubtree = [root, child, subfolder].every(id => moved.folders[id]?.spaceId === other) &&
    [first, second, last].every(id => moved.tabs[id]?.spaceId === other && moved.tabs[id].profileId === profileId)
  checks.moveFallback = moved.windows[winId].focusedTabId === keep
  await act('tab.undo')
  const restored = await state()
  checks.undoMove = restored.folders[root].parentId === null && [first, second, last].every(id => restored.tabs[id]?.spaceId === spaceId && restored.tabs[id].folderId === child)
  for (const tabId of [keep, first, second]) await act('tab.activate', { tabId })
  await act('folder.delete', { folderId: root })
  const deleted = await state()
  checks.deleteFallback = deleted.windows[winId].focusedTabId === keep && deleted.windows[winId].activeTabBySpace[spaceId] === keep
  checks.deleteSubtree = [root, child, subfolder].every(id => !deleted.folders[id]) && [first, second, last].every(id => !deleted.tabs[id]) && !!deleted.folders[otherFolder]
  await act('folder.rename', { folderId: child, name: 'Late blur' })
  await act('tab.undo')
  const back = await state()
  checks.undoDelete = back.folders[root]?.name === 'New & Updated' && back.folders[child]?.name === grouped.folders[child]?.name && back.tabs[second]?.folderId === child
  return { checks, failed: Object.keys(checks).filter(key => !checks[key]) }
}
