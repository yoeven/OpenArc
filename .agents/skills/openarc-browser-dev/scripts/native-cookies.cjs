// Global Block needs a launch flag. The private fixture uses the default policy in the same process.
module.exports = async (req, dir, priv) => {
  const { app, webContents } = req('electron')
  if (app.isPackaged || !process.env.OA_TEST_WINDOW || !['oa-isolated-test', 'user-data-dir', 'use-mock-keychain'].every(key => app.commandLine.hasSwitch(key))) throw Error('Isolated Electron only')
  const shell = priv?.shell ?? webContents.getAllWebContents().find(w => w.getURL().includes('view=shell'))
  const invoke = (...args) => shell.executeJavaScript('window.openarc.invoke(...' + JSON.stringify(args) + ')')
  const state = await invoke('state.get')
  if (Object.keys(state.tabs).length || state.settings.thirdPartyCookies !== (priv ? 'incognito' : 'block')) throw Error('Requires an empty profile and the expected cookie policy')
  const until = async (fn, label) => {
    for (let i = 0; i < 125; i++) {
      const result = await fn()
      if (result) return result
      await new Promise(resolve => setTimeout(resolve, 60))
    }
    throw Error('Timed out waiting for ' + label)
  }
  const headers = {}
  const checks = {}
  const samples = {}
  const cookie = name => name + '=yes; SameSite=None; Secure; Path=/'
  const server = req('node:http').createServer((request, response) => {
    const path = request.url
    const markers = (request.headers.cookie ?? '').split(/;\s*/)
    headers[path] = {
      original: markers.includes('oa_original=yes'),
      partitioned: markers.includes('oa_partitioned=yes'),
      writes: ['oa_header', 'oa_script', 'oa_store'].some(name => markers.includes(name + '=yes'))
    }
    response.setHeader('Content-Type', 'text/html')
    response.setHeader('Cache-Control', 'no-store')
    if (path === '/worker.js') {
      response.setHeader('Content-Type', 'text/javascript')
      return response.end("fetch('/worker-echo', { credentials: 'include' }).then(() => postMessage('done'), () => postMessage('failed'))")
    }
    if (path === '/seed') response.setHeader('Set-Cookie', cookie('oa_original'))
    if (path === '/embedded') response.setHeader('Set-Cookie', [cookie('oa_header'), cookie('oa_partitioned') + '; Partitioned'])
    const frame = path === '/seed' ? '/same' : path === '/parent' ? '/embedded' : ''
    const early = path === '/embedded' ? `<script>
      window.beforePaint = Promise.all([document.cookie.includes('oa_original=yes'), cookieStore.get('oa_original').then(Boolean)])
      window.changes = []
      cookieStore.addEventListener('change', event => changes.push(...event.changed.map(item => item.name)))
    </script>` : ''
    response.end('<!doctype html><title>Local storage check</title>' + early + (frame ? '<iframe src="' + child + frame + '"></iframe>' : 'Fixture'))
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const child = 'http://localhost:' + server.address().port
  const parent = 'http://127.0.0.1:' + server.address().port
  const sample = async () => {
    const present = name => document.cookie.split(/;\s*/).includes(name + '=yes')
    const stored = async name => (await cookieStore.get(name))?.value === 'yes'
    return {
      secure: isSecureContext,
      document: present('oa_original'),
      store: await stored('oa_original'),
      partitioned: present('oa_partitioned') && await stored('oa_partitioned'),
      access: await document.hasStorageAccess(),
      writes: ['oa_header', 'oa_script', 'oa_store'].some(present) || (await Promise.all(['oa_header', 'oa_script', 'oa_store'].map(stored))).some(Boolean)
    }
  }
  const inspect = frame => frame.executeJavaScript('(' + sample.toString() + ')()')
  const intact = (data, path) => data.secure && data.document && data.store && data.access && headers[path]?.original
  try {
    const id = await invoke('tab.new', { url: child + '/seed' })
    const page = await until(async () => webContents.fromId((await invoke('state.get')).tabs[id]?.webContentsId ?? -1), 'tab')
    checks.partitionType = page.session.isPersistent() === !priv
    const frame = path => until(() => !page.isLoading() && page.mainFrame.frames.find(f => f.url === child + path), path)
    const same = await frame('/same')
    samples.first = await inspect(page.mainFrame)
    samples.same = await inspect(same)
    checks.firstParty = samples.first.secure && samples.first.document && samples.first.store && samples.first.access
    checks.sameSite = intact(samples.same, '/same')
    await page.loadURL(parent + '/parent')
    const other = await frame('/embedded')
    samples.beforePaint = await other.executeJavaScript('window.beforePaint')
    checks.firstScript = samples.beforePaint.join() === 'false,false'
    samples.embedded = await inspect(other)
    checks.crossSite = page.mainFrame.origin === parent && other.origin === child && samples.embedded.secure
    checks.blockedRequest = headers['/embedded']?.original === false
    checks.blockedDocument = !samples.embedded.document
    checks.blockedStore = !samples.embedded.store
    checks.blockedAccess = !samples.embedded.access
    checks.silentRefusal = await other.executeJavaScript("document.requestStorageAccess().then(() => false, error => error.name === 'NotAllowedError')")
    await other.executeJavaScript(`(async () => {
      document.cookie = 'oa_script=yes; SameSite=None; Secure; Path=/'
      await cookieStore.set({ name: 'oa_store', value: 'yes', sameSite: 'none', path: '/' }).catch(() => {})
      await fetch('/echo', { credentials: 'include' })
    })()`)
    samples.afterWrite = await inspect(other)
    checks.blockedWrites = !samples.afterWrite.writes && headers['/echo']?.writes === false && !headers['/echo'].original
    checks.partitioned = samples.afterWrite.partitioned && headers['/echo']?.partitioned === true
    await page.session.cookies.set({ url: child + '/seed', name: 'oa_changed', value: 'yes', sameSite: 'no_restriction', secure: true, path: '/' })
    await other.executeJavaScript("cookieStore.set({ name: 'oa_part_change', value: 'yes', sameSite: 'none', partitioned: true })")
    await until(() => other.executeJavaScript("window.changes.includes('oa_part_change')"), 'partitioned change')
    samples.changes = await other.executeJavaScript('window.changes')
    checks.changeIsolation = samples.changes.join() === 'oa_part_change'
    const worker = await other.executeJavaScript(`new Promise(resolve => {
      const w = new Worker('/worker.js')
      const finish = value => { w.terminate(); resolve(value) }
      w.onmessage = e => finish(e.data)
      w.onerror = () => finish('error')
      setTimeout(() => finish('timeout'), 3000)
    })`)
    samples.worker = [worker, headers['/worker.js'], headers['/worker-echo']]
    checks.worker = worker === 'done' && ['/worker.js', '/worker-echo'].every(key => headers[key]?.partitioned && !headers[key].original && !headers[key].writes)
    if (priv) {
      await invoke('site.devtools', { tabId: id, panel: 'network' })
      await until(() => page.isDevToolsOpened() && !page.devToolsWebContents?.isLoading(), 'private Network panel')
      for (const phase of ['opened', 'closed']) {
        if (phase === 'closed') {
          page.closeDevTools()
          await until(() => !page.isDevToolsOpened() && !page.devToolsWebContents, 'close private DevTools')
        }
        const data = await inspect(other)
        const path = '/devtools-' + phase
        await other.executeJavaScript("fetch('" + path + "', { credentials: 'include' }).then(r => r.ok)")
        checks[phase + 'DevTools'] = !data.document && !data.store && data.partitioned && headers[path]?.partitioned && !headers[path].original
      }
    }
    await page.loadURL(child + '/return')
    samples.returned = await inspect(page.mainFrame)
    checks.firstPartyPreserved = intact(samples.returned, '/return')
    checks.noWriteThrough = !samples.returned.writes && headers['/return']?.writes === false
    checks.partitionSeparate = !samples.returned.partitioned && headers['/return']?.partitioned === false
    const info = () => invoke('browser.info')
    checks.nativeMode = (await info()).nativeCookieBlocking === !priv
    if (priv) return { checks, samples, failed: Object.keys(checks).filter(key => !checks[key]) }
    const prefs = await invoke('tab.new', { url: 'openarc://browser-settings/privacy/cookies' })
    const settings = await until(async () => webContents.fromId((await invoke('state.get')).tabs[prefs]?.webContentsId ?? -1), 'settings')
    const read = expression => settings.executeJavaScript(expression)
    const radios = 'document.querySelectorAll("main [role=radio]")'
    const pending = '[...document.querySelectorAll("main button")].some(b => b.innerText === "Relaunch")'
    await until(() => read(radios + '.length === 2'), 'cookie controls')
    checks.blockSelected = await read(radios + '[1].getAttribute("aria-checked") === "true" && !' + pending)
    await read(radios + '[0].click()')
    await until(() => read(pending), 'pending relaunch notice')
    checks.indicatesRestart = (await info()).nativeCookieBlocking === true && (await invoke('state.get')).settings.thirdPartyCookies === 'incognito'
    if (dir) req('node:fs').writeFileSync(dir + '/relaunch.png', await require('./capture-view.cjs')(settings))
    await read(radios + '[1].click()')
    checks.cancelRelaunch = await until(() => read('!' + pending + ' && ' + radios + '[1].getAttribute("aria-checked") === "true"'), 'original mode')
    return { checks, samples, failed: Object.keys(checks).filter(key => !checks[key]) }
  } finally {
    server.close()
    server.closeAllConnections()
  }
}
