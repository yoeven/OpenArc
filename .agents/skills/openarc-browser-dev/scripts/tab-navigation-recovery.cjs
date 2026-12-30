const waitForStartup = require('./wait-for-startup.cjs')

// Run via main-eval.mjs with a fresh isolated profile. No real sites or OS dialogs.
module.exports = async req => {
  const { app, BaseWindow, webContents } = req('electron')
  if (app.isPackaged || !app.commandLine.hasSwitch('user-data-dir') || !process.env.OA_TEST_WINDOW || !globalThis.__prompts) throw Error('Requires the patched isolated runner')
  const shell = webContents.getAllWebContents().find(wc => wc.getURL().includes('view=shell'))
  const invoke = (...args) => shell.executeJavaScript('window.openarc.invoke(...' + JSON.stringify(args) + ')')
  const state = () => invoke('state.get')
  const initial = await state()
  if (Object.keys(initial.windows).length !== 1 || Object.keys(initial.tabs).length) throw Error('Requires one empty window')
  const wait = ms => new Promise(resolve => setTimeout(resolve, ms))
  const until = async read => {
    for (let n = 0; n < 100; n++) {
      const result = await read(await state())
      if (result) return result
      await wait(35)
    }
    throw Error('Timeout waiting for ' + read)
  }
  const attached = wc => BaseWindow.getAllWindows().some(w => w.contentView.children.some(v => v.webContents === wc))
  const pending = new Set()
  const server = req('node:http').createServer((request, response) => {
    if (request.url.startsWith('/delay') && !pending.has(request.url)) {
      pending.add(request.url)
      return
    }
    response.writeHead(200, { 'Content-Type': 'text/html' })
    response.end(`<!doctype html><title>Navigation ready</title><h1>Navigation ready</h1>
      <script>
        window.keys = []
        onkeydown = event => {
          const activation = navigator.userActivation.isActive
          const child = window.open('/child-' + event.key)
          keys.push({ key: event.key, activation, opened: !!child })
        }
      </script>`)
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const base = 'http://127.0.0.1:' + server.address().port
  const page = (s, id) => webContents.fromId(s.tabs[id]?.webContentsId ?? -1)
  const ready = (s, id, path) => {
    const wc = page(s, id)
    return wc && !wc.isLoading() && wc.getTitle() === 'Navigation ready' && wc.getURL() === base + path && wc
  }
  const checks = {}
  try {
    for (const hard of [false, true]) {
      const path = hard ? '/delay-hard' : '/delay'
      const id = await invoke('tab.new', { url: base + path })
      if (!hard) await waitForStartup(path, () => pending.has(path))
      const first = await until(s => pending.has(path) && page(s, id)?.isLoading() && attached(page(s, id)) && page(s, id))
      await invoke('tab.stop', { tabId: id })
      await until(s => !s.tabs[id].loading && !first.isLoading())
      await invoke('tab.reload', { tabId: id, hard })
      const reloaded = await until(s => ready(s, id, path))
      await wait(300)
      checks[hard ? 'hardReloadAttached' : 'reloadAttached'] = attached(reloaded)
    }
    for (const keyCode of ['Escape', 'Enter']) {
      const path = '/key-' + keyCode
      const id = await invoke('tab.new', { url: base + path })
      const source = await until(s => ready(s, id, path))
      await until(() => attached(source))
      for (const type of ['keyDown', 'keyUp']) source.sendInputEvent({ type, keyCode })
      const key = await until(() => source.executeJavaScript('window.keys[0]'))
      await wait(200)
      const opened = Object.values((await state()).tabs).some(tab => tab.url === base + '/child-' + keyCode)
      checks[keyCode + 'activation'] = key.key === keyCode && key.activation === (keyCode === 'Enter')
      checks[keyCode + 'popup'] = opened === key.activation && key.opened === key.activation
    }
    const touch = await invoke('tab.new', { url: base + '/touch' })
    const touchPage = await until(s => ready(s, touch, '/touch'))
    await until(() => attached(touchPage))
    await touchPage.executeJavaScript(`
      window.touches = []
      for (const type of ['touchstart', 'touchend']) addEventListener(type, () => {
        const active = navigator.userActivation.isActive
        touches.push({ type, active, opened: !!window.open('/child-' + type) })
      })
    `)
    const cdp = touchPage.debugger
    cdp.attach('1.3')
    try {
      await cdp.sendCommand('Emulation.setTouchEmulationEnabled', { enabled: true })
      await cdp.sendCommand('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: 30, y: 30 }] })
      await until(() => touchPage.executeJavaScript('touches.length === 1'))
      await cdp.sendCommand('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] })
      const [start, end] = await until(() => touchPage.executeJavaScript('touches.length === 2 && touches'))
      checks.touchStartBlocked = !start.active && !start.opened
      checks.touchEndAllowed = end.active && end.opened
    } finally {
      cdp.detach()
    }
    await invoke('peek.open', { url: base + '/peek' })
    const peekId = await until(s => Object.values(s.windows)[0].peekTabId)
    const peek = await until(s => ready(s, peekId, '/peek'))
    // Electron sendInputEvent doesn't expose IME composition. Exercise the real listener with a synthetic flag.
    let prevented = false
    peek.emit('before-input-event', { preventDefault() { prevented = true } }, { type: 'keyDown', key: 'Escape', code: 'Escape', isComposing: true })
    await wait(350)
    checks.compositionKeepsPeek = !prevented && Object.values((await state()).windows)[0].peekTabId === peekId
    if (checks.compositionKeepsPeek) {
      peek.sendInputEvent({ type: 'keyDown', keyCode: 'Escape' })
      await until(s => !Object.values(s.windows)[0].peekTabId)
      checks.escapeDismissesPeek = true
    }
    return { checks, failed: Object.keys(checks).filter(k => !checks[k]) }
  } finally {
    server.close()
    server.closeAllConnections()
  }
}
