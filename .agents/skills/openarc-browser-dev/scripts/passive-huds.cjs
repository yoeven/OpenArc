// Move over real links in two split panes. Inject only the ordered cancellation,
// stale notification and background events that are difficult to time by hand.
module.exports = async (req, dir) => {
  const { app, BaseWindow, screen, webContents } = req('electron')
  if (app.isPackaged || !app.commandLine.hasSwitch('user-data-dir') || !process.env.OA_TEST_WINDOW) throw Error('Requires an isolated development instance')
  const shell = webContents.getAllWebContents().find(w => w.getURL().includes('view=shell'))
  const win = BaseWindow.getAllWindows().find(w => w.contentView.children.some(v => v.webContents === shell))
  const invoke = (...args) => shell.executeJavaScript('window.openarc.invoke(...' + JSON.stringify(args) + ')')
  const state = () => invoke('state.get')
  if (!win || Object.keys((await state()).tabs).length) throw Error('Requires a blank window')
  const wait = ms => new Promise(resolve => setTimeout(resolve, ms))
  const until = async (label, read) => {
    for (let i = 0; i < 100; i++) {
      const result = await read()
      if (result) return result
      await wait(60)
    }
    throw Error('Timed out waiting for ' + label)
  }
  const view = wc => win.contentView.children.find(v => v.webContents === wc)
  const pane = id => until('visible split pane', async () => {
    const wc = webContents.fromId((await state()).tabs[id]?.webContentsId ?? -1)
    if (wc && view(wc)?.getVisible() && !wc.isLoading()) return wc
  })
  const hover = (page, url) => page.emit('update-target-url', {}, url)
  const checks = {}
  const first = await invoke('tab.new', { url: 'about:blank' })
  const second = await invoke('tab.new', { url: 'about:blank', background: true })
  const background = await invoke('tab.new', { url: 'about:blank', background: true })
  await invoke('split.add', { tabId: first, withTabId: second })
  const left = await pane(first)
  const right = await pane(second)
  const hidden = await until('background tab', async () => webContents.fromId((await state()).tabs[background]?.webContentsId ?? -1))
  const a = 'https://left.example.test/'
  const b = 'https://right.example.test/'
  // CDP pointer moves leave the real screen cursor wherever the user last placed it.
  const noop = () => {}
  const display = screen.on('display-added', noop)
  display.off('display-added', noop)
  const originalCursor = display.getCursorScreenPoint
  const point = (x, y) => {
    const bounds = win.getContentBounds()
    display.getCursorScreenPoint = () => ({ x: bounds.x + x, y: bounds.y + y })
  }
  try {
    point(40, 40)
    for (const [wc, url] of [[left, a], [right, b]]) {
      await wc.executeJavaScript(`document.body.innerHTML = '<a style="position:absolute;inset:0 0 60px" href="${url}">link</a>'`)
      wc.debugger.attach('1.3')
    }
    const move = (wc, overLink = true) => wc.debugger.sendCommand('Input.dispatchMouseEvent', {
      type: 'mouseMoved', x: 40, y: overLink ? 80 : view(wc).getBounds().height - 20
    })
    hover(left, a)
    const initialViews = win.contentView.children
    hover(left, '')
    const status = await until('status renderer', () => webContents.getAllWebContents().find(w => w.getURL().includes('hud=status')))
    await status.executeJavaScript('document.readyState')
    await wait(280)
    checks.coldCancel = !initialViews.some(v => v.webContents === status) && !view(status)
    const visible = () => !!view(status)?.getVisible()
    const shows = async text => visible() && (await status.executeJavaScript('document.body.innerText.trim()')) === text
    await move(left)
    await until('left preview', () => shows(a))
    checks.left = view(status).getBounds().x === view(left).getBounds().x
    await move(right)
    await until('right preview', () => shows(b))
    hover(left, '')
    await wait(180)
    checks.owner = await shows(b) && view(status).getBounds().x === view(right).getBounds().x
    if (dir) req('node:fs').writeFileSync(dir + '/status.png', await require('./capture-view.cjs')(status))
    // Keep the pointer over the same link. Chromium need not repeat update-target-url.
    const original = view(right).getBounds()
    const { width, height } = win.getContentBounds()
    win.setContentSize(width > 720 ? width - 64 : width + 64, height > 500 ? height - 64 : height + 64)
    await until('resized right pane', () => view(right).getBounds().height !== original.height)
    const resized = view(right).getBounds()
    const bubble = view(status).getBounds()
    checks.resize = await shows(b) && bubble.x === resized.x && bubble.y + bubble.height === resized.y + resized.height
    hover(right, '')
    win.setContentSize(width, height)
    await until('restored right pane', () => view(right).getBounds().height === original.height)
    await wait(120)
    checks.resizeKeepsDismissal = !visible()
    for (const [wc, url, name] of [[left, a, 'Left'], [right, b, 'Right']]) {
      const pane = view(wc).getBounds()
      const bottom = pane.y + pane.height
      point(pane.x + 10, bottom - 10)
      hover(wc, url)
      const moved = view(status).getBounds()
      checks['avoid' + name] = Math.abs(moved.x + moved.width - pane.x - pane.width) <= 1
      const edge = side => status.executeJavaScript(`(() => {
        const label = document.querySelector('.truncate')
        if (!label || label.textContent !== ${JSON.stringify(url)}) return false
        const bounds = label.getBoundingClientRect()
        return ${side === 'right' ? 'Math.abs(bounds.right - innerWidth) < 1 && getComputedStyle(label).borderRightWidth === "0px"' : 'bounds.left === 0 && getComputedStyle(label).borderLeftWidth === "0px"'}
      })()`)
      checks['anchored' + name] = await until('right edge ' + name, () => edge('right'))
      if (dir && wc === right) req('node:fs').writeFileSync(dir + '/avoided.png', await require('./capture-view.cjs')(status))
      point(pane.x - 10, bottom - 10)
      hover(wc, url)
      checks['outside' + name] = view(status).getBounds().x === pane.x && await until('left edge ' + name, () => edge('left'))
      point(pane.x + 10, bottom + 10)
      hover(wc, url)
      checks['below' + name] = view(status).getBounds().x === pane.x
    }
    point(40, 40)
    await move(right, false)
    hover(right, '')
    hover(hidden, a)
    await wait(180)
    checks.hiddenCannotCancelDismissal = !visible()
    await move(left, false)
    await move(left)
    await until('reshown left preview', () => shows(a))
    hover(left, '')
    await move(right)
    await until('replacement preview', () => shows(b))
    await wait(180)
    checks.supersede = await shows(b)
    right.debugger.detach()
    await invoke('tab.close', { tabId: second })
    await until('removed split', () => !view(right))
    checks.closedOwner = !visible()
    await move(left, false)
    await move(left)
    await until('remaining owner', () => shows(a))
    const reloaded = req('node:events').once(left, 'did-finish-load', { signal: AbortSignal.timeout(10000) })
    left.reload()
    await reloaded
    checks.navigatedOwner = !visible()
    hover(left, a)
    await until('source link before Peek', () => shows(a))
    await invoke('peek.open', { url: 'about:blank' })
    const preview = await pane((await state()).windows[win.id].peekTabId)
    hover(left, a)
    await wait(150)
    checks.noStatusThroughPeek = !visible()
    hover(preview, b)
    await until('preview link', () => shows(b))
    checks.previewStatus = view(status).getBounds().x === view(preview).getBounds().x
    await invoke('peek.close')
    await until('preview status dismissed', () => !visible())
    return { checks, failed: Object.keys(checks).filter(key => !checks[key]) }
  } finally {
    display.getCursorScreenPoint = originalCursor
    for (const wc of [left, right]) if (!wc.isDestroyed() && wc.debugger.isAttached()) wc.debugger.detach()
  }
}
