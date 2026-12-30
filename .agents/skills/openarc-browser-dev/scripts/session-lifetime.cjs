// Compare regular windows, sibling private windows, fresh private groups and plain Electron partitions.
// Use a separate isolated run per OA_SESSION_PHASE for allocator measurements without the preceding phases.
module.exports = async req => {
  const { app, BaseWindow, webContents, WebContentsView, session } = req('electron')
  if (app.isPackaged || !process.env.OA_TEST_WINDOW || !['oa-isolated-test', 'user-data-dir', 'use-mock-keychain'].every(key => app.commandLine.hasSwitch(key))) throw Error('Use a disposable development instance')
  const cycles = Number(process.env.OA_SESSION_CYCLES ?? 3)
  const phase = process.env.OA_SESSION_PHASE ?? 'all'
  const phases = ['regular', 'shared', 'fresh', 'native']
  if (!['all', ...phases].includes(phase) || !Number.isInteger(cycles) || cycles < 2 || cycles > 70) throw Error('Expected all, regular, shared, fresh or native and 2 to 70 cycles')
  const ui = (name, id) => webContents.getAllWebContents().find(wc => {
    const query = URL.parse(wc.getURL())?.searchParams
    return query?.get('view') === name && (!id || query.get('windowId') === String(id))
  })
  const root = ui('shell')
  const invoke = (shell, ...args) => shell.executeJavaScript('window.openarc.invoke(...' + JSON.stringify(args) + ')')
  const state = shell => invoke(shell, 'state.get')
  const initial = await state(root)
  if (initial.profiles.length !== 1 || Object.keys(initial.windows).length !== 1 || Object.keys(initial.tabs).length) throw Error('Start with an empty regular window')
  await invoke(root, 'settings.update', { searchSuggestions: false })
  const wait = ms => new Promise(resolve => setTimeout(resolve, ms))
  const until = async (label, read) => {
    for (let i = 0; i < 200; i++) {
      const result = await read()
      if (result) return result
      await wait(40)
    }
    throw Error('Timeout at ' + label)
  }
  const server = req('node:http').createServer((_request, response) => {
    response.writeHead(200, { 'Content-Type': 'text/html', 'Cache-Control': 'no-store' })
    response.end('<title>Session lifetime</title><link rel="icon" href="data:,">')
  })
  await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve))
  const url = 'http://127.0.0.1:' + server.address().port + '/'
  const inspector = new (req('node:inspector').Session)()
  inspector.connect()
  const gc = () => new Promise((resolve, reject) => inspector.post('HeapProfiler.collectGarbage', error => error ? reject(error) : resolve()))
  const samples = []
  const callbacks = []
  const cookieCallbacks = []
  const imageCallbacks = []
  const partitions = {}
  const pages = []
  const windows = new Set()
  const checks = {}
  const listeners = ses => ['will-download', 'file-system-access-restricted'].flatMap(name => ses.listeners(name))
  const baseline = new WeakMap()
  const remember = ses => baseline.set(ses, new Set(listeners(ses)))
  app.prependListener('session-created', remember)
  const observe = async (kind, cycle) => {
    await wait(200)
    await gc()
    await wait(80)
    await gc()
    const metrics = app.getAppMetrics()
    const mainPrivateKB = (await process.getProcessMemoryInfo()).private
    const heapKB = Math.round(process.memoryUsage().heapUsed / 1024)
    const tabs = metrics.filter(p => p.type === 'Tab')
    const rendererKB = tabs.reduce((total, p) => total + p.memory.workingSetSize, 0)
    samples.push({ kind, cycle, mainPrivateKB, heapKB, rendererKB, renderers: tabs.length, views: webContents.getAllWebContents().length })
  }
  const open = async incognito => {
    const prior = new Set(BaseWindow.getAllWindows())
    await invoke(root, 'app.newWindow', { incognito })
    const win = await until('new window', () => BaseWindow.getAllWindows().find(w => !prior.has(w) && w.isVisible() && ui('shell', w.id)))
    windows.add(win)
    const shell = ui('shell', win.id)
    await until('new tab input', () => {
      const bar = ui('overlay', win.id)
      return bar && !bar.isLoadingMainFrame() && bar.executeJavaScript('document.activeElement?.tagName === "INPUT"')
    })
    await invoke(shell, 'overlay.close')
    return { win, shell }
  }
  const close = async ({ win, shell }) => {
    win.close()
    await until('window teardown', () => win.isDestroyed() && shell.isDestroyed())
    windows.delete(win)
  }
  const navigate = async shell => {
    const id = await invoke(shell, 'tab.new', { url })
    const ready = async () => {
      const wc = webContents.fromId((await state(shell)).tabs[id]?.webContentsId ?? -1)
      return wc?.getTitle() === 'Session lifetime' && wc.getURL() === url && !wc.isLoadingMainFrame() && wc
    }
    const waitForPage = shell === root ? require('./wait-for-startup.cjs') : until
    return { id, page: await waitForPage('local page', ready) }
  }
  const mark = async (page, expected, value) => {
    const previous = await page.executeJavaScript('localStorage.getItem("visit")')
    if (previous !== expected) throw Error('Storage escaped its session in ' + value)
    await page.executeJavaScript('localStorage.setItem("visit",' + JSON.stringify(value) + ')')
  }
  const verifyRelease = ses => {
    if (ses.protocol.isProtocolHandled('openarc')) throw Error('Retired protocol handler')
    if (listeners(ses).some(fn => !baseline.get(ses).has(fn))) throw Error('Retired session listener')
    if (ses.getPreloadScripts().some(s => s.id === 'openarc-private-worker')) throw Error('Retired worker preload')
    if (ses.serviceWorkers.listenerCount('running-status-changed')) throw Error('Retired private worker listener')
  }
  const nativeCycle = async cycle => {
    const ses = session.fromPartition('session-lifetime-' + cycle, { cache: false })
    const view = new WebContentsView({ webPreferences: { session: ses, sandbox: true, contextIsolation: true, nodeIntegration: false } })
    const page = view.webContents
    pages.push(new WeakRef(page))
    try {
      await page.loadURL(url)
      await mark(page, null, 'native')
    } finally {
      page.close()
      await until('control page teardown', () => page.isDestroyed())
      await Promise.all([ses.clearAuthCache(), ses.closeAllConnections(), ses.clearStorageData(), ses.clearHostResolverCache()])
    }
    return ses
  }
  const run = async (kind, regular) => {
    const shared = kind === 'shared'
    const privateWindow = kind !== 'regular'
    const anchor = shared && await open(true)
    const seen = new Set()
    const controls = new Set(anchor ? [anchor.shell.session] : [])
    await observe(kind, 0)
    for (let cycle = 1; cycle <= cycles; cycle++) {
      if (kind === 'native') seen.add(await nativeCycle(cycle))
      else {
        const owner = await open(privateWindow)
        controls.add(owner.shell.session)
        const { id, page } = await navigate(owner.shell)
        pages.push(new WeakRef(page))
        const ses = page.session
        if ((ses !== regular) !== privateWindow || ses.isPersistent() === privateWindow || ses === owner.shell.session) throw Error('Wrong page session')
        if (!ses.protocol.isProtocolHandled('openarc')) throw Error('Missing active protocol')
        const privateIpc = privateWindow && page.ipc
        const imageEvents = ['openarc-private-artwork', 'openarc-private-icon']
        if (privateIpc) for (const event of imageEvents) {
          const owned = privateIpc.listeners(event)
          if (owned.length !== 1) throw Error('Unexpected private image listener count for ' + event)
          imageCallbacks.push(new WeakRef(owned[0]))
        }
        const cookieEvents = privateWindow && initial.settings.thirdPartyCookies === 'incognito'
          ? [[page.ipc, 'private-cookie-frame-ready'], [page.debugger, 'message'], [page.debugger, 'detach']]
          : []
        for (const [source, event] of cookieEvents) {
          const owned = source.listeners(event)
          if (owned.length !== 1) throw Error('Unexpected private cookie listener count for ' + event)
          cookieCallbacks.push(new WeakRef(owned[0]))
        }
        if (privateWindow && !seen.has(ses)) {
          const owned = listeners(ses).filter(fn => !baseline.get(ses).has(fn))
          if (!owned.length) throw Error('Missing active session listeners')
          if (!ses.getPreloadScripts().some(s => s.id === 'openarc-private-worker')) throw Error('Missing private worker preload')
          const observers = ses.serviceWorkers.listeners('running-status-changed')
          if (observers.length !== 1) throw Error('Unexpected private observer count ' + observers.length)
          owned.push(...observers)
          for (const fn of owned) callbacks.push(new WeakRef(fn))
        }
        seen.add(ses)
        await mark(page, privateWindow && !(shared && cycle > 1) ? null : kind, kind)
        if (!privateWindow) await invoke(owner.shell, 'tab.close', { tabId: id })
        await close(owner)
        await until('page teardown', () => page.isDestroyed())
        if (privateIpc && imageEvents.some(event => privateIpc.listenerCount(event))) throw Error('Retired private image listener')
        for (const [source, event] of cookieEvents) if (source.listenerCount(event)) throw Error('Retired private cookie listener for ' + event)
        if (kind === 'fresh') verifyRelease(ses)
        else if (!ses.protocol.isProtocolHandled('openarc')) throw Error('Premature retirement')
      }
      if (cycle === 1 || cycle === cycles || !(cycle % 10)) await observe(kind, cycle)
    }
    if (anchor) {
      await close(anchor)
      for (const ses of seen) verifyRelease(ses)
    }
    checks[kind + 'Partitions'] = seen.size === (kind === 'fresh' || kind === 'native' ? cycles : 1)
    partitions[kind] = { controls: controls.size, websites: seen.size }
  }
  try {
    const { page } = await navigate(root)
    await mark(page, null, 'regular')
    for (const kind of phases) if (phase === 'all' || phase === kind) await run(kind, page.session)
    await observe('settled', cycles)
    const retained = refs => refs.filter(ref => ref.deref()).length
    checks.releasedPages = pages.length > 0 && retained(pages) === 0
    if (callbacks.length) checks.releasedCallbacks = retained(callbacks) === 0
    if (cookieCallbacks.length) checks.releasedCookieCallbacks = retained(cookieCallbacks) === 0
    if (imageCallbacks.length) checks.releasedImageCallbacks = retained(imageCallbacks) === 0
    checks.sourceAlive = !page.isDestroyed() && await page.executeJavaScript('localStorage.visit === "regular"')
    checks.onlySource = Object.keys((await state(root)).tabs).length === 1 && Object.keys((await state(root)).windows).length === 1
    return { checks, failed: Object.keys(checks).filter(key => !checks[key]), pages: pages.length, retainedPages: retained(pages),
      callbacks: callbacks.length, retainedCallbacks: retained(callbacks), cookieCallbacks: cookieCallbacks.length, retainedCookieCallbacks: retained(cookieCallbacks),
      imageCallbacks: imageCallbacks.length, retainedImageCallbacks: retained(imageCallbacks), partitions, samples }
  } finally {
    for (const win of windows) if (!win.isDestroyed()) win.destroy()
    app.off('session-created', remember)
    inspector.disconnect()
    server.close()
    server.closeAllConnections()
  }
}
