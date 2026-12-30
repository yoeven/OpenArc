// Trusted Chromium input in both sidebar views. Only the native menu presentation and system cursor are stubbed.
module.exports = async (req, dir) => {
  const { app, BaseWindow, Menu, screen, webContents } = req('electron')
  if (app.isPackaged || !app.commandLine.hasSwitch('user-data-dir') || !process.env.OA_TEST_WINDOW) throw Error('Requires an isolated development instance')
  const ui = name => webContents.getAllWebContents().find(w => w.getURL().includes('view=' + name))
  const shell = ui('shell')
  const overlay = ui('overlay')
  const win = BaseWindow.getAllWindows().find(w => w.contentView.children.some(v => v.webContents === shell))
  const invoke = (...args) => shell.executeJavaScript('window.openarc.invoke(...' + JSON.stringify(args) + ')')
  const state = () => invoke('state.get')
  const initial = await state()
  if (Object.keys(initial.windows).length !== 1 || Object.keys(initial.tabs).length || Object.keys(initial.folders).length) throw Error('Start with a blank profile')
  const spaceId = initial.windows[win.id].activeSpaceId
  await invoke('settings.update', { sidebarWidth: 246, sidebarPosition: 'left', searchSuggestions: false })
  if (initial.windows[win.id].sidebarCollapsed) await invoke('sidebar.toggle')
  const pinned = await invoke('tab.new', { url: 'about:blank' })
  const selected = await invoke('tab.new', { url: 'about:blank' })
  const root = await invoke('folder.new', { spaceId, name: 'Projects' })
  const nested = await invoke('folder.new', { spaceId, name: 'Benchmarks', parentId: root, tabIds: [pinned] })
  const folder = async id => (await state()).folders[id]
  const checks = {}
  const wait = ms => new Promise(resolve => setTimeout(resolve, ms))
  const until = async test => {
    for (let i = 0; i < 60; i++) {
      if (await test()) return true
      await wait(40)
    }
    return false
  }
  const row = id => '[data-folder-row="' + id + '"]'
  let view = shell
  const run = js => view.executeJavaScript(js)
  const exists = selector => run('!!document.querySelector(' + JSON.stringify(selector) + ')')
  const editing = id => exists(row(id) + ' input')
  const point = async (selector, offset = 63) => {
    const pos = await run(`(() => {
      const r = document.querySelector(${JSON.stringify(selector)})?.getBoundingClientRect()
      return r && { x: Math.round(r.x + ${offset}), y: Math.round(r.y + r.height / 2) }
    })()`)
    if (!pos) throw Error('Missing ' + selector)
    return pos
  }
  const mouse = (type, p, button = 'left', clickCount = 1, modifiers = 0) => view.debugger.sendCommand('Input.dispatchMouseEvent', {
    type, ...p, modifiers, clickCount, button, buttons: type === 'mouseReleased' || button === 'none' ? 0 : button === 'right' ? 2 : 1
  })
  const click = async (p, count = 1, modifiers = 0, button = 'left') => {
    await mouse('mouseMoved', p, 'none', 0, modifiers)
    await mouse('mousePressed', p, button, count, modifiers)
    await mouse('mouseReleased', p, button, count, modifiers)
  }
  const disclosure = async (name, open, clicks) => {
    let observed
    const passed = await until(async () => {
      const current = await folder(root)
      observed = await run(`(() => {
        const parent = document.querySelector('${row(root)}')
        const child = document.querySelector('${row(nested)}')
        const r = child?.getBoundingClientRect()
        return {
          expanded: parent?.getAttribute('aria-expanded'),
          editing: !!parent?.querySelector('input'),
          mounted: !!child,
          usable: !!child && !child.closest('[inert]') && child.contains(document.elementFromPoint(r.x + 75, r.y + r.height / 2)),
          clicks: window.folderClicks?.slice(-4)
        }
      })()`)
      observed.open = current.open
      return current.open === open && current.name === 'Projects' && !observed.editing && observed.expanded === String(open) &&
        observed.mounted === open && observed.usable === open && (!clicks || observed.clicks?.length === clicks)
    })
    if (!passed) throw Error(name + ' disclosure failed ' + JSON.stringify(observed))
    checks[name] = true
  }
  const double = async (name, offset, open) => {
    const p = await point(row(root), offset)
    await run('window.folderClicks = []')
    await click(p)
    await click(p, 2)
    await disclosure(name, open, 2)
  }
  const key = async name => {
    for (const type of ['rawKeyDown', 'keyUp']) {
      await view.debugger.sendCommand('Input.dispatchKeyEvent', { type, key: name, code: name, windowsVirtualKeyCode: name === 'Enter' ? 13 : 27 })
    }
  }
  const input = text => view.debugger.sendCommand('Input.insertText', { text })
  const selectedText = () => run(`(() => {
    const el = document.activeElement
    return el instanceof HTMLInputElement && el.value.slice(el.selectionStart, el.selectionEnd)
  })()`)
  const menus = []
  const popup = Menu.prototype.popup
  const rename = async (id, name) => {
    menus.length = 0
    await click(await point(row(id)), 1, 0, 'right')
    await until(() => menus.length)
    await wait(80)
    const item = menus[0]?.items.find(item => item.label === 'Rename…')
    checks[name + 'Menu'] = menus.length === 1 && !!item && !await editing(id)
    if (!item) throw Error('No Rename action on ' + name)
    item.click()
    checks[name + 'Editor'] = await until(() => editing(id))
    if (!checks[name + 'Editor']) throw Error('Missing editor on ' + name)
    const text = (await folder(id)).name
    checks[name + 'Selected'] = await until(async () => await selectedText() === text)
  }
  const capture = async name => {
    if (dir) req('node:fs').writeFileSync(dir + '/' + name + '.png', await require('./capture-view.cjs')(view))
  }
  const listener = () => {}
  const display = screen.on('display-added', listener)
  display.off('display-added', listener)
  const cursor = display.getCursorScreenPoint
  const bounds = win.getContentBounds()
  try {
    display.getCursorScreenPoint = () => ({ x: bounds.x + 90, y: bounds.y + 200 })
    const intercept = function (options) {
      menus.push(this)
      options?.callback?.()
    }
    Menu.prototype.popup = intercept
    if (Menu.prototype.popup !== intercept) throw Error('Cannot intercept native menu safely')
    for (const wc of [shell, overlay]) wc.debugger.attach('1.3')
    await view.debugger.sendCommand('Emulation.setFocusEmulationEnabled', { enabled: true })
    await disclosure('initial', true)
    await run(`void document.addEventListener('click', e => {
      if (window.folderClicks && e.target.closest('${row(root)}')) window.folderClicks.push([e.target.tagName, e.detail])
    }, true)`)
    await wait(420)
    const rootPoint = await point(row(root))
    const blank = { x: rootPoint.x, y: rootPoint.y - 20 }
    await mouse('mousePressed', blank)
    await mouse('mouseMoved', rootPoint)
    await mouse('mouseReleased', rootPoint)
    await wait(350)
    checks.foreignRelease = (await folder(root)).open && !await editing(root)
    if (!checks.foreignRelease) await invoke('folder.toggle', { folderId: root, open: true })
    await click(rootPoint)
    await disclosure('close', false)
    await double('closedLabelTwice', 63, false)
    await double('closedIconTwice', 18, false)
    await click(await point(row(root), 18))
    await disclosure('open', true)
    await double('openLabelTwice', 63, true)
    await double('openIconTwice', 18, true)
    const nestedPoint = await point(row(nested), 75)
    await click(nestedPoint)
    checks.childClose = await until(async () => !(await folder(nested)).open) && (await folder(root)).open && !await editing(nested)
    await click(nestedPoint)
    checks.childOpen = await until(async () => (await folder(nested)).open) && !await editing(nested)
    await wait(300)

    await rename(nested, 'cancel')
    await capture('rename')
    const field = await point(row(nested) + ' input', 16)
    await click(field)
    checks.caret = await editing(nested) && (await folder(nested)).open
    await click(field, 2)
    checks.wordSelection = await editing(nested) && (await folder(nested)).open && await selectedText() === 'Benchmarks'
    await input('Discarded')
    await key('Escape')
    checks.cancel = await until(async () => !await editing(nested)) && (await folder(nested)).name === 'Benchmarks'
    await rename(nested, 'enter')
    await input('Reports')
    await key('Enter')
    checks.enter = await until(async () => !await editing(nested) && (await folder(nested)).name === 'Reports')
    await rename(nested, 'blank')
    await input('   ')
    await key('Enter')
    checks.blankKeptName = await until(async () => !await editing(nested)) && (await folder(nested)).name === 'Reports'
    await rename(nested, 'blur')
    await input('Final reports')
    await click(blank)
    checks.blur = await until(async () => !await editing(nested) && (await folder(nested)).name === 'Final reports')
    checks.stillOpen = (await folder(root)).open && (await folder(nested)).open
    checks.noActivation = (await state()).windows[win.id].focusedTabId === selected

    await view.debugger.sendCommand('Emulation.setFocusEmulationEnabled', { enabled: false })
    await invoke('command.run', { id: 'tab.new' })
    await wait(400)
    view = overlay
    await click(rootPoint)
    checks.throughPicker = await until(async () => !(await folder(root)).open) && !await exists(row(root) + ' input')
    await invoke('overlay.close')
    await invoke('folder.toggle', { folderId: root, open: true })
    await invoke('sidebar.toggle')
    await wait(400)
    await invoke('layout.edgeHover')
    checks.hoverVisible = await until(() => run(`(() => {
      const el = document.querySelector('${row(nested)}')
      if (!el || el.closest('[inert]')) return false
      const r = el.getBoundingClientRect()
      return r.left >= 7.9 && el.contains(document.elementFromPoint(r.left + 63, r.top + r.height / 2))
    })()`))
    await view.debugger.sendCommand('Emulation.setFocusEmulationEnabled', { enabled: true })
    await rename(nested, 'hover')
    await capture('hover-rename')
    await input('Hover reports')
    await key('Enter')
    checks.hover = await until(async () => !await editing(nested) && (await folder(nested)).name === 'Hover reports')
    checks.hoverPreserved = (await folder(root)).name === 'Projects' && (await folder(root)).open && (await folder(nested)).open
    return { checks, failed: Object.keys(checks).filter(k => !checks[k]) }
  } finally {
    Menu.prototype.popup = popup
    display.getCursorScreenPoint = cursor
    for (const wc of [shell, overlay]) if (!wc.isDestroyed() && wc.debugger.isAttached()) wc.debugger.detach()
  }
}
