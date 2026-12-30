// Resize only disposable Little windows. Run in a fresh isolated instance.
module.exports = async (req, dir) => {
  const assert = req('node:assert/strict')
  const fs = req('node:fs')
  const path = req('node:path')
  const { app, BaseWindow, screen, webContents } = req('electron')
  const open = require('./open-test-window.cjs')
  const wait = ms => new Promise(resolve => setTimeout(resolve, ms))
  const until = async (label, read) => {
    for (let i = 0; i < 150; i++) {
      const value = await read()
      if (value) return value
      await wait(40)
    }
    throw Error('Timed out waiting for ' + label)
  }
  const shell = webContents.getAllWebContents().find(w => w.getURL().includes('view=shell'))
  const inv = (...args) => shell.executeJavaScript('window.openarc.invoke(...' + JSON.stringify(args) + ')')
  await inv('settings.update', { onboarded: true, warnBeforeQuit: false })
  const little = async () => (await open(req, 'little', () => inv('app.openLittleArc', {}))).win
  const size = win => win.getBounds().width + 'x' + win.getBounds().height
  const saved = async () => (await inv('state.get')).settings.littleSize
  const close = async win => {
    win.close()
    await until('Little window to close', () => win.isDestroyed())
  }
  const pointer = screen.getCursorScreenPoint
  const checks = {}
  const check = (name, actual, expected) => {
    assert.deepEqual(actual, expected, name)
    checks[name] = true
  }
  const area = screen.getPrimaryDisplay().workArea
  const at = { x: area.x + Math.round(area.width / 2) + 40, y: area.y + Math.round(area.height / 2) - 20 }
  screen.getCursorScreenPoint = () => at
  const centered = win => {
    const b = win.getBounds()
    return Math.abs(b.x + b.width / 2 - at.x) <= 1 && Math.abs(b.y + b.height / 2 - at.y) <= 1
  }
  try {
  const first = await little()
  check('defaultSize', size(first), Math.min(892, area.width - 40) + 'x' + Math.min(609, area.height - 40))
  check('centeredOnPointer', centered(first), true)
  const untouched = await little()
  first.setSize(720, 560)
  first.emit('resized')
  const second = await little()
  check('besideOpenWindow', [second.getBounds().x - untouched.getBounds().x, second.getBounds().y - untouched.getBounds().y, size(second)], [30, 30, size(untouched)])
  await close(second)
  await close(untouched)
  check('olderWindowKeepsSize', await saved(), { width: 720, height: 560 })
  await close(first)
  const next = await little()
  check('nextWindow', [size(next), centered(next)], ['720x560', true])
  next.setSize(640, 500)
  await close(next)
  Object.assign(at, { x: area.x + area.width - 5, y: area.y + 5 })
  const third = await little()
  check('sizeOnClose', size(third), '640x500')
  check('edgeMargin', [third.getBounds().x, third.getBounds().y], [area.x + area.width - 660, area.y + 20])
  third.setPosition(area.x + 20, area.y + 40)
  third.emit('blur')
  check('moveKeepsSize', await saved(), { width: 640, height: 500 })
  // Electron keeps the frame from its own last call. Zoom, the green button and a drag do not update it.
  const stale = win => Object.defineProperty(win, 'getNormalBounds', { value: () => ({ ...win.getBounds(), width: 892, height: 609 }) })
  stale(third)
  third.setBounds(area)
  third.emit('blur')
  check('zoomKeepsSize', [third.isNormal(), await saved()], [false, { width: 640, height: 500 }])
  third.setBounds({ x: area.x + 20, y: area.y + 40, width: 640, height: 500 })

  // An extension popup shares the window type, not the preference.
  const extension = path.join(dir, 'popup-extension')
  fs.mkdirSync(extension)
  fs.writeFileSync(path.join(extension, 'manifest.json'), JSON.stringify({ manifest_version: 3, name: 'Popup size fixture', version: '1' }))
  fs.writeFileSync(path.join(extension, 'page.html'), '<!doctype html><title>Popup size</title>')
  const history = await inv('tab.new', { url: 'openarc://history' })
  const ses = (await until('history page', async () => webContents.fromId((await inv('state.get')).tabs[history].webContentsId ?? -1))).session
  const { id } = await ses.extensions.loadExtension(extension)
  const tab = await inv('tab.new', { url: `chrome-extension://${id}/page.html` })
  const page = await until('extension page', async () => {
    const wc = webContents.fromId((await inv('state.get')).tabs[tab].webContentsId ?? -1)
    return wc?.getTitle() === 'Popup size' && wc
  })
  const known = new Set(BaseWindow.getAllWindows())
  void page.executeJavaScript(`chrome.windows.create({ type: 'popup', url: chrome.runtime.getURL('page.html') }).then(() => {})`).catch(() => {})
  const popup = await until('extension popup', () => BaseWindow.getAllWindows().find(w => !known.has(w) && w.isVisible()))
  check('extensionPopupSize', size(popup), Math.min(892, area.width - 40) + 'x' + Math.min(609, area.height - 40))
  // Sites open small sign-in and wallet popups. Only these may be smaller than a Little window.
  check('extensionPopupMinimum', popup.getMinimumSize(), [300, 160])
  check('littleMinimum', third.getMinimumSize(), [420, 320])
  popup.setSize(360, 200)
  check('smallExtensionPopup', size(popup), '360x200')
  popup.setSize(300, 160)
  const header = popup.contentView.children.find(view => view.webContents?.getURL().includes('view=little')).webContents
  const fits = () => header.executeJavaScript(`innerWidth === ${popup.getContentSize()[0]} && (() => {
    const buttons = [...document.querySelectorAll('header button')].slice(1)
    const boxes = buttons.map(button => button.getBoundingClientRect())
    return buttons.length === 4 && buttons.every(button => button.scrollWidth <= button.clientWidth) && boxes.every((box, i) => box.right <= (boxes[i + 1]?.left ?? innerWidth)) ? 'fits' : 'collides'
  })()`)
  check('smallestPopupControls', await until('small popup layout', fits), 'fits')
  popup.setSize(500, 400)
  popup.emit('resized')
  await close(popup)
  // The pointer is at the bottom, and the popup asks for more room than there is below it.
  Object.assign(at, { x: area.x + Math.round(area.width / 2), y: area.y + area.height - 10 })
  known.clear()
  for (const w of BaseWindow.getAllWindows()) known.add(w)
  const room = area.height - 60
  void page.executeJavaScript(`chrome.windows.create({ type: 'popup', width: 700, height: ${room}, url: chrome.runtime.getURL('page.html') }).then(() => {})`).catch(() => {})
  const tall = await until('sized extension popup', () => BaseWindow.getAllWindows().find(w => !known.has(w) && w.isVisible()))
  const placed = tall.getBounds()
  check('extensionPopupFits', [size(tall), placed.y >= area.y && placed.y + placed.height <= area.y + area.height], ['700x' + room, true])
  await close(tall)
  check('extensionPopupIgnored', await saved(), { width: 640, height: 500 })
  await until('saved preference', () => {
    const state = JSON.parse(fs.readFileSync(path.join(app.getPath('userData'), 'state.json'), 'utf8'))
    return state.settings.littleSize?.width === 640 && state.settings.littleSize.height === 500
  })
  checks.persisted = true
  await close(third)

  // A narrow window keeps the start of the address inside its field, clear of the window buttons.
  const server = req('node:http').createServer((_request, response) => response.writeHead(200, { 'Content-Type': 'text/html' }).end('<title>Narrow</title>'))
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  try {
    const url = 'http://long-documentation-address.for-narrow-windows.localhost:' + server.address().port + '/'
    const narrow = await open(req, 'little', () => inv('app.openLittleArc', { url }))
    // Extension popups can be as small as 300 by 160.
    narrow.win.setMinimumSize(300, 160)
    for (const width of [300, 420, 480, 560, 600, 630, 760]) {
      narrow.win.setSize(width, width === 300 ? 160 : 480)
      const layout = () => narrow.shell.executeJavaScript(`(() => {
        const address = document.querySelector('[aria-label="Edit address"]')
        if (innerWidth !== ${width} || !address.innerText.startsWith('long-documentation')) return
        const [box, field, tools] = [address, address.parentElement, address.nextElementSibling].map(el => el.getBoundingClientRect())
        const letters = document.createRange()
        letters.selectNodeContents(address)
        const start = letters.getBoundingClientRect().left
        const buttons = [...document.querySelectorAll('header button')].slice(1).map(el => el.getBoundingClientRect())
        const apart = buttons.every((b, i) => b.width > 0 && b.right <= (buttons[i + 1]?.left ?? innerWidth))
        const room = box.width - 8
        return apart && room >= 70 && start >= field.left && field.left >= 80 && box.left >= field.left && box.right <= tools.left ? 'inside' : JSON.stringify({ apart, room, start, box, field, tools })
      })()`)
      check('address' + width, await until('address at ' + width, layout), 'inside')
      if (width <= 420 || width === 600) fs.writeFileSync(path.join(dir, 'little-' + width + '.png'), await require('./capture-view.cjs')(narrow.shell))
    }
    await close(narrow.win)
  } finally {
    server.close()
    server.closeAllConnections()
  }

  // Regular and Incognito windows copy the window they came from.
  const main = BaseWindow.getAllWindows().find(w => w.contentView.children.some(v => v.webContents === shell))
  main.setBounds({ x: area.x + 30, y: area.y + 30, width: 900, height: 640 })
  main.emit('focus')
  const from = main.getBounds()
  const cascaded = win => [win.getBounds().x - from.x, win.getBounds().y - from.y, size(win)]
  const priv = (await open(req, 'incognito', () => inv('app.newWindow', { incognito: true }))).win
  check('incognitoCopiesSize', cascaded(priv), [29, 29, '900x640'])
  await close(priv)
  main.emit('focus')
  const blank = (await open(req, 'main', () => inv('command.run', { id: 'window.blank' }))).win
  check('blankCopiesSize', cascaded(blank), [29, 29, '900x640'])
  await close(blank)
  stale(main)
  main.emit('resized')
  main.emit('focus')
  const resized = (await open(req, 'main', () => inv('command.run', { id: 'window.blank' }))).win
  check('resizedSizeCopied', cascaded(resized), [29, 29, '900x640'])
  await close(resized)
  return { checks, failed: [] }
  } finally {
    screen.getCursorScreenPoint = pointer
  }
}
