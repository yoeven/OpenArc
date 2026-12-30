// Exercise disposable regular and private windows repeatedly. Memory samples are observations, not budgets.
module.exports = async req => {
  const { app, BaseWindow, ipcMain, screen, webContents } = req('electron')
  if (app.isPackaged || !process.env.OA_TEST_WINDOW || !['oa-isolated-test', 'user-data-dir', 'use-mock-keychain'].every(key => app.commandLine.hasSwitch(key))) throw Error('Use a disposable development instance')
  const cycles = Number(process.env.OA_WINDOW_CYCLES ?? 4)
  if (!Number.isInteger(cycles) || cycles < 2 || cycles > 100) throw Error('Expected 2 to 100 cycles')
  const all = () => webContents.getAllWebContents()
  const ui = (view, id) => all().find(wc => {
    const params = URL.parse(wc.getURL())?.searchParams
    return params?.get('view') === view && (!id || params.get('windowId') === String(id))
  })
  const root = ui('shell')
  const invoke = (shell, ...args) => shell.executeJavaScript('window.openarc.invoke(...' + JSON.stringify(args) + ')')
  const state = shell => invoke(shell, 'state.get')
  const initial = await state(root)
  if (initial.profiles.length !== 1 || Object.keys(initial.windows).length !== 1 || Object.keys(initial.tabs).length) throw Error('Start with an empty regular window')
  await invoke(root, 'settings.update', { searchSuggestions: false })
  const wait = ms => new Promise(resolve => setTimeout(resolve, ms))
  const until = async (label, read) => {
    for (let i = 0; i < 220; i++) {
      const answer = await read()
      if (answer) return answer
      await wait(40)
    }
    throw Error('Timed out waiting for ' + label)
  }
  const delayed = new Map()
  const server = req('node:http').createServer((request, response) => {
    // Closing a private window while its icon is loading must release the page
    // even if the renderer never gets to send a reply.
    if (request.url.startsWith('/delayed-icon/')) {
      delayed.set(request.url, response)
      response.on('close', () => delayed.delete(request.url))
      return
    }
    response.writeHead(200, { 'Content-Type': 'text/html', 'Cache-Control': 'no-store' })
    const icon = request.url.startsWith('/private') ? '/delayed-icon' + request.url : 'data:,'
    response.end('<title>Lifecycle</title><link rel="icon" href="' + icon + '"><body>' + request.url + '</body>')
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const origin = 'http://127.0.0.1:' + server.address().port
  const open = async (shell, path) => {
    const url = origin + path
    const id = await invoke(shell, 'tab.new', { url })
    const page = await until(path, async () => {
      const wc = webContents.fromId((await state(shell)).tabs[id]?.webContentsId ?? -1)
      return wc && wc.getURL() === url && wc.getTitle() === 'Lifecycle' && !wc.isLoadingMainFrame() && wc
    })
    return { id, page }
  }
  const inspector = new (req('node:inspector').Session)()
  inspector.connect()
  const gc = () => new Promise((resolve, reject) => inspector.post('HeapProfiler.collectGarbage', error => error ? reject(error) : resolve()))
  const refs = []
  const samples = []
  let removedControlListeners = true
  const warn = []
  const warning = event => { if (event.name === 'MaxListenersExceededWarning') warn.push(event.type) }
  process.on('warning', warning)
  // The built-in extension relay may arrive after the first sample, depending on the network.
  const relay = 'chrome-extension://ddkjiahejlhfcafbddmgiahcphecmpfh/manifest.json#openarc-relay'
  const observe = async cycle => {
    await wait(150)
    await gc()
    await wait(50)
    await gc()
    const counts = {}
    for (const [key, source] of Object.entries({ app, ipcMain, screen })) {
      for (const name of source.eventNames()) counts[key + '.' + String(name)] = source.listenerCount(name)
    }
    const prior = samples[0]?.counts
    const added = prior ? Object.keys(counts).filter(key => counts[key] > (prior[key] ?? 0)) : []
    const metrics = app.getAppMetrics()
    const workingSetKB = metrics.reduce((total, entry) => total + entry.memory.workingSetSize, 0)
    const mainPrivateKB = (await process.getProcessMemoryInfo()).private
    const retained = {}
    for (const { ref, kind } of refs) if (ref.deref()) retained[kind] = (retained[kind] ?? 0) + 1
    samples.push({ cycle, counts, added, workingSetKB, mainPrivateKB, heapKB: Math.round(process.memoryUsage().heapUsed / 1024), renderers: metrics.filter(p => p.type === 'Tab').length,
      views: all().length, relays: all().filter(w => w.getURL() === relay).length, retained })
  }
  const visit = async (cycle, kind) => {
    const previous = new Set(BaseWindow.getAllWindows())
    await invoke(root, 'command.run', { id: kind === 'private' ? 'window.incognito' : 'window.new' })
    const win = await until(kind + ' window', () => BaseWindow.getAllWindows().find(w => !previous.has(w) && ui('shell', w.id) && w.isVisible()))
    const shell = ui('shell', win.id)
    await until('new tab input', () => {
      const bar = ui('overlay', win.id)
      return bar && !bar.isLoadingMainFrame() && bar.executeJavaScript('document.activeElement?.tagName === "INPUT"')
    })
    await invoke(shell, 'overlay.close')
    const { id, page } = await open(shell, '/' + kind + cycle)
    if (page.session.isPersistent() !== (kind === 'regular')) throw Error('Wrong window partition')
    const marker = await page.executeJavaScript('localStorage.getItem("visit")')
    if (kind === 'private' && marker !== null || kind === 'regular' && marker !== 'root') throw Error(kind + ' storage survived the wrong lifetime')
    if (kind === 'private') await page.executeJavaScript('localStorage.setItem("visit", "private")')
    const pendingIcon = '/delayed-icon/private' + cycle
    if (kind === 'private') await until('delayed icon', () => delayed.has(pendingIcon))
    const interfaces = all().filter(w => URL.parse(w.getURL())?.searchParams.get('windowId') === String(win.id))
    const controlIpc = interfaces.filter(w => ['shell', 'overlay'].includes(URL.parse(w.getURL())?.searchParams.get('view'))).map(w => w.ipc)
    if (controlIpc.length !== 2 || controlIpc.some(ipc => ipc.listenerCount('control-render-failed') !== 1)) throw Error('Expected both control recovery handlers')
    const views = [page, ...interfaces, ...win.contentView.children.map(view => view.webContents).filter(Boolean)]
    refs.push({ kind: kind + ' window', ref: new WeakRef(win) })
    for (const wc of new Set(views)) {
      const role = wc === page ? 'page' : URL.parse(wc.getURL())?.searchParams.get('view') || 'other'
      refs.push({ kind: kind + ' ' + role, ref: new WeakRef(wc) })
    }
    if (kind === 'regular') await invoke(shell, 'tab.close', { tabId: id })
    win.close()
    await until(kind + ' teardown', () => win.isDestroyed() && views.every(view => view.isDestroyed()))
    removedControlListeners &&= controlIpc.every(ipc => !ipc.listenerCount('control-render-failed'))
    delayed.get(pendingIcon)?.end()
  }
  try {
    const { page, id } = await open(root, '/source')
    await page.executeJavaScript('localStorage.setItem("visit", "root"); window.live = 1')
    await until('source toast view', () => ui('hud', Object.values(initial.windows)[0].id))
    for (let cycle = 1; cycle <= cycles; cycle++) {
      await visit(cycle, 'regular')
      await visit(cycle, 'private')
      if (cycle === 1 || cycle === cycles || !(cycle % 5)) await observe(cycle)
    }
    await wait(300)
    await observe(cycles)
    const last = samples.at(-1)
    const current = await state(root)
    const checks = {
      sourceAlive: current.tabs[id]?.webContentsId === page.id && await page.executeJavaScript('window.live === 1 && localStorage.getItem("visit") === "root"'),
      onlySource: Object.keys(current.tabs).length === 1 && Object.keys(current.windows).length === 1,
      noNewListeners: last.added.length === 0,
      removedControlListeners,
      noWarnings: warn.length === 0,
      noNewViews: last.relays <= 1 && last.views - last.relays <= samples[0].views - samples[0].relays,
      releasedPages: !last.retained['regular page'] && !last.retained['private page'],
      releasedControls: !Object.keys(last.retained).some(key => / (shell|overlay)$/.test(key)),
      releasedWindows: !last.retained['regular window'] && !last.retained['private window']
    }
    return { checks, failed: Object.keys(checks).filter(name => !checks[name]), warn, samples: samples.map(({ counts, ...result }) => result) }
  } finally {
    inspector.disconnect()
    process.off('warning', warning)
    server.close()
    server.closeAllConnections()
  }
}
