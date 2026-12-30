// Use a generated list and a loopback proxy. No requests go to listed sites.
module.exports = async (req, dir) => {
  const { app, BaseWindow, webContents } = req('electron')
  if (app.isPackaged || !process.env.OA_TEST_WINDOW || !['oa-isolated-test', 'use-mock-keychain', 'user-data-dir'].every(name => app.commandLine.hasSwitch(name))) throw Error('Use a disposable instance')
  const shell = webContents.getAllWebContents().find(page => page.getURL().includes('view=shell'))
  const invoke = (...args) => shell.executeJavaScript('window.openarc.invoke(...' + JSON.stringify(args) + ')')
  const state = () => invoke('state.get')
  const initial = await state()
  if (initial.profiles.length !== 1 || Object.keys(initial.tabs).length) throw Error('Expected an empty window')
  const wait = ms => new Promise(resolve => setTimeout(resolve, ms))
  const read = (page, source) => page.mainFrame.executeJavaScript(source).catch(() => null)
  const body = page => read(page, 'document.body?.innerText')
  async function until(test, label) {
    for (let i = 0; i < 140; i++) {
      const result = await test()
      if (result) return result
      await wait(45)
    }
    throw Error('Timeout waiting for ' + label)
  }
  async function open(url) {
    const id = await invoke('tab.new', { url })
    const page = await until(async () => webContents.fromId((await state()).tabs[id]?.webContentsId ?? -1), 'tab')
    await until(() => page.getURL() && !page.isLoading(), 'navigation')
    return page
  }
  const capture = async (page, label) => {
    if (dir) req('node:fs').writeFileSync(dir + '/' + label + '.png', await require('./capture-view.cjs')(page))
  }
  const content = (page, value) => until(async () => (await body(page))?.includes(value), value)
  async function click(page, expr) {
    const point = await until(() => read(page, '(() => {const b=' + expr + '; if (!b || b.disabled || !b.offsetWidth) return; b.scrollIntoView({block:"nearest"});const r=b.getBoundingClientRect();return [r.x+r.width/2,r.y+r.height/2]})()'), expr)
    page.debugger.attach()
    try {
      for (const type of ['mousePressed', 'mouseReleased']) {
        await page.debugger.sendCommand('Input.dispatchMouseEvent', { type, x: point[0], y: point[1], button: 'left', clickCount: 1 })
      }
    } finally {
      if (!page.isDestroyed()) page.debugger.detach()
    }
  }
  const settings = await open('openarc://browser-settings/privacy/security')
  const ses = settings.session
  const button = name => click(settings, '[...document.querySelectorAll("button")].find(b=>b.textContent.trim()===' + JSON.stringify(name) + '&&b.offsetWidth)')
  const action = (page, name) => click(page, 'document.querySelector("[data-action=' + name + ']")')
  const checks = {}
  const hits = []
  const proxy = req('node:http').createServer((request, response) => {
    const url = new URL(request.url)
    hits.push(request.method + ' ' + url.host + url.pathname)
    if (url.pathname === '/redirect') return response.writeHead(302, { Location: 'http://listed.test/final' }).end()
    response.writeHead(200, { 'Content-Type': 'text/html', 'Cache-Control': 'no-store' })
    response.end('<title>Loopback</title><link rel="icon" href="data:,"><main>Local document</main>')
  })
  proxy.on('connect', (_, socket) => socket.destroy())
  await new Promise((resolve, reject) => proxy.once('error', reject).listen(0, '127.0.0.1', resolve))
  let refreshes = 0
  const download = Promise.withResolvers()
  const original = Object.getOwnPropertyDescriptor(ses, 'fetch')
  try {
    checks.initial = await content(settings, 'No list downloaded')
    checks.settingsOnly = await invoke('browser.threatList', 'status').then(() => false, () => true)
    const now = new Date().toUTCString().slice(5, 22)
    const list = ['# Title: HaGeZi\'s Threat Intelligence Feeds - mini version', '# Last modified: ' + now + ' UTC', '# Number of entries: 1000', 'listed.test',
      ...Array.from({ length: 999 }, (_, i) => 'synthetic-' + i + '.test')].join('\n')
    const provider = 'https://raw.githubusercontent.com/hagezi/dns-blocklists/main/wildcard/tif.mini-onlydomains.txt'
    const fetch = async (url, options) => {
      if (url !== provider || options.credentials !== 'omit' || !options.bypassCustomProtocolHandlers) throw Error('Unexpected download')
      refreshes++
      if (refreshes === 1) await download.promise
      return new Response(refreshes === 1 ? list : 'invalid provider response')
    }
    Object.defineProperty(ses, 'fetch', { configurable: true, value: fetch })
    const rules = '127.0.0.1:' + proxy.address().port
    await invoke('settings.update', { httpsFirst: false, proxy: { mode: 'manual', server: rules } })
    await until(async () => (await ses.resolveProxy('http://listed.test/')).includes(rules), 'loopback proxy')
    await button('Download list')
    await until(() => refreshes === 1, 'pending list download')
    const observer = await open('openarc://browser-settings/privacy/security')
    checks.peerBusy = await content(observer, 'Downloading…') && await read(observer, '[...document.querySelectorAll("button:disabled")].some(b=>b.textContent.trim()==="Downloading…")')
    download.resolve()
    checks.peerReady = await content(observer, 'Refresh list') && (await body(observer)).includes('On ·')
    const id = Object.values((await state()).tabs).find(tab => tab.webContentsId === settings.id).id
    await invoke('tab.activate', { tabId: id })
    checks.refresh = await content(settings, 'Refresh list') && refreshes === 1
    await capture(settings, 'local-list')
    const win = BaseWindow.getAllWindows().find(w => w.contentView.children.some(view => view.webContents === shell))
    const size = win.getSize()
    win.setSize(...win.getMinimumSize())
    const geometry = await until(() => read(settings, `(() => {
      if (innerWidth >= 640 || innerHeight > 480 || !document.querySelector('header button[aria-label="Main menu"]')) return
      const refresh = [...document.querySelectorAll('button')].find(b => b.textContent.trim() === 'Refresh list')
      const row = refresh?.parentElement.parentElement
      const summary = row?.querySelector('[role=status]')
      if (!summary) return
      row.scrollIntoView({block:'center'})
      const range = document.createRange()
      range.selectNodeContents(summary)
      const text = range.getBoundingClientRect()
      const actions = refresh.parentElement.getBoundingClientRect()
      const buttons = Array.from(row.querySelectorAll('button'), b => b.getBoundingClientRect())
      return {
        visible: buttons.length === 2 && buttons.every(b => b.left >= 0 && b.right <= innerWidth && b.top >= 0 && b.bottom <= innerHeight && b.width > 0),
        label: text.width > 0 && (innerWidth < 520 ? text.bottom <= actions.top : text.right <= actions.left) && row.scrollWidth <= row.clientWidth + 1
      }
    })()`), 'compact settings controls')
    checks.compactButtons = geometry.visible
    checks.compactSummary = geometry.label
    await capture(settings, 'local-list-compact')
    win.setSize(...size)
    await wait(180)
    await button('Refresh list')
    checks.providerFailure = await content(settings, 'Couldn’t download a valid list') && refreshes === 2
    const target = 'http://sub.listed.test/report?private=1#summary'
    const page = await open(target)
    checks.block = await content(page, 'Dangerous site') && !hits.some(value => value.includes('sub.listed.test'))
    checks.hostOnly = (await body(page)).includes('sub.listed.test') && !(await body(page)).includes('private=1')
    checks.default = !(await body(page)).includes('Visit this unsafe site once')
    await capture(page, 'domain-warning')
    await action(page, 'advanced')
    checks.advanced = await content(page, 'Visit this unsafe site once')
    await read(page, 'document.querySelector("[data-action=continue]").click()')
    await wait(120)
    checks.ignoreSyntheticClick = !hits.some(value => value.includes('sub.listed.test'))
    await action(page, 'continue')
    checks.singleVisit = await content(page, 'Local document') && hits.filter(value => value === 'GET sub.listed.test/report').length === 1
    page.reload()
    checks.reload = await content(page, 'Dangerous site') && hits.filter(value => value === 'GET sub.listed.test/report').length === 1
    const different = await open('http://unlisted.test/')
    checks.unrelated = await content(different, 'Local document')
    await different.loadURL('http://unlisted.test/redirect').catch(() => {})
    checks.redirect = await content(different, 'Dangerous site') && !hits.includes('GET listed.test/final')
    await action(different, 'back')
    checks.back = await content(different, 'Local document')
    await read(different, '(()=>{const f=document.createElement("form");f.action="http://listed.test/login";f.method="post";document.body.append(f);f.submit()})()')
    await content(different, 'Dangerous site')
    await action(different, 'advanced')
    checks.noFormReplay = await content(different, 'won’t resubmit') && !hits.includes('POST listed.test/login') && await read(different, '!document.querySelector("[data-action=continue]")')
    await invoke('tab.activate', { tabId: id })
    await button('Remove')
    checks.remove = await content(settings, 'No list downloaded') && refreshes === 2
    checks.peerRemoved = await content(observer, 'No list downloaded')
    checks.disabled = await content(await open(target), 'Local document')
    return { checks, failed: Object.keys(checks).filter(key => !checks[key]) }
  } finally {
    download.resolve()
    original ? Object.defineProperty(ses, 'fetch', original) : Reflect.deleteProperty(ses, 'fetch')
    proxy.closeAllConnections()
    proxy.close()
    await invoke('settings.update', { proxy: initial.settings.proxy, httpsFirst: initial.settings.httpsFirst })
  }
}
