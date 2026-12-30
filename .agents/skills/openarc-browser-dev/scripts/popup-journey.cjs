// Wheel targeting, keyboard dismissal and resizing in a fresh development window.
module.exports = async (req, dir) => {
  const { app, webContents, BaseWindow, screen } = req('electron')
  if (app.isPackaged || !app.commandLine.hasSwitch('user-data-dir') || !process.env.OA_TEST_WINDOW) throw Error('Requires an isolated development instance')
  const view = name => webContents.getAllWebContents().find(w => w.getURL().includes('view=' + name))
  const shell = view('shell')
  const overlay = view('overlay')
  const win = BaseWindow.getAllWindows().find(w => w.contentView.children.some(v => v.webContents === shell))
  const slot = wc => win.contentView.children.find(v => v.webContents === wc && v.getVisible())
  const act = (...args) => shell.executeJavaScript('window.openarc.invoke(...' + JSON.stringify(args) + ')')
  const state = () => act('state.get')
  const read = expression => overlay.executeJavaScript(expression)
  const send = (method, params) => overlay.debugger.sendCommand('Input.' + method, params)
  const wait = ms => new Promise(resolve => setTimeout(resolve, ms))
  const until = async (test, name) => {
    for (let i = 0; i < 120; i++) {
      const result = await test()
      if (result) return result
      await wait(40)
    }
    throw Error('Timed out waiting for ' + name)
  }
  const wheel = async (x, y, deltaY) => {
    await send('dispatchMouseEvent', { type: 'mouseMoved', x, y })
    await send('dispatchMouseEvent', { type: 'mouseWheel', x, y, deltaX: 0, deltaY })
    await wait(280)
  }
  const esc = async () => {
    for (const type of ['rawKeyDown', 'keyUp']) await send('dispatchKeyEvent', { type, code: 'Escape', key: 'Escape', windowsVirtualKeyCode: 27 })
    await wait(300)
  }
  const initial = await state()
  if (!win || Object.keys(initial.tabs).length) throw Error('Requires one blank window')
  const checks = {}
  const samples = {}
  const server = req('node:http').createServer((q, r) => {
    r.writeHead(200, { 'Content-Type': 'text/html' })
    r.end('<!doctype html><title>Test scroll</title><style>body{height:7000px;margin:0}section{overflow-y:auto;position:fixed;top:20%;right:2%;width:23%;height:30%}section div{height:3000px}</style><section><div>Nested</div></section>')
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  try {
    overlay.setBackgroundThrottling(false)
    overlay.debugger.attach('1.3')
    const area = [1300, 840]
    const compact = win.getMinimumSize()
    win.setSize(...area)
    await act('settings.update', { sidebarPosition: 'right', sidebarWidth: 420, showUrlInSidebar: true, developerModeOnLocalhost: false })
    const tabId = await act('tab.new', { url: 'http://127.0.0.1:' + server.address().port + '/' })
    const spaceId = (await state()).windows[win.id].activeSpaceId
    const page = await until(async () => webContents.fromId((await state()).tabs[tabId]?.webContentsId ?? -1), 'page')
    await until(() => slot(page) && page.getTitle() === 'Test scroll', 'visible tab')
    page.setBackgroundThrottling(false)
    await wait(500)
    await require('./capture-view.cjs')(page)
    const positions = () => page.executeJavaScript('[scrollY,document.querySelector("section").scrollTop]')
    const open = async (kind, anchor, extra = {}) => {
      await act('overlay.open', { kind, anchor, tabId, spaceId, ...extra })
      await until(() => slot(overlay) && read('!!document.querySelector("button,input")'), kind)
      await wait(400)
      // A covered window can stop painting partway through the opening motion. Ask for frames until the card is full size.
      await until(() => {
        overlay.capturePage({ x: 0, y: 0, width: 8, height: 8 }).catch(() => {})
        return read(`(() => {
          const card = document.querySelector('[role=dialog],.oa-card') || document.querySelector('button,input').closest('div[style*="transform-origin"]')
          return !card || Math.abs(card.getBoundingClientRect().width - card.offsetWidth) < 0.5
        })()`)
      }, kind + ' at full size')
    }
    const measurePanel = `(() => {
        const controls = [...document.querySelectorAll('button,input')].filter(b => b.offsetWidth && !b.disabled && !b.closest('[inert]'))
        const panel = document.querySelector('[role=dialog],.oa-card') || controls[0]?.closest('div[style*="transform-origin"]')
        if (!panel) return {missing:true}
        const r = panel.getBoundingClientRect()
        const scroll = [panel, ...panel.querySelectorAll('*')].find(el=>el.scrollHeight>el.clientHeight+1 && getComputedStyle(el).overflowY==='auto')
        const pointer = panel.querySelector(':scope > svg')?.getBoundingClientRect()
        const pivot = getComputedStyle(panel).transformOrigin.split(' ').map(parseFloat)
        const last = controls.at(-1)
        const b = last?.getBoundingClientRect()
        return {
          pivot, arrow: pointer && [pointer.x + pointer.width / 2 - r.x, pointer.y - r.y],
          panel: [r.x, r.y, r.width, r.height], inside: r.x>=0 && r.right<=innerWidth+0.5 && r.y>=0 && r.bottom<=innerHeight+0.5,
          button: b && [b.x, b.y, b.width, b.height],
          visible: b && last.contains(document.elementFromPoint(b.x+b.width/2,b.y+b.height/2)),
          scrollable: !!scroll, height: scroll?.scrollHeight
        }
      })()`
    const measure = async (name, first = false) => {
      const data = samples[name] = first ? await until(() => read('window.firstResize'), 'first resize frame') : await read(measurePanel)
      if (name.includes('-controls')) checks[name + 'Pivot'] = !!data.arrow && data.arrow.every((v, i) => Math.abs(v - data.pivot[i]) < 1)
      checks[name + 'Reachable'] = !!data.inside && !!(data.visible || data.scrollable)
      if (dir && (!checks[name + 'Reachable'] || name.endsWith('controlsResized') || name.endsWith('tabIconCompact'))) {
        req('node:fs').writeFileSync(dir + '/' + name + '.png', await require('./capture-view.cjs')(overlay))
      }
    }
    const close = async name => {
      await esc()
      checks[name + 'Esc'] = !slot(overlay)
      if (slot(overlay)) await act('overlay.close')
      await wait(200)
    }
    const cases = [
      ['controls', 'siteControls', 34, 54],
      ['extensions', 'toolbarExtensions', 60, 12],
      ['downloads', 'downloads', 135, -45],
      ['editor', 'spaceEditor', 100, 123],
      ['tabIcon', 'tabIcon', 100, 145],
      ['spaceIcon', 'spaceEditor', 86, -45, {mode:'icon'}]
    ]
    for (const side of ['right', 'left']) {
      await act('settings.update', { sidebarPosition: side })
      for (const [name, kind, inset, y, extra] of cases) {
        const id = side + '-' + name
        const anchor = ([w, h]) => ({ x: side === 'right' ? w - inset : inset - 22, y: y < 0 ? h + y : y, width: 22, height: 28 })
        win.setSize(...area)
        await wait(300)
        await open(kind, anchor(area), extra)
        await measure(id + 'Initial')
        // Read layout before React's resize handler. A later screenshot can miss an offscreen first frame.
        await read(`window.firstResize = null
          window.addEventListener('resize', () => { window.firstResize = ${measurePanel} }, { once: true, capture: true })`)
        win.setSize(...compact)
        await until(() => read('innerWidth === ' + compact[0]), 'window resize')
        await measure(id + 'FirstResize', true)
        await wait(220)
        await measure(id + 'Resized')
        await close(id)
        await open(kind, anchor(compact), extra)
        await measure(id + 'Compact')
        await act('overlay.close')
        await wait(290)
      }
    }

    win.setSize(...area)
    await act('settings.update', { sidebarPosition: 'left', sidebarWidth: 238 })
    await wait(550)
    const pageWheel = async name => {
      const r = slot(page).getBounds()
      const before = await positions()
      await wheel(r.x + r.width - 78, r.y + r.height - 135, 123)
      const outer = await positions()
      await wheel(r.x + r.width - 78, r.y + Math.floor(r.height * 0.32), 103)
      const inner = await positions()
      samples[name + 'Wheel'] = { before, outer, inner, open: !!slot(overlay) }
      const pass = ['siteControls', 'toolbarExtensions', 'downloads', 'permission'].includes(name)
      const expected = pass ? outer[0] > before[0] && inner[1] > outer[1] : outer[0] === before[0] && inner[1] === outer[1]
      checks[name + 'Wheel'] = !!slot(overlay) && expected && outer[1] === before[1] && inner[0] === outer[0]
      if (!pass) return
      const hit = await read(`(() => {
        const card = document.querySelector('[data-scroll-behind]')?.firstElementChild
        const r = card?.getBoundingClientRect()
        return r && { x: Math.floor(r.right - 24), y: Math.floor(r.y + r.height / 2) }
      })()`)
      if (hit) await wheel(hit.x, hit.y, 240)
      checks[name + 'Card'] = !!hit && hit.x > r.x && (await positions()).every((v, i) => v === inner[i])
    }
    const anchor = { x: 184, y: 54, width: 28, height: 30 }
    let oldId
    for (const kind of ['siteControls', 'toolbarExtensions', 'downloads', 'permission', 'deviceChooser', 'rename', 'newProfile']) {
      await open(kind, { ...anchor, y: kind === 'downloads' ? 774 : 54 }, kind === 'permission'
        ? { permission: { requestId: 'synthetic', permission: 'camera', origin: 'https://example.test' } }
        : kind === 'deviceChooser' ? { chooser: { kind: 'usb', requestId: 'mock-usb', origin: 'https://example.test', devices: [] } } : {})
      if (kind === 'siteControls') oldId = await read('Number(document.querySelector("[data-scroll-behind]").dataset.scrollBehind)')
      await pageWheel(kind)
      await close(kind)
    }
    await open('siteControls', anchor)
    // Dark colours sampled from ArcMod 1.168.0 on 29 Dec 2026.
    samples.siteColours = await read(`(() => {
      const card = document.querySelector('[role=dialog]')
      const look = title => getComputedStyle(card.querySelector('button[title="' + title + '"]'))
      return [getComputedStyle(card).backgroundColor, look('Add Extensions').backgroundColor, look('This connection is not secure').backgroundColor, look('More').backgroundColor, look('Share').backgroundImage]
    })()`)
    checks.siteColours = samples.siteColours.join() === ['rgba(43, 43, 49, 0.93)', 'rgba(255, 255, 255, 0.04)', 'rgba(255, 255, 255, 0.04)', 'rgb(68, 68, 68)', 'linear-gradient(rgb(38, 38, 38), rgb(22, 22, 22))'].join()
    if (dir) req('node:fs').writeFileSync(dir + '/siteColours.png', await require('./capture-view.cjs')(overlay))
    const r = slot(page).getBounds()
    const point = { x: r.x + r.width - 60, y: r.y + r.height - 100, dx: 0, dy: 130 }
    const before = await positions()
    const currentId = await read('Number(document.querySelector("[data-scroll-behind]").dataset.scrollBehind)')
    await read('window.openarc.invoke("overlay.scrollBehind",' + JSON.stringify({ ...point, overlayId: oldId }) + ')')
    await act('overlay.scrollBehind', { ...point, overlayId: currentId })
    await read('document.querySelector("[data-scroll-behind]").dispatchEvent(new WheelEvent("wheel",' + JSON.stringify({ bubbles: true, ctrlKey: true, clientX: point.x, clientY: point.y, deltaY: point.dy }) + '))')
    await wait(350)
    checks.staleWrongSenderOrZoom = !!oldId && currentId !== oldId && (await positions()).every((v, i) => v === before[i])
    await read('document.activeElement.dispatchEvent(new KeyboardEvent("keydown",{key:"Escape",isComposing:true,bubbles:true}))')
    await wait(290)
    checks.imeKeepsCard = !!slot(overlay)
    await close('afterIME')
    await open('siteControls', anchor)
    const visibleId = await read('Number(document.querySelector("[data-scroll-behind]").dataset.scrollBehind)')
    const change = (overlayId, setting) => read('window.openarc.invoke("site.setPermission",' + JSON.stringify({ tabId, permission: 'popups', setting, overlayId }) + ')')
    const popups = async () => (await act('site.permissions', { tabId })).find(row => row.permission === 'popups')?.setting ?? 'ask'
    await change(visibleId, 'allow')
    checks.currentCanChange = await popups() === 'allow'
    await change(currentId, 'block')
    checks.staleCannotReplace = await popups() === 'allow'
    const action = (overlayId, action) => read('window.openarc.invoke("site.action",' + JSON.stringify({ tabId, overlayId, action, anchor }) + ')')
    await action(currentId, 'region')
    await act('site.action', { tabId, overlayId: visibleId, action: 'region' })
    await wait(300)
    checks.staleActionKeepsCard = await read('Number(document.querySelector("[data-scroll-behind]")?.dataset.scrollBehind)') === visibleId
    checks.staleCardNoScreenshot = await read('window.openarc.invoke("tab.captureFrame",' + JSON.stringify({ tabId, overlayId: visibleId }) + ').then(result => result === null)')
    await page.executeJavaScript('history.pushState(null,"","/same-document#part")')
    await wait(350)
    checks.sameDocumentKeepsControls = !!slot(overlay)
    await page.loadURL('http://localhost:' + server.address().port + '/replaced')
    await wait(450)
    checks.documentReleasesControls = !slot(overlay)
    await change(visibleId, 'allow')
    checks.newSiteUnchanged = await popups() === 'ask'
    if (slot(overlay)) await act('overlay.close')
    await wait(300)
    await open('siteControls', anchor)
    await change(visibleId, 'allow')
    checks.reopenedSiteUnchanged = await popups() === 'ask'
    await read('document.querySelector(\'button[title="Capture a portion of this page"]\').click()')
    await until(() => read('!!document.querySelector(\'[aria-label="Capture selection"]\')'), 'capture selection')
    checks.newCardCanCapture = !!slot(overlay)
    await close('replacement')
    const other = await act('tab.new', { url: 'http://127.0.0.1:' + server.address().port + '/other' })
    const second = await until(async () => webContents.fromId((await state()).tabs[other]?.webContentsId ?? -1), 'second tab')
    await until(() => slot(second) && second.getTitle() === 'Test scroll', 'second page')
    await act('overlay.open', { kind: 'siteControls', tabId, anchor })
    await wait(350)
    checks.staleTargetDoesNotBlock = !slot(overlay)
    await act('split.add', { tabId, withTabId: other, direction: 'row' })
    await until(() => slot(page) && slot(second), 'split ready')
    // Both documents have been reattached. Wait for their compositor surfaces before sending wheel input.
    for (const pane of [page, second]) {
      pane.setBackgroundThrottling(false)
      await require('./capture-view.cjs')(pane)
    }
    await until(() => {
      const a = slot(page).getBounds(), b = slot(second).getBounds()
      return a.width > 70 && b.width > 70 && (a.x + a.width <= b.x || b.x + b.width <= a.x)
    }, 'separate split panes')
    const current = (await state()).windows[win.id]
    await open('siteControls', anchor, { tabId: current.focusedTabId ?? current.activeTabBySpace[current.activeSpaceId] })
    const left = slot(page).getBounds()
    const right = slot(second).getBounds()
    const y = Math.floor(left.y + left.height * 0.85)
    const splitPositions = () => Promise.all([page, second].map(view => view.executeJavaScript('scrollY')))
    const targets = [right, left].map(r => ({ x: r.x + r.width - 70, y }))
    const hits = await read(`(${JSON.stringify(targets)}).map(({x,y}) => {
      const el = document.elementFromPoint(x,y)
      return { name: el?.tagName, backdrop: el?.dataset.scrollBehind }
    })`)
    checks.exposedPanes = !!hits[0].backdrop && hits[0].backdrop === hits[1].backdrop
    const beforeSplit = await splitPositions()
    await wheel(targets[0].x, y, 123)
    await until(async () => (await splitPositions())[1] > beforeSplit[1], 'second pane scroll')
    const rightAfter = await splitPositions()
    checks.onlyRightScrolled = rightAfter[0] === beforeSplit[0] && rightAfter[1] > beforeSplit[1]
    await wheel(targets[1].x, y, 123)
    await until(async () => (await splitPositions())[0] > rightAfter[0], 'first pane scroll')
    const leftAfter = await splitPositions()
    checks.onlyLeftScrolled = leftAfter[0] > rightAfter[0] && leftAfter[1] === rightAfter[1] && !!slot(overlay)
    checks.splitFocusPreserved = (await state()).windows[win.id].focusedTabId === current.focusedTabId &&
      await read('document.querySelector("[data-scroll-behind]")?.dataset.scrollBehind') === hits[0].backdrop
    samples.splitWheel = { left, right, targets, hits, beforeSplit, rightAfter, leftAfter }
    await close('inSplit')

    // Simulate the system cursor and IME keys. Use Chromium input for ordinary Escape and Return.
    const stub = () => {}
    const display = screen.on('display-added', stub)
    display.off('display-added', stub)
    const cursor = display.getCursorScreenPoint
    const bounds = win.getContentBounds()
    const hover = () => slot(overlay) && read('!!document.elementFromPoint(75, 210)?.closest("[data-sidebar]") && !document.querySelector(".oa-card input")')
    try {
      display.getCursorScreenPoint = () => ({ x: bounds.x + 75, y: bounds.y + 210 })
      if (!current.sidebarCollapsed) await act('sidebar.toggle')
      await wait(350)
      for (const kind of ['rename', 'newProfile']) {
        const draft = '候補 ' + kind
        const edit = async () => {
          await act('layout.edgeHover')
          await until(hover, 'hover sidebar before ' + kind)
          await act('overlay.open', { kind, tabId })
          await until(() => read('document.activeElement?.matches(".oa-card input")'), kind + ' input focus')
          await send('insertText', { text: draft })
          await until(() => read('document.activeElement.value === ' + JSON.stringify(draft)), kind + ' draft')
          await read('window.editor = document.activeElement, true')
        }
        const sameDraft = () => read('window.editor.isConnected && document.activeElement === window.editor && window.editor.value === ' + JSON.stringify(draft))
        const composingKey = async key => {
          for (const flags of [{ isComposing: true }, { keyCode: 229 }, { repeat: true }]) {
            await read('window.editor.dispatchEvent(new KeyboardEvent("keydown",' + JSON.stringify({ key, bubbles: true, cancelable: true, ...flags }) + '))')
            await wait(100)
            if (!(await sameDraft())) return false
          }
          return true
        }
        await edit()
        await esc()
        checks[kind + 'EscKeepsSidebar'] = !!(await hover())
        await edit()
        checks[kind + 'ImeEscape'] = await composingKey('Escape')
        if (!checks[kind + 'ImeEscape']) await edit()
        const before = await state()
        const stayed = await composingKey('Enter')
        const after = await state()
        checks[kind + 'ImeEnter'] = stayed && after.tabs[tabId].customTitle === before.tabs[tabId].customTitle && after.profiles.length === before.profiles.length
        if (!stayed) continue
        for (const type of ['rawKeyDown', 'keyUp']) await send('dispatchKeyEvent', { type, code: 'Enter', key: 'Enter', windowsVirtualKeyCode: 13 })
        await until(hover, 'sidebar after ' + kind + ' submit')
        const saved = await state()
        checks[kind + 'Submit'] = kind === 'rename' ? saved.tabs[tabId].customTitle === draft : saved.profiles.length === before.profiles.length + 1 && saved.profiles.at(-1).name === draft
      }
      await act('overlay.close')
    } finally {
      display.getCursorScreenPoint = cursor
    }
    return { checks, samples, failed: Object.keys(checks).filter(k => !checks[k]) }
  } finally {
    if (!overlay.isDestroyed() && overlay.debugger.isAttached()) overlay.debugger.detach()
    server.close()
  }
}
