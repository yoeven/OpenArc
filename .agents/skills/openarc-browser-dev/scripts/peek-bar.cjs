// Command Bar over Peek. The server receives only local fixture requests.
module.exports = async (req, dir) => {
  const { app, BaseWindow, webContents, screen } = req('electron')
  if (app.isPackaged || process.env.OA_TEST_WINDOW !== 'desktop' || !app.commandLine.hasSwitch('oa-isolated-test')) throw Error('Use the isolated runner')
  const wait = ms => new Promise(resolve => setTimeout(resolve, ms))
  const until = async (fn, label) => {
    for (let n = 0; n < 120; n++) {
      const value = await fn()
      if (value) return value
      await wait(40)
    }
    throw Error('Timed out waiting for ' + label)
  }
  const contents = name => webContents.getAllWebContents().find(wc => wc.getURL().includes('view=' + name))
  const shell = contents('shell')
  const bar = contents('overlay')
  const win = BaseWindow.getAllWindows().find(w => w.contentView.children.some(v => v.webContents === shell))
  const view = wc => win.contentView.children.find(v => v.webContents === wc && v.getVisible())
  const above = (a, b) => win.contentView.children.indexOf(view(a)) > win.contentView.children.indexOf(view(b))
  const call = (wc, ...args) => wc.executeJavaScript('window.openarc.invoke(...' + JSON.stringify(args) + ')')
  const act = (...args) => call(shell, ...args)
  const state = () => act('state.get')
  const context = w => ({ spaceId: w.activeSpaceId, spaceRevision: w.spaceRevision ?? 0, profileId: w.profileId, kind: 'open', route: false })
  const initial = await state()
  if (Object.keys(initial.windows).length !== 1 || Object.keys(initial.tabs).length) throw Error('Requires an empty session')
  const read = js => bar.executeJavaScript(js)
  const input = 'document.querySelector("input[role=combobox]:not([inert] input)")'
  const key = async (key, code) => {
    for (const type of ['rawKeyDown', 'keyUp']) await bar.debugger.sendCommand('Input.dispatchKeyEvent', { type, key, code: key, windowsVirtualKeyCode: code })
  }
  const wheel = async (x, y) => {
    for (const type of ['mouseMoved', 'mouseWheel']) await bar.debugger.sendCommand('Input.dispatchMouseEvent', { type, x: Math.round(x), y: Math.round(y), deltaX: 0, deltaY: 155 })
    await wait(300)
  }
  const withHover = async action => {
    // Keep the hover timer inside the sidebar without moving the system pointer.
    const stub = () => {}
    const display = screen.on('display-added', stub)
    display.off('display-added', stub)
    const cursor = display.getCursorScreenPoint
    const bounds = win.getContentBounds()
    try {
      display.getCursorScreenPoint = () => ({ x: bounds.x + 3, y: bounds.y + 210 })
      await bar.debugger.sendCommand('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 3, y: 210 })
      await until(() => read('Math.abs(document.querySelector("[data-sidebar]:not([inert] [data-sidebar])")?.getBoundingClientRect().left - 5) < 1'), 'floating sidebar above Peek')
      await action()
    } finally {
      display.getCursorScreenPoint = cursor
    }
  }
  const server = req('node:http').createServer((request, response) => {
    response.writeHead(200, { 'Content-Type': 'text/html', 'Cache-Control': 'no-store' })
    response.end('<!doctype html><title>Test ' + request.url + '</title><body style="height:5600px;background:linear-gradient(#ddeeff,#768bef)">' + request.url)
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const base = 'http://127.0.0.1:' + server.address().port
  const page = id => until(async () => {
    const wc = webContents.fromId((await state()).tabs[id]?.webContentsId ?? -1)
    return wc && view(wc) && wc.getTitle().startsWith('Test /') && wc
  }, 'visible page')
  const checks = {}
  try {
    await act('settings.update', { searchSuggestions: false, showUrlInSidebar: true, sidebarPosition: 'left' })
    const parentId = await act('tab.new', { url: base + '/parent' })
    const parent = await page(parentId)
    bar.setBackgroundThrottling(false)
    bar.debugger.attach('1.3')
    for (const mode of ['current', 'new']) {
      if ((await state()).windows[win.id].sidebarCollapsed !== (mode === 'new')) await act('sidebar.toggle')
      await act('tab.activate', { tabId: parentId })
      await wait(360)
      const url = base + '/peek-' + mode
      await act('peek.open', { url })
      const id = (await state()).windows[win.id].peekTabId
      const child = await page(id)
      child.setBackgroundThrottling(false)
      await require('./capture-view.cjs')(child)
      await child.executeJavaScript('window.marker = 700')
      const open = async () => {
        await act('command.run', { id: mode === 'current' ? 'tab.openLocation' : 'tab.new' })
        await until(() => read('document.activeElement === ' + input + ' && ' + input + '?.value === ' + JSON.stringify(mode === 'current' ? url : '')), mode + ' input')
        await wait(280)
        if (!view(child) || !above(bar, child)) throw Error('Command Bar is not above the live preview')
        return read('Number(document.querySelector("[data-scroll-behind]").dataset.scrollBehind)')
      }
      const oldId = await open()
      if (dir) req('node:fs').writeFileSync(dir + '/' + mode + '-over-peek.png', await require('./capture-view.cjs')(bar))
      const rect = view(child).getBounds()
      const top = rect.y + rect.height * 0.18
      await wheel(rect.x + rect.width * 0.12, top)
      await until(() => child.executeJavaScript('scrollY > 0'), 'preview scrolling')
      const y = await child.executeJavaScript('scrollY')
      await wheel(rect.x + rect.width + 38, top + 125)
      checks[mode + 'Wheel'] = await child.executeJavaScript('scrollY') === y && await parent.executeJavaScript('scrollY') === 0 && await read('document.activeElement === ' + input)
      await key('Escape', 27)
      await until(() => view(child) && above(child, bar) && read('!' + input), 'preview resumed')
      checks[mode + 'Resume'] = (await state()).windows[win.id].peekTabId === id && await child.executeJavaScript('marker === 700 && scrollY === ' + y)
      if (mode === 'current') {
        await open()
        await key('Enter', 13)
        await until(() => read('!' + input), 'address dismissed')
        await until(() => child.isDestroyed() || !child.isLoading() && child.executeJavaScript('window.marker !== 700'), 'preview navigation')
        const after = await state()
        checks.currentReload = after.windows[win.id].peekTabId === id && after.tabs[id]?.webContentsId === child.id &&
          Object.keys(after.tabs).length === 2 && !!view(child) && above(child, bar) &&
          await child.executeJavaScript('performance.getEntriesByType("navigation")[0]?.type === "reload"')
        if (!checks.currentReload) return { checks, failed: Object.keys(checks).filter(k => !checks[k]) }
      }
      if (mode === 'new') {
        await open()
        await withHover(async () => {
          checks.hoverKeepsFocus = await read('document.activeElement === ' + input)
          await key('Escape', 27)
          await until(() => read('!' + input), 'picker dismissed over Peek')
          const resumed = await state()
          checks.hoverResumesPeek = resumed.windows[win.id].peekTabId === id && !child.isDestroyed() && resumed.tabs[id]?.webContentsId === child.id &&
            !!view(bar) && !!view(child) && above(child, bar) && await child.executeJavaScript('marker === 700 && scrollY === ' + y)
        })
        if (!checks.hoverResumesPeek) return { checks, failed: Object.keys(checks).filter(k => !checks[k]) }
      }
      const current = await open()
      await call(bar, 'overlay.reloadAddress', { overlayId: oldId })
      await call(bar, 'overlay.choose', { ...context((await state()).windows[win.id]), overlayId: oldId, peekId: id, url: base + '/stale' })
      checks[mode + 'Stale'] = current !== oldId && !!view(child) && above(bar, child)
      const destination = base + '/submitted-' + mode
      await bar.debugger.sendCommand('Input.insertText', { text: destination })
      await until(() => read(input + '?.value === ' + JSON.stringify(destination)), 'edited URL')
      await key('Enter', 13)
      const active = await until(async () => {
        const s = await state()
        const w = s.windows[win.id]
        return !w.peekTabId && s.tabs[w.focusedTabId]?.url === destination && w.focusedTabId
      }, 'submitted tab')
      await page(active)
      const after = await state()
      checks[mode + 'Submit'] = !after.tabs[id] && after.tabs[parentId]?.webContentsId === parent.id && active !== parentId && Object.keys(after.tabs).length === 2
      if (mode === 'new') {
        await act('peek.open', { url: base + '/peek-sidebar' })
        const previewId = (await state()).windows[win.id].peekTabId
        const preview = await page(previewId)
        await until(() => view(preview)?.getBounds().x >= 0 && above(preview, bar), 'live Peek before sidebar selection')
        await act('command.run', { id: 'tab.new' })
        await until(() => above(bar, preview) && read('document.activeElement === ' + input), 'picker above second Peek')
        await withHover(async () => {
          const point = await read(`(() => {
            const row = document.querySelector('[data-tab-row="${parentId}"]')
            const rect = row.getBoundingClientRect()
            const x = Math.round(rect.left + 54)
            const y = Math.round(rect.top + rect.height / 2)
            return row.contains(document.elementFromPoint(x, y)) && { x, y }
          })()`)
          if (!point) throw Error('Parent tab is not clickable under the picker')
          for (const type of ['mouseMoved', 'mousePressed', 'mouseReleased']) {
            if (type === 'mouseReleased') await wait(80)
            await bar.debugger.sendCommand('Input.dispatchMouseEvent', { type, ...point, button: type === 'mouseMoved' ? 'none' : 'left', clickCount: 1 })
          }
          await wait(350)
          const picked = await state()
          checks.hoverPicksTab = picked.windows[win.id].focusedTabId === parentId && !picked.windows[win.id].peekTabId && !picked.tabs[previewId] &&
            !!view(parent) && picked.tabs[parentId]?.webContentsId === parent.id && !!view(bar) && await read('!' + input + ' && !!document.elementFromPoint(' + point.x + ',' + point.y + ')?.closest("[data-sidebar]")')
        })
        if (!checks.hoverPicksTab) return { checks, failed: Object.keys(checks).filter(k => !checks[k]) }
        await act('overlay.close')
      }
      await act('tab.close', { tabId: active })
      await until(async () => !(await state()).tabs[active], 'close submitted tab')
    }
    await act('tab.activate', { tabId: parentId })
    // Only explicit addresses may opt into another profile, just as in the ordinary picker.
    const home = initial.spaces[0].id
    const routedProfile = await act('profile.new', { name: 'Routing destination' })
    const routedSpace = await act('space.new', { name: 'Routing Space', profileId: routedProfile })
    await act('space.activate', { spaceId: home })
    await act('tab.activate', { tabId: parentId })
    const routedURL = base + '/routing'
    await act('settings.update', { linkRouting: { routes: [{ conditions: [{ match: 'equals', value: routedURL }], mode: 'all', destination: 'space:' + routedSpace }] } })
    for (const explicit of [false, true]) {
      await wait(400)
      await act('peek.open', { url: base + '/routing-preview' })
      const preview = (await state()).windows[win.id].peekTabId
      await page(preview)
      await act('command.run', { id: 'tab.new' })
      const token = await until(() => read(input + ' && Number(document.querySelector("[data-scroll-behind]")?.dataset.scrollBehind)'), 'routing picker')
      if (explicit) {
        await bar.debugger.sendCommand('Input.insertText', { text: routedURL })
        await until(() => read(input + '?.value === ' + JSON.stringify(routedURL)), 'routing address')
        await key('Enter', 13)
      } else {
        await call(bar, 'overlay.choose', { ...context((await state()).windows[win.id]), overlayId: token, peekId: preview, url: routedURL, route: false })
      }
      const id = await until(async () => {
        const s = await state()
        const w = s.windows[win.id]
        return !w.peekTabId && s.tabs[w.focusedTabId]?.url === routedURL && w.focusedTabId
      }, 'route from preview')
      checks[explicit ? 'routeAddress' : 'keepSuggestion'] = (await state()).tabs[id].spaceId === (explicit ? routedSpace : home)
      await act('tab.close', { tabId: id })
      await act('space.activate', { spaceId: home })
      await act('tab.activate', { tabId: parentId })
    }
    await act('settings.update', { linkRouting: { routes: [] } })
    await wait(400)
    const nextProfile = await act('profile.new', { name: 'Picker destination' })
    await act('peek.open', { url: base + '/preview-to-retire' })
    const oldPreview = (await state()).windows[win.id].peekTabId
    await page(oldPreview)
    await act('command.run', { id: 'tab.new' })
    await until(() => read(input + ' && document.activeElement === ' + input), 'focused picker')
    const target = base + '/in-next-profile'
    await bar.debugger.sendCommand('Input.insertText', { text: target })
    await until(() => read(input + '?.value === ' + JSON.stringify(target)), 'pending URL')
    await read('window.originalInput = ' + input + '; true')
    const nextSpace = await act('space.new', { name: 'New Space', profileId: nextProfile })
    await wait(450)
    const moved = await state()
    checks.retired = moved.windows[win.id].activeSpaceId === nextSpace && !moved.windows[win.id].peekTabId && !moved.tabs[oldPreview]
    checks.keptInput = await read('document.activeElement === window.originalInput && window.originalInput.value === ' + JSON.stringify(target))
    await key('Enter', 13)
    await wait(600)
    const afterSwitch = await state()
    const opened = afterSwitch.tabs[afterSwitch.windows[win.id].focusedTabId]
    checks.newSpaceSubmit = opened?.url === target && opened?.profileId === nextProfile && opened?.spaceId === nextSpace && afterSwitch.tabs[parentId]?.webContentsId === parent.id

    // The shared Today row has a different live document in a second window.
    const original = await page(opened.id)
    await act('command.run', { id: 'window.new' })
    const peerUi = (name, first) => until(() => webContents.getAllWebContents().find(wc =>
      wc !== first && URL.parse(wc.getURL())?.searchParams.get('view') === name && !wc.isLoading()), 'second ' + name)
    const second = await peerUi('shell', shell)
    const picker = await peerUi('overlay', bar)
    const secondState = () => call(second, 'state.get')
    const windowId = new URL(second.getURL()).searchParams.get('windowId')
    await call(second, 'tab.activate', { tabId: opened.id })
    const peer = await until(async () => {
      const wc = webContents.fromId((await secondState()).tabs[opened.id]?.webContentsId ?? -1)
      return wc && wc !== original && wc.getURL() === target && !wc.isLoading() && wc
    }, 'second document')
    await call(second, 'peek.open', { url: base + '/second-preview' })
    const peekId = (await secondState()).windows[windowId].peekTabId
    await until(async () => {
      const wc = webContents.fromId((await secondState()).tabs[peekId]?.webContentsId ?? -1)
      return wc?.getTitle() === 'Test /second-preview' && picker.executeJavaScript('!' + input)
    }, 'second Peek')
    await call(second, 'command.run', { id: 'tab.new' })
    const overlayId = await until(() => picker.executeJavaScript(input + ' && Number(document.querySelector("[data-scroll-behind]")?.dataset.scrollBehind)'), 'picker over second Peek')
    const url = base + '/split-from-preview'
    await call(picker, 'overlay.choose', { ...context((await secondState()).windows[windowId]), overlayId, peekId, url, kind: 'split' })
    const result = await secondState()
    const other = result.windows[windowId].focusedTabId
    const pane = result.splits[result.tabs[opened.id]?.splitId]
    checks.sharedSplit = !result.tabs[peekId] && result.tabs[other]?.url === url && pane?.tabIds.join() === [opened.id, other].join()
    checks.sharedDocuments = result.tabs[opened.id]?.webContentsId === peer.id && (await state()).tabs[opened.id]?.webContentsId === original.id
    return { checks, failed: Object.keys(checks).filter(k => !checks[k]) }
  } finally {
    if (!bar.isDestroyed() && bar.debugger.isAttached()) bar.debugger.detach()
    server.close()
  }
}
