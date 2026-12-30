// A loopback worker and a pending network request outlive the closing page. Hold cleanup while the next private group starts.
module.exports = async req => {
  const { app, BaseWindow, webContents } = req('electron')
  if (app.isPackaged || !process.env.OA_TEST_WINDOW || !['oa-isolated-test', 'user-data-dir', 'use-mock-keychain'].every(key => app.commandLine.hasSwitch(key))) throw Error('Use a disposable development instance')
  const until = async (label, read) => {
    for (let i = 0; i < 240; i++) {
      const result = await read()
      if (result) return result
      await new Promise(resolve => setTimeout(resolve, 40))
    }
    throw Error('Timed out waiting for ' + label)
  }
  const ui = (view, id) => webContents.getAllWebContents().find(wc => {
    const params = URL.parse(wc.getURL())?.searchParams
    return params?.get('view') === view && (!id || params.get('windowId') === String(id))
  })
  const root = ui('shell')
  const invoke = (wc, ...args) => wc.executeJavaScript('window.openarc.invoke(...' + JSON.stringify(args) + ')')
  const initial = await invoke(root, 'state.get')
  if (initial.profiles.length !== 1 || Object.keys(initial.windows).length !== 1 || Object.keys(initial.tabs).length) throw Error('Start with an empty regular window')
  await invoke(root, 'settings.update', { searchSuggestions: false, thirdPartyCookies: 'allow' })
  const windows = new Set()
  const hits = []
  const held = new Map()
  const server = req('node:http').createServer((request, response) => {
    hits.push(request.url)
    response.setHeader('Cache-Control', 'no-store')
    if (['/held', '/kept', '/normal'].includes(request.url)) {
      held.set(request.url, response)
      return
    }
    if (request.url === '/worker.js') return response.writeHead(200, { 'Content-Type': 'text/javascript' }).end('self.addEventListener("activate", event => event.waitUntil(clients.claim()))')
    response.writeHead(200, { 'Content-Type': 'text/html' }).end('<title>Private retirement</title><link rel="icon" href="data:,">')
  })
  await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve))
  const origin = 'http://127.0.0.1:' + server.address().port
  const open = async () => {
    const previous = new Set(BaseWindow.getAllWindows())
    await invoke(root, 'app.newWindow', { incognito: true })
    const win = await until('private shell', () => BaseWindow.getAllWindows().find(w => !previous.has(w) && w.isVisible() && ui('shell', w.id)))
    windows.add(win)
    const shell = ui('shell', win.id)
    await until('private overlay', () => {
      const bar = ui('overlay', win.id)
      return bar && !bar.isLoadingMainFrame() && bar.executeJavaScript('document.activeElement?.tagName === "INPUT"')
    })
    await invoke(shell, 'overlay.close')
    return { win, shell }
  }
  const page = async (shell, name) => {
    const url = origin + '/' + name
    const id = await invoke(shell, 'tab.new', { url })
    const read = async () => {
      const wc = webContents.fromId((await invoke(shell, 'state.get')).tabs[id]?.webContentsId ?? -1)
      return wc && wc.getURL() === url && wc.getTitle() === 'Private retirement' && !wc.isLoadingMainFrame() && wc
    }
    return (shell === root ? require('./wait-for-startup.cjs') : until)(name, read)
  }
  const close = async ({ win, shell }, destroy = false) => {
    if (destroy) win.destroy()
    else win.close()
    await until('private teardown', () => win.isDestroyed() && shell.isDestroyed())
    windows.delete(win)
  }
  const marker = session => session.cookies.get({ url: origin, name: 'marker' }).then(cookies => cookies[0]?.value)
  const clean = wc => wc.executeJavaScript(`(async () => !document.cookie && !localStorage.length && !sessionStorage.length &&
    !(await caches.keys()).length && !(await indexedDB.databases()).length && !(await navigator.serviceWorker.getRegistrations()).length)()`)
  const checks = {}
  const undo = []
  const resume = Promise.withResolvers()
  try {
    const regular = await page(root, 'regular')
    await regular.executeJavaScript('document.cookie = "marker=regular"; localStorage.marker = "regular"')
    const first = await open()
    const a = await page(first.shell, 'original')
    const retired = a.session
    if (retired === first.shell.session || retired.isPersistent()) throw Error('Expected a private website partition')
    const blank = await open()
    checks.initiallyEmpty = await clean(a)
    await a.executeJavaScript(`(async () => {
      document.cookie = 'marker=private'
      localStorage.marker = sessionStorage.marker = 'private'
      const cache = await caches.open('private')
      await cache.put('/payload', new Response(new Uint8Array(1024 * 1024)))
      await new Promise((resolve, reject) => {
        const db = indexedDB.open('private')
        db.onupgradeneeded = () => db.result.createObjectStore('bytes').put(new Uint8Array(1024 * 1024), 'private')
        db.onerror = () => reject(db.error)
        db.onsuccess = () => { db.result.close(); resolve() }
      })
      await navigator.serviceWorker.register('/worker.js')
      await navigator.serviceWorker.ready
      return true
    })()`)
    await until('active worker', () => Object.values(retired.serviceWorkers.getAllRunning()).some(worker => worker.scope === origin + '/'))
    const operations = ['closeAllConnections', 'clearStorageData', 'clearData', 'clearAuthCache', 'clearHostResolverCache']
    const completed = []
    const started = []
    const errors = []
    for (const key of operations) {
      const original = retired[key].bind(retired)
      const descriptor = Object.getOwnPropertyDescriptor(retired, key)
      retired[key] = async (...args) => {
        started.push(key)
        if (key === 'clearStorageData') await resume.promise
        try {
          await original(...args)
        } catch (error) {
          errors.push(String(error))
          throw error
        } finally {
          completed.push(key)
        }
      }
      undo.push(() => descriptor ? Object.defineProperty(retired, key, descriptor) : delete retired[key])
    }
    await a.executeJavaScript('void Promise.all([fetch("/normal"), fetch("/kept", { keepalive: true })]).catch(() => {})')
    await until('renderer requests', () => held.has('/normal') && held.has('/kept'))
    await close(first)
    checks.ordinaryRequestClosed = await until('ordinary request closed with page', () => held.get('/normal').destroyed)
    checks.blankKeepsSession = !started.length && await marker(retired) === 'private' && (await retired.fetch(origin + '/live')).ok
    let outcome
    void retired.fetch(origin + '/held').then(() => { outcome = 'delivered' }, () => { outcome = 'aborted' })
    await until('started request', () => held.has('/held'))
    await close(blank, true)
    await until('held storage cleanup', () => started.includes('clearStorageData'))
    checks.networkCleanupFirst = completed.includes('closeAllConnections') && !started.includes('clearData')
    checks.lateRequestBlocked = await retired.fetch(origin + '/late').then(() => false, () => true) && !hits.includes('/late')
    const next = await open()
    const b = await page(next.shell, 'replacement')
    checks.replacedDuringCleanup = b.session !== retired && !b.session.isPersistent() && b.session !== next.shell.session && await clean(b)
    await b.executeJavaScript('document.cookie = "marker=next"; localStorage.marker = "next"')
    resume.resolve()
    await until('complete cleanup', () => operations.every(name => completed.includes(name)))
    checks.clearedOnce = !errors.length && completed.length === operations.length && completed.indexOf('clearStorageData') < completed.indexOf('clearData')
    checks.retiredCookies = !await marker(retired)
    checks.retiredWorker = await until('retired worker', () => !Object.keys(retired.serviceWorkers.getAllRunning()).length)
    // Chromium can keep requests alive past closeAllConnections. A late response must not repopulate the cookie jar.
    const openAfterClear = []
    for (const [key, response] of held) {
      if (response.destroyed) continue
      openAfterClear.push(key)
      response.writeHead(200, { 'Set-Cookie': key.slice(1) + '=late; Path=/', Connection: 'close' }).end('late')
    }
    checks.inFlightCancelled = await until('held request result', () => outcome) === 'aborted'
    checks.retiredHooks = !retired.protocol.isProtocolHandled('openarc') && !retired.getPreloadScripts().some(s => s.id === 'openarc-private-worker')
    checks.stillBlocked = await retired.fetch(origin + '/after').then(() => false, () => true) && !hits.includes('/after')
    checks.replacementUnaffected = await marker(b.session) === 'next' && await b.executeJavaScript('localStorage.marker === "next" && fetch("/active").then(r => r.ok)') && hits.includes('/active')
    await close(next)
    checks.regularUnaffected = await marker(regular.session) === 'regular' && await regular.executeJavaScript('localStorage.marker === "regular"')
    checks.noLateCookies = !(await retired.cookies.get({ url: origin })).length
    return { checks, failed: Object.keys(checks).filter(key => !checks[key]), started, completed, errors, hits, openAfterClear }
  } finally {
    resume.resolve()
    for (const restore of undo) restore()
    for (const win of windows) if (!win.isDestroyed()) win.destroy()
    server.close()
    server.closeAllConnections()
  }
}
