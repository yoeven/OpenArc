// Run in a disposable, non-packaged background instance with main-eval.mjs.
module.exports = async (req, dir) => {
  const { app, webContents, session } = req('electron')
  if (app.isPackaged || !app.commandLine.hasSwitch('user-data-dir') || !process.env.OA_TEST_WINDOW) throw Error('Requires an isolated development instance')
  const shell = webContents.getAllWebContents().find((wc) => wc.getURL().includes('view=shell'))
  const invoke = (...args) => shell.executeJavaScript('window.openarc.invoke(...' + JSON.stringify(args) + ')')
  const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
  const state = () => invoke('state.get')
  const open = async (url) => {
    const id = await invoke('tab.new', { url })
    await wait(800)
    return { id, wc: webContents.fromId((await state()).tabs[id].webContentsId) }
  }
  const checks = {}
  const held = []
  const server = req('node:http').createServer((request, response) => {
    if (request.url === '/empty') return response.writeHead(204).end()
    if (request.url === '/never') return void held.push(response)
    if (request.url === '/icon.png') return response.writeHead(200, { 'Content-Type': 'image/png' }).end(Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64'))
    if (request.url === '/file') return response.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Disposition': 'attachment; filename="fixture.bin"' }).end('fixture')
    if (request.url === '/slow') return void setTimeout(() => response.writeHead(200, { 'Content-Type': 'text/html' }).end('<!doctype html><title>Slow page</title><link rel=icon href="/icon.png">Loaded'), 900)
    response.writeHead(200, { 'Content-Type': 'text/html' })
    response.end('<!doctype html><title>Local test</title><p>Local page</p>')
  })
  const listen = (server) => new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const fs = req('node:fs')
  const path = req('node:path')
  const cwd = fs.mkdtempSync(path.join(app.getPath('userData'), 'test-tls-'))
  let https
  try {
    await listen(server)
    const local = 'http://127.0.0.1:' + server.address().port + '/'
    const { wc: page } = await open(local)
    checks.webIsolation = await page.executeJavaScript("typeof window.openarc === 'undefined' && typeof require === 'undefined' && typeof process === 'undefined'")
    const { wc: general } = await open('openarc://settings/')
    const generalText = await general.executeJavaScript('document.body.innerText')
    checks.manualGeneral = generalText.includes('Warn before quitting') && !generalText.includes('Automatically update')
    const { wc: settings } = await open('openarc://browser-settings/about')
    const about = await settings.executeJavaScript('document.body.innerText')
    checks.manualAbout = about.includes('Manual updates') && !about.includes('Automatically update') && about.includes('Development Build')
    if (dir) fs.writeFileSync(path.join(dir, 'about.png'), await require('./capture-view.cjs')(settings))
    checks.settings = await settings.executeJavaScript("window.openarc.invoke('state.get').then(s=>!!s.settings)")
    checks.separateSessions = shell.session === session.defaultSession && shell.session !== settings.session && settings.session === page.session
    checks.uiHost = (await page.session.fetch('openarc://ui/')).status === 404
    checks.unknownHost = (await page.session.fetch('openarc://unknown/')).status === 404
    const headers = (await page.session.fetch('openarc://history/')).headers
    checks.noEmbedding = headers.get('content-security-policy') === "frame-ancestors 'none'"
    checks.noReferrer = headers.get('referrer-policy') === 'no-referrer'
    checks.scriptPolicy = await settings.executeJavaScript(`document.querySelector('meta[http-equiv]').content.includes("script-src 'self';")`)
    await settings.loadURL(local)
    checks.noBridgeAfterNavigation = await settings.executeJavaScript('typeof window.openarc === "undefined"')
    const shellUrl = shell.getURL()
    await shell.executeJavaScript('location.href=' + JSON.stringify(local))
    await wait(150)
    checks.shellNavigation = shell.getURL() === shellUrl
    await page.executeJavaScript("location.href='openarc://settings/'")
    await wait(200)
    checks.pageNavigation = page.getURL() === local
    req('node:child_process').execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-subj', '/CN=localhost', '-keyout', 'key', '-out', 'cert'], {
      cwd,
      stdio: 'ignore'
    })
    https = req('node:https').createServer({ key: fs.readFileSync(path.join(cwd, 'key')), cert: fs.readFileSync(path.join(cwd, 'cert')) }, (_request, response) => response.end('Local TLS fixture'))
    await listen(https)
    const url = 'https://127.0.0.1:' + https.address().port + '/'
    const { id, wc } = await open(url)
    const read = (wc) => wc.mainFrame.executeJavaScript('document.body.innerText')
    checks.invalidTLS = (await state()).tabs[id].certError === true && (await read(wc)).includes('Your connection is not private')
    await wc.mainFrame.executeJavaScript(`document.querySelector('[data-action="proceed"]').click()`)
    await wait(200)
    checks.noScriptedOverride = (await read(wc)).includes('Your connection is not private')
    const other = await open(url)
    checks.tabIsolation = (await read(other.wc)).includes('Your connection is not private')
    await require('./child-address.cjs')({ req, checks, invoke, state, wait, open, shell, webContents, local, held })
    return { checks, failed: Object.keys(checks).filter((name) => !checks[name]) }
  } finally {
    server.close()
    server.closeAllConnections()
    https?.close()
    fs.rmSync(cwd, { recursive: true, force: true })
  }
}
