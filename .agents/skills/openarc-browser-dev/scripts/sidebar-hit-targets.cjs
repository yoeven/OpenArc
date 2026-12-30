// Change an icon while the pointer is held. Its action must still run exactly once.
module.exports = async req => {
  const { app, webContents, BaseWindow, screen } = req('electron')
  if (app.isPackaged || !app.commandLine.hasSwitch('user-data-dir') || !process.env.OA_TEST_WINDOW) throw Error('Requires an isolated development instance')
  const shell = webContents.getAllWebContents().find(w => w.getURL().includes('view=shell'))
  const run = expression => shell.executeJavaScript(expression)
  const invoke = (...args) => run('window.openarc.invoke(...' + JSON.stringify(args) + ')')
  const state = () => invoke('state.get')
  const initial = await state()
  const [win] = Object.values(initial.windows)
  if (Object.keys(initial.windows).length !== 1 || Object.keys(initial.tabs).length || Object.keys(initial.folders).length) throw Error('Start with a blank profile')
  if (win.sidebarCollapsed) await invoke('sidebar.toggle')
  const tabId = await invoke('tab.new', { url: 'about:blank' })
  const favorite = await invoke('tab.new', { url: 'about:blank' })
  await invoke('tab.favorite', { tabId: favorite })
  const selected = await invoke('tab.new', { url: 'about:blank' })
  const folderId = await invoke('folder.new', { name: 'Projects', spaceId: win.activeSpaceId })
  const wait = ms => new Promise(resolve => setTimeout(resolve, ms))
  const until = async (label, read) => {
    for (let i = 0; i < 100; i++) {
      const result = await read()
      if (result) return result
      await wait(40)
    }
    throw Error('Timed out waiting for ' + label)
  }
  const folder = `[data-folder-row="${folderId}"]`
  const tab = `[data-tab-row="${tabId}"]`
  const tile = `[data-favorite="${favorite}"]`
  const query = (selector, test) => run(`(() => {
    const row = document.querySelector(${JSON.stringify(selector)})
    if (!row || row.closest('[inert]')) return false
    return ${test}
  })()`)
  const checks = {}
  const samples = {}
  const held = async (name, selector, icon, update, expected) => {
    const pos = await until(name + ' pointer target', () => query(selector, `(() => {
      const r = row.querySelector('${icon}')?.getBoundingClientRect()
      if (!r) return
      const p = { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) }
      if (row.contains(document.elementFromPoint(p.x, p.y))) return p
    })()`))
    await query(selector, `(() => {
      window.traceController?.abort()
      window.traceController = new AbortController()
      window.pointerTrace = []
      for (const type of ['pointerdown', 'pointerup', 'click']) row.addEventListener(type, e => {
        window.pointerTrace.push([type, e.target.tagName])
      }, { capture: true, signal: window.traceController.signal })
      return true
    })()`)
    const pointer = (type, buttons) => shell.debugger.sendCommand('Input.dispatchMouseEvent', {
      type, ...pos, button: 'left', buttons, clickCount: selector === folder ? 2 : 1
    })
    await pointer('mouseMoved', 0)
    try {
      await pointer('mousePressed', 1)
      await update()
    } finally {
      await pointer('mouseReleased', 0)
    }
    await wait(150)
    const events = samples[name] = await run('window.pointerTrace')
    const click = events.filter(([type]) => type === 'click')
    checks[name] = click.length === 1 && await until(name + ' action', expected)
  }
  const overlay = webContents.getAllWebContents().find(w => w.getURL().includes('view=overlay'))
  const native = BaseWindow.getAllWindows().find(w => w.contentView.children.some(v => v.webContents === shell))
  const noop = () => {}
  const display = screen.on('display-added', noop)
  display.off('display-added', noop)
  const cursor = display.getCursorScreenPoint
  shell.debugger.attach('1.3')
  try {
    await until('layout', () => query(tile, 'row.offsetWidth > 0'))
    await wait(450)
    const menu = wc => wc.executeJavaScript("[...document.querySelectorAll('body > div button')].some(b => b.textContent.startsWith('New Folder') && !b.closest('[inert]'))")
    const openMenu = async wc => {
      await wc.executeJavaScript(`document.querySelector('button[title="New…"]').click()`)
      await until('New menu', () => menu(wc))
    }
    const soon = async test => {
      for (let i = 0; i < 25; i++) {
        if (await test()) return true
        await wait(40)
      }
      return false
    }
    const showing = () => native.contentView.children.some(v => v.webContents === overlay && v.getVisible())
    // The test launcher never moves native focus to a page. Ending focus emulation sends the shell the same blur event.
    await shell.debugger.sendCommand('Emulation.setFocusEmulationEnabled', { enabled: true })
    await openMenu(shell)
    await wait(300)
    checks.dockedMenuStays = await menu(shell)
    await shell.debugger.sendCommand('Emulation.setFocusEmulationEnabled', { enabled: false })
    checks.dockedMenuBlur = await soon(async () => !await menu(shell))
    const escape = "window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }))"
    await run(escape)
    await wait(200)

    for (const open of [true, false]) {
      await invoke('folder.toggle', { folderId, open })
      const expanded = value => query(folder, `row.getAttribute('aria-expanded') === '${value}'`)
      await until('initial disclosure', () => expanded(open))
      await held(open ? 'openFolder' : 'closedFolder', folder, ':scope > span', async () => {
        await invoke('folder.toggle', { folderId, open: !open })
        await until('changed disclosure', () => expanded(!open))
      }, async () => (await state()).folders[folderId].open === open && await expanded(open))
    }
    const focused = async id => (await state()).windows[win.id].focusedTabId === id
    for (const [name, id, selector, icon] of [['tab', tabId, tab, '[data-tab-icon]'], ['favorite', favorite, tile, 'svg']]) {
      await invoke('tab.activate', { tabId: selected })
      await until('different tab selected', () => focused(selected))
      await held(name, selector, icon, async () => {
        await invoke('tab.setIcon', { tabId: id, icon: '🌱' })
        await until('changed icon', () => query(selector, "row.textContent.includes('🌱')"))
      }, () => focused(id))
    }
    checks.noEditor = !await run("!!document.querySelector('[data-folder-row] input, [data-tab-row] input')")

    // The menu covers the whole overlay view, so it must close with the hover sidebar that opened it.
    const box = native.getContentBounds()
    const point = (x, y) => { display.getCursorScreenPoint = () => ({ x: box.x + x, y: box.y + y }) }
    const reveal = async () => {
      point(70, 200)
      await invoke('layout.edgeHover')
      await until('hover sidebar', async () => showing() && await overlay.executeJavaScript(`document.querySelector('[data-sidebar]')?.closest('[aria-hidden]')?.getBoundingClientRect().x === 5`))
    }
    overlay.debugger.attach('1.3')
    overlay.setBackgroundThrottling(false)
    await invoke('tab.activate', { tabId })
    await invoke('sidebar.toggle')
    await wait(400)
    await reveal()
    await openMenu(overlay)
    await wait(300)
    checks.hoverMenuStays = showing() && await menu(overlay)
    point(700, 300)
    await until('hidden hover sidebar', () => !showing())
    await invoke('command.run', { id: 'tab.new' })
    await until('Command Bar', () => overlay.executeJavaScript('document.activeElement?.getAttribute("role") === "combobox"'))
    checks.hoverMenuCloses = !await menu(overlay) && await overlay.executeJavaScript(`(() => {
      const r = document.activeElement.getBoundingClientRect()
      return document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2) === document.activeElement
    })()`)
    await overlay.executeJavaScript(escape)
    await invoke('overlay.close')
    await until('closed Command Bar', () => !showing())

    // Escape cancels a drag from the hover sidebar and leaves the sidebar open.
    await reveal()
    const from = await overlay.executeJavaScript(`(() => {
      const r = document.querySelector(${JSON.stringify(tab)}).getBoundingClientRect()
      return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) }
    })()`)
    const drag = (type, dx, buttons) => overlay.debugger.sendCommand('Input.dispatchMouseEvent', { type, x: from.x + dx, y: from.y, button: type === 'mouseMoved' && !buttons ? 'none' : 'left', buttons, clickCount: 1 })
    await drag('mouseMoved', 0, 0)
    await drag('mousePressed', 0, 1)
    try {
      await drag('mouseMoved', 12, 1)
      await until('drag ghost', () => overlay.executeJavaScript(`!!document.querySelector('.oa-sidebar-tile[style*="grabbing"]')`))
      for (const type of ['rawKeyDown', 'keyUp']) await overlay.debugger.sendCommand('Input.dispatchKeyEvent', { type, key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 })
      await until('cancelled drag', () => overlay.executeJavaScript(`!document.querySelector('.oa-sidebar-tile[style*="grabbing"]')`))
      await wait(300)
      checks.escapeKeepsHover = showing()
    } finally {
      await drag('mouseReleased', 12, 0)
    }
    return { checks, samples, failed: Object.keys(checks).filter(k => !checks[k]) }
  } finally {
    display.getCursorScreenPoint = cursor
    for (const wc of [shell, overlay]) if (wc.debugger.isAttached()) wc.debugger.detach()
  }
}
