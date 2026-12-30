// Requires bg-instance.mjs and an empty profile. Never hand a native DownloadItem to the app.
module.exports = async (req, dir) => {
  const { app, BaseWindow, webContents } = req('electron')
  const { EventEmitter } = req('node:events')
  const fs = req('node:fs')
  const path = req('node:path')
  if (app.isPackaged || !globalThis.__prompts || !process.env.OA_TEST_WINDOW || !['user-data-dir', 'oa-isolated-test', 'use-mock-keychain'].every(k => app.commandLine.hasSwitch(k))) throw Error('Use a patched disposable profile')
  const shell = webContents.getAllWebContents().find(w => w.getURL().includes('view=shell'))
  const invoke = (host, ...args) => host.executeJavaScript('window.openarc.invoke(...' + JSON.stringify(args) + ')')
  const state = (host = shell) => invoke(host, 'state.get')
  const initial = await state()
  if (initial.profiles.length !== 1 || Object.keys(initial.tabs).length || initial.downloads.length) throw Error('Requires a fresh profile')
  const wait = ms => new Promise(resolve => setTimeout(resolve, ms))
  const until = async (test, label, diagnostic) => {
    for (let i = 0; i < 180; i++) {
      const result = await test()
      if (result) return result
      await wait(50)
    }
    throw Error('Timed out waiting for ' + label + (diagnostic ? ' ' + JSON.stringify(diagnostic()) : ''))
  }
  const checks = {}
  const requests = []
  const downloads = []
  const listeners = new Map()
  let pdf
  let partial
  const server = req('node:http').createServer((request, response) => {
    const url = request.url
    requests.push([url, request.method])
    if (url === '/page' || url === '/private') {
      return response.writeHead(200, { 'Content-Type': 'text/html' }).end('<!doctype html><title>PDF fixture</title><h1>PDF fixture</h1><a target="_blank" href="/child.pdf">Open</a><form action="/post" method="POST"></form>')
    }
    if (url === '/redirect') return response.writeHead(302, { Location: '/renamed.pdf' }).end()
    if (!pdf || url === '/favicon.ico') return response.writeHead(404).end()
    const headers = { 'Content-Type': 'application/pdf', 'Cache-Control': 'no-store', 'Content-Length': pdf.length }
    if (url === '/attachment') headers['Content-Disposition'] = 'attachment; filename="chosen name.pdf"'
    if (url === '/inline') headers['Content-Disposition'] = 'inline; filename="inline name.pdf"'
    if (url === '/renamed.pdf') headers['Content-Disposition'] = "inline; filename*=UTF-8''r%C3%A9sum%C3%A9.pdf"
    if (url === '/partial.pdf') {
      partial = response
      response.writeHead(200, headers).write(pdf.subarray(0, -32))
      return
    }
    response.writeHead(200, headers).end(pdf)
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const base = 'http://127.0.0.1:' + server.address().port
  const prefsUrl = 'openarc://browser-settings/privacy/content/pdfDocuments'
  const intercept = session => {
    if (listeners.has(session)) return
    const hooks = session.rawListeners('will-download')
    listeners.set(session, hooks)
    session.removeAllListeners('will-download')
    session.on('will-download', (event, item, source) => {
      event.preventDefault()
      const record = { path: item.getURL().slice(base.length), name: item.getFilename(), source, chain: item.getURLChain() }
      downloads.push(record)
      // Exercise OpenArc's download routing for empty tab cases with a synthetic cancellation.
      if (!['/child.pdf', '/background.pdf', '/pinned.pdf', '/race.pdf'].includes(record.path)) return
      try {
        const fake = new EventEmitter()
        for (const key of ['getURL', 'getURLChain', 'getFilename', 'getMimeType', 'getTotalBytes', 'getInitiatorOrigin', 'getStartTime']) {
          const value = item[key]()
          fake[key] = () => value
        }
        let destination = ''
        Object.assign(fake, {
          isPaused: () => false, canResume: () => false, getState: () => 'cancelled', getReceivedBytes: () => 0,
          getSavePath: () => destination, setSavePath: name => { destination = name }, setSaveDialogOptions: () => {}
        })
        for (const fn of hooks) fn.call(session, { preventDefault: () => { record.blocked = true } }, fake, source)
        record.cancel = () => fake.emit('done', {}, 'cancelled')
        if (record.path === '/background.pdf') fake.emit('updated', {}, 'progressing')
        if (record.path !== '/race.pdf') record.cancel()
      } catch (error) {
        record.error = error
      }
    })
  }
  const restore = session => {
    session.removeAllListeners('will-download')
    for (const fn of listeners.get(session)) session.on('will-download', fn)
    listeners.delete(session)
  }
  const open = async (url, host = shell) => {
    const id = await invoke(host, 'tab.new', { url })
    const expected = url === 'chrome://settings/content/pdfDocuments' ? prefsUrl : url
    const wc = await until(async () => {
      const page = webContents.fromId((await state(host)).tabs[id]?.webContentsId ?? -1)
      return page && page.getURL() === expected && !page.isLoading() && page
    }, expected)
    wc.setBackgroundThrottling(false)
    intercept(wc.session)
    return { id, wc }
  }
  const receive = async (suffix, navigate) => {
    const count = downloads.length
    await navigate()
    const record = await until(() => downloads.slice(count).find(d => d.path === suffix), suffix)
    if (record.error) throw record.error
    if (record.blocked) throw Error('Unexpectedly blocked ' + suffix)
    return record
  }
  const download = (wc, suffix) => wc.loadURL(base + suffix).catch(error => {
    // Chromium signals ERR_FAILED or ERR_ABORTED when a navigation becomes a download.
    if (error.code !== 'ERR_ABORTED' && error.code !== 'ERR_FAILED') throw error
  })
  const viewer = wc => until(() => wc.mainFrame.framesInSubtree.find(f => f.url === 'chrome-extension://mhjfbmdgcfjbbpaeojofohoefgiehjai/index.html'), 'PDF viewer frame')
  const rendered = async wc => {
    const frame = await viewer(wc)
    await until(() => frame.executeJavaScript('document.querySelector("pdf-viewer")?.shadowRoot?.querySelector("viewer-toolbar")?.shadowRoot?.querySelector("#progress")?.value === 100'), 'PDF render')
  }
  const radios = 'document.querySelectorAll("[role=radio]")'
  const selected = (wc, index) => wc.executeJavaScript(radios + '.length === 2 && !' + radios + '[0].disabled && ' + radios + '[' + index + '].getAttribute("aria-checked")==="true"')
  const click = (wc, index) => wc.executeJavaScript(radios + '[' + index + '].click()')
  const privateShell = async () => {
    const before = new Set(webContents.getAllWebContents())
    await invoke(shell, 'command.run', { id: 'window.incognito' })
    const host = await until(() => webContents.getAllWebContents().find(w => !before.has(w) && w.getURL().includes('view=shell') && !w.isLoading()), 'Incognito window')
    await until(() => host.executeJavaScript('!!window.openarc && !!document.body.innerText'), 'private shell')
    return host
  }
  const saved = () => {
    const file = path.join(app.getPath('userData'), 'state.json')
    return fs.existsSync(file) && JSON.parse(fs.readFileSync(file, 'utf8'))
  }
  try {
    const page = await open(base + '/page')
    const { id, wc } = page
    const nav = wc.navigationHistory
    const initialIndex = nav.getActiveIndex()
    const diagnostic = () => ({
      path: wc.getURL().slice(base.length), index: nav.getActiveIndex(), entries: nav.getAllEntries().map(entry => entry.url.slice(base.length)),
      loading: wc.isLoading(), main: wc.isLoadingMainFrame(), pageRequests: requests.filter(([url]) => url === '/page').length
    })
    const back = async label => {
      await until(() => nav.canGoBack() && nav.getActiveIndex() === initialIndex + 1, label + ' history', diagnostic)
      await invoke(shell, 'tab.back', { tabId: id })
      await until(() => wc.getURL() === base + '/page' && !wc.isLoading(), label + ' Back', diagnostic)
      return nav.getActiveIndex() === initialIndex && nav.canGoForward() && await wc.executeJavaScript('document.querySelector("h1")?.textContent === "PDF fixture"')
    }
    pdf = await wc.printToPDF({})
    // Keep the end of a real PDF pending until the single Back action returns to HTML.
    const loading = wc.loadURL(base + '/partial.pdf').catch(error => error)
    await until(() => partial && wc.getURL() === base + '/partial.pdf', 'partial PDF commit', diagnostic)
    checks.partial = !partial.writableEnded && !partial.destroyed
    checks.backWhileLoading = await back('partial PDF')
    if (!partial.destroyed) partial.end(pdf.subarray(-32))
    const interrupted = await loading
    if (interrupted && interrupted.code !== 'ERR_ABORTED') throw interrupted
    await wc.loadURL(base + '/inline')
    await rendered(wc)
    checks.viewer = !downloads.length && await wc.executeJavaScript('navigator.pdfViewerEnabled && document.contentType === "application/pdf"')
    checks.back = await back('rendered PDF')
    await invoke(shell, 'tab.forward', { tabId: id })
    await until(() => wc.getURL() === base + '/inline' && !wc.isLoading(), 'forward to PDF', diagnostic)
    await rendered(wc)
    checks.forward = nav.getActiveIndex() === initialIndex + 1 && nav.canGoBack()
    await wc.loadURL(base + '/page')
    checks.explicitAttachment = (await receive('/attachment', () => download(wc, '/attachment'))).name === 'chosen name.pdf'
    const prefs = (await open('chrome://settings/content/pdfDocuments')).wc
    await until(() => selected(prefs, 1), 'opening PDFs by default')
    checks.defaultViewer = prefs.session === wc.session
    await prefs.executeJavaScript(radios + '[1].dispatchEvent(new KeyboardEvent("keydown",{key:"ArrowUp",bubbles:true}))')
    await until(() => selected(prefs, 0), 'download radio')
    await until(() => saved()?.profiles?.[0].downloadPdfs === true, 'saved profile default')
    checks.persisted = true
    if (dir) fs.writeFileSync(path.join(dir, 'pdf-documents.png'), await require('./capture-view.cjs')(prefs))
    await prefs.executeJavaScript('document.querySelector("button[title=Back]").click()')
    const findButton = label => '[...document.querySelectorAll("button")].find(b => b.innerText.startsWith(' + JSON.stringify(label) + '))'
    await until(() => prefs.executeJavaScript('!!' + findButton('Additional content settings')), 'content settings')
    await prefs.executeJavaScript(findButton('Additional content settings') + '.click()')
    await until(() => prefs.executeJavaScript(findButton('PDF documents') + '?.innerText.includes("Download PDFs")'), 'PDF row')
    await prefs.executeJavaScript(findButton('PDF documents') + '.click()')
    await until(() => selected(prefs, 0), 'PDF row destination')
    checks.contentRow = prefs.getURL() === prefsUrl
    await prefs.loadURL('openarc://browser-settings/privacy?search=pdf')
    await until(() => prefs.executeJavaScript('!!' + findButton('PDF documents') + '?.getClientRects().length'), 'PDF settings search')
    await prefs.executeJavaScript(findButton('PDF documents') + '.click()')
    await until(() => selected(prefs, 0), 'PDF result destination')
    checks.settingsSearch = prefs.getURL() === prefsUrl
    await invoke(shell, 'tab.activate', { tabId: id })
    const previous = wc.navigationHistory.length()
    const inline = await receive('/inline', () => download(wc, '/inline'))
    checks.converted = inline.source === wc && inline.name === 'inline name.pdf'
    const redirected = await receive('/renamed.pdf', () => download(wc, '/redirect'))
    checks.redirect = redirected.name === 'résumé.pdf' && redirected.chain.join() === [base + '/redirect', base + '/renamed.pdf'].join()
    checks.attachmentPreserved = (await receive('/attachment', () => download(wc, '/attachment'))).name === 'chosen name.pdf'
    await receive('/post', () => wc.executeJavaScript('document.forms[0].submit()'))
    checks.postOnce = requests.filter(([url]) => url === '/post').map(([, method]) => method).join() === 'POST'
    await until(() => !wc.isLoading() && wc.getURL() === base + '/page', 'original document retained')
    checks.navigationRetained = wc.navigationHistory.length() === previous && (await state()).tabs[id].url === base + '/page'
    const total = downloads.length
    checks.scriptFetch = await wc.executeJavaScript('fetch("/inline").then(async r => r.headers.get("Content-Disposition").startsWith("inline") && (await r.arrayBuffer()).byteLength === ' + pdf.length + ')')
    await wc.executeJavaScript('void document.body.appendChild(Object.assign(document.createElement("iframe"),{src:"/embedded.pdf"}))')
    checks.embedded = !!await viewer(wc) && downloads.length === total
    await invoke(shell, 'settings.update', { allowPopups: true })
    const child = await receive('/child.pdf', () => wc.executeJavaScript('document.querySelector("a").click()', true))
    await invoke(shell, 'settings.update', { allowPopups: false })
    await until(() => child.source.isDestroyed(), 'download tab removed')
    const returned = await state()
    checks.child = child.source !== wc && returned.tabs[id]?.url === base + '/page' && Object.values(returned.windows)[0].focusedTabId === id
    let backgroundId
    await receive('/background.pdf', async () => { backgroundId = await invoke(shell, 'tab.new', { url: base + '/background.pdf', background: true }) })
    await until(async () => !(await state()).tabs[backgroundId], 'background download removed')
    checks.noReopen = !(await state()).archive.some(a => a.url.startsWith(base))
    const discarded = new Set([base + '/child.pdf', base + '/background.pdf'])
    checks.cleanHistory = !(await invoke(shell, 'history.list', {})).some(visit => discarded.has(visit.url))
    checks.cleanSession = !(await state()).windows[Object.values(returned.windows)[0].id].mru.includes(backgroundId)
    const race = await receive('/race.pdf', () => invoke(shell, 'tab.new', { url: base + '/race.pdf' }))
    await race.source.loadURL(base + '/page')
    race.cancel()
    await wait(120)
    checks.navigationRace = !race.source.isDestroyed() && race.source.getURL() === base + '/page'
    const pinned = await receive('/pinned.pdf', () => invoke(shell, 'tab.new', { url: base + '/pinned.pdf', location: 'pinned' }))
    await wait(120)
    checks.pinned = !pinned.source.isDestroyed() && Object.values((await state()).tabs).some(t => t.savedUrl === base + '/pinned.pdf')
    const privateHost = await privateShell()
    const personal = (await open(base + '/private', privateHost)).wc
    const privatePrefs = (await open(prefsUrl, privateHost)).wc
    await until(() => selected(privatePrefs, 1), 'private default')
    await personal.loadURL(base + '/private.pdf')
    checks.privateViewer = !!await viewer(personal) && personal.session !== wc.session
    await click(privatePrefs, 0)
    await until(() => selected(privatePrefs, 0), 'private downloads enabled')
    const scriptRule = setting => invoke(prefs, 'browser.setPermission', { origin: base, permission: 'javascript', setting })
    await scriptRule('block')
    checks.scriptBlockDownload = (await receive('/restricted.pdf', () => download(wc, '/restricted.pdf'))).source === wc
    await click(prefs, 1)
    await until(() => selected(prefs, 1), 'regular viewer restored')
    await personal.loadURL(base + '/private')
    checks.privateDownload = (await receive('/private-download.pdf', () => download(personal, '/private-download.pdf'))).source === personal
    await wc.loadURL(base + '/regular.pdf')
    const regularViewer = await viewer(wc)
    await until(() => regularViewer.executeJavaScript('!!document.querySelector("pdf-viewer")?.shadowRoot?.querySelector("viewer-toolbar")'), 'viewer with website scripts blocked')
    checks.regularViewer = wc.getURL() === base + '/regular.pdf'
    await scriptRule('ask')
    const win = BaseWindow.getAllWindows().find(w => w.contentView.children.some(c => c.webContents === privateHost))
    restore(personal.session)
    win.close()
    await until(() => privateHost.isDestroyed(), 'private close')
    const reopened = (await open(prefsUrl, await privateShell())).wc
    await until(() => selected(reopened, 1), 'new private viewer default')
    checks.privateReset = true
    await click(prefs, 0)
    await until(() => selected(prefs, 0), 'turn downloads back on')
    const profileId = await invoke(shell, 'profile.new', { name: 'Second' })
    await invoke(shell, 'space.new', { name: 'Second', profileId })
    const second = (await open(base + '/page')).wc
    await second.loadURL(base + '/other-profile.pdf')
    checks.secondProfile = second.session !== wc.session && !!await viewer(second) && await selected(prefs, 0)
    await invoke(prefs, 'browser.resetSettings')
    await until(() => selected(prefs, 1), 'reset settings')
    await until(() => !saved()?.profiles?.[0].downloadPdfs, 'saved reset')
    checks.reset = !saved().profiles.some(p => p.downloadPdfs) && !JSON.stringify(saved()).includes('/private-download.pdf')
    checks.noFiles = !fs.readdirSync(app.getPath('downloads')).length && !globalThis.__prompts.length
    return { checks, failed: Object.keys(checks).filter(k => !checks[k]) }
  } finally {
    for (const session of listeners.keys()) restore(session)
    server.close()
    server.closeAllConnections()
  }
}
