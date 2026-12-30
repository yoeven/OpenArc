// Synthetic input and menu commands in an isolated window, real Chromium find results on loopback pages.
module.exports = async (req, dir) => {
  const { app, BaseWindow, webContents } = req('electron')
  if (app.isPackaged || !app.commandLine.hasSwitch('user-data-dir') || !process.env.OA_TEST_WINDOW) throw Error('Requires an isolated development instance')
  const pause = ms => new Promise(resolve => setTimeout(resolve, ms))
  const until = async (fn, name, retries = 100) => {
    for (let i = 0; i < retries; i++) {
      const result = await fn()
      if (result) return result
      await pause(50)
    }
    if (name) throw Error('Timed out waiting for ' + name)
    return false
  }
  const contents = () => webContents.getAllWebContents()
  const shell = contents().find(wc => URL.parse(wc.getURL())?.searchParams.get('view') === 'shell')
  const win = BaseWindow.getAllWindows().find(w => w.contentView.children.some(v => v.webContents === shell))
  const act = (...args) => shell.executeJavaScript('window.openarc.invoke(...' + JSON.stringify(args) + ')')
  const initial = await act('state.get')
  if (!win || Object.keys(initial.windows).length !== 1 || Object.keys(initial.tabs).length) throw Error('Requires an empty window and profile')
  const view = wc => win.contentView.children.find(v => v.webContents === wc && v.getVisible())
  const server = req('node:http').createServer((request, response) => {
    response.writeHead(200, { 'Content-Type': 'text/html' })
    response.end('<!doctype html><title>Find fixture</title><p>' + (request.url === '/peek' ? 'cobalt cobalt' : 'indigo indigo indigo ink') + '</p>')
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const base = 'http://127.0.0.1:' + server.address().port
  const page = async path => {
    const wc = await until(() => contents().find(w => w.getURL() === base + path && view(w)), path)
    await until(() => wc.executeJavaScript('document.readyState === "complete" && document.visibilityState === "visible"'), 'visible ' + path)
    return wc
  }
  const command = id => act('command.run', { id })
  let hud
  const open = async () => {
    await command('find.open')
    hud = await until(() => contents().find(w => URL.parse(w.getURL())?.searchParams.get('hud') === 'find' && view(w)), 'Find HUD')
    hud.setBackgroundThrottling(false)
    await until(() => hud.executeJavaScript('document.activeElement?.tagName === "INPUT"'), 'input focus')
  }
  const type = text => hud.executeJavaScript(`(() => {
    const input = document.querySelector('input')
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, ${JSON.stringify(text)})
    input.dispatchEvent(new Event('input', { bubbles: true }))
  })()`)
  const key = (key, shiftKey = false) => hud.executeJavaScript(`document.activeElement.dispatchEvent(new KeyboardEvent('keydown', ${JSON.stringify({ key, shiftKey, bubbles: true })}))`)
  const matches = expected => until(async () => (await hud.executeJavaScript('document.body.innerText.trim()')) === expected, null, 25)
  const checks = {}
  try {
    const tabId = await act('tab.new', { url: base + '/main' })
    const main = await page('/main')
    await act('tab.activate', { tabId })
    // A cold HUD can accept keystrokes before main's queued open reaches it.
    const pending = []
    const originals = new Map()
    const holdOpen = (_, wc) => {
      const send = wc.send
      originals.set(wc, send)
      wc.send = (channel, ...args) => {
        if (channel === 'findOpen') pending.push(() => send.call(wc, channel, ...args))
        else send.call(wc, channel, ...args)
      }
    }
    app.on('web-contents-created', holdOpen)
    try {
      await open()
      await hud.insertText('in')
      checks.earlyInput = await matches('1/4')
    } finally {
      app.off('web-contents-created', holdOpen)
      for (const [wc, send] of originals) if (!wc.isDestroyed()) wc.send = send
    }
    for (const send of pending) send()
    await hud.insertText('digo')
    checks.keptEarlyInput = await hud.executeJavaScript('document.activeElement?.value === "indigo"')
    checks.initial = await matches('1/3')
    const overlay = contents().find(w => w.getURL().includes('view=overlay'))
    const collapsed = (await act('state.get')).windows[win.id].sidebarCollapsed
    if (!collapsed) await act('sidebar.toggle')
    const focus = main.focus
    let pageFocus = 0
    try {
      main.focus = function () {
        pageFocus++
        return focus.call(this)
      }
      // The renderer can send unchanged slots after the tab was selected a second time.
      await act('layout.slots', { slots: [{ tabId, rect: view(main).getBounds(), radius: 10 }] })
      checks.resizeKeptFindFocus = pageFocus === 0 && !!view(hud)
      await act('layout.edgeHover')
      await until(() => view(overlay), 'sidebar over Find')
      await act('overlay.close')
      await until(() => !view(overlay), 'sidebar collapse')
      checks.keptFindFocus = pageFocus === 0 && !!view(hud) && await hud.executeJavaScript('document.activeElement?.value === "indigo"')
    } finally {
      main.focus = focus
      if (!collapsed) await act('sidebar.toggle')
    }
    await key('Enter')
    checks.next = await matches('2/3')
    await key('Enter', true)
    checks.previous = await matches('1/3')
    await command('find.previous')
    checks.wrapBack = await matches('3/3')
    await command('find.next')
    checks.wrapForward = await matches('1/3')
    if (dir) req('node:fs').writeFileSync(dir + '/find.png', await require('./capture-view.cjs')(hud))
    await type('missing')
    checks.noMatch = await matches('0/0')
    await type('')
    checks.cleared = await matches('')
    await hud.executeJavaScript('document.querySelector("button").focus()')
    await key('Escape')
    checks.buttonEscape = await until(() => !view(hud), null, 18)
    if (view(hud)) await act('find.stop')
    await act('peek.open', { url: base + '/peek' })
    const peek = await page('/peek')
    await open()
    await type('cobalt')
    checks.peekSearch = await matches('1/2')
    const bounds = view(peek).getBounds()
    const rect = view(hud).getBounds()
    checks.peekPlacement = rect.x >= bounds.x && rect.x + rect.width <= bounds.x + bounds.width && rect.y >= bounds.y
    const stops = []
    const original = [main, peek].map(wc => wc.stopFindInPage)
    try {
      for (const [i, wc] of [main, peek].entries()) wc.stopFindInPage = (...args) => {
        stops.push(wc)
        return original[i].apply(wc, args)
      }
      await key('Escape')
      checks.peekEscape = await until(() => !view(hud), null, 18) && stops.includes(peek) && !stops.includes(main)
    } finally {
      for (const [i, wc] of [main, peek].entries()) if (!wc.isDestroyed()) wc.stopFindInPage = original[i]
    }
    await act('overlay.close')
    await until(() => peek.isDestroyed(), 'Peek dismissed')
    await open()
    await type('indigo')
    checks.mainSearch = await matches('1/3')
    const spaceId = await act('space.new', { name: 'Find workflow', icon: '🔎' })
    await act('space.activate', { spaceId })
    await until(() => !view(main), 'Space changed')
    checks.spaceDismiss = await until(() => !view(hud), null, 18)
    await command('find.open')
    await pause(120)
    checks.noBlankFind = !view(hud)
    return { checks, failed: Object.keys(checks).filter(k => !checks[k]) }
  } finally {
    server.close()
  }
}
