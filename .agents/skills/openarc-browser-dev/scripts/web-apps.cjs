// Exercise a loopback site's own worker and offline fallback. No installation, OS handoff or background push.
module.exports = async (req, dir) => {
  const { app, webContents, nativeImage } = req('electron')
  if (app.isPackaged || process.env.OA_TEST_WINDOW !== 'desktop' || !app.commandLine.hasSwitch('user-data-dir') || !app.commandLine.hasSwitch('use-mock-keychain')) throw Error('Requires isolated development profile and mock Keychain')
  const shell = webContents.getAllWebContents().find(w => w.getURL().startsWith('openarc://ui/?view=shell'))
  const invoke = (owner, ...args) => owner.executeJavaScript('window.openarc.invoke(...' + JSON.stringify(args) + ')')
  const act = (...args) => invoke(shell, ...args)
  const initial = await act('state.get')
  if (initial.profiles.length !== 1 || Object.keys(initial.tabs).length) throw Error('Start with one empty profile')
  const wait = ms => new Promise(resolve => setTimeout(resolve, ms))
  const until = async (test, name) => {
    for (let i = 0; i < 160; i++) {
      const value = await test()
      if (value) return value
      await wait(50)
    }
    throw Error('Timed out waiting for ' + name)
  }
  const open = async (url, owner = shell) => {
    const tabId = await invoke(owner, 'tab.new', { url })
    const wc = await until(async () => webContents.fromId((await invoke(owner, 'state.get')).tabs[tabId]?.webContentsId ?? -1), 'web contents')
    await until(() => wc.getURL() === url && !wc.isLoadingMainFrame(), 'tab ' + url)
    return {
      tabId, wc, run: js => wc.executeJavaScript(js),
      close: async () => {
        await invoke(owner, 'tab.close', { tabId })
        await until(() => wc.isDestroyed(), 'tab closure')
      }
    }
  }
  let revision = 1
  let disconnect = false
  let disconnected = 0
  const manifest = {
    name: 'OpenArc offline fixture', short_name: 'OA Fixture', id: '/app/',
    start_url: '/app/start', scope: '/app/', display: 'standalone',
    icons: [192, 512].map(size => ({ src: '/app/' + size + '.png', sizes: size + 'x' + size, type: 'image/png' }))
  }
  const server = req('node:http').createServer((request, response) => {
    const path = request.url
    if (disconnect && path.startsWith('/app/')) {
      disconnected++
      return request.socket.destroy()
    }
    const send = (type, body) => response.writeHead(200, { 'Content-Type': type, 'Cache-Control': 'no-store' }).end(body)
    if (path === '/app/manifest.webmanifest') return send('application/manifest+json', JSON.stringify(manifest))
    if (manifest.icons.some(icon => path === icon.src)) {
      const size = Number.parseInt(path.slice(5))
      return send('image/png', nativeImage.createFromBitmap(Buffer.alloc(size * size * 4, 255), { width: size, height: size }).toPNG())
    }
    if (path === '/app/sw.js') {
      if (!revision) return response.writeHead(503).end()
      return send('application/javascript', `
        const revision = ${revision}
        const key = 'oa-' + revision
        self.addEventListener('install', e => e.waitUntil(caches.open(key).then(cache => cache.addAll(['/app/offline', '/app/content']))))
        self.addEventListener('activate', e => e.waitUntil((async () => {
          for (const name of await caches.keys()) if (name.startsWith('oa-') && name !== key) await caches.delete(name)
          await clients.claim()
        })()))
        self.addEventListener('message', e => {
          if (e.data === 'activate') return e.waitUntil(self.skipWaiting())
          e.ports[0].postMessage({ revision, privileged: !!(self.openarc || self.require || self.process?.versions?.electron || self.chrome?.runtime?.id) })
        })
        self.addEventListener('fetch', e => {
          const url = new URL(e.request.url)
          if (url.origin !== location.origin || !url.pathname.startsWith('/app/') || e.request.method !== 'GET') return
          if (url.pathname === '/app/version') return e.respondWith(new Response(String(revision)))
          if (e.request.mode === 'navigate') e.respondWith(fetch(e.request).catch(() => caches.match('/app/offline', { cacheName: key })))
          else if (url.pathname === '/app/content') e.respondWith(caches.match(e.request, { cacheName: key }))
        })
      `)
    }
    if (path === '/app/content') return send('text/plain', 'cached-' + revision)
    if (path === '/app/start' || path === '/app/unavailable' || path === '/app/offline' || path === '/outside') {
      const title = path === '/app/offline' ? 'Offline ' + revision : 'Online'
      return send('text/html', `<!doctype html><title>${title}</title>
        <link rel="manifest" href="/app/manifest.webmanifest">
        <style>body{font:20px system-ui;padding:10%;color:#234}</style>
        <h1>${title}</h1><p id="result"></p>
        <script>
          window.prompts = 0
          window.addEventListener('beforeinstallprompt', event => { event.preventDefault(); window.prompts++ })
          if (document.title.startsWith('Offline')) fetch('/app/content').then(res => res.text()).then(data => document.querySelector('#result').innerText = data)
        </script>`)
    }
    response.writeHead(404).end()
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const base = 'http://127.0.0.1:' + server.address().port
  const start = base + '/app/start'
  const checks = {}
  const samples = {}
  const currentVersion = page => page.run("fetch('/app/version').then(r => r.text())")
  const pristine = page => page.run(`(async () => !navigator.serviceWorker.controller && !await navigator.serviceWorker.getRegistration('/app/') && !(await caches.keys()).length)()`)
  try {
    const first = await open(start)
    samples.exposure = await first.run(`({
      launchQueue: !!window.launchQueue, installMethod: typeof navigator.install, relatedApps: typeof navigator.getInstalledRelatedApps,
      beforeInstallPromptEvent: typeof BeforeInstallPromptEvent, browser: matchMedia('(display-mode: browser)').matches,
      standalone: matchMedia('(display-mode: standalone)').matches
    })`)
    checks.browserDisplayMode = samples.exposure.browser && !samples.exposure.standalone
    checks.emptyProfile = await pristine(first)
    first.wc.debugger.attach('1.3')
    try {
      const data = await first.wc.debugger.sendCommand('Page.getAppManifest').catch(e => ({ failure: e.message }))
      samples.manifest = { failure: data.failure, found: !!data.data, errors: data.errors?.map(error => error.message) }
      checks.parsedManifest = !!data.data && JSON.parse(data.data).name === manifest.name && data.url === base + '/app/manifest.webmanifest'
      samples.installability = await first.wc.debugger.sendCommand('Page.getInstallabilityErrors').catch(e => ({ failure: e.message }))
    } finally {
      first.wc.debugger.detach()
    }
    checks.registered = await first.run(`navigator.serviceWorker.register('/app/sw.js', { updateViaCache: 'none' }).then(reg => {
      window.reg = reg
      return reg.scope === location.origin + '/app/'
    })`)
    await until(() => first.run("navigator.serviceWorker.controller?.state === 'activated'"), 'controlled page')
    samples.controller = await first.run(`new Promise((resolve, reject) => {
      const ch = new MessageChannel()
      const timer = setTimeout(() => reject(Error('No worker reply')), 3000)
      ch.port1.onmessage = e => { clearTimeout(timer); ch.port1.close(); resolve(e.data) }
      navigator.serviceWorker.controller.postMessage('probe', [ch.port2])
    })`)
    checks.isolatedWorker = samples.controller.revision === 1 && samples.controller.privileged === false
    checks.controlsPage = await currentVersion(first) === '1'
    const other = await open(base + '/outside')
    checks.scope = await other.run('!navigator.serviceWorker.controller') && await currentVersion(other) === ''
    await other.close()
    const second = await open(start)
    checks.newTabControlled = await currentVersion(second) === '1'
    revision = 0
    checks.updateRejected = await first.run('reg.update().then(() => false, () => true)')
    checks.originalSurvives = await currentVersion(second) === '1'
    revision = 2
    await first.run('reg.update().then(() => true)')
    await until(() => first.run("reg.waiting?.state === 'installed'"), 'waiting update')
    checks.heldUntilActivation = await currentVersion(first) === '1' && await currentVersion(second) === '1'
    // Chromium waits for the outgoing worker to run out of work. Polling /version
    // during skipWaiting can keep dispatching fetch events to that very worker.
    const clients = [first, second]
    await Promise.all(clients.map(page => page.run(`(() => {
      const workers = navigator.serviceWorker
      const previous = workers.controller
      workers.addEventListener('controllerchange', () => {
        window.replaced = !!previous && !!workers.controller && workers.controller !== previous
      }, { once: true })
    })()`)))
    await first.run("reg.waiting.postMessage('activate')")
    await until(async () => (await Promise.all(clients.map(page => page.run('window.replaced')))).every(Boolean), 'worker replacement')
    await until(() => first.run("reg.active?.state === 'activated' && !reg.waiting"), 'completed activation')
    samples.versions = await Promise.all(clients.map(currentVersion))
    checks.bothClientsUpdated = samples.versions.every(version => version === '2')
    samples.caches = await first.run("caches.keys()")
    checks.replacedWorker = samples.caches.join() === 'oa-2'
    samples.beforeInstallEvents = await first.run('window.prompts')
    const workers = first.wc.session.serviceWorkers
    const running = () => Object.entries(workers.getAllRunning()).find(([, worker]) => worker.scope === base + '/app/')
    const [localVersion] = await until(running, 'active service worker')
    first.wc.debugger.attach('1.3')
    try {
      await first.wc.debugger.sendCommand('ServiceWorker.enable')
      await first.wc.debugger.sendCommand('ServiceWorker.stopWorker', { versionId: localVersion })
      await until(() => !running(), 'worker shutdown')
    } finally {
      first.wc.debugger.detach()
    }
    checks.stoppedWorkerRestarts = await currentVersion(second) === '2' && !!running()
    await second.close()
    await first.close()
    const settings = await open('openarc://browser-settings/privacy/content/all')
    const listed = () => invoke(settings.wc, 'browser.sites').then(sites => sites.some(site => site.domain === '127.0.0.1'))
    await invoke(settings.wc, 'browser.clearData', { range: 'all', history: true, archive: true, cookies: false, cache: true })
    checks.closedSiteAfterHistoryClear = await listed()
    disconnect = true
    const offline = await open(base + '/app/unavailable')
    await until(() => offline.run("document.querySelector('#result')?.innerText === 'cached-2'"), 'offline content')
    checks.fallback = disconnected > 0 && offline.wc.getTitle() === 'Offline 2'
    checks.offlineAddress = (await act('state.get')).tabs[offline.tabId]?.url === base + '/app/unavailable'
    if (dir) req('node:fs').writeFileSync(dir + '/offline.png', await require('./capture-view.cjs')(offline.wc))
    disconnect = false
    offline.wc.reload()
    await until(() => !offline.wc.isLoadingMainFrame() && offline.wc.getTitle() !== 'Offline 2', 'online reload')
    checks.onlineReload = !offline.wc.isCrashed() && offline.wc.getTitle() === 'Online' && offline.wc.getURL() === base + '/app/unavailable'
    await offline.close()
    const { shell: privateShell } = await require('./open-test-window.cjs')(req, 'incognito', () => act('app.newWindow', { incognito: true }))
    const privatePage = await open(start, privateShell)
    checks.privateIsolation = !privatePage.wc.session.isPersistent() && await pristine(privatePage)
    const privateEntry = await privatePage.run("caches.open('private-marker').then(() => true)")
    const profileId = await act('profile.new', { name: 'Offline isolation' })
    await act('space.new', { profileId, name: 'Offline test' })
    const work = await open(start)
    checks.namedProfileIsolation = work.wc.session !== settings.wc.session && await pristine(work)
    await work.run("caches.open('work-marker').then(() => true)")
    await act('space.activate', { spaceId: initial.spaces[0].id })
    checks.closedOriginListed = await listed()
    await invoke(settings.wc, 'browser.deleteSite', { domain: '127.0.0.1' })
    const cleared = await open(start)
    checks.clearedWorkerAndCache = await pristine(cleared)
    checks.privateUnaffected = privateEntry && await privatePage.run("caches.has('private-marker')")
    checks.namedProfileUnaffected = await work.run("caches.has('work-marker')")
    return { checks, samples, failed: Object.keys(checks).filter(key => !checks[key]) }
  } finally {
    server.close()
    server.closeAllConnections()
  }
}
