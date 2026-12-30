// Run through main-eval.mjs in a blank isolated instance.
module.exports = async (req, dir) => {
  const { app, BaseWindow, webContents } = req('electron')
  if (!app.commandLine.hasSwitch('user-data-dir') || !process.env.OA_TEST_WINDOW) throw Error('Must isolate')
  const all = () => webContents.getAllWebContents()
  const params = wc => URL.parse(wc.getURL())?.searchParams
  const shell = all().find(wc => params(wc)?.get('view') === 'shell')
  const owner = params(shell).get('windowId')
  const invoke = (...args) => shell.executeJavaScript('window.openarc.invoke(...' + JSON.stringify(args) + ')')
  const state = () => invoke('state.get')
  const initial = await state()
  if (!initial.windows[owner] || Object.keys(initial.windows).length !== 1 || Object.keys(initial.tabs).length) throw Error('Requires one blank window')
  const until = async predicate => {
    for (let i = 0; i < 100; i++) {
      const value = await predicate()
      if (value) return value
      await new Promise(resolve => setTimeout(resolve, 50))
    }
    throw Error('Timed out ' + predicate)
  }
  const server = req('node:http').createServer((request, response) => {
    response.writeHead(200, { 'Content-Type': 'text/html', 'Cache-Control': 'no-store' })
    response.end('<title>' + request.url + '</title><h1>' + request.url + '</h1>')
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const base = 'http://127.0.0.1:' + server.address().port
  const loaded = path => until(() => all().find(wc => wc.getURL() === base + path && !wc.isLoading() && wc.getTitle() === path))
  const checks = {}
  const errors = []
  try {
    const sourceId = await invoke('tab.new', { url: base + '/source' })
    const source = await loaded('/source')
    for (let i = 0; i < 5; i++) {
      const path = '/peek-' + i
      await invoke('peek.open', { url: base + path })
      const page = await loaded(path)
      const id = (await state()).windows[owner].peekTabId
      await invoke('peek.close')
      await until(async () => page.isDestroyed() && !(await state()).tabs[id])
      checks[path] = !!id && !(await state()).windows[owner].peekTabId
    }
    for (const method of ['close', 'destroy']) {
      const url = base + '/' + method
      await invoke('app.openLittleArc', { url })
      const page = await loaded('/' + method)
      const win = await until(() => BaseWindow.getAllWindows().find(w => w.isVisible() && w.contentView.children.some(v => v.webContents === page)))
      const id = win.id
      const ui = () => all().filter(wc => params(wc)?.get('windowId') === String(id))
      await until(() => ui().some(wc => params(wc).get('view') === 'overlay' && !wc.isLoading()))
      const views = [...ui(), page]
      win[method]()
      await until(() => win.isDestroyed() && views.every(wc => wc.isDestroyed()))
      const after = await state()
      checks[method] = views.length >= 3 && !ui().length && !after.windows[id] && !Object.values(after.tabs).some(t => t.windowScope === id)
    }
    const tabId = await invoke('tab.new', { url: base + '/original' })
    await loaded('/original')
    await invoke('tab.close', { tabId })
    await invoke('tab.undo')
    await invoke('tab.activate', { tabId })
    await loaded('/original')
    await invoke('tab.navigate', { tabId, input: base + '/discarded' })
    const changed = await loaded('/discarded')
    await invoke('tab.activate', { tabId: sourceId })
    await until(() => BaseWindow.getAllWindows().some(w => w.contentView.children.some(v => v.webContents === source)))
    checks.sleep = await invoke('browser.unloadTab', { tabId }) === 1
    await until(() => changed.isDestroyed())
    await invoke('tab.redo')
    checks.redo = !(await state()).tabs[tabId]
    await invoke('tab.undo')
    await invoke('tab.activate', { tabId })
    // Redo closed the page the tab had by then, so Undo brings that one back.
    const restored = await loaded('/discarded')
    const entries = restored.navigationHistory.getAllEntries()
    checks.history = entries.at(-1).url === base + '/discarded' && restored.navigationHistory.getActiveIndex() === entries.length - 1
    checks.source = !source.isDestroyed() && source.getURL() === base + '/source'
    // A tab outlives the regular window that first registered it with the extension adapter.
    for (const command of [true, false]) {
      const label = command ? 'command' : 'sidebar'
      const { win: creator, shell: other } = await require('./open-test-window.cjs')(req, 'main', () => invoke('command.run', { id: 'window.new' }))
      const survivor = await other.executeJavaScript('window.openarc.invoke("tab.new", ' + JSON.stringify({ url: base + '/survivor-' + label }) + ')')
      const kept = await loaded('/survivor-' + label)
      creator.close()
      await until(() => creator.isDestroyed())
      // Select it here first so closing the next tab returns to it.
      let error
      const uncaught = err => { error ??= err }
      await invoke('tab.activate', { tabId: survivor }).catch(uncaught)
      checks['selected survivor ' + label] = !error
      error = undefined
      const closing = await invoke('tab.new', { url: base + '/closing-' + label })
      const page = await loaded('/closing-' + label)
      const events = ['uncaughtException', 'unhandledRejection']
      for (const event of events) process.on(event, uncaught)
      await (command ? invoke('command.run', { id: 'tab.close' }) : invoke('tab.close', { tabId: closing })).catch(uncaught)
      await new Promise(resolve => setTimeout(resolve, 300))
      for (const event of events) process.off(event, uncaught)
      const after = await state()
      const shown = after.windows[owner]
      if (error) errors.push(label + ': ' + error.message)
      checks['closed creator ' + label] = !error && !kept.isDestroyed() && page.isDestroyed() && !after.tabs[closing] && shown.focusedTabId === survivor
    }
    if (dir) req('node:fs').writeFileSync(dir + '/restored.png', await require('./capture-view.cjs')(restored))
    return { checks, errors, failed: Object.keys(checks).filter(key => !checks[key]) }
  } finally {
    server.close()
  }
}
