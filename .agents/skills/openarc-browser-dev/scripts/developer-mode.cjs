// Run with main-eval.mjs in a fresh, desktop-level OpenArc process.
const menuKey = require('./menu-key.cjs')

module.exports = async (req, dir) => {
  const { app, BaseWindow, webContents, Menu, clipboard, nativeImage } = req('electron')
  if (!app.commandLine.hasSwitch('user-data-dir') || !process.env.OA_TEST_WINDOW) throw Error('must isolate')
  const view = (key) => webContents.getAllWebContents().find((w) => w.getURL().includes('view=' + key))
  const shell = view('shell')
  const overlay = view('overlay')
  const act = (...args) => shell.executeJavaScript('window.openarc.invoke(...' + JSON.stringify(args) + ')')
  const state = () => act('state.get')
  if (Object.keys((await state()).tabs).length) throw Error('must start blank')
  const delay = (ms) => new Promise((done) => setTimeout(done, ms))
  const shot = async (wc, name) => {
    wc.debugger.attach()
    try {
      const frame = await wc.debugger.sendCommand('Page.captureScreenshot')
      req('node:fs').writeFileSync(dir + '/' + name + '.png', Buffer.from(frame.data, 'base64'))
    } finally {
      wc.debugger.detach()
    }
  }
  const checks = {}
  const editing = {}
  const places = []
  let pending
  let release
  const hold = () => { pending = new Promise((done) => { release = done }) }
  const server = req('node:http').createServer(async (request, response) => {
    await pending
    response.writeHead(200, { 'Content-Type': 'text/html' }).end('<title>Development fixture</title><p>Local fixture</p><input><div style="height:1600px"></div>')
  })
  await new Promise((done) => server.listen(0, '127.0.0.1', done))
  const base = 'http://localhost:' + server.address().port
  const address = base + '/Case%20Sensitive/Path?a=1&b=B#fragment'
  const target = base + '/next?x=Two#section'
  const js = (code) => shell.executeJavaScript(code)
  const bar = (code) => overlay.executeJavaScript(code)
  const click = (name) => js('document.querySelector(\'.oa-dev-toolbar button[title="' + name + '"]\').click()')
  const text = () => js('document.querySelector(".oa-dev-address")?.innerText')
  const aligned = async (count) => {
    const slots = await js(`Array.from(document.querySelectorAll('[data-slot]'), el => [el.dataset.slot, el.getBoundingClientRect().toJSON()])`)
    const { tabs } = await state()
    const views = BaseWindow.getAllWindows().flatMap((w) => w.contentView.children)
    return slots.length === count && slots.every(([id, rect]) => {
      const bounds = views.find((v) => v.webContents?.id === tabs[id].webContentsId)?.getBounds()
      return bounds && ['x', 'y', 'width', 'height'].every((k) => Math.abs(bounds[k] - rect[k]) <= 1)
    })
  }
  const cleanEdge = () => js(`(() => {
    const toolbar = document.querySelector('.oa-dev-toolbar')
    const surface = getComputedStyle(toolbar.parentElement)
    return surface.backgroundImage === 'none' && surface.backgroundColor === 'rgba(0, 0, 0, 0)' &&
      toolbar.getBoundingClientRect().bottom === document.querySelector('[data-slot]').getBoundingClientRect().top
  })()`)
  const key = async (wc, keyCode, modifiers = []) => {
    wc.sendInputEvent({ type: 'keyDown', keyCode, modifiers })
    wc.sendInputEvent({ type: 'keyUp', keyCode, modifiers })
    await delay(320)
  }
  const pageLeft = accelerator => menuKey(Menu, accelerator, BaseWindow.getAllWindows().find(w => w.contentView.children.some(v => v.webContents === shell)))
  const edit = () => bar('(() => {const e=document.activeElement;return [e.value,e.selectionStart,e.selectionEnd,document.querySelectorAll("[data-cmd-index]").length]})()')
  const errors = () => js('document.querySelector(\'button[title="Toggle Console"]\')?.innerText')
  try {
    await act('settings.update', { searchSuggestions: false, showFullUrlInToolbar: false })
    hold()
    const tabId = await act('tab.new', { url: address })
    await delay(600)
    checks.coldLoading = (await state()).tabs[tabId].loading && await cleanEdge() && await aligned(1)
    await shot(shell, 'loading')
    release()
    await delay(650)
    const wc = webContents.fromId((await state()).tabs[tabId].webContentsId)
    const frame = await js('document.querySelector(".oa-dev-toolbar").getBoundingClientRect().toJSON()')
    checks.fullAddress = (await text()) === address && frame.height === 40
    await shot(shell, 'toolbar')
    // A burst of unrelated state changes must not reparse every mounted row's URL.
    await js(`(() => {
      const parse = URL.parse
      let calls = 0
      let received = 0
      const off = window.openarc.on('statePatch', () => received++)
      URL.parse = function (...args) {
        if (args[0] === ${JSON.stringify(address)}) calls++
        return parse.apply(this, args)
      }
      window.stopParseCheck = () => {
        URL.parse = parse
        off()
        delete window.stopParseCheck
        return { calls, received }
      }
    })()`)
    try {
      for (let i = 0; i < 20; i++) shell.send('statePatch', { set: {}, entries: {} })
      await delay(100)
    } finally {
      const { calls, received } = await js('window.stopParseCheck()')
      checks.stableDevMode = received >= 20 && calls < 20
    }
    const positions = await js(`[...document.querySelectorAll('.oa-dev-toolbar button[title]')].map(b => {
      const r = b.getBoundingClientRect()
      return [b.title, r.left, r.width, r.height]
    })`)
    const tools = positions.filter(([title]) => title !== address)
    checks.targets = tools.every(([, , w, h]) => w === 28 && h === 28) && tools[0][1] === frame.x + 8 && tools.at(-1)[1] === frame.right - 33
    checks.singleCamera = tools.filter(([title]) => title.startsWith('Capture')).map(([title]) => title).join('|') === 'Capture'
    checks.spacing = tools.slice(2, 7).map(([, x], i) => x - tools[i + 1][1]).join(',') === '56,44.5,28,28,44.5'
    const fs = req('node:fs')
    const spaceId = (await state()).spaces[0].id
    const theme = { arc: 'custom', mode: 'dark', colors: ['#666789'], intensity: 0.884, grain: 0 }
    await act('space.update', { spaceId, theme })
    const ids = []
    for (let i = 0; i < 3; i++) {
      const path = req('node:path').join(dir, 'toolbar-ext-' + i)
      fs.mkdirSync(path)
      const icon = await js(`(() => {
        const canvas = document.createElement('canvas')
        canvas.width = canvas.height = 32
        const ctx = canvas.getContext('2d')
        ctx.fillStyle = ['#2f80ed', '#e57420', '#449552'][${i}]
        ctx.beginPath()
        ctx.roundRect(0, 0, 32, 32, 6)
        ctx.fill()
        ctx.fillStyle = 'white'
        ctx.font = 'bold 20px system-ui'
        ctx.fillText(['A', 'B', 'C'][${i}], 9, 23)
        return canvas.toDataURL()
      })()`)
      fs.writeFileSync(path + '/action.png', Buffer.from(icon.split(',')[1], 'base64'))
      fs.writeFileSync(path + '/manifest.json', JSON.stringify({ manifest_version: 3, name: 'Toolbar Test ' + i, version: '1', action: { default_popup: 'popup.html', default_icon: 'action.png' } }))
      fs.writeFileSync(path + '/popup.html', '<title>Fixture popup</title><p>Local popup</p>')
      const ext = await wc.session.extensions.loadExtension(path + '//')
      ids.push(ext.id)
    }
    await act('settings.update', { pinnedExtensions: ids.slice(1) })
    await delay(300)
    const popup = Menu.prototype.popup
    let labels = []
    let menu
    try {
      Menu.prototype.popup = function (opts) {
        menu = this
        labels = this.items.map((item) => item.label)
        opts.callback?.()
      }
      await js('document.querySelector(\'button[title="Reload Options"]\').click()')
      await delay(100)
      checks.reloadMenu = labels.join('|') === 'Normal Reload|Hard Reload|Empty Cache and Hard Reload'
      await click('Split View Menu')
      await delay(100)
      checks.splitMenu = labels.join('|') === 'Add Right Split|Add Left Split||Add Top Split|Add Bottom Split'
      for (const [idx, direction, at] of [[1, 'row', 1], [0, 'row', 0], [3, 'column', 1], [4, 'column', 0]]) {
        if (idx !== 1) {
          await click('Split View Menu')
          await delay(110)
        }
        const label = labels[idx]
        await menu.items[idx].click()
        await delay(420)
        const split = Object.values((await state()).splits)[0]
        checks[label] = split.direction === direction && split.tabIds[at] === tabId && await bar('!!document.querySelector("input")')
        await act('overlay.close')
        await act('tab.close', { tabId: split.tabIds[1 - at] })
        await delay(350)
      }
      await js('document.querySelector(".oa-dev-address button").click()')
      await delay(280)
      await bar(`document.querySelector('button[title="Extensions Menu"]').click()`)
      await delay(350)
      const entries = await bar('Array.from(document.querySelectorAll("[role=dialog] button"),b=>b.innerText)')
      checks.extensions = entries.includes('Manage Extensions…') && entries.includes('Add Extension…')
      await shot(overlay, 'extensions')
      await bar(`document.querySelector('button[aria-label="Pin Toolbar Test 0"]').click()`)
      await delay(200)
      await key(overlay, 'Escape')
      checks.pin = await js(`document.querySelectorAll('.oa-dev-pins button').length === 3`)
      checks.actionIcons = await js(`document.querySelectorAll('.oa-dev-pins img').length === 3 && [...document.querySelectorAll('.oa-dev-pins img')].every(i => i.naturalWidth > 0)`)
      const resizeBar = async (width) => {
        await js(`document.querySelector('.oa-dev-toolbar').style.width = '${width ? width + 'px' : ''}'`)
        await delay(150)
      }
      try {
        await resizeBar(213)
        checks.minimumWidth = await js(`(() => {
          const strip = document.querySelector('.oa-dev-toolbar')
          const targets = ['Site Settings', 'Copy Link', 'Extensions Menu', 'Split View Menu'].map(name => strip.querySelector('button[title="' + name + '"]'))
          targets.push(strip.querySelector('.oa-dev-address button'))
          return strip.scrollWidth <= strip.clientWidth && targets.every(button => {
            const r = button.getBoundingClientRect()
            return r.width >= 28 && button.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2))
          })
        })()`)
        await shot(shell, 'minimum-width')
        await resizeBar(448)
        checks.clippedPins = await js(`(() => {
          const strip = document.querySelector('.oa-dev-pins')
          const buttons = strip.querySelectorAll('button')
          buttons[1].focus()
          return strip.clientWidth === 28 && !buttons[0].inert && document.activeElement !== buttons[1] && strip.scrollLeft === 0
        })()`)
      } finally {
        await resizeBar(0)
      }
      checks.restoredPins = await js(`document.querySelectorAll('.oa-dev-pins button:not([inert])').length === 3`)
      const blocker = Object.values((await state()).extensions).flat().find((e) => e.name === 'uBlock Origin Lite')
      if (blocker) {
        await act('settings.update', { pinnedExtensions: [...ids, blocker.id] })
        await delay(200)
      }
      await shot(shell, 'pinned')
      await act('settings.update', { pinnedExtensions: ids })
      await delay(150)
      await js(`document.querySelector('.oa-dev-pins button[title="Toolbar Test 0"]').dispatchEvent(new MouseEvent('contextmenu', {bubbles: true}))`)
      await delay(150)
      checks.context = labels.includes('Unpin') && labels.includes('Manage Extensions…')
      await menu.items.find((item) => item.label === 'Unpin')?.click()
      await delay(180)
      checks.unpin = await js(`document.querySelectorAll('.oa-dev-pins button').length === 2`)
      await click('Toolbar Test 1')
      await delay(500)
      const extensionPopup = webContents.getAllWebContents().find((w) => w.getURL() === 'chrome-extension://' + ids[1] + '/popup.html')
      checks.popup = !!extensionPopup && await extensionPopup.executeJavaScript("document.body.innerText === 'Local popup'")
      if (extensionPopup) {
        await extensionPopup.executeJavaScript(`Promise.all([
          chrome.action.setTitle({ tabId: ${wc.id}, title: 'Active fixture' }),
          chrome.action.setIcon({ tabId: ${wc.id}, path: 'action.png' }),
          chrome.action.setBadgeText({ tabId: ${wc.id}, text: '42' })
        ])`)
        await delay(280)
        const active = () => js(`document.querySelector('.oa-dev-pins button[title="Active fixture"]')?.innerText`)
        checks.actionUpdated = await active() === '42' && await js(`document.querySelector('.oa-dev-pins button[title="Active fixture"] img').src.includes('tabId=${wc.id}')`)
        extensionPopup.close()
        const another = await act('tab.new', { url: base + '/different' })
        await delay(500)
        checks.actionScope = !(await active()) && await js(`!!document.querySelector('.oa-dev-pins button[title="Toolbar Test 1"]')`)
        await act('tab.close', { tabId: another })
        await delay(450)
        checks.actionRestored = await active() === '42'
      }
      // Site Controls keeps the overlay at full width while it closes, and the icon's place must not be shifted twice.
      await act('settings.update', { pinnedExtensions: [ids[2]], sidebarPosition: 'right' })
      await act('command.run', { id: 'sidebar.toggle' })
      await delay(500)
      const { screen } = req('electron')
      const cursor = screen.getCursorScreenPoint
      const area = BaseWindow.getAllWindows().find(w => w.contentView.children.some(v => v.webContents === shell)).getBounds()
      screen.getCursorScreenPoint = () => ({ x: area.x + area.width - 80, y: area.y + 300 })
      const press = title => overlay.executeJavaScript(`!!document.querySelector('button[title="${title}"]') && (document.querySelector('button[title="${title}"]').click(), innerWidth)`)
      const hoverPopup = async through => {
        await act('overlay.open', { kind: 'sidebar' })
        await delay(700)
        if (through && !await press('Site controls')) throw Error('Site Controls button missing in the hover sidebar')
        if (through) {
          await delay(600)
          for (let i = 0; i < 40 && !await overlay.executeJavaScript(`!!document.querySelector('[data-scroll-behind]')`); i++) await delay(80)
          await overlay.executeJavaScript(`document.querySelector('[data-scroll-behind]').dispatchEvent(new MouseEvent('mousedown', { bubbles: true }))`)
          await delay(80)
        }
        const view = await press('Toolbar Test 2')
        if (!view) throw Error('Pinned icon missing in the hover sidebar')
        await delay(600)
        const popup = webContents.getAllWebContents().find(w => w.getURL() === 'chrome-extension://' + ids[2] + '/popup.html')
        const { x, width } = req('electron').BrowserWindow.fromWebContents(popup).getBounds()
        popup.close()
        await delay(300)
        return { x, right: x + width, view }
      }
      places.push(await hoverPopup(false))
      // The card's exit is short. Only a click before the view narrows again tests the anchor.
      for (let i = 0; i < 5 && !(places[1]?.view > places[0].view); i++) places[1] = await hoverPopup(true)
      checks.hoverPopupTimed = places[1].view > places[0].view
      checks.hoverPopup = places.every(p => p.x === places[0].x && p.x >= area.x + area.width / 2 && p.right <= area.x + area.width)
      screen.getCursorScreenPoint = cursor
      await act('overlay.close')
      await act('command.run', { id: 'sidebar.toggle' })
      await act('settings.update', { pinnedExtensions: [], sidebarPosition: 'left' })
      await delay(900)
    } finally {
      Menu.prototype.popup = popup
    }
    const narrow = await js(`(() => {
      const el = document.querySelector('.oa-dev-toolbar')
      el.style.width = '330px'
      const fits = el.scrollWidth <= el.clientWidth && el.querySelector('.oa-dev-address').clientWidth > 0
      el.style.removeProperty('width')
      return fits
    })()`)
    checks.narrow = narrow
    const { writeText, write } = clipboard
    let copied = ''
    const heights = []
    const widths = []
    try {
      clipboard.writeText = (value) => { copied = value }
      clipboard.write = async (items) => {
        const blob = await items[0].getType('image/png')
        const bytes = Buffer.from(await blob.arrayBuffer())
        const size = nativeImage.createFromBuffer(bytes).getSize()
        heights.push(size.height)
        widths.push(size.width)
        req('node:fs').writeFileSync(dir + '/capture' + heights.length + '.png', bytes)
      }
      await click('Copy Link')
      await delay(120)
      checks.copy = copied === address
      await act('tab.capture', { tabId })
      await act('tab.capture', { tabId, fullPage: true })
      checks.captures = heights[0] > 0 && heights[1] > heights[0]
      await click('Capture')
      await delay(500)
      const rect = await bar(`document.querySelector('[aria-label="Capture selection"]').getBoundingClientRect().toJSON()`)
      const mouse = (type, dx, dy) => overlay.sendInputEvent({ type, x: rect.x + dx, y: rect.y + dy, button: 'left', clickCount: 1 })
      mouse('mouseDown', 200, 120)
      mouse('mouseMove', 40, 40)
      await delay(250)
      await shot(overlay, 'area')
      mouse('mouseUp', 40, 40)
      await delay(500)
      checks.area = heights.length === 3 && widths[2] === 2 * heights[2] && [160, 320].includes(widths[2])
      await click('Capture')
      await delay(250)
      await key(overlay, 'Escape')
      checks.cancelArea = heights.length === 3 && !(await bar('!!document.querySelector("[role=region]")'))
    } finally {
      clipboard.writeText = writeText
      clipboard.write = write
    }
    await js('document.querySelector(".oa-dev-address button").click()')
    await delay(350)
    const [value, start, end, rows] = await edit()
    const field = await bar('document.querySelector(".oa-dev-toolbar")?.getBoundingClientRect().toJSON()')
    checks.inPlace = value === address && start === 0 && end === address.length && rows === 0 && frame.x === field?.x && frame.y === field?.y && frame.width === field?.width
    checks.editorCorners = await bar('getComputedStyle(document.querySelector(".oa-dev-toolbar").parentElement.parentElement).borderTopLeftRadius') === await js('getComputedStyle(document.querySelector(".oa-dev-toolbar")).borderTopLeftRadius')
    await shot(overlay, 'selected')
    await overlay.insertText(target)
    await delay(350)
    checks.results = (await edit())[0] === target && (await edit())[3] > 0 && (await edit())[3] <= 5
    await shot(overlay, 'typing')
    await key(overlay, 'Escape')
    checks.cancel = wc.getURL() === address && (await text()) === address
    await key(wc, 'L', ['meta'])
    const currentFirst = () => bar('document.querySelector(\'[data-cmd-index="0"][aria-selected="true"]\')?.innerText')
    checks.location = (await edit())[0] === address && (await edit())[2] === address.length && await currentFirst() === 'Development fixture'
    await shot(overlay, 'shortcut')
    await overlay.insertText(target)
    await key(overlay, 'Enter')
    checks.return = wc.getURL() === target && (await text()) === target && Object.keys((await state()).tabs).length === 1
    await wc.executeJavaScript('console.log("log");console.warn("warn");console.error("test");console.error("test 2")')
    await delay(200)
    checks.count = (await errors()) === '2'
    await wc.executeJavaScript('history.pushState(null, "", "/changed#Section")')
    await delay(200)
    checks.sameDocument = (await text()) === base + '/changed#Section' && (await errors()) === '2'
    hold()
    await act('tab.reload', { tabId })
    await delay(400)
    checks.reloading = (await state()).tabs[tabId].loading && await cleanEdge() && await aligned(1)
    release()
    await delay(650)
    checks.reset = !(await errors())
    const waitForTools = async (label, ready) => {
      for (let i = 0; i < 100; i++) {
        const frontend = wc.devToolsWebContents
        if (!ready) {
          if (!wc.isDevToolsOpened() && !frontend) return true
        } else if (wc.isDevToolsOpened() && frontend && !frontend.isDestroyed() && !frontend.isLoadingMainFrame() && await ready(frontend)) return true
        await delay(50)
      }
      throw Error('Timed out waiting for DevTools ' + label)
    }
    const panel = (name) => waitForTools(name, async frontend => await frontend.executeJavaScript("import('./ui/legacy/legacy.js').then(ui=>ui.InspectorView.InspectorView.instance().tabbedPane.selectedTabId)") === name)
    await click('Toggle Network Panel')
    checks.network = await panel('network')
    await click('Toggle Console')
    checks.console = await panel('console')
    await click('Toggle Console')
    checks.toggle = await waitForTools('toggle closed')
    await click('Inspect Element')
    checks.inspect = await waitForTools('element picker', frontend => frontend.executeJavaScript(`(() => {
      const all = (el) => [...el.querySelectorAll('*')].flatMap(n => [n, ...(n.shadowRoot ? all(n.shadowRoot) : [])])
      return all(document).some(n => n.matches('[aria-pressed=true]') && /select an element/i.test(n.ariaLabel))
    })()`))
    const inspector = wc.devToolsWebContents
    await shot(inspector, 'inspect')
    const dock = (side) => wc.devToolsWebContents.executeJavaScript("import('./ui/legacy/legacy.js').then(ui => ui.DockController.DockController.instance().setDockSide(" + JSON.stringify(side) + "))")
    await dock('bottom')
    const bottom = frontend => frontend.executeJavaScript("document.body?.classList.contains('bottom')")
    checks.dockBottom = await waitForTools('bottom dock', bottom)
    await act('command.run', { id: 'devtools.toggle' })
    await waitForTools('close before reopening')
    await key(wc, 'I', ['meta', 'alt'])
    pageLeft('CmdOrCtrl+Alt+I')
    checks.rememberDock = await waitForTools('reopen docked', frontend => frontend !== inspector && bottom(frontend))
    await dock('undocked')
    checks.undock = await waitForTools('undock', frontend => frontend.executeJavaScript("document.body?.classList.contains('undocked') && !document.body.classList.contains('bottom')"))
    await act('command.run', { id: 'devtools.toggle' })
    checks.close = await waitForTools('close')
    await key(wc, 'D', ['control'])
    pageLeft('Ctrl+D')
    await delay(320)
    checks.disable = !(await text())
    const other = await act('tab.new', { url: base.replace('localhost', '127.0.0.1') + '/alt' })
    await delay(550)
    checks.otherHost = (await text())?.endsWith('/alt') === true
    await act('tab.close', { tabId: other })
    await delay(350)
    checks.retained = !(await text())
    await key(wc, 'D', ['control'])
    pageLeft('Ctrl+D')
    await delay(320)
    checks.enable = (await text()) === wc.getURL()
    await act('sidebar.toggle')
    await delay(550)
    await key(wc, 'L', ['meta'])
    checks.collapsed = (await edit())[0] === wc.getURL() && await currentFirst() === 'Development fixture'
    await key(overlay, 'Escape')
    await act('sidebar.toggle')
    await delay(550)
    const second = await act('tab.new', { url: base + '/second' })
    await delay(600)
    await act('split.add', { tabId, withTabId: second })
    await act('tab.focusPane', { tabId: second })
    await delay(350)
    checks.split = (await text()) === base + '/second'
    const splitId = (await state()).tabs[tabId].splitId
    await act('split.resize', { splitId, sizes: [0.34, 0.66] })
    await delay(300)
    checks.resizedPanes = await aligned(2)
    const divider = () => js(`Array.from(document.querySelectorAll('div')).find(el => el.style.cursor === 'col-resize').getBoundingClientRect().x`)
    const left = await divider()
    const drag = async (end) => {
      await js(`(() => {
        const handle = Array.from(document.querySelectorAll('div')).find(el => el.style.cursor === 'col-resize')
        handle.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, pointerId: 1, clientX: ${left} }))
        window.dispatchEvent(new PointerEvent('pointermove', { pointerId: 1, clientX: ${left + 100} }))
      })()`)
      await delay(150)
      const moved = Math.abs(await divider() - left - 100) < 0.1 && await aligned(2)
      await js(`window.dispatchEvent(new PointerEvent('${end}', { pointerId: 1, clientX: ${left + 100} }))`)
      await delay(200)
      return moved && await aligned(2)
    }
    checks.cancelResize = await drag('pointercancel') && await divider() === left
    checks.blurResize = await drag('blur') && await divider() === left
    checks.commitResize = await drag('pointerup') && (await state()).splits[splitId].sizes[0] > 0.34 && Math.abs(await divider() - left - 100) < 0.1
    await act('tab.focusPane', { tabId })
    await delay(350)
    checks.pane = (await text()) === wc.getURL()
    await act('command.run', { id: 'tab.openLocation' })
    await delay(300)
    await overlay.insertText(target)
    await key(overlay, 'Enter')
    const tabs = (await state()).tabs
    checks.paneEdit = tabs[tabId].url === target && tabs[second].url === base + '/second'
    await key(wc, 'L', ['meta'])
    editing.opened = await edit()
    await overlay.insertText(base + '/space here?name=a b')
    editing.typed = await edit()
    await key(overlay, 'Enter')
    editing.submitted = wc.getURL()
    for (let i = 0; i < 60 && wc.isLoadingMainFrame(); i++) await delay(50)
    editing.final = wc.getURL()
    checks.spaces = wc.getURL() === base + '/space%20here?name=a%20b'
    const menus = Menu.getApplicationMenu().items.find((i) => i.label === 'View').submenu.items
    const developer = menus.find((i) => i.label === 'Developer')?.submenu.items
    checks.menu = ['JavaScript Console', 'Network Inspector', 'Inspect Element'].every((label) => developer?.some((item) => item.label === label))
    const session = wc.session
    session.protocol.handle('https', () => new Response('<title>Local response</title>', { headers: { 'Content-Type': 'text/html' } }))
    try {
      const site = 'https://fixture.example:8443/demo?local=true#test'
      const manual = await act('tab.new', { url: site })
      await delay(650)
      checks.regular = !(await text()) && await aligned(1)
      await act('site.toggleDevMode', { tabId: manual })
      await delay(300)
      checks.manual = (await text()) === site && await cleanEdge() && await aligned(1)
      await click('Site Settings')
      await delay(300)
      await bar('Array.from(document.querySelectorAll("button")).find(b=>b.innerText.includes("Developer Mode")).click()')
      await delay(300)
      checks.siteControls = !(await text())
      await act('overlay.close')
      await act('tab.close', { tabId: manual })
    } finally {
      session.protocol.unhandle('https')
    }
    // ArcMod selects a bare root slash on ⌘L while the idle strip omits it.
    const root = 'http://127.0.0.1:' + server.address().port + '/'
    const before = new Set(BaseWindow.getAllWindows())
    const until = async (label, read) => {
      for (let i = 0; i < 100; i++) {
        const result = await read()
        if (result) return result
        await delay(40)
      }
      throw Error('Timed out waiting for ' + label)
    }
    await act('app.newWindow', { incognito: true })
    const priv = await until('private window', () => BaseWindow.getAllWindows().find(w => !before.has(w) && w.isVisible()))
    try {
      const owned = role => until('private ' + role, () => webContents.getAllWebContents().find(w => {
        const params = URL.parse(w.getURL())?.searchParams
        return params?.get('view') === role && params.get('windowId') === String(priv.id) && !w.isLoadingMainFrame()
      }))
      const owner = await owned('shell')
      const picker = await owned('overlay')
      if (owner.session.isPersistent()) throw Error('Expected a private shell')
      await owner.executeJavaScript("window.openarc.invoke('overlay.close')")
      await owner.executeJavaScript(`window.openarc.invoke('tab.new', { url: ${JSON.stringify(root)} })`)
      const page = await until('private loopback root', () => priv.contentView.children.find(v => v.webContents?.getURL() === root && !v.webContents.isLoading())?.webContents)
      const compact = () => owner.executeJavaScript('document.querySelector(".oa-dev-address")?.innerText')
      await until('private developer strip', compact)
      checks.rootStrip = await compact() === root.slice(0, -1)
      await page.executeJavaScript(`(() => {
        const a = document.createElement('a')
        Object.assign(a, { id: 'child', href: '/child', target: '_blank', textContent: 'Open child' })
        document.body.prepend(a)
        a.focus()
      })()`)
      await key(page, 'L', ['meta'])
      checks.rootSelection = await picker.executeJavaScript(`(() => {
        const input = document.querySelector('.oa-dev-address input')
        const rows = document.querySelectorAll('[data-cmd-index]')
        return !!input && input === document.activeElement && input.value === ${JSON.stringify(root)} &&
          input.selectionStart === 0 && input.selectionEnd === input.value.length && rows.length === 5 &&
          rows[0].ariaSelected === 'true' && rows[0].innerText === 'Development fixture'
      })()`)
      await key(picker, 'Escape')
      checks.rootEscape = page.getURL() === root && await compact() === root.slice(0, -1) &&
        await page.executeJavaScript('document.activeElement?.id === "child"') &&
        !priv.contentView.children.some(v => v.webContents === picker && v.getVisible())
      // A full address opens another private tab even if the underlying tab already shows that URL.
      await key(page, 'T', ['meta'])
      const rows = () => picker.executeJavaScript(`Array.from(document.querySelectorAll('[data-cmd-index]')).filter(el => !el.closest('[inert]')).map(el => el.innerText)`)
      const address = new URL(root).host
      await picker.insertText(address)
      await until('private direct address', async () => (await rows())[0]?.includes(address))
      const direct = await rows()
      checks.privateDirect = direct.length === 2 && !direct.some(text => text.includes('Switch to Tab'))
      await key(picker, 'Enter')
      const peer = await until('second private root', () => priv.contentView.children.find(v => v.getVisible() && v.webContents !== page && v.webContents?.getURL() === root && !v.webContents.isLoading())?.webContents)
      checks.privateRepeat = !page.isDestroyed() && peer.id !== page.id && peer.session === page.session
      await key(peer, 'T', ['meta'])
      await picker.insertText('development fixtur')
      await until('other private tab by title', async () => (await rows()).some(text => text.includes('Switch to Tab')))
      const matches = await rows()
      checks.privateSwitch = matches.length === 2 && matches[1].includes('Development fixture') && matches[1].includes('Switch to Tab')
      await key(picker, 'Down')
      await key(picker, 'Enter')
      await until('private original page', () => priv.contentView.children.some(v => v.getVisible() && v.webContents === page))
      checks.privateFocus = await page.executeJavaScript('document.activeElement?.id === "child"')
    } finally {
      if (!priv.isDestroyed()) priv.close()
    }
    return { checks, editing, places, failed: Object.keys(checks).filter((k) => !checks[k]) }
  } finally {
    release?.()
    server.close()
  }
}
