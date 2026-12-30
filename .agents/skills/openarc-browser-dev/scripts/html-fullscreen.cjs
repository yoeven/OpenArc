// Bound the wait even if Blink leaves the request promise pending after a resize.
async function requestFullscreen(wc, until, ready) {
  let entered = false
  let error
  wc.executeJavaScript('document.documentElement.requestFullscreen()', true).then(() => { entered = true }, reason => { error = reason })
  await until(() => {
    if (error) throw error
    return entered && ready() && wc.executeJavaScript('!!document.fullscreenElement')
  }, 'document fullscreen')
}

async function closeSplitOwner(req, mode, result) {
  const { act, cleanup, finish, html, native, realFocus, until, view, visible, webContents, win } = await require('./fullscreen-window.cjs')(req, mode)
  const same = req('node:util').isDeepStrictEqual
  const open = async () => {
    const id = await act('tab.new', { url: 'about:blank' })
    const wc = await until(async () => {
      const page = webContents.fromId((await act('state.get')).tabs[id]?.webContentsId ?? -1)
      return page && view(page) && !page.isLoading() && page
    }, 'new split tab')
    return { id, wc }
  }
  try {
    const survivor = await open()
    const before = view(survivor.wc).getBounds()
    const owner = await open()
    await act('split.add', { tabId: survivor.id, withTabId: owner.id, direction: 'row' })
    await until(() => view(survivor.wc) && view(owner.wc)?.getBounds().width < before.width, 'both split panes')
    await act('tab.focusPane', { tabId: owner.id })
    if (visible) await until(() => realFocus() && owner.wc.executeJavaScript('document.hasFocus()'), 'owner keyboard focus')
    owner.wc.once('enter-html-full-screen', () => html.push('enter'))
    owner.wc.once('leave-html-full-screen', () => html.push('leave'))
    await requestFullscreen(owner.wc, until, () => native() && !view(survivor.wc))
    await act('tab.close', { tabId: owner.id })
    await until(() => !native() && owner.wc.isDestroyed() && same(before, view(survivor.wc)?.getBounds()), 'surviving pane restored')
    const state = await act('state.get')
    const checks = {
      splitCloseRestores: !state.tabs[owner.id] && !state.tabs[survivor.id].splitId && state.windows[win.id].focusedTabId === survivor.id
    }
    // AppKit may restore focus without the controller issuing a WebContents.focus() call.
    if (visible) checks.splitCloseFocus = await until(() => realFocus() && survivor.wc.executeJavaScript('document.hasFocus()'))
    await act('tab.close', { tabId: survivor.id })
    const split = finish(checks, 2)
    for (const [key, passed] of Object.entries(split.checks)) result.checks[key] = passed && result.checks[key] !== false
    result.calls.push(...split.calls)
    result.html.push(...split.html)
    result.failed.push(...split.failed)
  } finally {
    cleanup()
  }
}

// Test real page requests first, then inject event orders only in the background runner.
module.exports = async (req, dir, mode = 'background') => {
  const { app, BaseWindow, webContents } = req('electron')
  const documents = await require('./fullscreen-document.cjs')(req, dir, mode)
  await closeSplitOwner(req, mode, documents)
  if (mode === 'visible') return documents
  if (app.isPackaged || process.env.OA_TEST_WINDOW !== 'desktop') throw Error('Requires isolated development instance')
  const wait = ms => new Promise(resolve => setTimeout(resolve, ms))
  const until = async (check, reason) => {
    for (let i = 0; i < 120; i++) {
      const result = await check()
      if (result) return result
      await wait(50)
    }
    throw Error('Timed out waiting for ' + reason)
  }
  const shell = webContents.getAllWebContents().find(wc => wc.getURL().includes('view=shell'))
  const win = BaseWindow.getAllWindows().find(w => w.contentView.children.some(v => v.webContents === shell))
  const view = wc => win.contentView.children.find(v => v.webContents === wc && v.getVisible())
  const act = (...args) => shell.executeJavaScript('window.openarc.invoke(...' + JSON.stringify(args) + ')')
  const state = () => act('state.get')
  const page = async id => until(async () => {
    const wc = webContents.fromId((await state()).tabs[id].webContentsId ?? -1)
    return wc && view(wc) && !wc.isLoading() && wc
  }, 'loaded tab ' + id)
  const isFull = wc => {
    const r = view(wc)?.getBounds()
    const { width, height } = win.getContentBounds()
    return !!r && !r.x && !r.y && r.width === width && r.height === height
  }
  if (!win || win.isFullScreen() || Object.keys((await state()).tabs).length) throw Error('Expected a clean, windowed test process')
  const calls = []
  let native = false
  let deferred = false
  let focused = true
  const finish = on => {
    native = on
    win.emit(on ? 'enter-full-screen' : 'leave-full-screen')
  }
  Object.defineProperties(win, {
    setFullScreen: { configurable: true, value: on => {
      calls.push(on)
      if (!deferred) finish(on)
    } },
    isFocused: { configurable: true, value: () => focused },
    isFullScreen: { configurable: true, value: () => native }
  })
  const enter = wc => wc.emit('enter-html-full-screen', {})
  const leave = wc => wc.emit('leave-html-full-screen', {})
  const escape = (wc, { isComposing = false, isAutoRepeat = false } = {}) => {
    let consumed = false
    wc.emit('before-input-event', { preventDefault: () => { consumed = true } }, { type: 'keyDown', key: 'Escape', code: 'Escape', isComposing, isAutoRepeat })
    return consumed
  }
  const checks = { ...documents.checks }
  let other
  try {
    const a = await act('tab.new', { url: 'about:blank' })
    const first = await page(a)
    const b = await act('tab.new', { url: 'about:blank' })
    const second = await page(b)
    await until(() => !view(first), 'detached first page')
    enter(first)
    checks.background = !native && !isFull(second)
    leave(first)
    const notice = () => {
      const top = win.contentView.children.findLast(v => v.getVisible())
      return top?.webContents.getURL().includes('hud=toast') ? top.webContents.executeJavaScript('document.body.innerText.trim()') : null
    }
    enter(second)
    checks.blankNotice = !!await until(async () => (await notice()) === 'This page is now full screen. Press Esc to exit.', 'notice without a site')
    leave(second)
    const internal = await act('tab.new', { url: 'openarc://history/' })
    const history = await page(internal)
    enter(history)
    await wait(300)
    checks.internalNotice = native && !await notice()
    leave(history)
    await act('tab.close', { tabId: internal })
    await act('tab.activate', { tabId: b })
    await until(() => view(second), 'second page again')
    calls.length = 0
    focused = false
    enter(second)
    checks.inactiveWindow = !native && !isFull(second)
    leave(second)
    focused = true
    // A browser-owned Space can disappear while the document is still fullscreen.
    // Simulate the native callbacks, but exercise Blink's exit and next request.
    const request = () => requestFullscreen(second, until, () => native && isFull(second))
    const inline = view(second).getBounds()
    const [width, height] = win.getSize()
    finish(true)
    await request()
    native = false
    win.setSize(width - 24, height)
    finish(false)
    await until(() => view(second)?.getBounds().width === inline.width - 24 && second.executeJavaScript('!document.fullscreenElement'), 'external exit and resized page')
    checks.externalExit = !native && !calls.length && !isFull(second)
    await request()
    checks.externalReentry = calls.length === 1 && calls[0] === true
    await second.executeJavaScript('document.exitFullscreen()')
    win.setSize(width, height)
    await until(() => !native && view(second)?.getBounds().width === inline.width, 'original inline page')
    native = true
    enter(second)
    checks.coversWindow = isFull(second)
    leave(second)
    checks.keepsNative = native && !isFull(second)
    enter(second)
    checks.composing = !escape(second, { isComposing: true }) && native && isFull(second)
    checks.repeatPreservesFullscreen = escape(second, { isAutoRepeat: true }) && native && isFull(second)
    checks.escPreservesNative = escape(second) && native && !isFull(second)
    native = false
    enter(second)
    leave(first)
    checks.staleExit = native && isFull(second)
    leave(second)
    enter(second)
    await act('tab.activate', { tabId: a })
    await until(() => view(first) && !view(second), 'first active')
    checks.switchExits = !native
    await act('tab.activate', { tabId: b })
    await until(() => view(second) && !view(first), 'second active')
    checks.noResurrection = !isFull(second)
    leave(second)
    deferred = true
    const from = calls.length
    enter(second)
    leave(second)
    checks.earlyCancel = !isFull(second) && calls.length === from + 1
    finish(true)
    checks.undoLateEnter = JSON.stringify(calls.slice(from)) === '[true,false]'
    enter(second)
    finish(false)
    checks.retryLateExit = JSON.stringify(calls.slice(from)) === '[true,false,true]' && isFull(second)
    finish(true)
    deferred = false
    leave(second)
    enter(second)
    await act('command.run', { id: 'window.fullscreen' })
    checks.commandExits = !native && !isFull(second)
    enter(second)
    finish(false)
    checks.nativeEscape = !isFull(second)
    leave(second)
    enter(second)
    await new Promise(resolve => {
      second.once('did-finish-load', resolve)
      second.reload()
    })
    checks.navigation = !native && !isFull(second)
    enter(second)
    await act('overlay.open', {
      tabId: b, kind: 'permission', anchor: { x: 236, y: 48, width: 1, height: 1 },
      permission: { requestId: 'fullscreen-fixture', origin: 'https://example.test', permission: 'camera' }
    })
    const overlay = webContents.getAllWebContents().find(wc => wc.getURL().includes('view=overlay'))
    await until(() => view(overlay), 'permission prompt')
    checks.promptExits = !native && !isFull(second)
    enter(second)
    checks.cannotCoverPrompt = !native && !isFull(second) && !!view(overlay)
    await act('overlay.close')
    await until(() => !view(overlay), 'prompt dismissal')
    enter(second)
    await act('peek.open', { url: 'about:blank' })
    const peekId = (await state()).windows[win.id].peekTabId
    const peek = await page(peekId)
    await until(() => view(peek)?.getBounds().x >= 0, 'Peek animation complete')
    checks.peekExits = !native && !isFull(second)
    enter(peek)
    checks.peekCoversWindow = native && isFull(peek) && !view(second)
    await act('command.run', { id: 'tab.new' })
    const above = (a, b) => win.contentView.children.indexOf(view(a)) > win.contentView.children.indexOf(view(b))
    checks.pickerOverFullscreenPeek = native && isFull(peek) && above(overlay, peek)
    await act('overlay.close')
    checks.resumesFullscreenPeek = native && isFull(peek) && above(peek, overlay) && !view(second)
    checks.escPreservesPeek = escape(peek) && !native && !!view(peek) && !isFull(peek) && !!view(second)
    const repeated = escape(peek, { isAutoRepeat: true })
    // Finish any pending exit without waiting for a renderer animation.
    await act('peek.dismiss', { tabId: peekId })
    checks.repeatPreservesPeek = repeated && (await state()).windows[win.id].peekTabId === peekId && !!view(peek) && !native
    checks.nextEscapeClosesPeek = !peek.isDestroyed() && escape(peek)
    await until(() => peek.isDestroyed(), 'Peek dismissal')
    checks.pageReceivesEscape = !escape(second) && !escape(second, { isAutoRepeat: true })
    const c = await act('tab.new', { url: 'about:blank' })
    const third = await page(c)
    enter(third)
    checks.closingOwnerEntered = native && isFull(third)
    await act('tab.close', { tabId: c })
    await until(() => view(second), 'restore the tab under the closed owner')
    checks.closeExits = !native && !isFull(second)
    enter(second)
    await act('command.run', { id: 'window.blank' })
    other = await until(() => BaseWindow.getAllWindows().find(w => w !== win && w.isVisible() && w.contentView.children.some(v => v.webContents?.getURL().includes('view=shell'))), 'second window')
    Object.defineProperty(other, 'setFullScreen', { value: () => { throw Error('Unexpected fullscreen in second window') } })
    const otherShell = other.contentView.children.find(v => v.webContents?.getURL().includes('view=shell')).webContents
    checks.blankWindowPreservesOwner = native && isFull(second)
    await otherShell.executeJavaScript('window.openarc.invoke("tab.activate", { tabId: ' + JSON.stringify(b) + ' })')
    await until(() => other.contentView.children.some(v => v.webContents === second && v.getVisible()), 'shared tab handoff')
    checks.transferExits = !native && !view(second)
    other.destroy()
    await until(() => view(second), 'return shared tab')
    checks.transferRestores = !isFull(second)
    await act('split.add', { tabId: a, withTabId: b, direction: 'row' })
    await until(() => view(first) && view(second), 'split')
    await act('tab.activate', { tabId: a })
    await until(() => view(first)?.getBounds().width < win.getContentBounds().width / 2, 'split measured')
    enter(first)
    checks.hidesOtherPane = isFull(first) && !view(second)
    second.emit('focus')
    checks.hiddenFocusIgnored = native && isFull(first) && !view(second) && (await state()).windows[win.id].focusedTabId === a
    await act('overlay.open', {
      tabId: b, kind: 'permission', anchor: { x: 236, y: 48, width: 1, height: 1 },
      permission: { requestId: 'hidden-pane', origin: 'https://example.test', permission: 'camera' }
    })
    checks.hiddenPromptIgnored = native && isFull(first) && !view(second) && !view(overlay)
    enter(second)
    leave(second)
    checks.hiddenPaneCannotReplace = native && isFull(first) && !view(second)
    leave(first)
    checks.restoresSplit = !native && !!view(second) && !isFull(first)
    enter(first)
    await act('tab.focusPane', { tabId: b })
    checks.paneChange = !native && !!view(second) && !isFull(first)
    await act('tab.focusPane', { tabId: a })
    // An inactive test window can observe focus requests even when its DOM focus stays put.
    const panes = [first, second]
    const originals = panes.map(wc => wc.focus)
    const requests = []
    try {
      panes.forEach((wc, i) => {
        wc.focus = () => {
          requests.push(view(wc) ? i : -1)
          originals[i].call(wc)
        }
      })
      finish(true)
      enter(first)
      await act('tab.activate', { tabId: b })
      checks.splitActivationFocus = native && !!view(first) && !isFull(first) && requests.length === 1 && requests[0] === 1
      await act('command.run', { id: 'tab.new' })
      await act('tab.activate', { tabId: a })
      checks.pickerKeepsFocus = !!view(overlay) && requests.length === 1 && (await state()).windows[win.id].focusedTabId === a
      await act('overlay.close')
      await until(() => !view(overlay), 'split picker dismissal')
      checks.pickerReturnsFocus = requests.length === 2 && requests[1] === 0
      await act('command.run', { id: 'find.open' })
      const find = await until(() => webContents.getAllWebContents().find(w => w.getURL().includes('hud=find') && view(w)), 'split Find HUD')
      await act('tab.activate', { tabId: a })
      finish(false)
      await new Promise(resolve => setImmediate(resolve))
      checks.findKeepsFocus = requests.length === 2 && !!view(find)
      await act('find.stop')
    } finally {
      panes.forEach((wc, i) => { wc.focus = originals[i] })
    }
    enter(first)
    first.emit('render-process-gone', {}, { reason: 'crashed' })
    await until(() => !view(first), 'crashed page hidden')
    checks.crash = !native && !view(first) && !!view(second)
    return { checks, calls: documents.calls, html: documents.html, gaps: documents.gaps, failed: Object.keys(checks).filter(k => !checks[k]) }
  } finally {
    if (other && !other.isDestroyed()) other.destroy()
    delete win.setFullScreen
    delete win.isFocused
    delete win.isFullScreen
  }
}
