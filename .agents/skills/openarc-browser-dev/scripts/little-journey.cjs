// Run from main-eval in a fresh bg-instance. All links, menus and moves stay inside this fixture.
const menuKey = require('./menu-key.cjs')

module.exports = async (req, dir) => {
  const { app, BaseWindow, Menu, webContents } = req('electron')
  if (app.isPackaged || !app.commandLine.hasSwitch('user-data-dir') || !app.commandLine.hasSwitch('use-mock-keychain') || !app.commandLine.hasSwitch('oa-isolated-test') || !process.env.OA_TEST_WINDOW) throw Error('Requires an isolated development profile')
  const ui = (kind, id) => webContents.getAllWebContents().find(wc => {
    const params = URL.parse(wc.getURL())?.searchParams
    return params?.get('view') === kind && (!id || params.get('windowId') === String(id))
  })
  const shell = ui('shell')
  const source = BaseWindow.getAllWindows().find(w => w.contentView.children.some(v => v.webContents === shell))
  const invoke = (wc, ...args) => wc.executeJavaScript('window.openarc.invoke(...' + JSON.stringify(args) + ')')
  const main = (...args) => invoke(shell, ...args)
  const state = (wc = shell) => invoke(wc, 'state.get')
  if (!source || Object.keys((await state()).tabs).length) throw Error('Requires a fresh profile')
  const wait = ms => new Promise(resolve => setTimeout(resolve, ms))
  const shot = async (wc, name) => {
    if (!dir) return
    const image = await require('./capture-view.cjs')(wc)
    req('node:fs').writeFileSync(req('node:path').join(dir, name + '.png'), image)
  }
  const until = async test => {
    for (let i = 0; i < 120; i++) {
      const result = await test()
      if (result) return result
      await wait(50)
    }
    throw Error('Timeout ' + test)
  }
  const attached = (w, wc) => !w.isDestroyed() && w.contentView.children.some(v => v.webContents === wc && v.getVisible())
  const page = (id, wc) => until(async () => webContents.fromId((await state(wc)).tabs[id]?.webContentsId ?? -1))
  const selected = async w => {
    const s = (await state()).windows[w.id]
    return s.activeTabBySpace[s.activeSpaceId]
  }
  const server = req('node:http').createServer((request, response) => {
    response.writeHead(200, { 'Content-Type': 'text/html', 'Cache-Control': 'no-store' })
    response.end('<!doctype html><title>' + request.url + '</title><a href="/child" style="position:fixed;inset:0">Open</a><script>window.clicks=0;window.addEventListener("click",e=>{if(e.altKey){e.preventDefault();window.clicks++}})</script>')
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const base = 'http://127.0.0.1:' + server.address().port
  const loadedLittlePage = async (win, id, path) => {
    const wc = await page(id)
    const url = base + path
    // A loaded Little shell and overlay do not imply the page has committed or supplied its title.
    try {
      await until(async () => {
        if (!attached(win, wc) || wc.isLoadingMainFrame() || wc.getURL() !== url || wc.getTitle() !== path) return false
        const tab = (await state()).tabs[id]
        return tab?.webContentsId === wc.id && tab.windowScope === win.id && tab.url === url && tab.title === path
      })
    } catch (error) {
      if (wc.isDestroyed()) throw error
      throw Error('Little page ' + path + ' failed to commit ' + JSON.stringify({ title: wc.getTitle(), url: wc.getURL(), loading: wc.isLoadingMainFrame(), attached: attached(win, wc) }))
    }
    return wc
  }
  const create = async (fn = () => main('app.openLittleArc', { url: base + '/little' })) => {
    const known = new Set(BaseWindow.getAllWindows())
    await fn()
    const w = await until(() => BaseWindow.getAllWindows().find(w => !known.has(w) && w.isVisible() && ui('overlay', w.id)))
    await until(() => !ui('overlay', w.id).isLoadingMainFrame())
    return w
  }
  const click = async (wc, modifiers, button = 'left') => {
    // A covered desktop-level window can receive input-event without forwarding it to the page.
    const throttle = wc.getBackgroundThrottling()
    // Incognito may already own the debugger for Chromium cookie controls.
    const own = !wc.debugger.isAttached()
    if (own) wc.debugger.attach('1.3')
    try {
      if (throttle) wc.setBackgroundThrottling(false)
      await until(() => wc.executeJavaScript('document.visibilityState === "visible"'))
      for (const type of ['mouseMoved', 'mousePressed', 'mouseReleased']) await wc.debugger.sendCommand('Input.dispatchMouseEvent', { type, x: 36, y: 121, button, clickCount: 1, modifiers })
      await wait(200)
    } finally {
      if (!wc.isDestroyed()) {
        if (own && wc.debugger.isAttached()) wc.debugger.detach()
        if (throttle) wc.setBackgroundThrottling(true)
      }
    }
  }
  const checks = {}
  const samples = {}
  const popup = Menu.prototype.popup
  const schedule = globalThis.setTimeout
  const clear = globalThis.clearTimeout
  let menu
  const remember = function () { menu = this }
  try {
    await main('settings.update', { searchSuggestions: false, littleArcOptionCmdClick: true, confirmProfileMove: true, archiveLittleArcsAfter: '1h', openExternalLinksInLittleArc: true })
    const first = (await state()).windows[source.id].activeSpaceId
    const regular = await main('tab.new', { url: base + '/marker_regular' })
    const original = await page(regular)
    await until(() => attached(source, original) && original.getTitle() === '/marker_regular')
    const little = await create()
    const ls = ui('little', little.id)
    const lid = await selected(little)
    const lp = await page(lid)
    await until(() => attached(little, lp) && lp.getTitle() === '/little')
    // White over white hides a hover and the ⌘O chip in light appearance. Dark keeps its 10% white.
    ls.debugger.attach('1.3')
    const surfaces = async (value, expected) => {
      await ls.debugger.sendCommand('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value }] })
      // Read the painted pixel, since a mixed color serializes in another space.
      const read = selector => ls.executeJavaScript(`(() => {
        const canvas = new OffscreenCanvas(1, 1).getContext('2d')
        for (const color of ['${value === 'dark' ? 'black' : 'white'}', getComputedStyle(document.querySelector('${selector}')).backgroundColor]) {
          canvas.fillStyle = color
          canvas.fillRect(0, 0, 1, 1)
        }
        return canvas.getImageData(0, 0, 1, 1).data[0]
      })()`)
      const paint = async selector => {
        for (let i = 0; i < 20 && await read(selector) !== expected; i++) await wait(100)
        return read(selector)
      }
      const colors = [await paint('header > div'), await paint('.oa-little-key')]
      for (const selector of ['button[title^="Open in"]', 'button[title="Choose Space"]']) {
        const at = await ls.executeJavaScript(`(r => ({ x: r.x + 5, y: r.y + r.height / 2 }))(document.querySelector('${selector}').getBoundingClientRect())`)
        await ls.debugger.sendCommand('Input.dispatchMouseEvent', { type: 'mouseMoved', ...at })
        colors.push(await paint(selector))
      }
      return colors.join()
    }
    samples.light = await surfaces('light', 240)
    samples.dark = await surfaces('dark', 26)
    ls.debugger.detach()
    checks.lightSurfaces = samples.light === '240,240,240,240'
    checks.darkSurfaces = samples.dark === '26,26,26,26'
    const choose = () => {
      lp.emit('before-input-event', { preventDefault: () => { throw Error('The page never got the key') } }, { type: 'keyDown', code: 'KeyO', key: 'O', shift: true, meta: true })
      menuKey(Menu, 'CmdOrCtrl+Shift+O', little)
    }
    choose()
    await wait(250)
    const picker = ui('overlay', little.id)
    checks.spacePicker = attached(little, picker) && await picker.executeJavaScript(`!!document.querySelector('input[aria-label="Search Spaces"]')`)
    if (checks.spacePicker) {
      await shot(picker, 'little-spaces')
      choose()
      await until(() => !attached(little, picker))
      checks.togglePicker = await selected(little) === lid
    }
    await invoke(ls, 'command.run', { id: 'tab.new' })
    await until(() => attached(little, picker) && picker.executeJavaScript('document.activeElement?.tagName === "INPUT"'))
    const actions = async query => {
      await picker.executeJavaScript('document.querySelector("input").select()')
      await picker.insertText('/ ' + query)
      await until(() => picker.executeJavaScript('document.querySelector("input").value === ' + JSON.stringify('/ ' + query)))
      return picker.executeJavaScript('Array.from(document.querySelectorAll("[data-cmd-index]"), row => row.innerText)')
    }
    checks.littleCommands = (await actions('copy url')).some(row => row.includes('Copy URL'))
    checks.noTabUndo = !(await actions('undo')).length && !(await actions('redo')).length
    checks.noTabRestore = !(await actions('restore last closed tab')).length
    const originalBounds = little.getBounds()
    await actions('')
    for (let i = 0; i < 4; i++) {
      await picker.executeJavaScript("document.activeElement.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true }))")
      await wait(45)
    }
    little.setSize(420, 320)
    await until(() => picker.executeJavaScript('document.querySelector("[role=listbox]")?.clientHeight < 250'))
    checks.resizeChoice = await picker.executeJavaScript(`(() => {
      const row = document.getElementById(document.activeElement.getAttribute('aria-activedescendant'))
      if (row?.dataset.cmdIndex !== '4') return false
      const box = row.getBoundingClientRect()
      const list = row.parentElement.getBoundingClientRect()
      return innerHeight <= 320 && box.top >= list.top - 1 && box.bottom <= list.bottom + 1
    })()`)
    await shot(picker, 'little-resize')
    little.setBounds(originalBounds)
    await invoke(ls, 'overlay.close')
    await until(() => !attached(little, picker))
    little.hide()
    const initialCount = BaseWindow.getAllWindows().length
    app.emit('open-url', { preventDefault() {} }, base + '/little')
    await wait(350)
    checks.reuse = little.isVisible() && BaseWindow.getAllWindows().length === initialCount && attached(little, lp)
    if (!little.isVisible()) little.showInactive()
    const timers = new Map()
    globalThis.setTimeout = (fn, ms, ...args) => {
      const timer = schedule(fn, ms, ...args)
      if (ms > 3_500_000) timers.set(timer, ms)
      return timer
    }
    globalThis.clearTimeout = timer => {
      timers.delete(timer)
      clear(timer)
    }
    little.emit('blur')
    checks.archive = [...timers.values()].some(ms => Math.abs(ms - 3_600_000) < 1000)
    await main('settings.update', { archiveLittleArcsAfter: 'never' })
    checks.never = timers.size === 0
    await main('settings.update', { archiveLittleArcsAfter: '12h' })
    checks.retime = [...timers.values()].some(ms => Math.abs(ms - 43_200_000) < 5000)
    little.emit('focus')
    checks.cancelTimer = timers.size === 0
    globalThis.setTimeout = schedule
    globalThis.clearTimeout = clear
    checks.matches = (await invoke(ls, 'search.query', { text: 'marker_regular' })).some(r => r.kind === 'tab' && r.tabId === regular)
    const overlay = ui('overlay', source.id)
    await main('command.run', { id: 'tab.new' })
    await until(() => attached(source, overlay))
    source.hide()
    await invoke(ls, 'tab.activate', { tabId: regular })
    await wait(300)
    checks.switch = await selected(little) === lid && source.isVisible() && attached(source, original) && attached(little, lp) && !attached(little, original)
    checks.noPicker = !attached(source, overlay)
    if (!checks.noPicker) await main('overlay.close')
    await invoke(ls, 'layout.slots', { slots: [{ tabId: regular, rect: { x: 0, y: 47, width: 450, height: 280 }, radius: 0 }] })
    checks.staleLayout = !attached(little, original) && attached(little, lp)
    if (!source.isVisible()) source.showInactive()
    await invoke(ls, 'peek.open', { url: base + '/peek-only' })
    const peek = (await state()).windows[little.id].peekTabId
    await until(async () => (await state()).tabs[peek]?.title === '/peek-only')
    little.close()
    await until(() => little.isDestroyed())
    checks.retained = !original.isDestroyed() && !!(await state()).tabs[regular] && !(await state()).tabs[lid]
    checks.archiveLink = (await state()).archive.filter(a => a.reason === 'little' && a.url === base + '/little').length === 1
    checks.noPeek = !(await state()).archive.some(a => a.url === base + '/peek-only')
    const visits = async (path, wc = shell) => (await invoke(wc, 'history.list', { query: base + path })).filter(row => row.url === base + path).map(row => row.title + ' ' + row.visitCount).join()
    // Reopening the shown page and archiving its link are not visits.
    checks.littleHistory = await visits('/little') === '/little 1'
    checks.peekHistory = await visits('/peek-only') === '/peek-only 1'
    for (const [path, name] of [['/little', 'littleSearchOnce'], ['/peek-only', 'peekSearchOnce']]) {
      const rows = (await main('search.query', { text: base + path })).filter(row => row.url === base + path && row.kind !== 'url')
      checks[name] = rows.length === 1 && rows[0].kind === 'history'
    }

    const profile = await main('profile.new', { name: 'Extra' })
    const second = await main('space.new', { name: 'Second', icon: '★', profileId: profile })
    await main('space.activate', { spaceId: first })
    await main('tab.activate', { tabId: regular })
    const a = await create()
    const b = await create()
    const aid = await selected(a)
    const bid = await selected(b)
    const showMove = async w => {
      void invoke(ui('little', w.id), 'little.moveToSpace', { spaceId: second }).catch(() => {})
      const overlay = ui('overlay', w.id)
      await until(() => overlay.executeJavaScript('!!document.querySelector("[role=alertdialog] button")'))
      return overlay
    }
    const ma = await showMove(a)
    const mb = await showMove(b)
    await wait(220)
    await shot(mb, 'little-confirm')
    await ma.executeJavaScript('document.querySelector("[role=alertdialog] button:last-child").click()').catch(() => {})
    await until(() => a.isDestroyed() || b.isDestroyed())
    const moved = await state()
    checks.independentMoves = a.isDestroyed() && !b.isDestroyed() && moved.tabs[aid]?.spaceId === second && moved.tabs[bid]?.windowScope === b.id && attached(b, mb)
    if (!b.isDestroyed()) {
      await mb.executeJavaScript('document.querySelector("[role=alertdialog] button").click()')
      await until(() => !attached(b, mb))
      checks.cancel = (await state()).tabs[bid]?.windowScope === b.id
    }
    for (const w of [a, b]) if (!w.isDestroyed()) w.close()

    const { win: priv, shell: ps } = await require('./open-test-window.cjs')(req, 'incognito', () => main('app.newWindow', { incognito: true }))
    await until(() => ui('overlay', priv.id) && !ui('overlay', priv.id).isLoadingMainFrame())
    await invoke(ps, 'overlay.close')
    const pid = await invoke(ps, 'tab.new', { url: base + '/private' })
    const pp = await page(pid, ps)
    await until(() => pp.getTitle() === '/private' && attached(priv, pp))
    const count = BaseWindow.getAllWindows().length
    const privateDebugger = pp.debugger.isAttached()
    await click(pp, 5)
    await main('settings.update', { littleArcOptionCmdClick: false })
    await main('settings.update', { littleArcOptionCmdClick: true })
    await wait(120)
    await click(pp, 5)
    checks.privateDebuggerPreserved = pp.debugger.isAttached() === privateDebugger
    checks.privateClicks = await pp.executeJavaScript('window.clicks') === 2 && BaseWindow.getAllWindows().length === count && Object.keys((await state(ps)).tabs).length === 1
    await invoke(ps, 'app.openLittleArc', { url: base + '/private' })
    checks.privateAction = BaseWindow.getAllWindows().length === count
    checks.privateHistory = !await visits('/private') && !(await invoke(ps, 'history.list', {})).length
    priv.close()
    const other = await create(() => main('command.run', { id: 'window.new' }))
    const os = ui('shell', other.id)
    await invoke(os, 'overlay.close')
    await invoke(os, 'space.activate', { spaceId: first })
    await main('space.activate', { spaceId: second })
    const sid = await main('tab.new', { url: base + '/extra' })
    const sp = await page(sid)
    await until(() => sp.getTitle() === '/extra' && attached(source, sp))
    await main('settings.update', { littleArcOptionCmdClick: false })
    await wait(120)
    await click(sp, 5)
    checks.disabled = await sp.executeJavaScript('window.clicks') === 1
    await main('settings.update', { littleArcOptionCmdClick: true })
    await wait(120)
    const mini = await create(() => click(sp, 5))
    const child = await loadedLittlePage(mini, await selected(mini), '/child')
    checks.profile = (await state()).windows[mini.id].profileId === profile && child.session === sp.session && child.session !== original.session
    checks.filtered = !(await invoke(ui('little', mini.id), 'search.query', { text: 'marker_regular' })).some(r => r.tabId === regular)
    other.emit('focus')
    Menu.prototype.popup = remember
    if (Menu.prototype.popup !== remember) throw Error('Cannot safely intercept menu')
    await click(sp, 0, 'right')
    await until(() => menu)
    const fromMenu = await create(() => menu.items.find(i => i.label === 'Open Link in Little OpenArc').click())
    const menuPage = await loadedLittlePage(fromMenu, await selected(fromMenu), '/child')
    checks.menuProfile = (await state()).windows[fromMenu.id].profileId === profile && menuPage.session === sp.session && menuPage !== child
    fromMenu.close()
    await until(() => fromMenu.isDestroyed() && menuPage.isDestroyed())
    if (checks.profile) {
      await child.executeJavaScript('Object.assign(document.querySelector("a"), {href:"/foreground",target:"_blank"});true')
      source.hide()
      other.emit('focus')
      await click(child, 0)
      const opened = await until(async () => Object.values((await state()).tabs).find(t => t.url === base + '/foreground'))
      const foreground = await page(opened.id)
      await until(() => attached(source, foreground))
      checks.foreground = source.isVisible() && await selected(source) === opened.id && foreground.session === sp.session && attached(mini, child)
      await main('tab.activate', { tabId: sid })
    }
    const priorArchiveIds = new Set((await state()).archive.map(a => a.id))
    mini.close()
    await until(() => mini.isDestroyed() && child.isDestroyed())
    // Two Little pages opened this link in the second profile. The first profile must not see it.
    await main('space.activate', { spaceId: second })
    checks.profileHistory = await visits('/child') === '/child 2'
    await main('space.activate', { spaceId: first })
    checks.otherProfileHistory = !await visits('/child')
    await main('space.activate', { spaceId: second })
    checks.cleanup = await selected(source) === sid && !sp.isDestroyed() && !original.isDestroyed()
    const archive = (await state()).archive
    checks.privateArchive = !archive.some(a => a.url === base + '/private')
    const saved = archive.find(a => !priorArchiveIds.has(a.id) && a.reason === 'little' && a.profileId === profile && a.url === base + '/child')
    checks.distinctRecords = archive.filter(a => a.reason === 'little' && a.profileId === profile && a.url === base + '/child' && a.title === '/child').length === 2
    if (saved) {
      const before = BaseWindow.getAllWindows().length
      await invoke(os, 'archive.restore', { id: saved.id })
      await invoke(os, 'archive.delete', { id: saved.id })
      await invoke(os, 'archive.delete', { all: true })
      const entries = (await state()).archive
      checks.boundaries = BaseWindow.getAllWindows().length === before && entries.some(a => a.id === saved.id) && entries.every(a => a.profileId === profile)
      const restored = await create(() => main('archive.restore', { id: saved.id }))
      const restoredId = await selected(restored)
      const restoredPage = await loadedLittlePage(restored, restoredId, '/child')
      checks.restoredDocument = await restoredPage.executeJavaScript('document.title === "/child" && document.querySelector("a")?.textContent === "Open"')
      checks.restored = restoredPage.session === sp.session && !(await state()).archive.some(a => a.id === saved.id)
      await invoke(ui('little', restored.id), 'tab.close', { tabId: restoredId }).catch(() => {})
      await until(() => restored.isDestroyed())
      checks.tabCloseOnce = (await state()).archive.length === entries.length
      const library = await page(await main('tab.new', { url: 'openarc://library/archive' }))
      await until(() => library.executeJavaScript('document.body?.innerText.includes("/child")'))
      checks.libraryFilter = await library.executeJavaScript(`(() => {
        const button = [...document.querySelectorAll('button')].find(b => b.textContent === 'Little OpenArc')
        button?.click()
        return !!button
      })()`)
      await wait(180)
      checks.filteredLabel = await library.executeJavaScript(`document.querySelector('[aria-label="Filter archived tabs"] button[aria-pressed=true]')?.textContent === 'Little OpenArc' && document.body.innerText.includes('/child')`)
      await shot(library, 'little-archive')
    } else checks.savedLink = false
    return { checks, samples, failed: Object.keys(checks).filter(k => !checks[k]) }
  } finally {
    Menu.prototype.popup = popup
    globalThis.setTimeout = schedule
    globalThis.clearTimeout = clear
    server.close()
  }
}
