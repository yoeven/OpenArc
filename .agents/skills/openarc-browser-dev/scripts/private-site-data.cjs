// Close the whole source window without a prior Settings scan or a tab-close storage probe.
module.exports = async req => {
  const { app, BaseWindow, webContents } = req('electron')
  if (app.isPackaged || !process.env.OA_TEST_WINDOW || !['oa-isolated-test', 'user-data-dir', 'use-mock-keychain'].every(key => app.commandLine.hasSwitch(key))) throw Error('Requires an isolated development instance')
  const root = webContents.getAllWebContents().find(w => w.getURL().includes('view=shell'))
  const invoke = (wc, ...args) => wc.executeJavaScript('window.openarc.invoke(...' + JSON.stringify(args) + ')')
  const state = wc => invoke(wc, 'state.get')
  const initial = await state(root)
  if (Object.keys(initial.tabs).length || initial.profiles.length !== 1) throw Error('Requires an empty profile')
  const until = async (label, read) => {
    for (let i = 0; i < 120; i++) {
      const value = await read()
      if (value) return value
      await new Promise(resolve => setTimeout(resolve, 50))
    }
    throw Error('Timed out waiting for ' + label)
  }
  const privateWindow = async () => {
    const before = new Set(webContents.getAllWebContents())
    await invoke(root, 'command.run', { id: 'window.incognito' })
    const shell = await until('private shell', () => webContents.getAllWebContents().find(w => !before.has(w) && w.getURL().includes('view=shell') && !w.isLoading()))
    const win = BaseWindow.getAllWindows().find(w => w.contentView.children.some(v => v.webContents === shell))
    if (!win || shell.session.isPersistent() || (await state(shell)).windows[win.id]?.kind !== 'incognito') throw Error('Expected private window')
    await invoke(shell, 'overlay.close')
    return { shell, win }
  }
  const open = async ({ shell }, url) => {
    const id = await invoke(shell, 'tab.new', { url })
    const page = await until('tab', async () => webContents.fromId((await state(shell)).tabs[id]?.webContentsId ?? -1))
    await until(url, () => !page.isLoading() && page.getURL() === url)
    if (page.session.isPersistent() || page.session === shell.session) throw Error('Expected a private website session')
    return page
  }
  const servers = []
  const origin = async () => {
    const server = req('node:http').createServer((_request, response) => {
      response.writeHead(200, { 'Content-Type': 'text/html', 'Cache-Control': 'no-store' })
      response.end('<title>Private site data</title><link rel="icon" href="data:,">')
    })
    await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve))
    servers.push(server)
    return 'http://127.0.0.1:' + server.address().port + '/'
  }
  const embed = async (parent, url) => {
    await parent.executeJavaScript(`new Promise(done => {
      const frame = document.createElement('iframe')
      frame.onload = () => done(true)
      frame.src = ${JSON.stringify(url)}
      document.body.append(frame)
    })`)
    return until('embedded page', () => parent.mainFrame.frames.find(frame => frame.url === url))
  }
  const writeDatabase = page => page.executeJavaScript(`new Promise((resolve, reject) => {
    const request = indexedDB.open('private')
    request.onupgradeneeded = () => request.result.createObjectStore('entries').put('private', 'marker')
    request.onerror = () => reject(request.error)
    request.onsuccess = () => { request.result.close(); resolve(true) }
  })`)
  const writeCache = page => page.executeJavaScript('caches.open("private").then(store => store.put("/entry", new Response("private")))')
  const quota = page => until('storage quota', () => page.executeJavaScript('navigator.storage.estimate().then(s => s.usage > 0)'))
  const checks = {}
  try {
    // Different ports force deletion to discover each origin, even though the UI groups them.
    const dbUrl = await origin()
    const cacheUrl = await origin()
    const localUrl = await origin()
    const stalledUrl = await origin()
    const keptUrl = localUrl.replace('127.0.0.1', 'localhost')
    const a = await privateWindow()
    const b = await privateWindow()
    const kept = await open(a, keptUrl)
    await kept.executeJavaScript('localStorage.marker = "keep"')
    const db = await open(a, dbUrl)
    await writeDatabase(db)
    const cache = await open(a, cacheUrl)
    await writeCache(cache)
    for (const page of [db, cache]) await quota(page)
    const local = await open(a, localUrl)
    const session = local.session
    checks.cookieFree = !(await session.cookies.get({})).length
    checks.blankSurvivor = !Object.keys((await state(b.shell)).tabs).length
    await local.executeJavaScript('localStorage.marker = "remove"')
    a.win.close()
    await until('native window close', () => a.win.isDestroyed() && [kept, db, cache, local].every(w => w.isDestroyed()))

    // Opening the target in B before deletion would give the implementation its missing origins.
    const prefs = await open(b, 'openarc://browser-settings/privacy/content/all')
    checks.retained = prefs.session === session && (await invoke(prefs, 'browser.info')).profileId === null
    const domain = '127.0.0.1'
    const listed = async () => (await invoke(prefs, 'browser.sites')).find(row => row.domain === domain)
    checks.listed = (await listed())?.cookies === 0
    const remove = 'document.querySelector(\'button[title="Delete data for 127.0.0.1"]\')'
    await until('All sites loaded', () => prefs.executeJavaScript('document.querySelector("main")?.innerText.includes("listed with stored data")'))
    checks.visible = await prefs.executeJavaScript('!!' + remove)
    if (checks.visible) {
      await prefs.executeJavaScript(remove + '.click()')
      const confirm = '[...document.querySelectorAll("button")].find(b => b.innerText === "Delete")'
      await until('delete confirmation', () => prefs.executeJavaScript('!!' + confirm))
      await prefs.executeJavaScript(confirm + '.click()')
      await until('site removed', () => prefs.executeJavaScript('!' + remove))
    } else {
      // Report any unerased stores as well as a missing row.
      await invoke(prefs, 'browser.deleteSite', { domain, resetPermissions: true })
    }
    checks.absent = !(await listed())
    checks.localErased = await (await open(b, localUrl)).executeJavaScript('localStorage.getItem("marker") === null')
    checks.databaseErased = await (await open(b, dbUrl)).executeJavaScript('indexedDB.databases().then(dbs => !dbs.length)')
    checks.cacheErased = await (await open(b, cacheUrl)).executeJavaScript('caches.keys().then(names => !names.length)')
    checks.unrelatedRetained = await (await open(b, keptUrl)).executeJavaScript('localStorage.marker === "keep"')
    b.win.close()
    await until('last window close', () => b.win.isDestroyed())

    // Only same-site subframes use storage. Each port must be discovered without private history.
    const frameSource = await privateWindow()
    const frameSurvivor = await privateWindow()
    try {
      const parent = await open(frameSource, localUrl)
      const settings = await open(frameSurvivor, 'openarc://browser-settings/privacy/cookies')
      const site = async () => (await invoke(settings, 'browser.sites')).find(row => row.domain === domain)
      const cacheFrame = await embed(parent, cacheUrl)
      await writeCache(cacheFrame)
      await quota(cacheFrame)
      checks.frameOnlyLive = (await site())?.cookies === 0
      checks.frameSelfClear = await cacheFrame.executeJavaScript('caches.delete("private")') && !(await site())

      const dbFrame = await embed(parent, dbUrl)
      const stalled = await embed(parent, stalledUrl)
      await writeDatabase(dbFrame)
      await writeCache(stalled)
      for (const frame of [dbFrame, stalled]) await quota(frame)
      const send = stalled.send.bind(stalled)
      let dropped = false
      stalled.send = (channel, ...args) => {
        if (channel === 'openarc-check-frame-storage') {
          dropped = true
          return
        }
        send(channel, ...args)
      }
      frameSource.win.close()
      await until('frame window close', () => frameSource.win.isDestroyed() && parent.isDestroyed())
      checks.frameMissedProbe = dropped
      checks.frameOnlyClosed = (await site())?.cookies === 0
      await invoke(settings, 'browser.deleteSite', { domain })
      checks.frameAbsent = !(await site())
      checks.frameDatabaseErased = await (await open(frameSurvivor, dbUrl)).executeJavaScript('indexedDB.databases().then(dbs => !dbs.length)')
      checks.frameStalledErased = await (await open(frameSurvivor, stalledUrl)).executeJavaScript('caches.keys().then(names => !names.length)')
    } finally {
      for (const { win } of [frameSource, frameSurvivor]) if (!win.isDestroyed()) win.close()
      await until('frame final close', () => frameSource.win.isDestroyed() && frameSurvivor.win.isDestroyed())
    }

    // A fresh partition per close path. Only native popups visit 127.0.0.1 before deletion.
    for (const mode of ['popupClose', 'ownerClose']) {
      const source = await privateWindow()
      const survivor = await privateWindow()
      try {
        const opener = await open(source, keptUrl)
        const pages = opener.session
        await opener.executeJavaScript('localStorage.marker = "opener"')
        await invoke(source.shell, 'browser.setPermission', { origin: new URL(keptUrl).origin, permission: 'popups', setting: 'allow' })
        const popup = async url => {
          let child
          const capture = win => { child = win }
          opener.once('did-create-window', capture)
          try {
            await opener.executeJavaScript(`void window.open(${JSON.stringify(url)}, '_blank', 'popup,width=440,height=360')`)
            await until(mode + ' popup ' + url, () => child && !child.isDestroyed() && !child.webContents.isLoadingMainFrame() &&
              child.webContents.getURL() === url && child.webContents.getTitle() === 'Private site data')
            if (child.webContents.session !== pages) throw Error('Popup in the wrong partition')
            return { win: child, page: child.webContents }
          } finally {
            opener.removeListener('did-create-window', capture)
          }
        }
        const localPopup = await popup(localUrl)
        const dbPopup = await popup(dbUrl)
        const cachePopup = await popup(cacheUrl)
        const stalled = await popup(stalledUrl)
        const children = [localPopup, dbPopup, cachePopup, stalled]
        await stalled.page.executeJavaScript('localStorage.marker = "stalled"')
        const frame = stalled.page.mainFrame
        const send = frame.send.bind(frame)
        let dropped = 0
        frame.send = (channel, ...args) => {
          if (channel === 'openarc-check-storage') {
            dropped++
            return
          }
          send(channel, ...args)
        }
        await writeDatabase(dbPopup.page)
        await writeCache(cachePopup.page)
        for (const { page } of [dbPopup, cachePopup]) await quota(page)
        await localPopup.page.executeJavaScript('localStorage.marker = "popup"')
        if (mode === 'popupClose') {
          for (const child of children) child.win.close()
        } else source.win.close()
        await until(mode + ' teardown', () => children.every(c => c.win.isDestroyed() && c.page.isDestroyed()) &&
          (mode === 'popupClose' || (source.win.isDestroyed() && opener.isDestroyed())))
        checks[mode + 'MissedProbe'] = dropped > 0

        const settings = await open(survivor, 'openarc://browser-settings/privacy/content/all')
        checks[mode + 'Session'] = settings.session === pages && pages !== session && (mode !== 'popupClose' || !opener.isDestroyed())
        const site = async () => (await invoke(settings, 'browser.sites')).find(row => row.domain === domain)
        checks[mode + 'Listed'] = (await site())?.cookies === 0
        await until(mode + ' All sites loaded', () => settings.executeJavaScript('document.querySelector("main")?.innerText.includes("listed with stored data")'))
        checks[mode + 'Visible'] = await settings.executeJavaScript('!!' + remove)
        await invoke(settings, 'browser.deleteSite', { domain, resetPermissions: true })
        checks[mode + 'Absent'] = !(await site())
        checks[mode + 'StalledErased'] = await (await open(survivor, stalledUrl)).executeJavaScript('localStorage.getItem("marker") === null')
        checks[mode + 'Local'] = await (await open(survivor, localUrl)).executeJavaScript('localStorage.getItem("marker") === null')
        checks[mode + 'Database'] = await (await open(survivor, dbUrl)).executeJavaScript('indexedDB.databases().then(dbs => !dbs.length)')
        checks[mode + 'Cache'] = await (await open(survivor, cacheUrl)).executeJavaScript('caches.keys().then(names => !names.length)')
        checks[mode + 'Unrelated'] = await (await open(survivor, keptUrl)).executeJavaScript('localStorage.marker === "opener"')
      } finally {
        for (const { win } of [source, survivor]) if (!win.isDestroyed()) win.close()
        await until(mode + ' final close', () => source.win.isDestroyed() && survivor.win.isDestroyed())
      }
    }
    return { checks, failed: Object.keys(checks).filter(key => !checks[key]) }
  } finally {
    for (const server of servers) server.close()
  }
}
