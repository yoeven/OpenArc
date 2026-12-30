// A network extension registering at navigation start can leave Chromium waiting for a request it never sent.
module.exports = async (req, dir) => {
  const { app, webContents } = req('electron')
  if (app.isPackaged || !app.commandLine.hasSwitch('oa-isolated-test') || !process.env.OA_TEST_WINDOW ||
      app.commandLine.getSwitchValue('proxy-server') !== 'http://127.0.0.1:1') throw Error('Requires an isolated loopback-only development instance')
  const shell = webContents.getAllWebContents().find(w => w.getURL().includes('view=shell'))
  const act = (...args) => shell.executeJavaScript('window.openarc.invoke(...' + JSON.stringify(args) + ')')
  const state = () => act('state.get')
  const initial = await state()
  if (Object.keys(initial.tabs).length || initial.profiles.length !== 1) throw Error('Start in an empty profile')
  const owner = Object.keys(initial.windows).find(id => initial.windows[id].kind === 'main')
  const fs = req('node:fs')
  const path = req('node:path')
  const requests = []
  const marked = new Map()
  const server = req('node:http').createServer((request, response) => {
    requests.push(request.url)
    marked.set(request.url, marked.get(request.url) || request.headers['x-marked'] === '1')
    const script = { '/worker.js': `fetch('/worker')`, '/shared.js': `fetch('/shared')`, '/service.js': `fetch('/service')` }[request.url]
    response.writeHead(200, { 'Content-Type': script ? 'text/javascript' : 'text/html', 'Cache-Control': 'no-store' })
    if (script) return response.end(script)
    if (request.url === '/marked') return response.end(`<!doctype html><title>Marked</title><img src=/image.png><iframe src=/frame></iframe>
      <a id=save download href=/save>Save</a>
      <script>fetch('/page'); new Worker('/worker.js'); new SharedWorker('/shared.js'); navigator.serviceWorker.register('/service.js')</script>`)
    response.end('<!doctype html><title>Extension navigation</title><p>Local navigation test</p>')
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const base = 'http://127.0.0.1:' + server.address().port
  const checks = {}
  try {
    const other = await act('tab.new', { url: 'about:blank' })
    const tabId = await act('tab.new', { url: base + '/initial' })
    const page = webContents.fromId((await state()).tabs[tabId].webContentsId)
    const at = route => page.getURL() === base + route && !page.isLoading()
    await require('./wait-for-startup.cjs')('extension navigation', () => at('/initial'))
    const extensions = page.session.extensions
    if (extensions.getAllExtensions().length) throw Error('First network extension must still be absent')
    const during = async (name, permission, command, route, options = {}) => {
      const folder = path.join(dir, name)
      fs.mkdirSync(folder)
      fs.writeFileSync(path.join(folder, 'manifest.json'), JSON.stringify({
        name, version: '1', manifest_version: 3, permissions: [permission], host_permissions: ['http://127.0.0.1/*']
      }))
      let registered = false
      let early = false
      let commits = 0
      const loaded = (_event, ext) => { if (ext.name === name) registered = true }
      const starting = event => { if (event.isMainFrame && !registered) early = true }
      const committed = (_event, url) => { if (url === base + route) commits++ }
      extensions.on('extension-loaded', loaded)
      page.on('did-start-navigation', starting)
      page.on('did-navigate', committed)
      let ext
      try {
        const registering = extensions.loadExtension(folder)
        const moving = act(command, { tabId, ...options })
        ;[ext] = await Promise.all([registering, moving])
        const deadline = performance.now() + 3000
        while ((!commits || !at(route)) && performance.now() < deadline) await new Promise(resolve => setTimeout(resolve, 20))
        checks[name + 'Registered'] = registered && !early
        checks[name + 'Committed'] = commits === 1 && at(route)
        if (!checks[name + 'Committed']) throw Error(name + ' stalled with ' + requests.filter(url => url === route).length + ' requests and ' + commits + ' commits')
      } finally {
        page.off('did-start-navigation', starting)
        page.off('did-navigate', committed)
        extensions.off('extension-loaded', loaded)
        if (ext) extensions.removeExtension(ext.id)
      }
    }
    await during('foreground', 'webRequest', 'tab.navigate', '/next', { input: base + '/next' })
    await act('tab.activate', { tabId: other })
    await during('background', 'declarativeNetRequest', 'tab.navigate', '/hidden', { input: base + '/hidden' })
    checks.noReplay = ['/initial', '/next', '/hidden'].every(route => requests.filter(url => url === route).length === 1)
    await during('reload', 'webRequest', 'tab.reload', '/hidden')
    await during('hardReload', 'declarativeNetRequest', 'tab.reload', '/hidden', { hard: true })
    await during('back', 'webRequest', 'tab.back', '/next')
    await during('forward', 'declarativeNetRequest', 'tab.forward', '/hidden')
    checks.focus = (await state()).windows[owner].focusedTabId === other
    checks.history = page.navigationHistory.getAllEntries().map(entry => entry.url).join() === ['/initial', '/next', '/hidden'].map(route => base + route).join()

    // An extension's rules cover what pages, workers and extensions ask for, never what the browser fetches for itself.
    const folder = path.join(dir, 'marker')
    fs.mkdirSync(folder)
    const types = ['main_frame', 'sub_frame', 'stylesheet', 'script', 'image', 'font', 'object', 'xmlhttprequest', 'ping', 'media', 'websocket', 'other']
    fs.writeFileSync(path.join(folder, 'rules.json'), JSON.stringify([{
      id: 1, action: { type: 'modifyHeaders', requestHeaders: [{ header: 'x-marked', operation: 'set', value: '1' }] }, condition: { urlFilter: '|http://127.0.0.1', resourceTypes: types }
    }]))
    fs.writeFileSync(path.join(folder, 'background.js'), `setInterval(() => fetch('${base}/extension'), 500)`)
    fs.writeFileSync(path.join(folder, 'manifest.json'), JSON.stringify({
      name: 'Marker', version: '1', manifest_version: 3, permissions: ['declarativeNetRequestWithHostAccess'], host_permissions: ['http://127.0.0.1/*'],
      background: { service_worker: 'background.js' }, declarative_net_request: { rule_resources: [{ id: 'mark', enabled: true, path: 'rules.json' }] }
    }))
    const { session } = page
    const noDownload = event => event.preventDefault()
    session.prependListener('will-download', noDownload)
    let missed
    const marker = await extensions.loadExtension(folder)
    try {
      const reached = async (...routes) => {
        for (const end = performance.now() + 6000; performance.now() < end && !routes.every(route => marked.has(route));) await new Promise(resolve => setTimeout(resolve, 20))
        return routes.filter(route => marked.get(route) !== true).map(route => route + (marked.has(route) ? ' unmarked' : ' not requested'))
      }
      await act('tab.activate', { tabId })
      // Packaged rules are read after the extension loads.
      for (const end = performance.now() + 6000; performance.now() < end && !marked.get('/ready');) await page.executeJavaScript(`fetch('/ready').then(() => new Promise(done => setTimeout(done, 50)))`)
      await act('tab.navigate', { tabId, input: base + '/marked' })
      missed = await reached('/marked', '/image.png', '/frame', '/page', '/worker.js', '/worker', '/shared.js', '/shared', '/service.js', '/service', '/extension')
      await page.executeJavaScript(`save.click(); navigator.sendBeacon('/beacon'); 0`, true)
      missed.push(...await reached('/save', '/beacon'))
      page.downloadURL(base + '/menu-save')
      missed.push(...await reached('/menu-save'))
      checks.pageRequestsVisible = !missed.length
      await session.fetch(base + '/browser')
      checks.browserRequestHidden = marked.get('/browser') === false
    } finally {
      session.off('will-download', noDownload)
      extensions.removeExtension(marker.id)
    }
    return { checks, requests, missed, failed: Object.keys(checks).filter(key => !checks[key]) }
  } finally {
    server.closeAllConnections()
    server.close()
  }
}
