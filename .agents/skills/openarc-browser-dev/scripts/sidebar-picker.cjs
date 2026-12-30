// Chromium pointer and keyboard events, with the main-process cursor held over the sidebar.
module.exports = async (req, dir) => {
  const { app, BaseWindow, webContents, screen } = req('electron')
  if (app.isPackaged || !app.commandLine.hasSwitch('user-data-dir') || !process.env.OA_TEST_WINDOW) throw Error('Requires an isolated development instance')
  const wait = ms => new Promise(resolve => setTimeout(resolve, ms))
  const ui = name => webContents.getAllWebContents().find(w => w.getURL().includes('view=' + name))
  const shell = ui('shell')
  const win = BaseWindow.getAllWindows().find(w => w.contentView.children.some(v => v.webContents === shell))
  const bar = ui('overlay')
  const act = (...args) => shell.executeJavaScript('window.openarc.invoke(...' + JSON.stringify(args) + ')')
  const state = async () => (await act('state.get')).windows[win.id]
  const start = await act('state.get')
  if (Object.keys(start.windows).length !== 1 || start.spaces.length !== 1 || Object.keys(start.tabs).length) throw Error('Start with one blank window')
  const checks = {}
  const samples = {}
  const first = start.spaces[0].id
  await act('settings.update', { searchSuggestions: false, sidebarWidth: 240, sidebarPosition: 'left' })
  win.setSize(1360, 700)
  const profileId = await act('profile.new', { name: 'Work' })
  const second = await act('space.new', { name: 'Workspace Two', icon: '★', profileId })
  const other = await act('tab.new', { url: 'about:blank' })
  await act('tab.rename', { tabId: other, title: 'Beacon Green' })
  const selected = await act('tab.new', { url: 'about:blank' })
  await act('space.activate', { spaceId: first })
  const stub = () => {}
  const display = screen.on('display-added', stub)
  display.off('display-added', stub)
  const cursor = display.getCursorScreenPoint
  const b = win.getContentBounds()
  let x = 75
  const read = js => bar.executeJavaScript(js)
  const open = async () => {
    await act('command.run', { id: 'tab.new' })
    await wait(390)
    await read('window.field = document.activeElement, true')
    await bar.debugger.sendCommand('Input.insertText', { text: 'Beacon' })
    await wait(180)
  }
  const pin = async () => {
    for (const type of ['keyDown', 'keyUp']) bar.sendInputEvent({ type, keyCode: 'S', modifiers: ['meta'] })
    await wait(340)
  }
  // Hold the button through the first part of the picker exit animation. A
  // resized overlay must not let an outgoing result steal the tab's pointerup.
  const click = async (wc, selector) => {
    const point = await wc.executeJavaScript(`(() => {
      const r = document.querySelector(${JSON.stringify(selector)})?.getBoundingClientRect()
      return r && {x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2)}
    })()`)
    if (!point) throw Error('Target missing ' + selector)
    for (const type of ['mouseMoved', 'mousePressed', 'mouseReleased']) {
      if (type === 'mouseReleased') await wait(80)
      await bar.debugger.sendCommand('Input.dispatchMouseEvent', { type, ...point, button: type === 'mouseMoved' ? 'none' : 'left', clickCount: 1 })
    }
    await wait(420)
  }
  const sample = async name => {
    const w = await state()
    const data = await read(`({
      typing: window.field === document.activeElement && window.field.value === 'Beacon',
      field: !!window.field?.isConnected,
      hover: !!document.querySelector('[data-sidebar]') && !document.querySelector('[data-sidebar]').closest('[aria-hidden=true]'),
      inert: !document.querySelector('[data-sidebar]') || !!document.querySelector('[data-sidebar]').closest('[inert]')
    })`)
    const attached = win.contentView.children.some(v => v.webContents === bar && v.getVisible())
    samples[name] = { ...data, attached, blank: !w.focusedTabId, collapsed: w.sidebarCollapsed, second: w.activeSpaceId === second, selected: w.focusedTabId === selected, other: w.focusedTabId === other }
    return samples[name]
  }
  const show = async () => {
    x = 75
    await act('layout.edgeHover')
    for (let i = 0; i < 30; i++) {
      await wait(70)
      if (await read("Math.abs(document.querySelector('[data-sidebar]')?.getBoundingClientRect().left - 5) < 1")) return
    }
    throw Error('Hover sidebar did not slide in')
  }
  try {
    display.getCursorScreenPoint = () => ({ x: b.x + x, y: b.y + 210 })
    bar.debugger.attach('1.3')
    for (const wc of [shell, bar]) wc.setBackgroundThrottling(false)
    await wait(520)
    if ((await state()).sidebarCollapsed) await act('sidebar.toggle')
    await open()
    await pin()
    const blank = await sample('blank')
    checks.blankPin = blank.blank && blank.collapsed && blank.typing
    await click(shell, 'button[title="Workspace Two"]')
    const dot = await sample('dot')
    checks.dot = dot.second && dot.selected && !dot.field && dot.hover && dot.attached
    await act('overlay.close')
    if (!dot.second) await act('space.activate', { spaceId: second })
    if (!(await state()).sidebarCollapsed) await act('sidebar.toggle')
    await wait(420)
    await open()
    await show()
    const floating = await sample('floating')
    checks.hover = floating.hover && floating.typing
    if (dir) req('node:fs').writeFileSync(dir + '/picker.png', await require('./capture-view.cjs')(bar))
    x = b.width / 2
    await wait(520)
    const hidden = await sample('hidden')
    checks.inert = hidden.inert && !hidden.hover && hidden.typing
    await show()
    await click(bar, '[data-tab-row="' + other + '"]')
    const pick = await sample('pick')
    checks.pick = pick.other && !pick.field
    await open()
    await show()
    await pin()
    const pinned = await sample('pinned')
    checks.pin = !pinned.collapsed && pinned.typing && !pinned.hover
    await pin()
    await show()
    const again = await sample('again')
    checks.unpin = again.collapsed && again.typing && again.hover
    await click(bar, 'button[title="' + start.spaces[0].name + '"]')
    const back = await sample('back')
    checks.back = back.blank && !back.second && !back.field && !back.attached
    await act('overlay.close')
    await act('settings.update', { sidebarPosition: 'right' })
    x = b.width - 75
    if ((await state()).sidebarCollapsed) await act('sidebar.toggle')
    await wait(350)
    await open()
    await click(shell, 'button[title="Workspace Two"]')
    const right = await sample('right')
    checks.rightDot = right.second && (pick.other ? right.other : right.selected) && !right.field && !right.attached
    if (!right.second) await act('space.activate', { spaceId: second })
    await wait(350)
    await open()
    await click(shell, '[data-tab-row="' + (pick.other ? selected : other) + '"]')
    const rightTab = await sample('rightTab')
    checks.rightTab = rightTab.second && (pick.other ? rightTab.selected : rightTab.other) && !rightTab.field && !rightTab.attached
    await act('sidebar.toggle')
    await wait(400)
    await act('layout.edgeHover')
    await wait(380)
    await click(bar, '[data-sidebar] .oa-sidebar-tile:has([title="Site controls"])')
    checks.rightAddress = await read('document.activeElement.tagName === "INPUT" && document.activeElement.getBoundingClientRect().left > innerWidth / 2')
  } finally {
    display.getCursorScreenPoint = cursor
    if (!bar.isDestroyed() && bar.debugger.isAttached()) bar.debugger.detach()
  }
  return { checks, samples, failed: Object.keys(checks).filter(k => !checks[k]) }
}
