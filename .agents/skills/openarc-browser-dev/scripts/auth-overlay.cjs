// A narrow field at the edge of a page must leave the pinned Space controls reachable.
const waitForStartup = require('./wait-for-startup.cjs')

module.exports = async req => {
  const { app, BaseWindow, ipcMain, webContents } = req('electron')
  if (app.isPackaged || !process.env.OA_TEST_WINDOW || !['user-data-dir', 'oa-isolated-test', 'use-mock-keychain'].every(flag => app.commandLine.hasSwitch(flag))) throw Error('Requires an isolated test instance')
  const shell = webContents.getAllWebContents().find(wc => wc.getURL().includes('view=shell'))
  const win = BaseWindow.getAllWindows().find(w => w.contentView.children.some(v => v.webContents === shell))
  const act = (...args) => shell.executeJavaScript('window.openarc.invoke(...' + JSON.stringify(args) + ')')
  const state = () => act('state.get')
  const initial = await state()
  if (!win || Object.keys(initial.windows).length !== 1 || initial.spaces.length !== 1 || Object.keys(initial.tabs).length) throw Error('Start with one blank window')
  const wait = ms => new Promise(resolve => setTimeout(resolve, ms))
  const until = async (read, label) => {
    for (let i = 0; i < 100; i++) {
      const value = await read()
      if (value) return value
      await wait(25)
    }
    throw Error('Timed out waiting for ' + label)
  }
  const view = wc => win.contentView.children.find(v => v.getVisible() && v.webContents === wc)
  const popup = () => win.contentView.children.find(v => v.getVisible() && v.webContents?.getURL().includes('hud=autofill'))
  const open = async url => {
    const tabId = await act('tab.new', { url })
    const wc = await waitForStartup(url, async () => {
      const page = webContents.fromId((await state()).tabs[tabId]?.webContentsId ?? -1)
      return page && view(page) && page.getURL() === url && !page.isLoadingMainFrame() && page
    })
    return { wc, tabId }
  }
  // A page asks for the list when its field is really pressed. A hidden page can only have asked before it was covered.
  const request = async wc => {
    const rect = await wc.executeJavaScript('(() => { const { x, y, width, height } = contact.getBoundingClientRect(); return { x, y, width, height } })()')
    ipcMain.emit('autofill-field', { sender: wc, senderFrame: wc.mainFrame }, { field: 'name', value: '', rect, top: true })
  }
  const show = async wc => {
    const point = await wc.executeJavaScript('(() => { const r = contact.getBoundingClientRect(); return { x: Math.round(Math.max(r.x, 0) + 5), y: Math.round(r.y + 8) } })()')
    for (const type of ['mouseDown', 'mouseUp']) wc.sendInputEvent({ type, ...point, button: 'left', clickCount: 1 })
    const hud = await until(popup, 'address suggestions')
    const box = hud.getBounds()
    const pane = view(wc).getBounds()
    return box.x >= pane.x && box.y >= pane.y && box.x + box.width <= pane.x + pane.width && box.y + box.height <= pane.y + pane.height
  }
  const checks = {}
  const server = req('node:http').createServer((_request, response) => {
    response.writeHead(200, { 'Content-Type': 'text/html', 'Cache-Control': 'no-store' })
    response.end(`<!doctype html><title>Local form</title><input id="draft">
      <form><input id="contact" autocomplete="name" style="position:fixed;right:0;bottom:104px;width:56px"><input autocomplete="address-level2"></form>`)
  })
  await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve))
  const base = 'http://127.0.0.1:' + server.address().port
  try {
    win.setSize(1160, 740)
    if (initial.windows[win.id].sidebarCollapsed) await act('sidebar.toggle')
    await act('settings.update', { sidebarPosition: 'right', sidebarWidth: 240, developerModeOnLocalhost: false })
    const settings = await open('openarc://browser-settings/autofill')
    await settings.wc.executeJavaScript('window.openarc.invoke("autofill.saveAddress", { name: "Avery Example", city: "Example City" })')
    await act('tab.close', { tabId: settings.tabId })
    const first = initial.spaces[0].id
    const form = await open(base + '/form')
    await form.wc.executeJavaScript('draft.value = "Keep my draft"')
    const second = await act('space.new', { name: 'Second', icon: '★' })
    const other = await open(base + '/other')
    const back = async () => {
      await act('space.activate', { spaceId: first })
      await until(() => view(form.wc) && !view(other.wc), 'original page')
      await wait(360)
    }
    await back()
    checks.rightPane = await show(form.wc)
    const point = await shell.executeJavaScript(`(() => {
      const r = document.querySelector('[data-space-dot="${second}"]').getBoundingClientRect()
      return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) }
    })()`)
    // Renderer input alone can click through a native view. Inspect the topmost hit first.
    const hit = win.contentView.children.findLast(v => {
      const b = v.getBounds()
      return v.getVisible() && point.x >= b.x && point.x < b.x + b.width && point.y >= b.y && point.y < b.y + b.height
    })
    const pane = view(form.wc).getBounds()
    const list = popup().getBounds()
    checks.rightSpace = point.x > pane.x + pane.width && point.y >= list.y && point.y < list.y + list.height && hit?.webContents === shell
    if (hit?.webContents !== shell) throw Error('Native view covers the Space button')
    shell.debugger.attach()
    for (const type of ['mousePressed', 'mouseReleased']) await shell.debugger.sendCommand('Input.dispatchMouseEvent', { type, ...point, button: 'left', clickCount: 1 })
    await until(() => !view(form.wc) && view(other.wc), 'Space click')
    checks.dismissed = !popup() && (await state()).windows[win.id].activeSpaceId === second
    await wait(360)
    checks.otherPane = await show(other.wc)
    await request(form.wc)
    checks.lateRequest = !!popup()
    await back()
    checks.draft = !popup() && await form.wc.executeJavaScript('draft.value === "Keep my draft" && contact.value === ""')
    await act('settings.update', { sidebarPosition: 'left' })
    await wait(380)
    await form.wc.executeJavaScript('contact.style.right = "auto", contact.style.left = "-42px"')
    checks.leftPane = await show(form.wc)
    await form.wc.executeJavaScript('contact.style.left = "-200px"')
    await request(form.wc)
    checks.offPage = !popup()
    await form.wc.executeJavaScript('contact.style.left = "20px"')
    await show(form.wc)
    await act('peek.open', { url: base + '/preview' })
    checks.peek = !popup()
    await act('overlay.close')
    return { checks, failed: Object.keys(checks).filter(key => !checks[key]) }
  } finally {
    if (shell.debugger.isAttached()) shell.debugger.detach()
    server.close()
  }
}
