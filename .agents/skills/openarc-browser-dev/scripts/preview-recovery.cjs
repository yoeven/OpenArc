// Simulate Electron page events in a disposable window without crashing any renderer process.
const startup = require('./wait-for-startup.cjs')

module.exports = async (req, dir) => {
  const { app, BaseWindow, webContents } = req('electron')
  if (app.isPackaged || !process.env.OA_TEST_WINDOW || !['user-data-dir', 'oa-isolated-test', 'use-mock-keychain'].every(flag => app.commandLine.hasSwitch(flag))) throw Error('Requires an isolated development profile')
  const ui = (kind, id) => webContents.getAllWebContents().find(wc => {
    const params = URL.parse(wc.getURL())?.searchParams
    return params?.get('view') === kind && (!id || params.get('windowId') === String(id))
  })
  const shell = ui('shell')
  const main = BaseWindow.getAllWindows().find(w => w.contentView.children.some(v => v.webContents === shell))
  const act = (...args) => shell.executeJavaScript('window.openarc.invoke(...' + JSON.stringify(args) + ')')
  const state = () => act('state.get')
  const initial = await state()
  if (!main || Object.keys(initial.windows).length !== 1 || Object.keys(initial.tabs).length) throw Error('Requires one blank window')
  const until = async (label, read) => {
    const end = performance.now() + 4500
    do {
      const value = await read()
      if (value) return value
      await new Promise(resolve => setTimeout(resolve, 40))
    } while (performance.now() < end)
    throw Error('Timed out waiting for ' + label)
  }
  const view = (win, wc) => win.contentView.children.find(v => v.webContents === wc && v.getVisible() && v.getBounds().x >= 0)
  // Direct CDP input bypasses intervening native views. Check the button or the restored page center.
  const hit = (win, wc, point) => {
    const bounds = view(win, wc)?.getBounds()
    if (!bounds) return false
    const x = bounds.x + (point?.x ?? bounds.width / 2)
    const y = bounds.y + (point?.y ?? bounds.height / 2)
    return win.contentView.children.findLast(v => {
      const r = v.getBounds()
      return v.getVisible() && x >= r.x && y >= r.y && x < r.x + r.width && y < r.y + r.height
    })?.webContents === wc
  }
  const page = async (win, id, path) => {
    const tab = (await state()).tabs[id]
    const wc = webContents.fromId(tab?.webContentsId ?? -1)
    return wc && !tab.failure && !tab.crashed && view(win, wc) && !wc.isLoadingMainFrame() && wc.getURL() === base + path && wc.getTitle() === path && wc
  }
  const server = req('node:http').createServer((request, response) => {
    response.writeHead(200, { 'Content-Type': 'text/html', 'Cache-Control': 'no-store' })
    response.end('<!doctype html><title>' + request.url + '</title><input id="draft">')
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const base = 'http://127.0.0.1:' + server.address().port
  const checks = {}
  let little
  try {
    await act('settings.update', { searchSuggestions: false, archiveLittleArcsAfter: 'never' })
    const parentId = await act('tab.new', { url: base + '/parent' })
    const parent = await startup('parent page', () => page(main, parentId, '/parent'))
    await parent.executeJavaScript('draft.value = "parent draft"')
    const parentOK = async () => await page(main, parentId, '/parent') === parent && await parent.executeJavaScript('draft.value === "parent draft"')

    for (const kind of ['peek', 'little']) {
      const peek = kind === 'peek'
      await act(peek ? 'peek.open' : 'app.openLittleArc', { url: base + '/' + kind })
      if (!peek) little = await until('Little OpenArc', () => BaseWindow.getAllWindows().find(w => w !== main && ui('little', w.id)))
      const win = peek ? main : little
      const control = ui(peek ? 'overlay' : 'little', win.id)
      const id = await until(kind + ' tab', async () => {
        const w = (await state()).windows[win.id]
        return peek ? w.peekTabId : w?.activeTabBySpace[w.activeSpaceId]
      })
      const active = async () => {
        const wc = await page(win, id, '/' + kind)
        return wc && hit(win, wc) && wc
      }
      const child = await until(kind + ' attached', active)
      await child.executeJavaScript('window.beforeReload = true; draft.value = "live draft"')
      control.setBackgroundThrottling(false)
      const read = js => control.executeJavaScript(js)
      const recovery = async (reason, action) => {
        const point = await until(kind + ' ' + action + ' button', async () => {
          const tab = (await state()).tabs[id]
          if (tab?.failure?.kind !== reason || !view(win, control) || view(win, child)) return false
          return read(`(() => {
            const button = document.querySelector('[data-page-failure] [data-recovery-action="${action}"]')
            if (!button || button.disabled) return false
            const r = button.getBoundingClientRect()
            const x = Math.round(r.left + r.width / 2)
            const y = Math.round(r.top + r.height / 2)
            return button.contains(document.elementFromPoint(x, y)) && { x, y }
          })()`)
        })
        if (dir) req('node:fs').writeFileSync(dir + '/' + kind + '-' + action + '.png', await require('./capture-view.cjs')(control))
        checks[kind + 'Hit' + action] = hit(win, control, point)
        control.debugger.attach('1.3')
        try {
          for (const type of ['mousePressed', 'mouseReleased']) await control.debugger.sendCommand('Input.dispatchMouseEvent', { type, ...point, button: 'left', clickCount: 1 })
        } finally {
          if (!control.isDestroyed()) control.debugger.detach()
        }
      }
      child.emit('unresponsive')
      await recovery('unresponsive', 'wait')
      checks[kind + 'Wait'] = await until(kind + ' resumed', active) === child && await child.executeJavaScript('window.beforeReload && draft.value === "live draft"')
      child.emit('responsive')
      const picker = 'document.activeElement?.matches("input[role=combobox]")'
      if (peek) {
        await act('command.run', { id: 'tab.new' })
        await until('picker above Peek', () => read(picker))
      }
      child.emit('render-process-gone', {}, { reason: 'crashed', exitCode: 9 })
      if (peek) {
        await until('crashed preview detached', () => !view(win, child))
        checks.pickerSurvives = await read(picker) && (await state()).windows[main.id].peekTabId === id
        await act('overlay.close')
      }
      await recovery('crashed', 'reload')
      const restored = await until(kind + ' reloaded', async () => {
        const wc = await active()
        return wc && await wc.executeJavaScript('!window.beforeReload && !!document.getElementById("draft")') && wc
      })
      checks[kind + 'Reload'] = (await state()).tabs[id].windowScope === win.id && await parentOK()
      restored.emit('unresponsive')
      await until(kind + ' stalled again', async () => (await state()).tabs[id]?.failure?.kind === 'unresponsive')
      if (peek) await act('peek.close')
      else win.close()
      await until(kind + ' released', async () => !(await state()).tabs[id] && restored.isDestroyed())
      checks[kind + 'Close'] = (peek ? !(await state()).windows[main.id].peekTabId : win.isDestroyed()) && await parentOK()
    }
    return { checks, failed: Object.keys(checks).filter(k => !checks[k]) }
  } finally {
    if (little && !little.isDestroyed()) little.close()
    server.close()
    server.closeAllConnections()
  }
}
