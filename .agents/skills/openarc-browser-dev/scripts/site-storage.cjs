// Isolated profile only. Real Chromium storage, disposable loopback pages and synthetic cookies.
module.exports = async (req) => {
  const { app, webContents } = req('electron')
  if (app.isPackaged || !process.env.OA_TEST_WINDOW || !app.commandLine.hasSwitch('user-data-dir') || !globalThis.__prompts) throw Error('Requires disposable development profile')
  const shell = webContents.getAllWebContents().find(wc => wc.getURL().includes('view=shell'))
  const invoke = (wc, ...args) => wc.executeJavaScript('window.openarc.invoke(...' + JSON.stringify(args) + ')')
  const act = (...args) => invoke(shell, ...args)
  const state = await act('state.get')
  if (Object.keys(state.tabs).length || state.profiles.length !== 1) throw Error('Requires clean profile')
  const wait = ms => new Promise(done => setTimeout(done, ms))
  const until = async (fn, label, attempts = 80) => {
    for (let i = 0; i < attempts; i++) {
      const value = await fn()
      if (value) return value
      await wait(60)
    }
    throw Error('Timed out waiting for ' + label)
  }
  // Hold one real preload reply. Unrelated page IPC and concurrent storage checks still run.
  const pauseStorage = (wc, match = () => true) => {
    const ipc = wc.ipc
    const emit = ipc.emit
    const own = Object.hasOwn(ipc, 'emit')
    let resume
    ipc.emit = function (channel, ...args) {
      if (channel !== 'openarc-storage' || resume || !match(args[2])) return emit.call(this, channel, ...args)
      resume = () => emit.call(this, channel, ...args)
      return true
    }
    return {
      pending: () => until(() => resume, 'storage reply'),
      release() {
        if (own) ipc.emit = emit
        else delete ipc.emit
        const send = resume
        resume = undefined
        return send?.()
      }
    }
  }
  const open = async (url, owner = shell) => {
    const tabId = await invoke(owner, 'tab.new', { url })
    const wc = await until(async () => webContents.fromId((await invoke(owner, 'state.get')).tabs[tabId]?.webContentsId ?? -1), 'tab')
    // A fresh profile can wait five seconds for its extensions before the first load starts.
    if (url === settings) await until(() => wc.getURL().startsWith(url) && !wc.isLoading(), url)
    else await until(() => wc.getURL() === url && wc.getTitle() === 'Storage fixture' && !wc.isLoading(), url, 200)
    return {
      tabId, wc, run: expr => wc.executeJavaScript(expr),
      close: async () => {
        await invoke(owner, 'tab.close', { tabId })
        await until(() => wc.isDestroyed(), 'tab close')
      }
    }
  }
  const serve = (_q, response) => {
    if (_q.url === '/redirect') {
      response.writeHead(302, { Location: neighbor + '/redirected' })
      return response.end()
    }
    const frames = _q.url.startsWith('/frames') ? '; frame-src ' + frameOrigin + ' ' + neighbor : ''
    response.writeHead(200, { 'Content-Type': 'text/html', 'Cache-Control': 'no-store', 'Content-Security-Policy': "default-src 'none'" + frames })
    response.end('<title>Storage fixture</title>')
  }
  const server = req('node:http').createServer(serve)
  const sibling = req('node:http').createServer(serve)
  await Promise.all([server, sibling].map(listener => new Promise(done => listener.listen(0, '127.0.0.1', done))))
  const domain = '127.0.0.1'
  const origin = 'http://' + domain + ':' + server.address().port
  const frameOrigin = 'http://' + domain + ':' + sibling.address().port
  const neighbor = origin.replace(domain, 'localhost')
  const embed = async (parent, url) => {
    await parent.executeJavaScript(`new Promise(done => {
      const frame = document.createElement('iframe')
      frame.onload = () => done(true)
      frame.src = ${JSON.stringify(url)}
      document.body.append(frame)
    })`)
    return until(() => parent.frames.find(f => f.url === url), 'embedded fixture')
  }
  const settings = 'openarc://browser-settings/privacy/content/all'
  const local = 'localStorage.getItem("marker")'
  const transient = 'sessionStorage.getItem("transient")'
  const write = (page, marker) => page.run('localStorage.setItem("marker",' + JSON.stringify(marker) + ')')
  const seedTransient = (page) => page.run('sessionStorage.setItem("transient","value")')
  const checks = {}
  try {
    const first = await open(origin + '/first')
    const ses = first.wc.session
    const fs = req('node:fs')
    const file = req('node:path').join(ses.storagePath, 'Local Storage', 'openarc-origins.json')
    const recorded = () => fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : []
    const ui = await open(settings)
    const cmd = (...args) => invoke(ui.wc, ...args)
    const listed = async (owner = ui.wc, host = domain) => (await invoke(owner, 'browser.sites')).find(entry => entry.domain === host)
    const clearVisits = () => cmd('browser.clearData', { range: 'all', history: true, archive: true, cookies: false, cache: false })
    await seedTransient(first)
    checks.sessionOnly = (await listed())?.cookies === 0
    await wait(300)
    checks.sessionNotIndexed = !recorded().length
    await cmd('browser.deleteSite', { domain })
    await first.wc.loadURL(origin + '/transient')
    checks.sessionRemoved = await first.run(transient) === null
    await write(first, 'regular')
    checks.localOnly = (await listed())?.cookies === 0
    await until(() => recorded().includes(origin), 'live local storage')
    checks.liveLocalOnly = recorded().join() === origin
    await first.close()
    await cmd('browser.deleteSite', { domain })
    const second = await open(origin + '/second')
    checks.closedPort = await second.run(local) === null
    await write(second, 'local only')
    await second.wc.loadURL(origin + '/same-origin')
    await second.close()
    await clearVisits()
    checks.noLocalVisit = !(await act('history.list', {})).some(v => v.url.startsWith(origin)) && !(await act('state.get')).archive.some(entry => entry.url.startsWith(origin))
    checks.closedLocalOnly = (await listed())?.cookies === 0
    await cmd('browser.deleteSite', { domain })
    checks.closedLocalAbsent = !(await listed())
    const parent = await open(origin + '/frames')
    const child = await embed(parent.wc.mainFrame, frameOrigin + '/child')
    await child.executeJavaScript('sessionStorage.setItem("transient","iframe")')
    checks.frameSessionOnly = (await listed())?.cookies === 0
    await child.executeJavaScript('sessionStorage.clear()')
    checks.frameSessionCleared = !(await listed()) && !recorded().includes(frameOrigin)
    await child.executeJavaScript('localStorage.setItem("marker","iframe")')
    checks.frameLive = (await listed())?.cookies === 0
    await until(() => recorded().includes(frameOrigin), 'embedded local storage')
    await child.executeJavaScript('localStorage.clear()')
    checks.frameSelfClear = !(await listed())
    await until(() => !recorded().includes(frameOrigin), 'embedded self-clear')
    await child.executeJavaScript('localStorage.setItem("marker","iframe")')
    await parent.close()
    await clearVisits()
    await until(() => recorded().includes(frameOrigin), 'closed embedded local storage')
    checks.frameOnly = recorded().join() === frameOrigin && (await listed())?.cookies === 0
    const partitioned = await open(origin + '/frames-parent')
    const cross = await embed(partitioned.wc.mainFrame, neighbor + '/frames-cross-site')
    const nested = await embed(cross, frameOrigin + '/nested')
    let sampledThirdParty = false
    for (const frame of [cross, nested]) {
      const send = frame.send.bind(frame)
      frame.send = (channel, ...args) => {
        if (channel === 'openarc-check-frame-storage') sampledThirdParty = true
        send(channel, ...args)
      }
    }
    await partitioned.close()
    await clearVisits()
    checks.framePartitionBoundary = !sampledThirdParty && recorded().join() === frameOrigin && (await listed())?.cookies === 0
    await cmd('browser.deleteSite', { domain })
    checks.frameRemoved = !(await listed()) && !recorded().includes(frameOrigin)
    const embeddedAgain = await open(origin + '/frames-reopened')
    const erased = await embed(embeddedAgain.wc.mainFrame, frameOrigin + '/reopened')
    checks.frameErased = await erased.executeJavaScript(local) === null
    await embeddedAgain.close()
    const canceled = await open(origin + '/cancel')
    checks.erasedClosedLocalOnly = await canceled.run(local) === null
    await write(canceled, 'cancel')
    await canceled.wc.executeJavaScript('void (window.onbeforeunload = event => event.preventDefault())', true)
    await act('tab.close', { tabId: canceled.tabId })
    checks.canceledClose = !canceled.wc.isDestroyed() && globalThis.__prompts.some(p => p.message === 'Close this tab?') && await canceled.run(local) === 'cancel' && (await listed())?.cookies === 0
    await canceled.run('window.onbeforeunload = null; localStorage.clear()')
    checks.liveSelfClear = !(await listed())
    await canceled.close()
    checks.closedSelfClear = !(await listed())
    const navigated = await open(origin + '/navigate')
    await write(navigated, 'navigate')
    await navigated.wc.loadURL(neighbor + '/another')
    await write(navigated, 'neighbor')
    await navigated.close()
    await clearVisits()
    checks.originAfterNavigation = (await listed())?.cookies === 0
    await cmd('browser.deleteSite', { domain })
    checks.scopedOriginClear = !(await listed()) && (await listed(ui.wc, 'localhost'))?.cookies === 0
    const deleted = await open(origin + '/deleted')
    checks.erasedNavigatedOrigin = await deleted.run(local) === null
    await deleted.close()
    const kept = await open(neighbor + '/kept')
    checks.neighborKept = await kept.run(local) === 'neighbor'
    await kept.close()
    await act('profile.clearData', { profileId: state.profiles[0].id, what: ['siteData'] })
    checks.profileSiteDataClear = !(await listed(ui.wc, 'localhost'))
    const redirected = await open(origin + '/before-redirect')
    await write(redirected, 'redirect')
    await redirected.wc.loadURL(origin + '/redirect')
    await redirected.close()
    await clearVisits()
    checks.redirectSource = (await listed())?.cookies === 0
    await cmd('browser.deleteSite', { domain })
    const sleeping = await open(origin + '/before-unload')
    checks.redirectSourceErased = await sleeping.run(local) === null
    await write(sleeping, 'unload')
    await act('tab.activate', { tabId: ui.tabId })
    await until(() => recorded().includes(origin), 'hidden tab storage')
    await cmd('browser.deleteSite', { domain })
    checks.hideThenClear = !recorded().length && await sleeping.run(local) === null
    await write(sleeping, 'saved while hidden')
    checks.unloaded = await act('browser.unloadTab', { tabId: sleeping.tabId }) === 1
    await clearVisits()
    checks.unloadedListed = (await listed())?.cookies === 0
    await cmd('browser.deleteSite', { domain })
    await act('tab.close', { tabId: sleeping.tabId })
    checks.unloadedCleared = !recorded().length
    const focusRace = await open(origin + '/refocus')
    await act('tab.activate', { tabId: ui.tabId })
    const ipc = focusRace.wc.ipc
    const focusProbe = pauseStorage(focusRace.wc, sample => sample.transient === undefined)
    try {
      const unload = act('browser.unloadTab', { tabId: focusRace.tabId })
      await focusProbe.pending()
      await act('tab.activate', { tabId: focusRace.tabId })
      const delivered = focusProbe.release()
      checks.refocus = await unload === 0 && delivered && !focusRace.wc.isDestroyed()
    } finally {
      focusProbe.release()
    }
    const listeners = () => ['did-start-navigation', 'render-process-gone', 'destroyed'].map(name => focusRace.wc.listenerCount(name)).join('/')
    const initialListeners = listeners()
    const stalled = pauseStorage(focusRace.wc)
    try {
      const lookup = listed()
      await stalled.pending()
      await lookup
      checks.timeoutCleanup = !ipc.listenerCount('openarc-storage') && listeners() === initialListeners && !stalled.release()
    } finally {
      stalled.release()
    }
    const interrupted = pauseStorage(focusRace.wc)
    try {
      const lookup = listed()
      await interrupted.pending()
      await focusRace.close()
      await lookup
      checks.destroyedCleanup = !ipc.listenerCount('openarc-storage') && !interrupted.release()
    } finally {
      interrupted.release()
    }
    const reopened = await open(origin + '/reopened')
    const quotaOnly = await open(neighbor + '/quota')
    checks.profileSiteDataErased = await quotaOnly.run(local) === null
    await quotaOnly.run("caches.open('quota-only').then(cache => cache.put('/response', new Response('test')))")
    await quotaOnly.close()
    await write(reopened, 'regular')
    await reopened.run(`(async () => {
      await (await caches.open('synthetic')).put('/response', new Response('test'))
      await new Promise((resolve, reject) => {
        const request = indexedDB.open('synthetic', 1)
        request.onsuccess = () => { request.result.close(); resolve() }
        request.onerror = reject
      })
    })()`)
    await reopened.close()
    let rejected = false
    try { await cmd('browser.clearData', { range: 'invalid', history: true }) } catch { rejected = true }
    checks.invalidRange = rejected && (await act('history.list', {})).some(v => v.url.startsWith(origin))
    await clearVisits()
    checks.noRemainingVisit = !(await act('history.list', {})).some(v => v.url.startsWith(origin))
    await wait(500)
    checks.storedWithoutVisit = (await listed())?.cookies === 0
    checks.quotaOnly = (await listed(ui.wc, 'localhost'))?.cookies === 0
    const profileId = await act('profile.new', { name: 'Incognito' })
    await act('space.new', { profileId, name: 'Storage fixture' })
    const other = await open(origin + '/other')
    checks.secondProfile = (await act('state.get')).tabs[other.tabId]?.profileId === profileId && other.wc.session !== ses && other.wc.session.isPersistent()
    checks.initialIsolation = await other.run(local) === null
    await write(other, 'other')
    await seedTransient(other)
    const otherSettings = await open(settings)
    checks.namedProfile = otherSettings.wc.session === other.wc.session && (await invoke(otherSettings.wc, 'browser.info')).profileId === profileId
    checks.closedProfileIsolation = !(await listed(otherSettings.wc, 'localhost'))
    const otherClosed = await open(neighbor + '/closed')
    await write(otherClosed, 'other')
    await otherClosed.close()
    checks.closedProfileListed = (await listed(otherSettings.wc, 'localhost'))?.cookies === 0
    const otherSession = other.wc.session
    await otherSession.cookies.set({ url: origin, name: 'fixture', value: 'other' })
    await act('space.activate', { spaceId: state.spaces[0].id })
    const { shell: privateShell } = await require('./open-test-window.cjs')(req, 'incognito', () => act('app.newWindow', { incognito: true }))
    const privatePage = await open(origin + '/private', privateShell)
    const privateSettings = await open(settings, privateShell)
    checks.privateIsolation = !privatePage.wc.session.isPersistent() && await privatePage.run(local) === null
    checks.privateSettings = (await invoke(privateSettings.wc, 'browser.info')).profileId === null
    checks.privateDiskUsageHidden = (await invoke(privateSettings.wc, 'browser.storageUsage')) === null
    checks.closedPrivateIsolation = !(await listed(privateSettings.wc, 'localhost'))
    const privateClosed = await open(neighbor + '/closed', privateShell)
    await write(privateClosed, 'private only')
    await privateClosed.close()
    checks.closedPrivateListed = (await listed(privateSettings.wc, 'localhost'))?.cookies === 0
    await invoke(privateSettings.wc, 'browser.deleteSite', { domain: 'localhost' })
    checks.closedPrivateAbsent = !(await listed(privateSettings.wc, 'localhost')) && !!(await listed(otherSettings.wc, 'localhost')) && !!(await listed(ui.wc, 'localhost'))
    const privateAgain = await open(neighbor + '/reopened', privateShell)
    checks.closedPrivateErased = await privateAgain.run(local) === null
    const putPrivateCache = async page => {
      await page.run("caches.open('private-only').then(cache => cache.put('/response', new Response('test')))")
      await until(() => page.run('navigator.storage.estimate().then(s => s.usage > 0)'), 'private cache usage')
    }
    await putPrivateCache(privateAgain)
    await privateAgain.close()
    checks.closedPrivateQuota = (await listed(privateSettings.wc, 'localhost'))?.cookies === 0
    await invoke(privateSettings.wc, 'browser.deleteSite', { domain: 'localhost' })
    checks.privateQuotaAbsent = !(await listed(privateSettings.wc, 'localhost')) && !!(await listed(ui.wc, 'localhost'))
    const privateCache = await open(neighbor + '/cache', privateShell)
    checks.privateQuotaErased = await privateCache.run('caches.keys().then(names => !names.length)')
    await putPrivateCache(privateCache)
    checks.privateQuotaLive = (await listed(privateSettings.wc, 'localhost'))?.cookies === 0
    checks.privateCacheRemoved = await privateCache.run("caches.delete('private-only')") && await privateCache.run('caches.keys().then(names => !names.length)')
    checks.privateQuotaSelfClear = !(await listed(privateSettings.wc, 'localhost'))
    await putPrivateCache(privateCache)
    const quotaProbe = pauseStorage(privateCache.wc, sample => sample.quota === true)
    try {
      const beforeClear = listed(privateSettings.wc, 'localhost')
      await quotaProbe.pending()
      await invoke(privateSettings.wc, 'browser.deleteSite', { domain: 'localhost' })
      const delivered = quotaProbe.release()
      checks.privateQuotaLateSample = !(await beforeClear) && delivered && !privateCache.wc.ipc.listenerCount('openarc-storage')
    } finally {
      quotaProbe.release()
    }
    await privateCache.close()
    checks.privateQuotaStillAbsent = !(await listed(privateSettings.wc, 'localhost')) && !recorded().includes(neighbor)
    await write(privatePage, 'private')
    await seedTransient(privatePage)
    checks.privateListing = (await invoke(privateSettings.wc, 'browser.sites')).some(row => row.domain === domain && row.cookies === 0)
    await ses.cookies.set({ url: 'https://kept.example.test', name: 'fixture', value: 'kept' })
    let invalidDomain = false
    try { await cmd('browser.deleteSite', { domain: '' }) } catch { invalidDomain = true }
    checks.emptyDomain = invalidDomain && (await ses.cookies.get({ name: 'fixture' })).length === 1
    await cmd('browser.deleteSite', { domain })
    checks.absent = !(await listed())
    checks.otherCookie = (await ses.cookies.get({ name: 'fixture' })).some(cookie => cookie.domain === 'kept.example.test')
    const restored = await open(origin + '/restored')
    checks.erasedLocal = await restored.run(local) === null
    checks.erasedIDB = await restored.run('indexedDB.databases().then(dbs => !dbs.length)')
    checks.erasedCache = await restored.run('caches.keys().then(names => !names.length)')
    checks.otherStorage = await other.run(local) === 'other'
    checks.otherProfileCookie = (await invoke(otherSettings.wc, 'browser.sites')).some(row => row.domain === domain && row.cookies === 1)
    checks.privateStorage = await privatePage.run(local) === 'private'
    await write(restored, 'again')
    await seedTransient(restored)
    await invoke(privateSettings.wc, 'browser.deleteSite', { domain })
    await privatePage.wc.loadURL(origin + '/private-again')
    checks.privateErase = await privatePage.run(local) === null && await restored.run(local) === 'again'
    checks.privateSessionErase = await privatePage.run(transient) === null && await restored.run(transient) === 'value'
    // Website data that an import set aside goes whenever every site's data is cleared, which any range does. Clearing one site keeps it.
    const { mkdirSync, writeFileSync, existsSync } = req('node:fs')
    const setAside = id => app.getPath('userData') + '/pre-import-20250101-000000-00000000-0000-0000-0000-000000000000/Partitions/profile-' + id
    const keeps = [state.profiles[0].id, profileId]
    const seed = id => {
      mkdirSync(setAside(id) + '/Local Storage', { recursive: true })
      writeFileSync(setAside(id) + '/Local Storage/000001.log', 'signed in')
    }
    keeps.forEach(seed)
    const left = () => keeps.map(id => existsSync(setAside(id))).join()
    await cmd('browser.deleteSite', { domain: 'example.test' })
    await cmd('browser.clearData', { range: 'all', cookies: false, history: false, cache: true })
    checks.importCopyKept = left() === 'true,true'
    await cmd('browser.deleteSite', {})
    checks.importCopyAllSites = left() === 'false,true'
    checks.allSitesScope = !(await listed(ui.wc, 'localhost')) && !!(await listed(otherSettings.wc, 'localhost'))
    await restored.wc.loadURL(origin + '/again')
    checks.profileErase = await restored.run(local) === null && await other.run(local) === 'other'
    checks.profileSessionErase = await restored.run(transient) === null && await other.run(transient) === 'value'
    await invoke(otherSettings.wc, 'browser.clearData', { range: 'all', cookies: true, history: false, cache: false })
    checks.browsingClosed = !(await listed(otherSettings.wc, 'localhost'))
    await other.wc.loadURL(origin + '/recheck')
    checks.browsingData = await other.run(local) === null && !(await otherSession.cookies.get({ name: 'fixture' })).length
    checks.browsingSession = await other.run(transient) === null
    checks.importCopyBrowsingData = left() === 'false,false' && !existsSync(setAside('default').split('/Partitions/')[0])
    seed(profileId)
    await invoke(otherSettings.wc, 'browser.clearData', { range: 'hour', cookies: true, history: false, cache: false })
    checks.importCopyShortRange = !existsSync(setAside(profileId))
    return { checks, failed: Object.keys(checks).filter(k => !checks[k]) }
  } finally {
    server.close()
    sibling.close()
  }
}
