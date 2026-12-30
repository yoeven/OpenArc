// Trusted Chromium input against the pinned sidebar. Only fixture setup and Undo use the app bridge.
module.exports = async (req, dir) => {
  const { app, webContents } = req('electron')
  if (app.isPackaged || !app.commandLine.hasSwitch('user-data-dir') || !process.env.OA_TEST_WINDOW) throw Error('Requires an isolated development instance')
  const shell = webContents.getAllWebContents().find(w => w.getURL().includes('view=shell'))
  const read = code => shell.executeJavaScript(code)
  const act = (...args) => read('window.openarc.invoke(...' + JSON.stringify(args) + ')')
  const state = () => act('state.get')
  const initial = await state()
  if (Object.keys(initial.windows).length !== 1 || Object.keys(initial.tabs).length || Object.keys(initial.folders).length) throw Error('Start with a blank profile')
  const [win] = Object.values(initial.windows)
  const spaceId = win.activeSpaceId
  await act('settings.update', { sidebarWidth: 246, sidebarPosition: 'left', searchSuggestions: false })
  if (win.sidebarCollapsed) await act('sidebar.toggle')
  const pin = async (title, folderId) => {
    const tabId = await act('tab.new', { url: 'about:blank' })
    await act('tab.rename', { tabId, title })
    await act('tab.pin', { tabId, folderId })
    return tabId
  }
  const a = await pin('First tab')
  const folder = await act('folder.new', { spaceId, name: 'Project' })
  const child = await pin('Nested tab', folder)
  const b = await pin('Second tab')
  const destination = await act('folder.new', { spaceId, name: 'Destination' })
  await act('tab.activate', { tabId: a })
  const CMD = 4
  const SHIFT = 8
  const wait = ms => new Promise(resolve => setTimeout(resolve, ms))
  const until = async test => {
    for (let i = 0; i < 60; i++) {
      if (await test()) return true
      await wait(40)
    }
    return false
  }
  const rows = () => read(`[...document.querySelector('[data-space-page="${spaceId}"]').querySelectorAll('[data-tab-row], [data-folder-row]')].map(el => {
    const r = el.getBoundingClientRect()
    return { id: el.dataset.tabRow || el.dataset.folderRow, active: el.dataset.active === 'true', x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2), top: Math.ceil(r.top), height: r.height }
  })`)
  const same = (actual, expected) => actual.join() === expected.join()
  const order = (...expected) => until(async () => same((await rows()).map(r => r.id), expected))
  const samples = {}
  const checks = {}
  const selected = async (name, ...expected) => {
    checks[name] = await until(async () => {
      samples[name] = (await rows()).filter(r => r.active).map(r => r.id)
      return same(samples[name], expected)
    })
  }
  const point = async (id, before) => {
    const r = (await rows()).find(row => row.id === id)
    if (!r || !r.height) throw Error('Missing row ' + id)
    return { x: r.x, y: before ? r.top + 3 : r.y }
  }
  const mouse = (type, point, buttons, modifiers = 0) => shell.debugger.sendCommand('Input.dispatchMouseEvent', {
    type, ...point, buttons, modifiers, button: type === 'mouseMoved' && !buttons ? 'none' : 'left', clickCount: type === 'mouseMoved' ? 0 : 1
  })
  const click = async (id, modifiers = 0) => {
    const p = await point(id)
    await mouse('mouseMoved', p, 0, modifiers)
    await mouse('mousePressed', p, 1, modifiers)
    await mouse('mouseReleased', p, 0, modifiers)
    await wait(90)
  }
  const escape = async () => {
    for (const type of ['rawKeyDown', 'keyUp']) await shell.debugger.sendCommand('Input.dispatchKeyEvent', { type, key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 })
  }
  const drag = async (from, to, before = false) => {
    const start = await point(from)
    const end = await point(to, before)
    await mouse('mouseMoved', start, 0)
    await mouse('mousePressed', start, 1)
    try {
      await mouse('mouseMoved', { ...start, x: start.x + 10 }, 1)
      await wait(120)
      if (!before) checks.stableDestination = (await point(to)).y === end.y
      for (let i = 1; i <= 10; i++) {
        await mouse('mouseMoved', { x: end.x, y: Math.round(start.y + (end.y - start.y) * i / 10) }, 1)
        await wait(24)
      }
      await wait(110)
    } finally {
      await mouse('mouseReleased', end, 0)
    }
    await wait(420)
  }
  const capture = async name => {
    if (dir) req('node:fs').writeFileSync(dir + '/' + name + '.png', await require('./capture-view.cjs')(shell))
  }
  shell.debugger.attach('1.3')
  try {
    await shell.debugger.sendCommand('Emulation.setFocusEmulationEnabled', { enabled: true })
    checks.initialOrder = await order(a, folder, child, b, destination)
    await wait(450)
    await selected('active', a)
    await click(folder, CMD)
    await selected('commandAddsFolder', a, folder)
    checks.noToggle = (await state()).folders[folder].open
    await click(b, SHIFT)
    await selected('rangeFromFolder', folder, child, b)
    checks.noActivation = (await state()).windows[win.id].focusedTabId === a
    await capture('range')
    await escape()
    await selected('escape', a)
    await click(child, CMD)
    await selected('selectNested', a, child)
    await click(folder)
    checks.closed = await order(a, folder, b, destination)
    await selected('collapseClears', a)
    await wait(220)
    await click(b, SHIFT)
    await selected('skipHidden', a, folder, b)
    await escape()
    await click(folder)
    checks.reopened = await order(a, folder, child, b, destination)
    await wait(350)
    await selected('noStaleSelection', a)
    await click(b)
    await click(folder, CMD)
    await selected('reverseSelection', folder, b)
    await click(folder, CMD)
    await selected('commandRemovesFolder', b)
    await click(folder, CMD)
    await selected('mixedDragReady', folder, b)
    await drag(folder, a, true)
    checks.reorder = await order(folder, child, b, a, destination)
    const reordered = await state()
    checks.treeKept = reordered.tabs[child].folderId === folder && !reordered.tabs[b].folderId && reordered.folders[folder].open
    checks.orderSaved = reordered.folders[folder].order < reordered.tabs[b].order && reordered.tabs[b].order < reordered.tabs[a].order
    await capture('reordered')
    if (checks.reorder) await act('tab.undo')
    checks.undoReorder = await order(a, folder, child, b, destination)
    await wait(350)
    await escape()
    await click(b)
    await click(folder, CMD)
    await selected('dropReady', folder, b)
    await drag(b, destination)
    const dropped = await state()
    checks.mixedDrop = dropped.folders[folder].parentId === destination && dropped.tabs[b].folderId === destination
    checks.dropOrder = dropped.folders[folder].order < dropped.tabs[b].order
    checks.nestedPreserved = dropped.tabs[child].folderId === folder && dropped.folders[folder].open && !dropped.tabs[a].folderId
    checks.noAccidentalEdit = dropped.folders[folder].name === 'Project' && dropped.folders[destination].name === 'Destination' && !await read('!!document.querySelector("[data-folder-row] input, [data-tab-row] input")')
    checks.noSplit = !Object.keys(dropped.splits).length
    await capture('dropped')
    if (checks.mixedDrop) await act('tab.undo')
    checks.undoDrop = await order(a, folder, child, b, destination)
    const companion = await pin('Another nested tab', folder)
    await act('split.add', { tabId: child, withTabId: companion })
    const splitId = (await state()).tabs[child].splitId
    const indent = expected => until(() => read(`(() => {
      const style = getComputedStyle(document.querySelector('[data-split="${splitId}"]') || document.body)
      return parseFloat(style.marginLeft) === 16 && parseFloat(style.marginLeft) + parseFloat(style.paddingLeft) === ${expected}
    })()`))
    checks.nestedSplit = !!splitId && await indent(20)
    await act('split.rename', { splitId, title: 'Pair' })
    checks.nestedNamedSplit = await indent(24)
    await click(folder, CMD)
    checks.selectedFocusedPane = await read(`document.querySelector('[data-split="${splitId}"]')?.dataset.active === 'true'`)
    return { checks, samples, ids: { a, b, folder, child, destination }, failed: Object.keys(checks).filter(key => !checks[key]) }
  } finally {
    if (!shell.isDestroyed() && shell.debugger.isAttached()) shell.debugger.detach()
  }
}
