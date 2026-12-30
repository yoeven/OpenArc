// Real store installs and updates through a loopback proxy, with throwaway package keys and a throwaway certificate.
// Nothing reaches the internet. What the extension has open must survive an automatic update and go with a removal.
module.exports = async (req, dir) => {
  const { app, BrowserWindow, net, powerMonitor, session, webContents } = req('electron')
  if (app.isPackaged || !app.commandLine.hasSwitch('oa-isolated-test') || !process.env.OA_TEST_WINDOW ||
      app.commandLine.getSwitchValue('proxy-server') !== 'http://127.0.0.1:1') throw Error('Requires an isolated loopback-only development instance')
  const fs = req('node:fs')
  const { join } = req('node:path')
  const crypto = req('node:crypto')
  const startup = require('./wait-for-startup.cjs')
  const { author, id, productionKey, sha, sign, spki, store } = require('./store-package.cjs')
  const wait = ms => new Promise(resolve => setTimeout(resolve, ms))
  const until = async (label, read, limit = 8000) => {
    for (const end = performance.now() + limit; performance.now() < end; await wait(40)) {
      const value = await read()
      if (value) return value
    }
    throw Error('Timed out waiting for ' + label)
  }
  const checks = {}
  const report = () => ({ checks, served: { ...served, body: undefined }, failed: Object.keys(checks).filter(key => !checks[key]) })
  const shell = webContents.getAllWebContents().find(w => w.getURL().includes('view=shell'))
  const act = (...args) => shell.executeJavaScript('window.openarc.invoke(...' + JSON.stringify(args) + ')')
  const state = () => act('state.get')
  const initial = await state()
  if (initial.profiles.length !== 1 || Object.keys(initial.tabs).length) throw Error('Start in an empty profile')
  const profileId = initial.profiles[0].id

  // Packages. The second version is large enough to need many reads.
  const manifest = {
    name: 'Update fixture', manifest_version: 3, update_url: 'https://clients2.google.com/service/update2/crx',
    action: { default_popup: 'popup.html' }, side_panel: { default_path: 'page.html' }, background: { service_worker: 'worker.js' },
    permissions: ['declarativeNetRequest', 'identity', 'sidePanel', 'storage', 'webRequest'], host_permissions: ['<all_urls>']
  }
  const contents = version => ({
    'manifest.json': JSON.stringify({ ...manifest, version }),
    'page.html': '<!doctype html><title>Extension page</title><textarea id="draft"></textarea>',
    'popup.html': '<!doctype html><title>First popup page</title><img src="https://signin.test/slow"><script src="popup.js"></script>',
    'popup.js': 'location.href = "login.html"',
    'login.html': '<!doctype html><title>Popup sign in</title><p style="width:220px;height:120px">Sign in</p>',
    'worker.js': `chrome.webRequest.onBeforeRequest.addListener(({ url }) => { chrome.storage.local.get('seen').then(({ seen = [] }) => chrome.storage.local.set({ seen: [...seen, url] })) }, { urls: ['<all_urls>'] })`
  })
  const payload = crypto.randomBytes(48 << 20)
  const archive = sign({ ...contents('2.0'), 'payload.bin': payload })
  const extensions = join(app.getPath('userData'), 'Profiles', profileId, 'Extensions')
  const first = join(extensions, id, '1.0_0')
  fs.mkdirSync(first, { recursive: true })
  for (const [name, text] of Object.entries(contents('1.0'))) fs.writeFileSync(join(first, name), text)
  fs.writeFileSync(join(first, 'manifest.json'), JSON.stringify({ ...manifest, version: '1.0', key: spki(author).toString('base64') }))

  // The proxy and every site behind it.
  req('node:child_process').execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-subj', '/CN=localhost', '-keyout', 'key', '-out', 'cert'], { cwd: dir, stdio: 'ignore' })
  const served = { updates: 0, packages: 0, tunnels: [], cookies: [], body: '' }
  let mode = 'cut'
  let stalled
  const sockets = new Set()
  const site = req('node:https').createServer({ key: fs.readFileSync(join(dir, 'key')), cert: fs.readFileSync(join(dir, 'cert')) }, (request, response) => {
    const url = request.headers.host + request.url
    if (request.headers.cookie && /google/.test(request.headers.host)) served.cookies.push(url)
    if (url === 'update.googleapis.com/service/update2/json') {
      let body = ''
      request.on('data', part => { body += part })
      request.on('end', () => {
        served.updates++
        served.body = body
        const updatecheck = { status: 'ok', urls: { url: [{ codebase: 'https://clients2.googleusercontent.com/crx/blobs/fixture/' }] },
          manifest: { version: '2.0', packages: { package: [{ name: 'fixture.crx', hash_sha256: sha(archive) }] } } }
        response.end(")]}'\n" + JSON.stringify({ response: { app: [{ appid: id, updatecheck }] } }))
      })
    } else if (url === 'clients2.googleusercontent.com/crx/blobs/fixture/fixture.crx') {
      served.packages++
      response.writeHead(200, { 'content-type': 'application/x-chrome-extension', 'content-length': archive.length })
      if (mode === 'cut') response.write(archive.subarray(0, 4 << 20), () => setTimeout(() => request.socket.destroy(), 100))
      else response.end(archive)
    } else if (url.startsWith('clients2.google.com/service/update2/crx')) {
      response.writeHead(302, { location: 'https://clients2.googleusercontent.com/crx/blobs/default/default.crx' }).end()
    } else if (url === 'clients2.googleusercontent.com/crx/blobs/default/default.crx') {
      response.writeHead(200, { 'content-length': 64 << 20 })
      const timer = setInterval(() => response.write(payload.subarray(0, 1 << 16)), 20)
      stalled = { closed: false }
      response.on('close', () => { clearInterval(timer); stalled.closed = true })
    } else if (url === 'signin.test/start') {
      response.writeHead(200, { 'content-type': 'text/html' })
      response.end('<!doctype html><title>Start</title><img src="/slow"><script>location.href = "/form"</script>')
    } else if (url === 'signin.test/slow') setTimeout(() => response.end(), 1500)
    else {
      response.writeHead(200, { 'content-type': 'text/html' })
      response.end('<!doctype html><title>' + url + '</title><p>Fixture</p>')
    }
  })
  site.on('clientError', (_error, socket) => socket.destroy())
  await new Promise(resolve => site.listen(0, '127.0.0.1', resolve))
  let gate = Promise.resolve()
  const proxy = req('node:http').createServer((_request, response) => response.writeHead(502).end())
  proxy.on('connect', async (request, client) => {
    served.tunnels.push(request.url)
    sockets.add(client)
    client.on('error', () => {})
    await gate
    const upstream = req('node:net').connect(site.address().port, '127.0.0.1', () => {
      client.write('HTTP/1.1 200 OK\r\n\r\n')
      upstream.pipe(client).pipe(upstream)
    })
    sockets.add(upstream)
    upstream.on('error', () => client.destroy())
    client.on('close', () => upstream.destroy())
    upstream.on('close', () => client.destroy())
  })
  await new Promise(resolve => proxy.listen(0, '127.0.0.1', resolve))

  const { createHash } = crypto
  crypto.createHash = (name, ...rest) => {
    const hash = createHash(name, ...rest)
    const { update } = hash
    hash.update = (data, ...args) => {
      if (Buffer.isBuffer(data) && data.equals(spki(store))) hash.digest = () => productionKey
      return update.call(hash, data, ...args)
    }
    return hash
  }
  const idle = powerMonitor.getSystemIdleState
  powerMonitor.getSystemIdleState = () => 'active'
  const online = net.isOnline
  const now = Date.now
  let hours = 0
  const stages = () => fs.readdirSync(extensions).filter(name => name.startsWith('.openarc-install-'))
  try {
    await act('settings.update', { proxy: { mode: 'manual', server: '127.0.0.1:' + proxy.address().port } })
    const open = async (url, title) => {
      const key = await act('tab.new', { url })
      const wc = await startup(url, async () => {
        const page = webContents.fromId((await state()).tabs[key]?.webContentsId ?? -1)
        return page && !page.isLoading() && page.getTitle() === title && page
      })
      return { key, wc }
    }
    const manager = await act('tab.new', { url: 'openarc://extensions' })
    const managerPage = await startup('extensions page', async () => {
      const wc = webContents.fromId((await state()).tabs[manager]?.webContentsId ?? -1)
      return wc && !wc.isLoading() && wc.getURL().startsWith('openarc://extensions') && wc
    })
    const ses = managerPage.session
    await until('proxy', async () => (await ses.resolveProxy('https://site.test/')).includes(String(proxy.address().port)))
    ses.setCertificateVerifyProc((_request, done) => done(0))
    await ses.cookies.set({ url: 'https://update.googleapis.com/', name: 'account', value: 'private', secure: true })
    await ses.cookies.set({ url: 'https://clients2.googleusercontent.com/', name: 'account', value: 'private', secure: true })
    const current = () => ses.extensions.getExtension(id)?.version
    const loaded = await ses.extensions.loadExtension(first)
    if (loaded.id !== id || current() !== '1.0') throw Error('The managed fixture did not load')
    // Reach the next scheduled check without waiting hours for it.
    const check = async () => {
      const before = served.updates
      hours += 6
      Date.now = () => now() + hours * 3600000
      app.emit('did-become-active')
      Date.now = now
      await until('update check', () => served.updates > before)
      await wait(400)
      await until('update staging', () => !stages().length, 20000)
      return current()
    }

    checks.cutDownloadKeepsVersion = await check() === '1.0' && served.packages === 1
    checks.updateRequest = JSON.parse(served.body).request.app[0].appid === id
    mode = 'full'

    const page = await open('chrome-extension://' + id + '/page.html', 'Extension page')
    await page.wc.executeJavaScript('document.querySelector("#draft").value = "unsaved words"; void 0')
    checks.openTabHoldsUpdate = await check() === '1.0' && !page.wc.isDestroyed() && served.packages === 2
    // Later steps use what the last one kept open.
    if (report().failed.length) return report()
    checks.draftKept = await page.wc.executeJavaScript('document.querySelector("#draft").value') === 'unsaved words'
    checks.noSecondDownload = await check() === '1.0' && served.packages === 2

    // A script moves the sign-in page on before its first load ends.
    const signIn = async () => {
      const known = new Set(BrowserWindow.getAllWindows())
      await page.wc.executeJavaScript(`window.answer = null; chrome.identity.launchWebAuthFlow({ url: 'https://signin.test/start', interactive: true }).then(url => { answer = url }, error => { answer = 'refused ' + error.message }); void 0`)
      const win = await until('sign-in window', () => BrowserWindow.getAllWindows().find(w => !known.has(w) && !w.isDestroyed()))
      await until('sign-in form', async () => win.isDestroyed() || win.webContents.getTitle() === 'signin.test/form')
      return win
    }
    const signed = await signIn()
    checks.signInSurvivesRedirect = !signed.isDestroyed()
    if (report().failed.length) return report()
    const target = 'https://' + id + '.chromiumapp.org/done#token=fixture'
    await signed.webContents.executeJavaScript('location.href = ' + JSON.stringify(target) + '; void 0').catch(() => {})
    checks.signInAnswer = await until('sign-in answer', () => page.wc.executeJavaScript('answer')) === target
    const pending = await signIn()
    const { key: siteTab, wc: sitePage } = await open('https://site.test/', 'site.test/')
    await act('tab.close', { tabId: page.key })
    await until('extension tab to close', () => page.wc.isDestroyed())
    checks.signInHoldsUpdate = await check() === '1.0' && !pending.isDestroyed()
    if (report().failed.length) return report()
    pending.close()

    const press = () => act('extension.activate', { tabId: siteTab, extensionId: id, anchor: { x: 10, y: 10, width: 12, height: 12 } })
    const surface = async (label, title) => {
      await press()
      return until(label, () => BrowserWindow.getAllWindows().find(w => !w.isDestroyed() && w.isVisible() && w.webContents.getURL().startsWith('chrome-extension://' + id) && w.webContents.getTitle() === title)).catch(() => null)
    }
    const popup = await surface('popup after a redirect', 'Popup sign in')
    checks.popupSurvivesRedirect = !!popup
    if (!popup) return report()
    checks.popupSize = popup.getContentSize()[0] >= 220 && popup.getContentSize()[1] >= 120
    checks.popupHoldsUpdate = await check() === '1.0' && !popup.isDestroyed()
    if (report().failed.length) return report()
    await popup.webContents.executeJavaScript('chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true })')
    popup.close()
    const panel = await surface('side panel', 'Extension page')
    checks.sidePanelHoldsUpdate = !!panel && await check() === '1.0' && !panel.isDestroyed()
    if (report().failed.length) return report()
    panel.close()
    await until('extension windows to close', () => !BrowserWindow.getAllWindows().some(w => !w.isDestroyed() && w.webContents.getURL().startsWith('chrome-extension://' + id)))
    const downloads = served.packages

    checks.updatesOnceClosed = await check() === '2.0' && served.packages === downloads + 1 && !fs.existsSync(first)
    checks.largePackageIntact = sha(fs.readFileSync(join(extensions, id, '2.0_0', 'payload.bin'))) === sha(payload)
    checks.noCookiesSent = !served.cookies.length

    // An open page never holds back a removal.
    const kept = await open('chrome-extension://' + id + '/page.html', 'Extension page')
    await sitePage.loadURL('https://site.test/again')
    const seen = await until('observed requests', async () => {
      const { seen } = await kept.wc.executeJavaScript(`chrome.storage.local.get('seen')`)
      return seen?.includes('https://site.test/again') && seen
    })
    checks.storeTrafficHidden = !seen.some(url => /google/.test(url))
    await managerPage.executeJavaScript('window.openarc.invoke("extension.remove", ' + JSON.stringify({ profileId, id }) + ')')
    checks.removedWhileOpen = !ses.extensions.getExtension(id) && !fs.existsSync(join(extensions, id))
    checks.removalClosesPage = await until('removed page', () => kept.wc.isDestroyed())

    // A default install in a new profile takes the same route, and deleting the profile ends its download.
    let release
    gate = new Promise(resolve => { release = resolve })
    net.isOnline = () => true
    const other = await act('profile.new', { name: 'Second' })
    const spaceId = await act('space.new', { name: 'Second', profileId: other })
    const partition = (await state()).profiles.find(p => p.id === other).partition
    session.fromPartition(partition).setCertificateVerifyProc((_request, done) => done(0))
    const count = served.tunnels.length
    await until('install through the proxy', () => served.tunnels.includes('clients2.google.com:443') || served.tunnels.length > count + 3, 5000).catch(() => {})
    checks.installUsesProxy = served.tunnels.includes('clients2.google.com:443')
    release()
    if (checks.installUsesProxy) {
      await until('install download', () => stalled)
      await wait(300)
      await act('space.activate', { spaceId: initial.spaces[0].id })
      await act('space.delete', { spaceId })
      await act('profile.delete', { profileId: other })
      checks.deletionEndsDownload = await until('cancelled download', () => stalled.closed, 3000).catch(() => false)
      await wait(300)
    }
    return report()
  } finally {
    Date.now = now
    crypto.createHash = createHash
    powerMonitor.getSystemIdleState = idle
    net.isOnline = online
    for (const socket of sockets) socket.destroy()
    proxy.close()
    site.close()
  }
}
