// A duplicate link should reach a visible page without disturbing a Little window's edit.
module.exports = async (req, dir) => {
  const { app, BaseWindow, webContents } = req('electron')
  if (app.isPackaged || !process.env.OA_TEST_WINDOW || !['oa-isolated-test', 'user-data-dir', 'use-mock-keychain'].every(key => app.commandLine.hasSwitch(key))) throw Error('Expected isolated development profile')
  const open = require('./open-test-window.cjs')
  const shell = webContents.getAllWebContents().find(wc => wc.getURL().includes('view=shell'))
  const invoke = (wc, ...args) => wc.executeJavaScript('window.openarc.invoke(...' + JSON.stringify(args) + ')')
  const state = () => invoke(shell, 'state.get')
  const initial = await state()
  if (Object.keys(initial.tabs).length || Object.keys(initial.windows).length !== 1) throw Error('Expected one blank window')
  const wait = ms => new Promise(resolve => setTimeout(resolve, ms))
  const until = async (read, label) => {
    for (let i = 0; i < 100; i++) {
      const value = await read()
      if (value) return value
      await wait(50)
    }
    throw Error('Missing ' + label)
  }
  const checks = {}
  const counts = {}
  let hold, pending, redirect = false, offline = false
  const server = req('node:http').createServer((q, r) => {
    counts[q.url] = (counts[q.url] || 0) + 1
    if (offline && q.url === '/mini') return r.destroy()
    if (redirect && q.url === '/mini') {
      redirect = false
      return r.writeHead(302, { Location: '/redirected' }).end()
    }
    if (q.url === hold) {
      pending = r
      hold = null
    } else r.end('<title>' + q.url + '</title>')
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const base = 'http://127.0.0.1:' + server.address().port
  const deliver = () => app.emit('open-url', { preventDefault() {} }, base + '/mini')
  const attached = (win, wc) => win.contentView.children.some(v => v.webContents === wc && v.getVisible())
  const page = (win, path) => until(async () => {
    const s = await state()
    const w = s.windows[win.id]
    const tab = w && s.tabs[w.focusedTabId]
    const wc = tab && webContents.fromId(tab.webContentsId ?? -1)
    if (w?.kind === 'little' && wc && wc.getTitle() === path && !wc.isLoading() && wc.getURL() === base + path && attached(win, wc)) return wc
  }, path)
  try {
    await invoke(shell, 'settings.update', { searchSuggestions: false, openExternalLinksInLittleArc: false, linkRouting: { routes: [
      { mode: 'all', conditions: [{ match: 'equals', value: base + '/mini' }], destination: 'little' }
    ] } })
    const { win, shell: little } = await open(req, 'little', deliver)
    const original = await page(win, '/mini')
    const picker = webContents.getAllWebContents().find(w => w.getURL().includes('view=overlay&windowId=' + win.id))
    const act = (...args) => invoke(little, ...args)
    const value = () => picker.executeJavaScript('document.activeElement?.value')
    const close = async extra => {
      extra.close()
      await until(() => extra.isDestroyed(), 'extra window close')
    }
    const repeat = async key => {
      const before = new Set(BaseWindow.getAllWindows())
      deliver()
      const extra = BaseWindow.getAllWindows().find(w => !before.has(w))
      checks[key] = !!extra
      if (!extra) return
      const wc = await page(extra, '/mini')
      checks[key] = extra.isVisible() && wc.session === original.session && wc !== original
      const n = counts['/mini']
      extra.hide()
      deliver()
      await wait(280)
      checks[key + 'Reuse'] = extra.isVisible() && BaseWindow.getAllWindows().length === before.size + 1 && counts['/mini'] === n
      await close(extra)
    }
    for (const [name, id] of [['draft', 'tab.new'], ['transfer', 'little.moveToSpace']]) {
      await act('command.run', { id })
      await until(async () => attached(win, picker) && await value() === '', name + ' picker')
      await picker.insertText('keep this')
      await until(async () => await value() === 'keep this', 'draft text')
      await wait(150)
      await repeat(name)
      checks[name + 'Kept'] = attached(win, picker) && await value() === 'keep this'
      if (dir && checks[name + 'Kept']) req('node:fs').writeFileSync(dir + '/' + name + '.png', await require('./capture-view.cjs')(picker))
      await act('overlay.close')
      await until(() => !attached(win, picker), 'picker dismissal')
    }
    await act('peek.open', { url: base + '/preview' })
    const peek = (await state()).windows[win.id].peekTabId
    await until(async () => (await state()).tabs[peek]?.title === '/preview', 'Peek')
    await repeat('preview')
    checks.peekKept = (await state()).windows[win.id].peekTabId === peek
    await act('peek.close')
    await until(() => !attached(win, picker) && attached(win, original), 'parent restored')
    await act('command.run', { id: 'tab.new' })
    await until(async () => attached(win, picker) && await value() === '', 'empty picker')
    const n = counts['/mini']
    deliver()
    await wait(420)
    checks.empty = !attached(win, picker) && attached(win, original) && counts['/mini'] === n
    await act('overlay.close')
    hold = '/mini'
    original.reload()
    await until(() => pending, 'held reload')
    deliver()
    await wait(250)
    checks.reloading = counts['/mini'] === n + 1
    pending.end('<title>/mini</title>')
    pending = null
    await page(win, '/mini')
    redirect = true
    hold = '/redirected'
    original.reload()
    await until(() => pending, 'held redirect')
    await repeat('redirect')
    await act('tab.stop', { tabId: (await state()).windows[win.id].focusedTabId })
    await until(() => !original.isLoading(), 'Stop')
    pending.end()
    pending = null
    const afterStop = counts['/mini']
    win.hide()
    deliver()
    await wait(320)
    checks.reusedAfterStop = win.isVisible() && counts['/mini'] === afterStop
    hold = '/leaving'
    const next = original.loadURL(base + hold)
    await until(() => pending, 'held navigation')
    await repeat('leaving')
    pending.end('<title>/leaving</title>')
    await next
    checks.finished = await page(win, '/leaving') === original
    offline = true
    const failure = await original.loadURL(base + '/mini').then(() => null, error => error.code)
    await until(async () => {
      const s = await state()
      return !original.isLoading() && original.getURL() === base + '/mini' && s.tabs[s.windows[win.id].focusedTabId]?.url === base + '/mini'
    }, 'failed address')
    checks.offline = failure === 'ERR_EMPTY_RESPONSE' || failure === 'ERR_CONNECTION_RESET'
    offline = false
    await repeat('retry')
    original.reload()
    await page(win, '/mini')
    const afterRetry = counts['/mini']
    win.hide()
    deliver()
    await wait(320)
    checks.reusedAfterRetry = win.isVisible() && counts['/mini'] === afterRetry
    return { checks, failed: Object.keys(checks).filter(k => !checks[k]) }
  } finally {
    server.close()
    server.closeAllConnections()
  }
}
