const startup = require('./wait-for-startup.cjs')
const menuKey = require('./menu-key.cjs')

// Real page focus and history with emulated window focus and synthetic shortcut events.
module.exports = async req => {
  const { app, BaseWindow, ipcMain, Menu, webContents } = req('electron')
  if (app.isPackaged || !app.commandLine.hasSwitch('user-data-dir') || !process.env.OA_TEST_WINDOW) throw Error('Requires an isolated development instance')
  const shell = webContents.getAllWebContents().find(w => w.getURL().includes('view=shell'))
  const invoke = (...args) => shell.executeJavaScript('window.openarc.invoke(...' + JSON.stringify(args) + ')')
  if (Object.keys((await invoke('state.get')).tabs).length) throw Error('Start with an empty profile')
  const wait = ms => new Promise(resolve => setTimeout(resolve, ms))
  const until = async predicate => {
    for (let i = 0; i < 80; i++) {
      if (await predicate()) return true
      await wait(40)
    }
    return false
  }
  const id = await invoke('tab.new', { url: 'about:blank' })
  const page = webContents.fromId((await invoke('state.get')).tabs[id].webContentsId)
  const read = code => page.executeJavaScript(code)
  const arrow = code => {
    let used = false
    const mods = process.platform === 'darwin' ? { meta: true } : { control: true }
    page.emit('before-input-event', { preventDefault: () => { used = true } }, { type: 'keyDown', code, key: code, ...mods })
    if (used) throw Error('The page never got ' + code)
    menuKey(Menu, 'CmdOrCtrl+' + code.slice(5), win)
    return true
  }
  const win = BaseWindow.getAllWindows().find(w => w.contentView.children.some(v => v.webContents === shell))
  const checks = {}
  const base = 'https://editing.example/'
  const html = `<!doctype html><title>Editing history</title>
    <input id="field" value="draft">
    <div id="host"></div>
    <script>
      const outer = document.querySelector('#host').attachShadow({ mode: 'open' })
      outer.innerHTML = '<div></div>'
      const inner = outer.firstChild.attachShadow({ mode: 'open' })
      inner.innerHTML = '<button>Button</button><textarea>Text</textarea><div contenteditable>Editable</div>'
    </script>`
  page.session.protocol.handle('https', () => new Response(html, { headers: { 'Content-Type': 'text/html' } }))
  const reports = []
  const listen = (event, value) => { if (event.sender === page) reports.push(value) }
  ipcMain.on('editing', listen)
  const focus = enabled => page.debugger.sendCommand('Emulation.setFocusEmulationEnabled', { enabled })
  const fieldKeepsArrows = async () => {
    const url = page.getURL()
    for (const code of ['ArrowLeft', 'ArrowRight']) {
      arrow(code)
      await wait(120)
      if (page.getURL() !== url) return false
    }
    return true
  }
  try {
    page.debugger.attach('1.3')
    await invoke('tab.navigate', { tabId: id, input: base })
    await startup('editing history', () => !page.isLoadingMainFrame() && page.getURL() === base && page.getTitle() === 'Editing history')
    await focus(true)
    if (!await until(() => read('document.hasFocus()'))) throw Error('Focus emulation failed')
    await page.executeJavaScript("history.pushState(null, '', '#second')", true)
    if (!await until(() => page.navigationHistory.canGoBack())) throw Error('Expected Back history')
    await read("document.querySelector('#field').focus()")
    checks.input = await until(() => reports.at(-1) === true) && await fieldKeepsArrows()
    await focus(false)
    checks.blur = await until(() => reports.at(-1) === false)
    await focus(true)
    checks.refocus = await until(() => reports.at(-1) === true) && await fieldKeepsArrows()
    // Simulate a cached document returning after another document cleared the WebContents flag.
    ipcMain.emit('editing', { sender: page }, false)
    await read("window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true }))")
    checks.restore = await until(() => reports.at(-1) === true) && await fieldKeepsArrows()
    await read("inner.querySelector('button').focus()")
    checks.shadowButton = await until(() => reports.at(-1) === false)
    await read("inner.querySelector('textarea').focus()")
    checks.shadowField = await until(() => reports.at(-1) === true) && await fieldKeepsArrows()
    await read("inner.querySelector('div').focus()")
    checks.contentEditable = await until(() => reports.at(-1) === true) && await fieldKeepsArrows()
    await read("inner.querySelector('button').focus()")
    checks.back = await until(() => reports.at(-1) === false) && arrow('ArrowLeft') && await until(() => page.getURL() === base)
    checks.forward = arrow('ArrowRight') && await until(() => page.getURL() === base + '#second')
    ipcMain.emit('editing', { sender: page }, true)
    await page.loadURL(base + 'third')
    checks.newDocument = await until(() => reports.at(-1) === false) && arrow('ArrowLeft') && await until(() => page.getURL() === base + '#second')
    return { checks, reports, failed: Object.keys(checks).filter(key => !checks[key]) }
  } finally {
    ipcMain.off('editing', listen)
    if (!page.isDestroyed() && page.debugger.isAttached()) page.debugger.detach()
    page.session.protocol.unhandle('https')
  }
}
