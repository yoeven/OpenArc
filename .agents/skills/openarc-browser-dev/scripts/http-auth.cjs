// Compile prompt-test.m in this fixture's private directory first (testing.md).
// Only generated test credentials and loopback origins. Never log either credential.
module.exports = async (req, dir) => {
  const { app, BaseWindow, BrowserWindow, webContents } = req('electron')
  if (app.isPackaged || !app.commandLine.hasSwitch('user-data-dir') || !process.env.OA_TEST_WINDOW || !globalThis.__prompts) throw Error('Requires the patched isolated runner')
  const respond = req(dir + '/prompt-test.node')
  const sheet = () => JSON.parse(respond())
  const shell = webContents.getAllWebContents().find(w => w.getURL().includes('view=shell'))
  const invoke = (wc, ...args) => wc.executeJavaScript('window.openarc.invoke(...' + JSON.stringify(args) + ')')
  const act = (...args) => invoke(shell, ...args)
  const state = await act('state.get')
  if (state.profiles.length !== 1 || Object.keys(state.tabs).length) throw Error('Requires a blank profile')
  const wait = ms => new Promise(resolve => setTimeout(resolve, ms))
  const until = async (test, label) => {
    for (let i = 0; i < 120; i++) {
      const result = await test()
      if (result) return result
      await wait(50)
    }
    throw Error('Timed out waiting for ' + label)
  }
  const bounded = (promise, label) => Promise.race([promise, wait(6000).then(() => { throw Error('Timed out waiting for ' + label) })])
  const checks = {}
  const username = 'fixture-' + req('node:crypto').randomUUID()
  const password = req('node:crypto').randomUUID()
  const expected = 'Basic ' + Buffer.from(username + ':' + password).toString('base64')
  const servers = []
  let repeatedChallenges = 0
  const serve = async (proxy = false) => {
    const server = req('node:http').createServer((request, response) => {
      const headers = { 'Content-Type': 'text/html', 'Cache-Control': 'no-store' }
      if (request.url === '/plain') return response.writeHead(200, headers).end('<!doctype html><body style="height:4000px">Tall page</body>')
      if (!request.url.includes('/locked/')) return response.writeHead(404).end()
      const challengeProxy = proxy && !request.url.startsWith('http://insecure.test/')
      const accepted = request.headers[challengeProxy ? 'proxy-authorization' : 'authorization'] === expected
      if (accepted) return response.writeHead(200, headers).end('<title>Accepted</title>')
      if (request.url === '/locked/repeated') repeatedChallenges++
      if (request.url === '/locked/empty') return response.writeHead(401, { ...headers, 'WWW-Authenticate': 'Basic realm="Untrusted site text"' }).end()
      headers[challengeProxy ? 'Proxy-Authenticate' : 'WWW-Authenticate'] = 'Basic realm="Untrusted site text"'
      response.writeHead(challengeProxy ? 407 : 401, headers).end('<title>Cancelled</title>')
    })
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
    servers.push(server)
    return 'http://127.0.0.1:' + server.address().port
  }
  const open = async (url, owner = shell) => {
    const id = await invoke(owner, 'tab.new', { url })
    const wc = await until(async () => webContents.fromId((await invoke(owner, 'state.get')).tabs[id]?.webContentsId ?? -1), 'tab')
    await until(() => !wc.isLoadingMainFrame() && wc.getURL() === url, 'initial page')
    await wait(180)
    return { id, wc }
  }
  const prompt = async (name, previous) => {
    await until(() => sheet()?.showing && sheet().id !== previous, name)
    await wait(300)
    return sheet()
  }
  const closed = async () => {
    await until(() => !sheet(), 'sign in dismissal')
    await wait(120)
  }
  const submit = async (button, valid = true) => {
    respond('Tab', username)
    await until(() => sheet()?.passwordFocused, 'focus on the secure password field')
    respond(button, valid ? password : 'rejected')
  }
  const finished = async (wc, title) => {
    await until(() => !wc.isLoadingMainFrame() && wc.getTitle() === title, title)
    await closed()
    return true
  }
  const navigate = (wc, url) => wc.loadURL(url).catch(() => undefined)
  const base = await serve()
  const other = await serve()
  const proxy = await serve(true)
  const target = base + '/locked/page'
  const ask = async (wc, label) => {
    navigate(wc, target)
    return prompt(label)
  }
  const cancel = async (wc, label) => {
    await ask(wc, label)
    respond('Escape')
    return finished(wc, 'Cancelled')
  }
  try {
    const settings = await open('openarc://browser-settings/privacy')
    const { id, wc } = await open(base + '/plain')
    const run = js => wc.executeJavaScript(js)
    const clear = (cookies = true) => invoke(settings.wc, 'browser.clearData', { range: 'all', cookies, history: false, cache: !cookies })
    const watched = ['destroyed', 'render-process-gone', 'did-start-navigation', 'did-stop-loading']
    const counts = () => watched.map(e => wc.listenerCount(e))
    const initial = counts()
    const fetch = run('fetch("/locked/data").then(r => r.status)')
    const info = await prompt('same-origin resource')
    checks.appearance = info.width === 413 && info.height === 257 && Math.abs(info.centerY) <= 1 && !!info.focused && !!info.secure
    checks.labels = info.labels.join('|') === 'Sign in to ' + new URL(base).host + '|Your connection to this site is private.|Username|Password' && info.buttons.join('|') === 'Cancel|Sign in'
    const image = respond('SheetImage', new URL(base).host)
    if (image) req('node:fs').writeFileSync(dir + '/auth.png', image)
    const scroll = async () => {
      respond('Wheel', String(info.parent))
      await wait(300)
      return run('scrollY')
    }
    checks.blocksScroll = await scroll() === 0
    respond('Escape')
    checks.escape = await bounded(fetch, 'canceled fetch') === 401
    await closed()
    checks.restoresScroll = await scroll() > 0
    if (!['oa-isolated-test', 'use-mock-keychain'].every(flag => app.commandLine.hasSwitch(flag))) throw Error('Requires mock Keychain')
    const native = req(req('node:path').resolve(__dirname, '../../../../resources/native/openarc-windows.node'))
    const host = new URL(base).host
    for (const edit of [false, true]) {
      const reply = new Promise((resolve, reject) => {
        if (!native.showPasswordEditor(info.parent, (edit ? 'Edit' : 'Save') + ' password for ' + host,
          'OpenArc · Default · Encrypted on this Mac', edit ? username : '', edit ? password : '', edit ? 'Update' : 'Save',
          (user, word) => resolve(user === username && word === password))) reject(Error('Editor unavailable'))
      })
      const editor = await prompt('native password manager')
      const correct = editor.secure && editor.parent === info.parent && editor.buttons.includes(edit ? 'Update' : 'Save')
      if (req('node:fs').existsSync('/System/Applications/Passwords.app')) {
        checks[edit ? 'isolatedEditLookup' : 'isolatedSaveLookup'] = editor.applePasswordsDisabled && editor.buttons.includes('Open Apple Passwords')
      }
      if (edit) respond('Enter')
      else {
        const empty = respond('SheetImage', host)
        if (empty) req('node:fs').writeFileSync(dir + '/passwordEditor.png', empty)
        await submit('Enter')
      }
      const accepted = await bounded(reply, 'editor response')
      checks[edit ? 'passwordEdit' : 'passwordSave'] = correct && accepted
      await closed()
    }
    const stalled = run('fetch("/locked/stalled").then(r => r.status)')
    await prompt('challenge before a simulated page stall')
    wc.emit('unresponsive')
    await until(() => !sheet(), 'stalled page to release its sign-in sheet')
    const recovery = () => shell.executeJavaScript('!!document.querySelector(\'[data-page-failure="unresponsive"] [data-recovery-action="wait"]\')')
    await until(recovery, 'uncovered recovery controls')
    checks.stallCancelsSignIn = await bounded(stalled, 'cancelled challenge') === 401 && !sheet()
    checks.noSignInOverRecovery = await bounded(run('fetch("/locked/late").then(r => r.status)'), 'late challenge') === 401 && !sheet() && await recovery()
    wc.emit('responsive')
    await until(async () => !await recovery(), 'sign-in page recovery')
    const frame = run('new Promise(resolve => {const f = document.createElement("iframe"); f.onload = () => resolve(true); f.src = "' + other + '/locked/frame"; document.body.append(f)})')
    await wait(600)
    checks.crossOriginFrame = !sheet()
    if (sheet()) respond('Escape')
    await bounded(frame, 'cross-origin frame')
    await run('window.child = document.createElement("iframe"); document.body.append(child); child.src = "/locked/child"; true')
    await prompt('same-origin child')
    await run('child.src = "/plain"; true')
    await closed()
    checks.replacedFrame = !sheet()
    await run('window.abort = new AbortController(); fetch("/locked/stop", { signal: abort.signal }).catch(() => {}); true')
    await prompt('abortable fetch')
    await run('abort.abort()')
    await closed()
    checks.aborted = !sheet()
    await run(`
      document.body.textContent = ''
      document.body.onclick = () => { window.dialogChild = open('/locked/popup', 'login', 'popup,width=500,height=430') }
      true
    `)
    await wait(200)
    for (const type of ['mouseDown', 'mouseUp']) wc.sendInputEvent({ type, x: 80, y: 60, button: 'left', clickCount: 1 })
    const popup = await prompt('popup challenge')
    const child = BrowserWindow.getAllWindows().find(w => Number(w.getMediaSourceId().split(':')[1]) === popup.parent)
    respond('Cancel')
    checks.popupOwner = popup.parent !== info.parent && !!child && await finished(child.webContents, 'Cancelled')
    await run('dialogChild.close()')
    await wait(200)
    const first = await ask(wc, 'normal navigation')
    await submit('Enter', false)
    const retry = await prompt('retry', first.id)
    checks.retry = !!retry.focused && !!retry.secure
    await submit('Enter')
    checks.accepted = await finished(wc, 'Accepted')
    await clear()
    navigate(wc, base + '/locked/empty')
    await prompt('challenge without a body')
    const heldBySheet = wc.mainFrame.url === target
    respond('Escape')
    await closed()
    checks.emptyChallenge = heldBySheet && await until(async () => (await run('document.body.innerText').catch(() => ''))?.includes('HTTP ERROR 401'), 'page for a cancelled empty challenge').catch(() => false)
    await ask(wc, 'sign in after an empty answer')
    await submit('Enter')
    await finished(wc, 'Accepted')
    const snapshot = JSON.stringify(await act('state.get'))
    checks.privateFields = !snapshot.includes(username) && !snapshot.includes(password)
    const remembered = async () => {
      await bounded(navigate(wc, base + '/locked/reuse'), 'reusing credentials')
      return finished(wc, 'Accepted')
    }
    await clear(false)
    checks.cacheOnly = await remembered()
    await invoke(settings.wc, 'browser.deleteSite', { domain: 'unrelated.test' })
    checks.unrelatedSite = await remembered()
    const otherProfile = await act('profile.new', { name: 'Other' })
    await act('space.new', { name: 'Other', profileId: otherProfile })
    const peer = await open(base + '/plain')
    checks.profile = peer.wc.session !== wc.session && await cancel(peer.wc, 'different profile')
    await act('tab.activate', { tabId: id })
    await act('app.newWindow', { incognito: true })
    const inc = await until(() => webContents.getAllWebContents().find(w => w !== shell && w.getURL().includes('view=shell') && !w.isLoadingMainFrame()), 'Incognito')
    await wait(450)
    await invoke(inc, 'overlay.close')
    const privateTab = await open(base + '/plain', inc)
    checks.incognito = !privateTab.wc.session.isPersistent() && await cancel(privateTab.wc, 'Incognito')
    BaseWindow.getAllWindows().find(w => w.contentView.children.some(v => v.webContents === inc)).close()
    await until(() => inc.isDestroyed(), 'closing Incognito')
    checks.normalUnaffected = await remembered()
    await clear()
    checks.clearCookies = await cancel(wc, 'clear cookies')
    await ask(wc, 'stale tab')
    await act('tab.activate', { tabId: settings.id })
    await closed()
    checks.hidden = !sheet()
    await act('tab.activate', { tabId: id })
    await ask(wc, 'stale navigation')
    await navigate(wc, base + '/plain')
    await closed()
    checks.replaced = !sheet() && wc.getURL() === base + '/plain'
    const fresh = await act('tab.new', { url: target })
    checks.freshTab = !!(await prompt('fresh tab')).secure
    respond('Cancel')
    await closed()
    await act('tab.close', { tabId: fresh })
    await act('tab.activate', { tabId: id })
    await act('peek.open', { url: base + '/plain' })
    const prior = await act('state.get')
    const owner = Object.values(prior.windows).find(w => w.peekTabId)
    const previewId = owner.peekTabId
    const preview = await until(async () => {
      const s = await act('state.get')
      const page = webContents.fromId(s.tabs[previewId]?.webContentsId ?? -1)
      const exposed = BaseWindow.getAllWindows().some(w => w.contentView.children.some(v => v.webContents === page && v.getVisible() && v.getBounds().x >= 0))
      return exposed && page && page.getURL() === base + '/plain' && !page.isLoadingMainFrame() && page
    }, 'loaded Peek')
    await preview.executeJavaScript(`document.body.innerHTML = '<a style="display:block;padding:90px" target="_blank" href="/locked/peek">Open</a>'`)
    for (const type of ['mouseDown', 'mouseUp']) preview.sendInputEvent({ type, x: 75, y: 65, button: 'left', clickCount: 1 })
    const challenge = await prompt('foreground child from Peek')
    const selected = await act('state.get')
    const opened = Object.keys(selected.tabs).find(tab => !prior.tabs[tab])
    checks.peekChallenge = !!opened && !selected.tabs[previewId] && selected.windows[owner.id].focusedTabId === opened && challenge.parent === info.parent
    respond('Cancel')
    await closed()
    await act('tab.close', { tabId: opened })
    await act('tab.activate', { tabId: id })
    const background = await act('tab.new', { url: target, background: true })
    const backgroundPage = await until(async () => webContents.fromId((await act('state.get')).tabs[background]?.webContentsId ?? -1), 'background tab')
    checks.background = await finished(backgroundPage, 'Cancelled') && !sheet()
    await act('tab.close', { tabId: background })
    await wc.session.setProxy({ mode: 'fixed_servers', proxyRules: proxy, proxyBypassRules: '<-loopback>' })
    await wc.session.closeAllConnections()
    // The local server simulates a remote site without forwarding or resolving its name.
    navigate(wc, 'http://insecure.test/locked/page')
    const insecure = await prompt('insecure site')
    checks.insecure = insecure.labels[0] === 'Sign in to insecure.test' && insecure.labels[1] === 'Your connection to this site is not private.'
    respond('Escape')
    await finished(wc, 'Cancelled')
    const proxyInfo = await ask(wc, 'proxy challenge')
    checks.proxyHost = proxyInfo.labels[0] === 'Sign in to proxy ' + new URL(proxy).host
    respond('Cancel')
    checks.proxyCancel = await finished(wc, 'Cancelled')
    await ask(wc, 'proxy sign in')
    await submit('Sign in')
    checks.proxyAccepted = await finished(wc, 'Accepted')
    checks.proxyReuse = await remembered()
    await act('profile.clearData', { profileId: state.profiles[0].id, what: ['cookies'] })
    checks.proxyCleared = await cancel(wc, 'cleared proxy')
    checks.listeners = counts().every((count, i) => count <= initial[i])
    await wc.session.setProxy({ mode: 'direct' })
    await wc.session.closeAllConnections()
    const concurrent = async () => {
      await navigate(wc, base + '/plain')
      const both = run('Promise.all(["a", "b"].map(k => fetch("/locked/" + k).then(r => r.status)))')
      await prompt('concurrent requests')
      await submit('Enter')
      const results = await bounded(both, 'concurrent fetches')
      await closed()
      await clear()
      return results.every(status => status === 200)
    }
    const fs = req('node:fs')
    const folder = dir + '/auth-extension'
    fs.mkdirSync(folder)
    fs.writeFileSync(folder + '/manifest.json', JSON.stringify({
      name: 'HTTP auth fixture', version: '1', manifest_version: 3,
      permissions: ['webRequest', 'webRequestAuthProvider'], host_permissions: ['http://127.0.0.1/*']
    }))
    fs.writeFileSync(folder + '/test.html', '<title>Fixture</title>')
    const extension = await wc.session.extensions.loadExtension(folder)
    const control = await open('chrome-extension://' + extension.id + '/test.html')
    const extensionRun = js => control.wc.executeJavaScript(js)
    await extensionRun(`
      window.mode = 'cancel'
      window.answers = 0
      chrome.webRequest.onAuthRequired.addListener((details, respond) => {
        window.answers++
        const provide = () => respond({ authCredentials: ${JSON.stringify({ username, password })} })
        if (window.mode === 'cancel') respond({ cancel: true })
        else if (window.mode === 'provide') provide()
        else if (window.mode === 'hold') window.release = provide
        else respond({})
      }, { urls: ['http://127.0.0.1/*'] }, ['asyncBlocking'])
    `)
    await act('tab.activate', { tabId: id })
    await wait(250)
    await bounded(navigate(wc, target), 'extension answer')
    checks.extensionCancel = await finished(wc, 'Cancelled') && await extensionRun('answers === 1')
    await extensionRun('mode = "hold"')
    navigate(wc, target)
    await until(() => extensionRun('typeof release === "function"'), 'held extension response')
    await navigate(wc, base + '/plain')
    await extensionRun('release()')
    await wait(250)
    checks.extensionStale = !sheet() && wc.getURL() === base + '/plain'
    await extensionRun('mode = "skip"')
    checks.extensionDefault = await cancel(wc, 'extension defer')
    checks.extensionConcurrent = await concurrent()
    await extensionRun('mode = "provide"')
    await bounded(navigate(wc, target), 'extension answer')
    checks.extensionCredentials = await finished(wc, 'Accepted') && await extensionRun('answers === 6')
    wc.session.extensions.removeExtension(extension.id)
    await clear()
    checks.coalesced = await concurrent()
    const partial = run(`
      window.one = new AbortController()
      Promise.all([
        fetch("/locked/one", { signal: one.signal }).then(r => r.status, e => e.name),
        fetch("/locked/two").then(r => r.status)
      ])
    `)
    await prompt('two requests with one aborted')
    await run('one.abort()')
    await wait(200)
    await submit('Enter')
    const results = await bounded(partial, 'remaining request')
    checks.partialAbort = results[0] === 'AbortError' && results[1] === 200
    await closed()
    await invoke(settings.wc, 'browser.deleteSite', {})
    checks.clearAllSites = await cancel(wc, 'all sites cleared')
    await navigate(wc, base + '/plain')
    for (const abort of ['first', 'last', 'both']) {
      repeatedChallenges = 0
      const pending = run(`
        window.pair = [new AbortController(), new AbortController()]
        Promise.all(pair.map(({ signal }) =>
          fetch('/locked/repeated', { signal, cache: 'no-store' }).then(r => r.status, e => e.name)))
      `)
      const shared = await prompt('repeated URL ' + abort)
      await until(() => repeatedChallenges === 2, 'two independent challenges for the same URL')
      const index = abort === 'last' ? 1 : 0
      await run('pair[' + index + '].abort()')
      await wait(250)
      const stayedOpen = sheet()?.id === shared.id
      if (abort === 'both') await run('pair[1].abort()')
      else if (stayedOpen) await submit('Enter')
      else if (sheet()) respond('Escape')
      const reply = await bounded(pending, 'same URL after aborting ' + abort)
      await closed()
      checks['sameUrlAbort_' + abort] = stayedOpen && reply[index] === 'AbortError' && reply[1 - index] === (abort === 'both' ? 'AbortError' : 200)
      await clear()
    }
    const long = new URL(base)
    long.hostname = 'a'.repeat(62) + '.' + 'b'.repeat(50) + '.localhost'
    navigate(wc, long.origin + '/locked/long')
    const large = await prompt('long hostname')
    checks.longHost = large.height > 257 && large.labels[0].endsWith(long.host)
    respond('Escape')
    await finished(wc, 'Cancelled')
    return { checks, failed: Object.keys(checks).filter(k => !checks[k]) }
  } finally {
    if (sheet()) respond('Escape')
    for (const server of servers) server.close()
  }
}
