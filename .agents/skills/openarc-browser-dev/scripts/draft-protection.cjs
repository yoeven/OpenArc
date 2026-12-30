// Only trusted edits should keep a tab with an embedded editor awake.
module.exports = async req => {
  const { app, ipcMain, webContents } = req('electron')
  if (app.isPackaged || !app.commandLine.hasSwitch('user-data-dir') || !process.env.OA_TEST_WINDOW) throw Error('Requires an isolated development instance')
  const shell = webContents.getAllWebContents().find(w => w.getURL().includes('view=shell'))
  const invoke = (...args) => shell.executeJavaScript('window.openarc.invoke(...' + JSON.stringify(args) + ')')
  if (Object.keys((await invoke('state.get')).tabs).length) throw Error('Start with an empty profile')
  const wait = ms => new Promise(resolve => setTimeout(resolve, ms))
  const until = async test => {
    for (let i = 0; i < 60; i++) {
      if (await test()) return true
      await wait(25)
    }
    return false
  }
  const other = await invoke('tab.new', { url: 'about:blank' })
  const id = await invoke('tab.new', { url: 'about:blank' })
  const page = webContents.fromId((await invoke('state.get')).tabs[id].webContentsId)
  const read = code => page.executeJavaScript(code)
  const blocker = async () => (await invoke('browser.tabMemory')).tabs.find(tab => tab.tabId === id)?.sleepBlocker
  const checks = {}
  const blockers = {}
  const canSleep = async name => {
    const reason = await blocker()
    const captured = page.isBeingCaptured()
    const loading = page.isLoadingMainFrame()
    blockers[name] = { reason, captured, loading }
    return reason === null && !captured && !loading
  }
  const activate = async tabId => {
    // CDP focus emulation also marks this page as captured in Chromium.
    if (tabId === other) await page.debugger.sendCommand('Emulation.setFocusEmulationEnabled', { enabled: false })
    await invoke('tab.activate', { tabId })
    if (tabId === id) await page.debugger.sendCommand('Emulation.setFocusEmulationEnabled', { enabled: true })
  }
  const messages = []
  const receive = (e, data) => {
    if (e.sender === page && (data === 'frame-draft' || data.formEdited)) messages.push(data === 'frame-draft' ? 'frame' : 'top')
  }
  const html = `<!doctype html><title>Draft protection</title>
    <input type=range id=slider><input type=search id=search>
    <div id=host></div><div tabindex=0 id=editor></div><button id=ordinary>Button</button>
    <script>editor.editContext = new EditContext()</script>`
  const server = req('node:http').createServer((request, response) => {
    const body = request.url === '/child' ? '<!doctype html><textarea rows=6 cols=24></textarea>' : request.url === '/frame' ? '<!doctype html><iframe style="position:fixed;inset:0" src="http://localhost:' + server.address().port + '/child"></iframe>' : html
    response.writeHead(200, { 'Content-Type': 'text/html' }).end(body)
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const base = 'http://127.0.0.1:' + server.address().port + '/'
  const load = async path => {
    const input = base + path
    // Direct WebContents.loadURL bypasses OpenArc's startup and extension registration wait.
    await invoke('tab.navigate', { tabId: id, input })
    const ready = () => page.getURL() === input && !page.isLoading()
    if (path === 'controls') return require('./wait-for-startup.cjs')('draft controls', ready)
    if (!await until(ready)) throw Error('Local draft navigation timed out at ' + path + ', last committed ' + URL.parse(page.getURL())?.pathname)
  }
  ipcMain.on('tab-live-state', receive)
  try {
    await load('controls')
    page.debugger.attach('1.3')
    await page.debugger.sendCommand('Emulation.setFocusEmulationEnabled', { enabled: true })
    // On a cold start CDP can acknowledge the first key before the new page is ready to receive it.
    if (!await until(() => read('document.hasFocus() && performance.getEntriesByName("first-contentful-paint").length > 0'))) throw Error('Controls did not paint with focus')
    await read(`search.dispatchEvent(new InputEvent('input', {inputType:'insertText', bubbles:true})); ordinary.click(); slider.focus()`)
    for (const type of ['rawKeyDown', 'keyUp']) await page.debugger.sendCommand('Input.dispatchKeyEvent', { type, code: 'ArrowRight', key: 'ArrowRight', windowsVirtualKeyCode: 39 })
    checks.slider = await until(() => read('slider.valueAsNumber === 51'))
    await read('search.focus()')
    await page.insertText('query')
    checks.search = await until(() => read('search.value === "query"'))
    await activate(other)
    checks.controls = await until(() => canSleep('controls')) && !messages.length
    await activate(id)
    for (const kind of ['open', 'closed', 'editContext', 'frame']) {
      await load(kind)
      messages.length = 0
      if (kind === 'frame') {
        const focused = await until(async () => {
          if (page.focusedFrame?.url.endsWith('/child') && await read('document.activeElement.tagName === "IFRAME"')) return true
          for (const type of ['mouseMoved', 'mousePressed', 'mouseReleased']) await page.debugger.sendCommand('Input.dispatchMouseEvent', { type, x: 32, y: 32, button: 'left', clickCount: 1 })
        })
        checks.childFocus = focused
      } else if (kind === 'editContext') await read('editor.focus()')
      else await read(`const field = document.createElement('textarea'); host.attachShadow({mode:'${kind}'}).appendChild(field); field.focus()`)
      await page.debugger.sendCommand('Input.insertText', { text: 'a' })
      await page.debugger.sendCommand('Input.insertText', { text: 'b' })
      await wait(120)
      checks[kind + 'Once'] = messages.join() === (kind === 'frame' ? 'frame' : 'top')
      if (kind === 'frame') {
        const child = page.mainFrame.frames.find(frame => frame.url.endsWith('/child'))
        checks.childText = !!child && await child.executeJavaScript('document.querySelector("textarea").value === "ab"')
      }
      await activate(other)
      checks[kind + 'Retained'] = await until(async () => !page.isBeingCaptured() && !page.isLoadingMainFrame() && await blocker() === 'unsaved form')
      if (kind === 'frame') {
        ipcMain.emit('tab-live-state', { sender: page, senderFrame: page.mainFrame }, { capturing: false, camera: false, microphone: false, sharing: false, device: false, pip: false, formEdited: false })
        checks.mediaUpdate = await blocker() === 'unsaved form'
        // Input is done. Check background navigation without a debugger keeping the frame alive.
        page.debugger.detach()
      }
      await load('replaced-' + kind)
      checks[kind + 'Replaced'] = await until(() => canSleep(kind))
      if (kind !== 'frame') await activate(id)
    }
    return { checks, blockers, failed: Object.keys(checks).filter(key => !checks[key]) }
  } finally {
    ipcMain.off('tab-live-state', receive)
    if (!page.isDestroyed() && page.debugger.isAttached()) page.debugger.detach()
    server.close()
  }
}
