// Synthetic loopback servers in one disposable instance. Never change system trust or the system proxy.
module.exports = async (req, dir) => {
  const { app, webContents, dialog, Menu, session, WebContentsView } = req('electron')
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
    const selector = action === 'summary' ? 'summary' : '[data-action=' + action + ']'
    const box = await read(wc, 'document.querySelector("' + selector + '")?.getBoundingClientRect().toJSON()')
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
    if (request.url === '/sign-in') return response.writeHead(200, { 'Content-Type': 'text/html' }).end('<p>Network sign-in</p>')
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
    checks.actionsCollapsed = await read(normal.wc, "document.querySelector('.code')?.offsetHeight === 0 && ['wifi', 'retry', 'certificate'].every(action => document.querySelector('[data-action=' + action + ']')?.offsetHeight === 0)")
    checks.warningHost = (await text(normal.wc)).includes('127.0.0.1') && !(await text(normal.wc)).includes(':' + first)
    await click(normal.wc, 'advanced')
    checks.advanced = await until(() => read(normal.wc, "document.querySelector('[data-action=advanced]')?.ariaExpanded === 'true' && !!document.querySelector('.details.open') && !document.querySelector('[data-action=continue]')"))
    await capture(normal.wc, 'certificate')
    checks.codeInDetails = await read(normal.wc, "document.querySelector('.details summary')?.innerText === 'NET::ERR_CERT_AUTHORITY_INVALID' && !document.querySelector('details').open")
    await click(normal.wc, 'summary')
    checks.certificateDetails = await until(() => read(normal.wc, "document.querySelector('details[open] .diagnostics')?.innerText.includes('localhost-first') && document.querySelector('pre').innerText.includes('BEGIN CERTIFICATE')"))
    await click(normal.wc, 'summary')
    const beforeSheet = certs.length
    await read(normal.wc, "document.querySelector('[data-action=certificate]')?.click()")
    await wait(80)
    checks.noScriptedSheet = certs.length === beforeSheet
    await click(normal.wc, 'certificate')
    checks.viewCertificate = await until(() => certs.length === beforeSheet + 1 && certs.at(-1) === 'localhost-first')
    const documentStart = await read(normal.wc, 'performance.timeOrigin')
    for (const [appearance, background, link] of [['light', 'rgb(255, 255, 255)', 'rgb(88, 88, 88)'], ['dark', 'rgb(32, 33, 36)', 'rgb(138, 180, 248)']]) {
      await invoke('settings.update', { appearance })
      checks['certificate.' + appearance] = await until(() => read(normal.wc, `performance.timeOrigin === ${documentStart} &&
        getComputedStyle(document.body).backgroundColor === '${background}' &&
        ['wifi', 'retry', 'learn', 'certificate', 'proceed'].every(action => {
          const button = document.querySelector('[data-action=' + action + ']')
          const expected = '${appearance}' === 'light' && button?.closest('.recovery, .proceed') ? 'rgb(95, 99, 104)' : '${link}'
          return button?.offsetHeight && getComputedStyle(button).color === expected
        })`))
      await capture(normal.wc, 'certificate-' + appearance)
    }
    await invoke('settings.update', { appearance: originalSettings.appearance })
    const other = await open('https://127.0.0.1:' + second + '/')
    checks.distinctCertificates = await certificate(other.id) === 'localhost-second' && await certificate(normal.id) === 'localhost-first'
    // Chrome's exception covers the host, certificate and error in this profile until Turn On Warnings.
    const exceptions = path.join(app.getPath('userData'), 'Profiles', 'default', 'certificate-exceptions.json')
    const warned = (wc) => until(async () => (await text(wc))?.includes('Your connection is not private'))
    const proceeded = (wc) => until(async () => await text(wc) === 'TLS test' && wc.getURL() === firstUrl)
    const insecure = async (id) => { const t = (await state()).tabs[id]; return t.certError && t.url === firstUrl }
    await invoke('tab.activate', { tabId: normal.id })
    await wait(220)
    checks.proceedLink = await read(normal.wc, "document.querySelector('[data-action=proceed]')?.innerText === 'Proceed to 127.0.0.1 (unsafe)' && document.querySelector('[data-action=proceed]').offsetHeight > 0")
    await read(normal.wc, "document.querySelector('[data-action=proceed]')?.click()")
    await wait(150)
    checks.noScriptedProceed = (await text(normal.wc)).includes('Your connection is not private') && !fs.existsSync(exceptions)
    await click(normal.wc, 'proceed')
    checks.proceed = await proceeded(normal.wc)
    checks.proceedNotSecure = await insecure(normal.id)
    checks.proceedCertificate = await certificate(normal.id) === 'localhost-first'
    const same = await open(firstUrl)
    checks.proceedInProfile = await proceeded(same.wc) && await insecure(same.id)
    other.wc.reload()
    await wait(400)
    checks.proceedOneCertificate = !!await warned(other.wc)
    const foreign = new WebContentsView({ webPreferences: { session: session.fromPartition('certificate-other') } })
    checks.proceedOneProfile = await foreign.webContents.loadURL(firstUrl).then(() => false, (e) => e.code === 'ERR_CERT_AUTHORITY_INVALID')
    foreign.webContents.close()
    const saved = JSON.parse(fs.readFileSync(exceptions, 'utf8'))
    checks.proceedForAWeek = Object.keys(saved).join() === '127.0.0.1' && Math.abs(saved['127.0.0.1'].expires - Date.now() - 7 * 86400000) < 60000
    await invoke('tab.activate', { tabId: normal.id })
    await wait(220)
    const nativePopup = Menu.prototype.popup
    let items = []
    Menu.prototype.popup = function (options) { items = this.items; options.callback?.() }
    try {
      const anchor = { x: 20, y: 60, width: 20, height: 20 }
      await invoke('overlay.open', { kind: 'siteControls', tabId: normal.id, anchor })
      const overlayId = await until(() => read(overlay, 'Number(document.querySelector("[data-scroll-behind]")?.dataset.scrollBehind) || null'))
      checks.proceedSiteControls = await until(async () => (await text(overlay))?.includes('Not Secure'))
      await overlay.executeJavaScript('window.openarc.invoke("site.action", ' + JSON.stringify({ tabId: normal.id, overlayId, action: 'menu', anchor }) + ')')
      items.find((item) => item.label === 'Turn On Warnings')?.click()
      checks.turnOnWarnings = !!await warned(normal.wc)
    } finally {
      Menu.prototype.popup = nativePopup
    }
    same.wc.reload()
    checks.turnOnWarningsEverywhere = !!await warned(same.wc) && fs.readFileSync(exceptions, 'utf8') === '{}'
    await invoke('tab.close', { tabId: same.id })
    await invoke('tab.activate', { tabId: other.id })
    await wait(220)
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
    const wifi = 'http://captive.apple.com/hotspot-detect.html'
    const probes = []
    const proxy = http.createServer((q, r) => {
      plaintext.push(q.url)
      if (q.url === wifi) {
        probes.push({ method: q.method, referer: q.headers.referer })
        return r.writeHead(302, { Location: local + 'sign-in' }).end()
      }
      r.writeHead(200, { 'Content-Type': 'text/html' }).end('Approved HTTP')
    })
    proxy.on('connect', (q, socket) => {
      socket.on('error', () => socket.destroy())
      socket.write('HTTP/1.1 200 Connection Established\r\n\r\n')
      if (q.url === 'certificate.example:443' || q.url === 'github.com:443') {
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
    const failedUrl = cert.wc.getURL()
    await click(cert.wc, 'advanced')
    checks.signInActions = await until(() => shows(cert.wc, 'Open Wi-Fi sign-in page', 'Retry connection'))
    checks.proceedNamedHost = await shows(cert.wc, 'Proceed to certificate.example (unsafe)')
    await read(cert.wc, "document.querySelector('[data-action=wifi]')?.click()")
    await wait(120)
    checks.noAutomaticProbe = !probes.length
    await click(cert.wc, 'wifi')
    const signIn = await until(async () => Object.values((await state()).tabs).find(t => t.url === local + 'sign-in'))
    const portal = signIn && webContents.fromId(signIn.webContentsId)
    checks.separateSignIn = !!portal && portal !== cert.wc && portal.session === cert.wc.session && await shows(portal, 'Network sign-in') && probes.length === 1 && probes[0].method === 'GET' && !probes[0].referer
    checks.originalUnchanged = cert.wc.getURL() === failedUrl && (await state()).tabs[cert.id].certError && await shows(cert.wc, 'Retry connection')
    if (portal) {
      await portal.loadURL(wifi).catch(() => undefined)
      checks.onlyOneProbe = probes.length === 1 && await until(() => shows(portal, 'Continue to site'))
      await invoke('tab.close', { tabId: signIn.id })
    }
    await invoke('tab.activate', { tabId: cert.id })
    await wait(220)
    await click(cert.wc, 'retry')
    checks.retryValidates = await until(async () => cert.wc.getURL() === failedUrl && await shows(cert.wc, 'Your connection is not private') && await read(cert.wc, "document.querySelector('[data-action=advanced]')?.ariaExpanded === 'false'")) && (await state()).tabs[cert.id].certError
    await cert.wc.loadURL('https://certificate.example/form', { postData: [{ type: 'rawData', bytes: Buffer.from('a=1') }] }).catch(() => undefined)
    checks.noFormRetry = await until(async () => await shows(cert.wc, 'Your connection is not private') && await read(cert.wc, "!!document.querySelector('[data-action=wifi]') && !document.querySelector('[data-action=retry]') && !document.querySelector('[data-action=proceed]')"))
    // Preloaded HSTS, answered by the loopback proxy. Nothing may reach the network or the proxy over HTTP.
    const strict = await open('https://github.com/')
    await click(strict.wc, 'advanced')
    checks.strictWarning = await until(() => shows(strict.wc, 'Your connection is not private', 'because the website uses HSTS', 'Reload')) && await read(strict.wc, "!document.querySelector('[data-action=proceed]')")
    await capture(strict.wc, 'certificate-hsts')
    checks.noPlainProbe = !plaintext.some((url) => url.includes('hsts-') || url.includes('github.com'))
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
