// Synthetic loopback servers in one disposable instance. Never change system trust or the system proxy.
module.exports = async (req, dir) => {
  const { app, webContents, dialog } = req('electron')
  if (app.isPackaged || !app.commandLine.hasSwitch('user-data-dir') || !process.env.OA_TEST_WINDOW) throw Error('Requires an isolated development instance')
  const fs = req('node:fs')
  const path = req('node:path')
  const shell = webContents.getAllWebContents().find((wc) => wc.getURL().includes('view=shell'))
  const overlay = webContents.getAllWebContents().find((wc) => wc.getURL().includes('view=overlay'))
  const invoke = (...args) => shell.executeJavaScript('window.openarc.invoke(...' + JSON.stringify(args) + ')')
  const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
  const until = async (get) => {
    for (let i = 0; i < 100; i++) {
      const result = await get()
      if (result) return result
      await wait(50)
    }
    return false
  }
  const state = () => invoke('state.get')
  const read = (wc, expr) => wc.mainFrame.executeJavaScript(expr).catch(() => null)
  const text = (wc) => read(wc, 'document.body?.innerText')
  const open = async (url) => {
    const id = await invoke('tab.new', { url })
    const wc = await until(async () => webContents.fromId((await state()).tabs[id]?.webContentsId ?? -1))
    await until(async () => wc.getURL() && !wc.isLoading() && await text(wc))
    return { id, wc }
  }
  const click = async (wc, action) => {
    const box = await read(wc, 'document.querySelector("[data-action=' + action + ']")?.getBoundingClientRect().toJSON()')
    if (!box) return false
    wc.debugger.attach('1.3')
    try {
      for (const type of ['mousePressed', 'mouseReleased']) {
        await wc.debugger.sendCommand('Input.dispatchMouseEvent', { type, x: Math.round(box.x + 10), y: Math.round(box.y + 10), button: 'left', clickCount: 1 })
      }
    } finally {
      if (!wc.isDestroyed()) wc.debugger.detach()
    }
    return true
  }
  const capture = async (wc, name) => {
    if (dir) fs.writeFileSync(path.join(dir, name + '.png'), await require('./capture-view.cjs')(wc))
  }
  const checks = {}
  const certs = []
  const original = dialog.showCertificateTrustDialog
  const certificate = async (tabId) => {
    const count = certs.length
    await invoke('site.certificate', { tabId })
    return certs.length > count ? certs.at(-1) : null
  }
  const cwd = fs.mkdtempSync(path.join(app.getPath('userData'), 'test-tls-'))
  const servers = []
  const listen = async (server) => {
    servers.push(server)
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
    return server.address().port
  }
  const tls = async (name) => {
    req('node:child_process').execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-subj', '/CN=' + name, '-keyout', 'key', '-out', 'cert'], { cwd, stdio: 'ignore' })
    const options = { key: fs.readFileSync(path.join(cwd, 'key')), cert: fs.readFileSync(path.join(cwd, 'cert')) }
    return listen(req('node:https').createServer(options, (_, res) => res.end('TLS test')))
  }
  let broken = true
  let unavailable = true
  let posts = 0
  const http = req('node:http')
  const server = http.createServer((request, response) => {
    if (request.url === '/empty' && broken) return request.socket.destroy()
    if (request.url === '/redirect') return response.writeHead(302, { Location: '/redirect' }).end()
    if (request.url === '/nocontent') return response.writeHead(204).end()
    if (request.url === '/reset') return response.writeHead(205).end()
    if (request.url.startsWith('/status/')) {
      const [, , code, body = ''] = request.url.split('/')
      if (request.url === '/status/503' && !unavailable) return response.writeHead(200, { 'Content-Type': 'text/html' }).end('<p>Back again</p>')
      if (request.method === 'POST') posts++
      const type = body === 'video' ? 'video/mp4' : 'text/html'
      // The strictest policy must not leave the page without styles or a working button.
      const headers = code === '503' ? { 'Content-Type': type, 'Content-Security-Policy': "default-src 'none'; require-trusted-types-for 'script'; trusted-types 'none'; sandbox" } : code === '404' && !body ? {} : { 'Content-Type': type }
      if (body === 'file') headers['Content-Disposition'] = 'attachment; filename=missing.txt'
      return response.writeHead(Number(code), headers).end({ text: '<title>Own page</title><p>Nothing here', space: ' \n', comment: '<!-- own -->', video: 'x'.repeat(5000) }[body] ?? '')
    }
    response.writeHead(200, { 'Content-Type': 'text/html' })
    response.end('<!doctype html><title>Local test</title><p>Local page</p>')
  })
  const originalSettings = (await state()).settings
  try {
    dialog.showCertificateTrustDialog = async (_win, { certificate }) => { certs.push(certificate.subjectName) }
    const local = 'http://127.0.0.1:' + await listen(server) + '/'
    const normal = await open(local)
    const first = await tls('localhost-first')
    const second = await tls('localhost-second')
    const firstUrl = 'https://127.0.0.1:' + first + '/'
    await invoke('tab.navigate', { tabId: normal.id, input: firstUrl })
    checks.privacyWarning = await until(async () => (await text(normal.wc))?.includes('Your connection is not private'))
    const tab = (await state()).tabs[normal.id]
    checks.failedTab = tab.certError && tab.url === firstUrl && !tab.favicon
    checks.firstCertificate = await certificate(normal.id) === 'localhost-first'
    await click(normal.wc, 'advanced')
    checks.advanced = await until(() => read(normal.wc, "document.querySelector('[data-action=advanced]')?.ariaExpanded === 'true' && !!document.querySelector('.details.open') && !document.querySelector('[data-action=continue]')"))
    await capture(normal.wc, 'certificate')
    const other = await open('https://127.0.0.1:' + second + '/')
    checks.distinctCertificates = await certificate(other.id) === 'localhost-second' && await certificate(normal.id) === 'localhost-first'
    await click(other.wc, 'back')
    checks.closeIfNoHistory = await until(async () => !(await state()).tabs[other.id])
    await wait(220)
    await click(normal.wc, 'back')
    checks.returnToSafety = await until(async () => normal.wc.getURL() === local && (await text(normal.wc)) === 'Local page')
    const bare = await open(local.replace('http:', 'https:'))
    checks.transportError = (await text(bare.wc)).includes('ERR_SSL_PROTOCOL_ERROR') && (await state()).tabs[bare.id].certError
    checks.noUnrelatedCertificate = await certificate(bare.id) === null
    await invoke('overlay.open', { kind: 'siteControls', tabId: bare.id, anchor: { x: 15, y: 45, width: 100, height: 30 } })
    checks.noSecureIndicator = await until(async () => (await text(overlay))?.includes('Not Secure'))
    await invoke('overlay.close')
    const redirect = await open(local + 'redirect')
    checks.tooManyRedirects = (await text(redirect.wc)).includes('ERR_TOO_MANY_REDIRECTS')
    const bad = await open(local + 'empty')
    checks.emptyResponse = (await text(bad.wc)).includes('ERR_EMPTY_RESPONSE')
    await bad.wc.loadURL(local + 'nocontent').catch(() => undefined)
    broken = false
    await click(bad.wc, 'reload')
    checks.retryAfter204 = await until(async () => (await text(bad.wc)) === 'Local page' && bad.wc.getURL() === local + 'empty')

    const status = await open(local + 'status/404')
    // A sandboxed document runs nothing in the page's own world.
    const isolated = (wc, code) => wc.executeJavaScriptInIsolatedWorld(1001, [{ code }]).catch(() => null)
    const shows = async (wc, ...parts) => {
      const body = await isolated(wc, 'document.body?.innerText')
      return parts.every(part => body?.includes(part))
    }
    const host = new URL(local).host
    const missing = () => shows(status.wc, 'This ' + host + ' page can’t be found', local + 'status/404', 'HTTP ERROR 404', 'Reload')
    checks.emptyNotFound = await missing()
    const statusTab = (await state()).tabs[status.id]
    checks.emptyNotFoundTab = statusTab.url === local + 'status/404' && !statusTab.certError && !statusTab.loading && !statusTab.failure && await until(async () => (await state()).tabs[status.id].title === host)
    await capture(status.wc, 'http-404')
    for (const path of ['nocontent', 'reset']) await status.wc.loadURL(local + path).catch(() => undefined)
    checks.emptyNotFoundKept = await missing()
    await invoke('tab.navigate', { tabId: status.id, input: local + 'status/503' })
    checks.emptyUnavailable = await until(() => shows(status.wc, 'This page isn’t working', host + ' is currently unable to handle this request.', 'HTTP ERROR 503', 'Reload'))
    checks.emptyStyled = await isolated(status.wc, 'getComputedStyle(document.querySelector("[data-action=reload]")).borderRadius === "20px"')
    await capture(status.wc, 'http-503')
    await invoke('tab.back', { tabId: status.id })
    checks.emptyBack = await until(async () => status.wc.getURL() === local + 'status/404' && await missing())
    await invoke('tab.forward', { tabId: status.id })
    checks.emptyForward = await until(async () => status.wc.getURL() === local + 'status/503' && await shows(status.wc, 'HTTP ERROR 503'))
    unavailable = false
    const button = await isolated(status.wc, 'document.querySelector("[data-action=reload]").getBoundingClientRect().toJSON()')
    if (button) {
      status.wc.debugger.attach('1.3')
      for (const type of ['mousePressed', 'mouseReleased']) await status.wc.debugger.sendCommand('Input.dispatchMouseEvent', { type, x: Math.round(button.x + 10), y: Math.round(button.y + 10), button: 'left', clickCount: 1 })
      status.wc.debugger.detach()
    }
    checks.emptyReload = !!button && await until(async () => await text(status.wc) === 'Back again' && status.wc.getURL() === local + 'status/503')
    for (const [code, line] of Object.entries({ 400: 'If the problem continues, contact the site owner.', 403: 'You don\'t have authorization to view this page.', 410: 'It may have been moved or deleted.', 504: host + ' took too long to respond.' })) {
      await status.wc.loadURL(local + 'status/' + code).catch(() => undefined)
      checks['empty' + code] = await until(() => shows(status.wc, line, 'HTTP ERROR ' + code))
    }
    for (const body of ['text', 'space', 'comment', 'video']) {
      await status.wc.loadURL(local + 'status/404/' + body).catch(() => undefined)
      await wait(250)
      checks['ownPage.' + body] = !(await text(status.wc))?.includes('HTTP ERROR') && (body !== 'text' || await shows(status.wc, 'Nothing here')) && (body !== 'video' || await read(status.wc, '!!document.querySelector("video")'))
    }
    await status.wc.loadURL(local + 'status/200').catch(() => undefined)
    await wait(250)
    checks.emptySuccess = await text(status.wc) === ''
    await status.wc.loadURL(local + 'status/404/file').catch(() => undefined)
    checks.emptyAttachment = await until(() => shows(status.wc, 'ERR_INVALID_RESPONSE')) && !await shows(status.wc, 'HTTP ERROR')
    await status.wc.loadURL(local).catch(() => undefined)
    checks.emptyResources = await read(status.wc, `Promise.all([fetch('/status/500').then(r => r.status), fetch('/status/404', { method: 'HEAD' }).then(r => r.status), new Promise(done => {
      const frame = document.body.appendChild(document.createElement('iframe'))
      frame.onload = () => done(frame.contentDocument?.body.innerText)
      frame.src = '/status/404'
    })]).then(all => all.join() === '500,404,' && document.body.innerText.includes('Local page'))`)
    const known = new Set(webContents.getAllWebContents())
    await invoke('settings.update', { allowPopups: true })
    await status.wc.executeJavaScript(`!!(window.popup = window.open('/status/500', '_blank'))`, true)
    const popup = await until(() => webContents.getAllWebContents().find(wc => !known.has(wc) && wc.getURL() === local + 'status/500'))
    checks.emptyPopup = !!popup && !!await until(() => shows(popup, 'This page isn’t working', 'HTTP ERROR 500')) && await read(status.wc, '!popup.closed && document.body.innerText.includes("Local page")')
    // Reloading would send the form again, and Electron has no confirmation for that.
    await status.wc.loadURL(local + 'status/500', { postData: [{ type: 'rawData', bytes: Buffer.from('a=1') }], extraHeaders: 'Content-Type: application/x-www-form-urlencoded' }).catch(() => undefined)
    checks.emptyForm = await until(() => shows(status.wc, 'HTTP ERROR 500')) && !await shows(status.wc, 'Reload') && posts === 1

    // The proxy routes only to loopback. One tunnel returns HTTP to a TLS handshake,
    // the other presents a self-signed certificate. No public DNS or remote endpoints.
    const plaintext = []
    const proxy = http.createServer((q, r) => {
      plaintext.push(q.url)
      r.writeHead(200, { 'Content-Type': 'text/html' }).end('Approved HTTP')
    })
    proxy.on('connect', (q, socket) => {
      socket.on('error', () => socket.destroy())
      socket.write('HTTP/1.1 200 Connection Established\r\n\r\n')
      if (q.url === 'certificate.example:443') {
        const upstream = req('node:net').connect(first, '127.0.0.1')
        upstream.on('error', () => socket.destroy())
        socket.pipe(upstream).pipe(socket)
      } else socket.once('data', () => socket.end('HTTP/1.1 400 Bad Request\r\nContent-Length: 0\r\n\r\n'))
    })
    const rules = '127.0.0.1:' + await listen(proxy)
    await invoke('settings.update', { httpsFirst: true, proxy: { mode: 'manual', server: rules } })
    if (!await until(async () => (await normal.wc.session.resolveProxy('https://plaintext.example/')).includes(rules))) throw Error('Missing loopback proxy')
    const target = 'http://plaintext.example/test'
    const cert = await open('http://certificate.example/test')
    checks.neverDowngradeCertificate = (await text(cert.wc)).includes('Your connection is not private') && !await read(cert.wc, "document.querySelector('[data-action=continue]') !== null")
    const plain = await open(target)
    checks.warnBeforeHttp = (await text(plain.wc)).includes('Continue to site') && !plaintext.some((url) => url.endsWith('/test'))
    await capture(plain.wc, 'https-first')
    await read(plain.wc, "document.querySelector('[data-action=continue]')?.click()")
    await wait(120)
    checks.ignoreScriptClick = !plaintext.includes(target)
    await click(plain.wc, 'continue')
    checks.approveOnce = await until(async () => (await text(plain.wc)) === 'Approved HTTP' && plain.wc.getURL() === target)
    const next = await open(target)
    checks.noSilentDowngrades = (await text(next.wc)).includes('Continue to site') && plaintext.filter((url) => url === target).length === 1
    const direct = await open(target.replace('http:', 'https:'))
    checks.explicitHttps = (await text(direct.wc)).includes('ERR_SSL_PROTOCOL_ERROR') && !(await text(direct.wc)).includes('Continue to site')
    return { checks, failed: Object.keys(checks).filter((name) => !checks[name]) }
  } finally {
    dialog.showCertificateTrustDialog = original
    for (const server of servers) server.close()
    fs.rmSync(cwd, { force: true, recursive: true })
    await invoke('settings.update', { allowPopups: originalSettings.allowPopups, httpsFirst: originalSettings.httpsFirst, proxy: originalSettings.proxy })
  }
}
