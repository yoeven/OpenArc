// Browser-level check of private UI cleanup and independent, single-use website sessions.
module.exports = async req => {
  const { app, BaseWindow, webContents } = req('electron')
  if (app.isPackaged || !process.env.OA_TEST_WINDOW || !['oa-isolated-test', 'user-data-dir', 'use-mock-keychain'].every(key => app.commandLine.hasSwitch(key))) throw Error('Requires an isolated development instance')
  const wait = ms => new Promise(resolve => setTimeout(resolve, ms))
  const until = async (label, read) => {
    for (let i = 0; i < 200; i++) {
      const result = await read()
      if (result) return result
      await wait(35)
    }
    throw Error('Timed out waiting for ' + label)
  }
  const view = (role, id) => webContents.getAllWebContents().find(wc => {
    const search = URL.parse(wc.getURL())?.searchParams
    return search?.get('view') === role && (!id || search.get('windowId') === String(id))
  })
  const root = view('shell')
  const invoke = (wc, ...args) => wc.executeJavaScript('window.openarc.invoke(...' + JSON.stringify(args) + ')')
  const state = wc => invoke(wc, 'state.get')
  if (Object.keys((await state(root)).tabs).length) throw Error('Requires an empty regular window')
  const checks = {}
  const created = new Set()
  const controls = new Set()
  const remember = ses => { if (!ses.isPersistent()) created.add(ses) }
  let hits = 0
  let delayed
  const icons = []
  const artwork = []
  const svg = color => '<svg xmlns="http://www.w3.org/2000/svg" width="32" height="32"><rect width="32" height="32" fill="' + color + '"/></svg>'
  const server = req('node:http').createServer((request, response) => {
    if (request.url === '/artwork') {
      artwork.push([request.headers.referer, request.headers.cookie])
      return response.writeHead(200, { 'Content-Type': 'image/svg+xml', 'Cache-Control': 'no-store' }).end(svg('purple'))
    }
    if (['/icon', '/slow', '/fresh'].includes(request.url)) {
      icons.push([request.url, request.headers.referer, request.headers.cookie])
      response.writeHead(200, { 'Content-Type': 'image/svg+xml', 'Cache-Control': 'no-store' })
      if (request.url === '/slow') {
        delayed = () => response.end(svg('red'))
        return
      }
      return response.end(svg(request.url === '/icon' ? 'blue' : 'green'))
    }
    if (request.url === '/image') {
      hits++
      response.writeHead(200, { 'Content-Type': 'image/svg+xml' })
      return response.end('<svg xmlns="http://www.w3.org/2000/svg" width="8" height="8"></svg>')
    }
    response.writeHead(200, { 'Content-Type': 'text/html', 'Cache-Control': 'no-store' })
    response.end('<title>Private storage</title><link rel="icon" href="/icon">')
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const url = 'http://127.0.0.1:' + server.address().port
  const open = async () => {
    const before = new Set(BaseWindow.getAllWindows())
    await invoke(root, 'app.newWindow', { incognito: true })
    const win = await until('window', () => BaseWindow.getAllWindows().find(w => !before.has(w) && w.isVisible() && view('shell', w.id)))
    const shell = view('shell', win.id)
    await until('ready', () => view('overlay', win.id)?.executeJavaScript('document.activeElement?.tagName === "INPUT"'))
    await invoke(shell, 'overlay.close')
    const ui = shell.session
    controls.add(ui)
    if (ui.isPersistent() || (await state(shell)).windows[win.id]?.kind !== 'incognito') throw Error('Expected private controls')
    return { win, shell, ui }
  }
  const page = async ({ shell, ui }) => {
    const tabId = await invoke(shell, 'tab.new', { url })
    const wc = await until('page', async () => {
      const wc = webContents.fromId((await state(shell)).tabs[tabId]?.webContentsId ?? -1)
      return wc?.getTitle() === 'Private storage' && !wc.isLoadingMainFrame() && wc
    })
    if (wc.session === ui || wc.session.isPersistent()) throw Error('Expected separate memory-only page')
    return { tabId, wc, partition: wc.session }
  }
  const close = async ({ win, shell }, destroy = false) => {
    if (destroy) win.destroy()
    else win.close()
    await until('closed', () => win.isDestroyed() && shell.isDestroyed())
  }
  const closeAndClear = async (target, { destroy = false, duringClear, fail = false } = {}) => {
    const { ui } = target
    const methods = ['clearData', 'clearAuthCache', 'clearHostResolverCache']
    const pending = new Set(methods)
    const restore = []
    const expected = fail ? Error('Synthetic cleanup failure') : undefined
    const failures = []
    let started = false
    let resume
    const paused = new Promise(resolve => { resume = resolve })
    try {
      for (const name of methods) {
        const original = ui[name].bind(ui)
        const descriptor = Object.getOwnPropertyDescriptor(ui, name)
        ui[name] = async (...args) => {
          try {
            if (name === 'clearData') {
              started = true
              if (duringClear) await paused
              if (expected) throw expected
            }
            return await original(...args)
          } catch (error) {
            failures.push(error)
            throw error
          } finally {
            pending.delete(name)
          }
        }
        restore.push(() => descriptor ? Object.defineProperty(ui, name, descriptor) : delete ui[name])
      }
      await close(target, destroy)
      let opened
      if (duringClear) {
        await until('cleanup started', () => started)
        opened = await duringClear()
        resume()
      }
      await until('all UI cleanup operations to settle', () => !pending.size)
      // Pool admission follows the final cleanup promise, or its rejection, in a microtask.
      await new Promise(resolve => setImmediate(resolve))
      for (const error of failures) if (error !== expected) throw error
      if (fail && !failures.includes(expected)) throw Error('Expected cleanup failure was not observed')
      if (webContents.getAllWebContents().some(wc => !wc.isDestroyed() && wc.session === ui)) throw Error('Private UI view survived cleanup')
      return opened
    } finally {
      resume()
      for (const undo of restore) undo()
    }
  }
  const empty = shell => shell.executeJavaScript(`(async () => !localStorage.retired && !sessionStorage.retired &&
    !(await indexedDB.databases()).some(d => d.name === 'retired') && !(await caches.keys()).includes('retired'))()`)
  app.on('session-created', remember)
  try {
    const a = await open()
    const b = await open()
    // Wait past the regular window's prewarm timer. Each idle private window needs only shell and overlay.
    const toastFor = target => webContents.getAllWebContents().find(wc => wc.session === target.ui && URL.parse(wc.getURL())?.searchParams.get('hud') === 'toast')
    await wait(1800)
    checks.idleViews = [a, b].every(target => !toastFor(target) &&
      webContents.getAllWebContents().filter(wc => wc.session === target.ui).length === 2)
    checks.concurrent = a.ui !== b.ui && a.ui !== root.session && b.ui !== root.session
    checks.blankWindowsOnlyUi = created.size === 2 && created.has(a.ui) && created.has(b.ui)
    await a.shell.executeJavaScript(`(async () => {
      localStorage.retired = sessionStorage.retired = 'marker'
      await caches.open('retired')
      await new Promise((resolve, reject) => {
        const db = indexedDB.open('retired')
        db.onsuccess = () => { db.result.close(); resolve() }
        db.onerror = () => reject(db.error)
      })
    })()`)
    await a.ui.cookies.set({ url, name: 'retired', value: 'marker' })
    checks.uiIsolated = !(await empty(a.shell)) && await empty(b.shell) && !(await b.ui.cookies.get({ url })).length
    const original = await page(a)
    await invoke(a.shell, 'command.run', { id: 'zoom.in' })
    const toast = await until('first private zoom toast', async () => {
      const wc = toastFor(a)
      return wc && a.win.contentView.children.some(v => v.webContents === wc && v.getVisible()) &&
        await wc.executeJavaScript('document.body.innerText.includes("110%")') && wc
    })
    await invoke(a.shell, 'command.run', { id: 'zoom.reset' })
    await until('repeated private zoom toast', () => toast.executeJavaScript('document.body.innerText.includes("100%")'))
    checks.privateToast = toastFor(a) === toast && !toastFor(b)
    const readIcon = async () => (await state(a.shell)).tabs[original.tabId]?.favicon
    const initialIcon = await until('private icon ready', readIcon)
    const rendered = async icon => a.shell.executeJavaScript(`[...document.images].some(i => i.src === ${JSON.stringify(icon)} && i.complete && i.naturalWidth === 32)`)
    await until('sidebar icon', () => rendered(initialIcon))
    checks.localIcon = initialIcon.startsWith('data:image/png;base64,') && initialIcon.length <= 8192 && icons.every(([, ref, cookie]) => !ref && !cookie)
    const choose = path => original.wc.executeJavaScript('document.querySelector("link").href=' + JSON.stringify(path))
    await choose('/slow')
    await until('in-flight icon', () => delayed)
    await choose('/fresh')
    const freshIcon = await until('replacement icon', async () => {
      const icon = await readIcon()
      return icon && icon !== initialIcon && await rendered(icon) && icon
    })
    delayed()
    await original.wc.executeJavaScript('new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(()=>resolve(true))))')
    checks.latestIcon = freshIcon.startsWith('data:image/png;base64,') && await readIcon() === freshIcon
    await original.wc.executeJavaScript('localStorage.retired = "page"; document.cookie="retired=page"')
    await invoke(a.shell, 'site.setPermission', { tabId: original.tabId, permission: 'popups', setting: 'allow' })
    const approved = async (wc, tabId) => (await invoke(wc, 'site.permissions', { tabId })).some(x => x.permission === 'popups' && x.setting === 'allow')
    checks.granted = await approved(a.shell, original.tabId)
    // Synthetic playback keeps the test silent and avoids a separate OS request for Media Session artwork.
    await original.wc.executeJavaScript(`new Promise(resolve => {
      const frame = document.createElement('iframe')
      frame.onload = () => {
        const doc = frame.contentDocument
        const audio = doc.body.appendChild(doc.createElement('audio'))
        Object.defineProperty(audio, 'paused', { value: false })
        Object.defineProperty(frame.contentWindow.navigator.mediaSession, 'metadata', { value: {
          title: 'Private track', artwork: [{ src: location.origin + '/artwork' }]
        } })
        resolve(true)
      }
      frame.src = '/track'
      document.body.appendChild(frame)
    })`)
    original.wc.emit('media-started-playing')
    const readMedia = async () => (await state(a.shell)).tabs[original.tabId]?.media
    await until('unrequested private artwork', async () => (await readMedia())?.artworkRequest)
    checks.artworkDeferred = !artwork.length && !(await readMedia()).artwork
    await invoke(a.shell, 'tab.new', { url: 'about:blank' })
    const png = await until('private media artwork', async () => (await readMedia())?.artwork)
    checks.artworkLocal = png.startsWith('data:image/png;base64,') && png.length <= 32768 && artwork.length === 1 &&
      !artwork[0][0] && artwork[0][1] === 'retired=page'
    await until('artwork in mini player', () => a.shell.executeJavaScript(`[...document.images].some(i => i.src === ${JSON.stringify(png)} && i.complete && i.naturalWidth === 64)`))
    const c = await closeAndClear(a, { destroy: true, duringClear: open })
    checks.toastReleased = toast.isDestroyed() && !toastFor(c)
    checks.awaitClear = c.ui !== a.ui && c.ui !== b.ui
    const d = await open()
    checks.localReuse = d.ui === a.ui && d.ui.protocol.isProtocolHandled('openarc')
    checks.artworkReleased = !JSON.stringify(await state(d.shell)).includes(png)
    checks.noLocalStorage = await d.shell.executeJavaScript('!localStorage.retired && !sessionStorage.retired')
    checks.noDatabases = await d.shell.executeJavaScript('indexedDB.databases().then(list => !list.some(d => d.name === "retired"))')
    checks.noCache = await d.shell.executeJavaScript('caches.keys().then(list => !list.includes("retired"))')
    checks.noCookies = !(await d.ui.cookies.get({ url })).length
    const next = await page(d)
    // B and C are still open, so pages must share the private browsing session while their UI stays isolated.
    checks.siblingPages = next.partition === original.partition && await next.wc.executeJavaScript('document.cookie === "retired=page" && localStorage.retired === "page"')
    checks.siblingPermission = await approved(d.shell, next.tabId)
    await d.shell.executeJavaScript('new Promise((resolve, reject) => { const image = new Image(); image.onload = () => resolve(true); image.onerror = () => reject(Error("Image blocked")); image.src = ' + JSON.stringify(url + '/image') + ' })')
    await closeAndClear(d)
    const e = await open()
    checks.networkRetired = hits === 1 && e.ui !== d.ui
    await closeAndClear(e, { fail: true })
    const f = await open()
    checks.failureRetired = e.ui !== f.ui && f.ui !== d.ui
    await invoke(f.shell, 'browser.permissions')
    await closeAndClear(f)
    const g = await open()
    checks.settingsRetired = g.ui !== f.ui && g.ui !== e.ui && g.ui !== d.ui
    checks.protocolReleased = [d, e, f].every(({ ui }) => !ui.protocol.isProtocolHandled('openarc')) &&
      [b, c, g].every(({ ui }) => ui.protocol.isProtocolHandled('openarc'))
    await close(g)
    await close(c)
    await close(b)
    checks.noExtraPartitions = created.size === controls.size + 1 && created.has(original.partition) && !controls.has(original.partition)
    checks.regularSurvives = !root.isDestroyed() && !(await root.session.cookies.get({ url, name: 'retired' })).length
    return { checks, failed: Object.keys(checks).filter(k => !checks[k]), partitions: { total: created.size, controls: controls.size } }
  } finally {
    app.off('session-created', remember)
    server.close()
  }
}
