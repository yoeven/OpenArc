// Run via main-eval.mjs in a fresh, isolated OpenArc instance.
module.exports = async (require) => {
  const { app, BaseWindow, Menu, webContents } = require('electron')
  if (app.isPackaged || !app.commandLine.hasSwitch('user-data-dir') || !app.commandLine.hasSwitch('oa-isolated-test') || !app.commandLine.hasSwitch('use-mock-keychain') || !process.env.OA_TEST_WINDOW) throw Error('must isolate')
  const shell = webContents.getAllWebContents().find((wc) => wc.getURL().includes('view=shell'))
  const act = (...args) => shell.executeJavaScript('window.openarc.invoke(...' + JSON.stringify(args) + ')')
  const state = () => act('state.get')
  const command = (id, arg) => act('command.run', { id, arg })
  const initial = await state()
  if (Object.keys(initial.windows).length !== 1 || Object.keys(initial.tabs).length || Object.keys(initial.folders).length) throw Error('must start blank')
  const [winId] = Object.keys(initial.windows)
  const spaceId = initial.windows[winId].activeSpaceId
  const focused = async () => (await state()).windows[winId].focusedTabId
  const add = () => act('tab.new', { url: 'about:blank' })
  const visible = (selector) => shell.executeJavaScript('!!document.querySelector(' + JSON.stringify(selector) + ')')
  const until = async (test) => {
    for (let i = 0; i < 60; i++) {
      if (await test()) return true
      await new Promise((resolve) => setTimeout(resolve, 50))
    }
    return false
  }
  const checks = {}
  const original = await add()
  await command('tab.duplicate')
  const older = Object.keys((await state()).tabs).find(id => id !== original)
  checks.firstDuplicateBackground = await focused() === original
  await command('tab.duplicate')
  const { tabs } = await state()
  const newer = Object.keys(tabs).find(id => id !== original && id !== older)
  checks.secondDuplicateBackground = await focused() === original
  checks.duplicateAdjacent = tabs[original].order < tabs[newer]?.order && tabs[newer]?.order < tabs[older]?.order
  await act('tab.activate', { tabId: newer })

  const root = await act('folder.new', { spaceId, name: 'Projects' })
  const child = await act('folder.new', { spaceId, parentId: root, name: 'Tests', tabIds: [original] })
  await act('folder.move', { folderId: root, parentId: child, spaceId, index: 0 })
  const nested = await state()
  checks.cycleRejected = nested.folders[root].parentId === null && nested.folders[child].parentId === root
  const folderRow = '[data-folder-row="' + child + '"]'
  const activeRow = '[data-tab-row="' + newer + '"]'
  await act('folder.toggle', { folderId: child, open: false })
  await act('folder.toggle', { folderId: root, open: false })
  await command('tab.pinTo', { spaceId, folderId: child })
  const pinned = await state()
  checks.pinToNested = pinned.tabs[newer]?.folderId === child && pinned.folders[root].open && pinned.folders[child].open && await until(() => visible(folderRow))
  await act('space.togglePinned', { spaceId, open: false })
  checks.collapsedKeepsActive = await until(async () => !(await visible(folderRow)) && await visible(activeRow))
  await command('folder.open', child)
  checks.revealCollapsedFolder = await until(() => visible(folderRow))
  await act('folder.delete', { folderId: root })
  const deleted = await state()
  checks.deleteTree = !deleted.folders[root] && !deleted.folders[child] && !deleted.tabs[original] && !deleted.tabs[newer] && !!deleted.tabs[older]
  await act('tab.undo')
  const restored = await state()
  checks.undoTree = restored.folders[child]?.parentId === root && [original, newer].every((id) => restored.tabs[id]?.folderId === child)
  await act('tab.redo')
  const redone = await state()
  checks.redoTree = !redone.tabs[original] && !redone.folders[root] && !redone.folders[child]

  const left = await add()
  const middle = await add()
  const right = await add()
  const base = await add()
  await act('split.addMany', { tabId: base, tabIds: [left, middle], position: 'start', direction: 'column' })
  const splitId = (await state()).tabs[base].splitId
  await act('split.add', { tabId: base, withTabId: right, position: 'end' })
  await act('split.add', { tabId: base, withTabId: older, position: 'end' })
  const four = await state()
  const order = [left, middle, base, right]
  checks.paneOrderAndLimit = four.splits[splitId]?.tabIds.join() === order.join() && !four.tabs[older]?.splitId
  const ui = (kind, id) => webContents.getAllWebContents().find(wc => {
    const query = URL.parse(wc.getURL())?.searchParams
    return query?.get('view') === kind && query.get('windowId') === String(id)
  })
  const shiftReturn = async (url, full = false) => {
    const bar = ui('overlay', winId)
    await command('tab.new')
    if (!await until(() => bar.executeJavaScript('document.activeElement.tagName === "INPUT" && !document.activeElement.value'))) throw Error('Picker did not open')
    await bar.insertText(url)
    if (!await until(() => bar.executeJavaScript('document.activeElement?.value === ' + JSON.stringify(url)))) throw Error('Picker did not accept input')
    bar.debugger.attach('1.3')
    try {
      for (const type of ['rawKeyDown', 'keyUp']) {
        await bar.debugger.sendCommand('Input.dispatchKeyEvent', { type, key: 'Enter', code: 'Enter', modifiers: 8, windowsVirtualKeyCode: 13 })
      }
    } finally {
      bar.debugger.detach()
    }
    // An offscreen view can retain the exiting React tree until it is attached again.
    const attached = () => BaseWindow.fromId(Number(winId)).contentView.children.some(v => v.webContents === bar && v.getVisible())
    if (full) {
      await new Promise(resolve => setTimeout(resolve, 280))
      checks.fullSplitDraft = attached() && await bar.executeJavaScript('document.activeElement?.value === ' + JSON.stringify(url))
      const rejected = await state()
      if (attached()) await act('overlay.close')
      return rejected
    }
    if (!await until(() => !attached())) throw Error('Picker did not detach for ' + url)
    return state()
  }
  await act('settings.update', { searchSuggestions: false })
  const rejected = await shiftReturn('about:blank#overflow', true)
  checks.noFifthTab = Object.keys(rejected.tabs).length === Object.keys(four.tabs).length && rejected.splits[splitId]?.tabIds.join() === order.join()
  await act('split.resize', { splitId, sizes: [0.1, 0.2, 0.3, 0.4] })
  await act('split.rename', { splitId, title: ' Review ' })
  await act('split.setDirection', { splitId, direction: 'row' })
  await command('split.focus', 2)
  checks.focusSecond = await focused() === middle
  await act('split.remove', { tabId: middle })
  const remaining = (await state()).splits[splitId]
  checks.detachPane = await focused() === middle && remaining?.tabIds.join() === [left, base, right].join()
  checks.retainGeometry = remaining?.title === 'Review' && remaining.direction === 'row' && [0.125, 0.375, 0.5].every((value, i) => Math.abs(remaining.sizes[i] - value) < 1e-6)
  await act('split.expand', { tabId: base })
  const expanded = await state()
  checks.expandPane = !expanded.splits[splitId] && order.every((id) => expanded.tabs[id]?.splitId === null) && await focused() === base
  const accepted = await shiftReturn('about:blank#accepted')
  const added = accepted.windows[winId].focusedTabId
  checks.splitFromBar = accepted.tabs[added]?.url === 'about:blank#accepted' &&
    accepted.splits[accepted.tabs[base].splitId]?.tabIds.join() === [base, added].join()
  await act('split.expand', { tabId: base })

  const otherSpace = await act('space.new', { name: 'Other', icon: '★' })
  const foreign = await add()
  await act('space.activate', { spaceId })
  await act('split.add', { tabId: foreign })
  await act('split.add', { tabId: base, withTabId: foreign })
  await act('split.addMany', { tabId: base, tabIds: [left, foreign], direction: 'row', position: 'end' })
  await act('split.addMany', { tabId: base, tabIds: [left, left], direction: 'row', position: 'end' })
  await act('split.add', { tabId: 'closed-tab' })
  const unchanged = await state()
  checks.noCrossSpace = unchanged.tabs[foreign].spaceId === otherSpace && unchanged.tabs[left].order === accepted.tabs[left].order &&
    Object.keys(unchanged.tabs).length === Object.keys(accepted.tabs).length + 1 && !Object.keys(unchanged.splits).length

  // Exercise the real menu handler without opening a native menu on the desktop.
  const splitLink = page => {
    const originalPopup = Menu.prototype.popup
    let item
    const capture = function () { item = this.items.find(i => i.label === 'Open Link in Split View') }
    try {
      Menu.prototype.popup = capture
      if (Menu.prototype.popup !== capture) throw Error('Menu interception failed')
      page.emit('context-menu', {}, {
        frame: page.mainFrame, x: 1, y: 1, pageURL: page.getURL(), linkURL: 'about:blank#link', linkText: 'Link',
        srcURL: '', mediaType: 'none', mediaFlags: {}, editFlags: {}, selectionText: ''
      })
    } finally {
      Menu.prototype.popup = originalPopup
    }
    if (!item?.enabled) throw Error('Peek link did not offer a split')
    return item
  }
  const checkPeek = async (win, label) => {
    const wc = ui('shell', win.id)
    const invoke = (...args) => wc.executeJavaScript('window.openarc.invoke(...' + JSON.stringify(args) + ')')
    const read = () => invoke('state.get')
    const start = await invoke('tab.new', { url: 'about:blank' })
    if (label === 'private') {
      await invoke('split.add', { tabId: base })
      await act('split.add', { tabId: start })
      checks.crossWindowRejected = !Object.keys((await read()).splits).length && !Object.keys((await state()).splits).length &&
        Object.keys((await read()).tabs).length === 1 && Object.keys((await state()).tabs).length === Object.keys(unchanged.tabs).length + 1
    }
    await invoke('peek.open', { url: 'about:blank#peek' })
    const before = await read()
    const peek = before.windows[win.id].peekTabId
    const page = webContents.fromId(before.tabs[peek].webContentsId)
    if (!await until(() => win.contentView.children.some(v => v.webContents === page && v.getVisible()) && !page.isLoading())) throw Error('Peek did not attach')
    const stale = splitLink(page)
    splitLink(page).click()
    const after = await read()
    const link = after.windows[win.id].focusedTabId
    const pair = after.tabs[peek]?.splitId
    checks[label + 'PeekLink'] = !after.windows[win.id].peekTabId && !after.tabs[start].splitId &&
      after.tabs[peek]?.webContentsId === page.id && !page.isDestroyed() && after.tabs[peek].windowScope === after.tabs[start].windowScope &&
      after.tabs[link]?.url === 'about:blank#link' && after.splits[pair]?.tabIds.join() === [peek, link].join()
    await invoke('tab.close', { tabId: link })
    await invoke('tab.close', { tabId: peek })
    await until(() => page.isDestroyed())
    stale.click()
    const closed = await read()
    checks[label + 'NoOrphans'] = !closed.splits[pair] && !closed.tabs[peek] && !closed.tabs[link] &&
      Object.keys(closed.tabs).length === Object.keys(before.tabs).length - 1
  }
  await checkPeek(BaseWindow.fromId(Number(winId)), 'regular')
  await command('window.incognito')
  const privateWindow = () => BaseWindow.getAllWindows().find(w => String(w.id) !== winId && ui('shell', w.id) && ui('overlay', w.id))
  if (!await until(() => privateWindow() && !ui('overlay', privateWindow().id).isLoadingMainFrame())) throw Error('No private window')
  const inc = privateWindow()
  try {
    await ui('shell', inc.id).executeJavaScript('window.openarc.invoke("overlay.close")')
    await checkPeek(inc, 'private')
  } finally {
    inc.close()
  }
  return { checks, failed: Object.keys(checks).filter((key) => !checks[key]) }
}
