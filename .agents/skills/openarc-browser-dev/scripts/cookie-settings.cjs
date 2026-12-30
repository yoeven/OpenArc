// Default startup. Native blocking after a relaunch is covered by native-cookies.
module.exports = async (req, dir) => {
  const { app, BaseWindow, webContents } = req('electron')
  if (app.isPackaged || !process.env.OA_TEST_WINDOW || !['oa-isolated-test', 'user-data-dir', 'use-mock-keychain'].every(key => app.commandLine.hasSwitch(key))) throw Error('Requires an isolated development instance')
  const until = async (label, read) => {
    for (let i = 0; i < 150; i++) {
      const result = await read()
      if (result) return result
      await new Promise(resolve => setTimeout(resolve, 50))
    }
    throw Error('Timed out waiting for ' + label)
  }
  const view = (name, id) => webContents.getAllWebContents().find(wc => {
    const params = URL.parse(wc.getURL())?.searchParams
    return params?.get('view') === name && (!id || params.get('windowId') === String(id))
  })
  const root = view('shell')
  const invoke = (wc, ...args) => wc.executeJavaScript('window.openarc.invoke(...' + JSON.stringify(args) + ')')
  const initial = await invoke(root, 'state.get')
  if (Object.keys(initial.tabs).length || initial.profiles.length !== 1 || Object.keys(initial.windows).length !== 1 || initial.settings.thirdPartyCookies === 'block') throw Error('Requires a clean default profile')
  const open = async (shell, url) => {
    const id = await invoke(shell, 'tab.new', { url })
    return require('./wait-for-startup.cjs')(url, async () => {
      const wc = webContents.fromId((await invoke(shell, 'state.get')).tabs[id]?.webContentsId ?? -1)
      return wc && wc.getURL() === url && !wc.isLoading() && wc
    })
  }
  const windows = new Set()
  const servers = []
  const checks = {}
  const hits = new Map()
  const serve = async host => {
    const server = req('node:http').createServer((request, response) => {
      const [, action, name] = request.url.split('/')
      hits.set(request.url, { cookies: (request.headers.cookie ?? '').split(/;\s*/).filter(Boolean), dnt: request.headers.dnt })
      response.setHeader('Content-Type', 'text/html')
      response.setHeader('Cache-Control', 'no-store')
      const attrs = '; SameSite=None; Secure; Path=/'
      if (action === 'seed') response.setHeader('Set-Cookie', 'oa_seed=' + name + attrs)
      if (action === 'embed') response.setHeader('Set-Cookie', 'oa_' + name + '=yes' + attrs)
      const frame = action === 'parent' ? '<iframe src="' + child + '/embed/' + name + '"></iframe>' : '<script>window.early = [document.cookie.includes("oa_seed="), cookieStore.get("oa_seed").then(Boolean)]</script>'
      response.end('<!doctype html><title>Cookie fixture</title><link rel="icon" href="data:,">' + frame)
    })
    servers.push(server)
    await new Promise((resolve, reject) => server.once('error', reject).listen(0, host, resolve))
    return server.address().port
  }
  let child
  try {
    const port = await serve('127.0.0.1')
    child = 'http://localhost:' + port
    const parent = 'http://127.0.0.1:' + port
    const other = 'http://[::1]:' + await serve('::1')
    const probe = async (page, owner, phase, allowed, top = parent) => {
      const seed = 'oa_seed=' + owner
      const written = 'oa_' + phase
      await page.loadURL(top + '/parent/' + phase)
      const frame = page.mainFrame.frames.find(f => f.url === child + '/embed/' + phase)
      const request = hits.get('/embed/' + phase)
      const access = await frame.executeJavaScript(`(async () => ({
        script: document.cookie.includes('oa_seed='),
        store: !!await cookieStore.get('oa_seed'),
        has: await document.hasStorageAccess(),
        query: (await navigator.permissions.query({ name: 'storage-access' })).state,
        verdict: await document.requestStorageAccess().then(() => 'ok', error => error.name)
      }))()`)
      if (!page.session.isPersistent()) checks[phase + 'ScriptAccess'] = access.script === allowed && access.store === allowed
      checks[phase + 'Access'] = access.has === allowed && access.query === 'prompt' && access.verdict === (allowed ? 'ok' : 'NotAllowedError')
      checks[phase + 'Request'] = page.mainFrame.origin === top && frame?.origin === child && !!request && (allowed ? request.cookies.includes(seed) : !request.cookies.length)
      // The next first-party request reveals a leaked response write even if the outgoing Cookie header was stripped.
      await page.loadURL(child + '/echo/' + phase)
      const echo = hits.get('/echo/' + phase)
      const stored = await page.session.cookies.get({ name: written })
      checks[phase + 'FirstParty'] = echo?.cookies.includes(seed) === true
      checks[phase + 'Response'] = echo?.cookies.includes(written + '=yes') === allowed && (allowed ? stored.length === 1 && stored[0].value === 'yes' : !stored.length)
    }
    const regular = await open(root, child + '/seed/regular')
    await probe(regular, 'regular', 'initial', true)
    const settings = await open(root, 'openarc://browser-settings/privacy/cookies')
    const read = js => settings.executeJavaScript(js)
    const list = () => invoke(settings, 'browser.cookieSettings', { action: 'list' })
    const shot = async name => {
      if (dir) req('node:fs').writeFileSync(dir + '/' + name + '.png', await require('./capture-view.cjs')(settings))
    }
    const find = (selector, label) => `[...document.querySelectorAll(${JSON.stringify(selector)})].find(el => (el.getAttribute('aria-label') || el.textContent.trim()).startsWith(${JSON.stringify(label)}))`
    const click = target => until(target, () => read(`(el => {
      if (!el || el.disabled || el.getAttribute('aria-disabled') === 'true') return false
      el.click()
      return true
    })(${target})`))
    const checked = (target, value) => target + '?.getAttribute("aria-checked") === "' + value + '"'
    const allow = find('main [role=radio]', 'Allow third-party cookies')
    const block = find('main [role=radio]', 'Block third-party cookies')
    const relaunch = find('main button', 'Relaunch')
    const dnt = find('main [role=switch]', 'Send a "Do Not Track" request with your browsing traffic')
    const dialog = 'document.querySelector("[role=dialog]")'
    const mode = blocked => until(blocked ? 'Block with Relaunch' : 'Allow without Relaunch', () => read(`${checked(allow, !blocked)} && ${checked(block, blocked)} && !!${relaunch} === ${blocked}`))
    await mode(false)
    checks.controls = await read('document.querySelectorAll("main [role=radio]").length === 2')
    checks.privateDefault = await read('document.querySelector("main").innerText.includes("Third-party cookies are blocked in Incognito by default.")')
    checks.modifiedArrow = await read(`${allow}.dispatchEvent(new KeyboardEvent('keydown', { key:'ArrowRight', metaKey:true, bubbles:true, cancelable:true }))`)
    await shot('cookie-settings')
    await click(block)
    await mode(true)
    checks.pendingBlock = (await invoke(settings, 'browser.info')).nativeCookieBlocking === false && (await invoke(root, 'state.get')).settings.thirdPartyCookies === 'block'
    await probe(regular, 'regular', 'pending', false)
    await click(allow)
    await mode(false)
    await probe(regular, 'regular', 'restored', true)
    checks.dntInitiallyOff = await read(checked(dnt, false)) && hits.get('/echo/restored')?.dnt === undefined
    await click(dnt)
    await click(find('[role=dialog] button', 'Confirm'))
    await until('Do Not Track enabled', () => read('!' + dialog + ' && ' + checked(dnt, true)))
    await regular.loadURL(child + '/dnt/on')
    checks.dntEnabled = hits.get('/dnt/on')?.dnt === '1'
    await click(dnt)
    await until('Do Not Track disabled', () => read(checked(dnt, false)))
    await regular.loadURL(child + '/dnt/off')
    checks.dntDisabled = hits.has('/dnt/off') && hits.get('/dnt/off').dnt === undefined

    const incognito = async name => {
      const previous = new Set(BaseWindow.getAllWindows())
      await invoke(root, 'app.newWindow', { incognito: true })
      const win = await until('private window', () => BaseWindow.getAllWindows().find(w => !previous.has(w) && w.isVisible() && view('shell', w.id)))
      windows.add(win)
      const shell = view('shell', win.id)
      await until('private overlay', () => {
        const overlay = view('overlay', win.id)
        return overlay && !overlay.isLoadingMainFrame() && overlay.executeJavaScript('document.activeElement?.tagName === "INPUT"')
      })
      await invoke(shell, 'overlay.close')
      const page = await open(shell, child + '/seed/' + name)
      checks[name + 'Clean'] = !page.session.isPersistent() && hits.get('/seed/' + name)?.cookies.length === 0
      await until('Incognito recognized', async () => (await list()).incognitoOpen)
      return { win, page, session: page.session }
    }
    const close = async ({ win, page }) => {
      win.close()
      await until('last private window closed', async () => win.isDestroyed() && page.isDestroyed() && !(await list()).incognitoOpen)
      windows.delete(win)
    }
    const first = await incognito('private')
    await probe(first.page, 'private', 'filtered', false)
    await click(`document.querySelector('button[aria-label="Add site to allowed list"]')`)
    const field = 'document.querySelector("[role=dialog] input")'
    await until('site input', () => read('!!' + field))
    await read(`(el => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(el, '127.0.0.1')
      el.dispatchEvent(new Event('input', { bubbles: true }))
    })(${field})`)
    const privateOnly = find('[role=dialog] [role=checkbox]', 'Current Incognito session only')
    await click(privateOnly)
    await until('private exception selected', () => read(checked(privateOnly, true)))
    await shot('private-exception')
    await click(find('[role=dialog] button', 'Add'))
    await until('exception saved', () => read('!' + dialog))
    const { exceptions } = await list()
    checks.privateException = exceptions.length === 1 && exceptions[0].pattern === '127.0.0.1' && exceptions[0].privateOnly === true
    await probe(first.page, 'private', 'excepted', true)
    await first.page.loadURL(parent + '/parent/live')
    const live = first.page.mainFrame.frames.find(f => f.url === child + '/embed/live')
    const access = () => live.executeJavaScript(`Promise.all([document.cookie.includes('oa_seed='), cookieStore.get('oa_seed').then(Boolean), document.hasStorageAccess()])`)
    checks.allowedLive = (await access()).every(Boolean)
    checks.allowedFirstScript = await live.executeJavaScript('Promise.all(window.early).then(values => values.every(Boolean))')
    const exception = { pattern: '127.0.0.1', privateOnly: true, sessionId: (await list()).sessionId }
    const change = action => invoke(settings, 'browser.cookieSettings', { action, ...exception })
    await change('remove')
    const removed = await access()
    checks.removedLive = !removed.some(Boolean)
    await live.executeJavaScript("fetch('/echo/removed', { credentials: 'include' })")
    checks.removedRequest = hits.get('/echo/removed')?.cookies.length === 0
    checks.stillRemoved = !(await access()).some(Boolean)
    await change('add')
    checks.readdedLive = (await access()).every(Boolean)
    await live.executeJavaScript("fetch('/echo/readded', { credentials: 'include' })")
    checks.readdedRequest = hits.get('/echo/readded')?.cookies.includes('oa_seed=private') === true
    await probe(first.page, 'private', 'unrelated', false, other)
    const dataPage = await open(view('shell', first.win.id), 'openarc://browser-settings/privacy/content/siteData')
    await until('Incognito retention explanation', () => dataPage.executeJavaScript('document.body.innerText.includes("last Incognito window")'))
    checks.noPrivatePlaceholder = await dataPage.executeJavaScript('!document.querySelector(\'main [role="radio"], [aria-label="Filter sites on page"]\') && !document.body.innerText.includes("No sites added")')
    await close(first)
    const fresh = await incognito('fresh')
    checks.exceptionExpired = !(await list()).exceptions.length
    checks.sessionReplaced = first.session !== fresh.session && !(await fresh.session.cookies.get({ name: 'oa_excepted' })).length
    await probe(fresh.page, 'fresh', 'expired', false)
    await close(fresh)
    await probe(regular, 'regular', 'regularAgain', true)
    return { checks, failed: Object.keys(checks).filter(key => !checks[key]) }
  } finally {
    for (const win of windows) if (!win.isDestroyed()) win.destroy()
    for (const server of servers) {
      server.close()
      server.closeAllConnections()
    }
  }
}
