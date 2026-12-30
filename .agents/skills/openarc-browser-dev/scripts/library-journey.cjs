// Isolated macOS development instance. Only generated loopback data, with Open and Reveal intercepted.
module.exports = async (req, dir) => {
  const { app, webContents, BaseWindow, shell: native, nativeImage } = req('electron')
  const fs = req('node:fs')
  const { join } = req('node:path')
  const profile = app.getPath('userData')
  if (app.isPackaged || !app.commandLine.hasSwitch('user-data-dir') || !process.env.OA_TEST_WINDOW || fs.realpathSync(profile) !== fs.realpathSync(join(dir, 'profile'))) throw Error('Requires a new isolated output folder')
  const view = name => webContents.getAllWebContents().find(w => w.getURL().includes('view=' + name))
  const shell = view('shell')
  const overlay = view('overlay')
  const win = BaseWindow.getAllWindows().find(w => w.contentView.children.some(v => v.webContents === shell))
  const wait = ms => new Promise(resolve => setTimeout(resolve, ms))
  const until = async (fn, label) => {
    for (let i = 0; i < 100; i++) {
      const result = await fn()
      if (result) return result
      await wait(60)
    }
    throw Error('Timed out ' + label)
  }
  const action = (wc, ...args) => wc.executeJavaScript('window.openarc.invoke(...' + JSON.stringify(args) + ')')
  const invoke = (...args) => action(shell, ...args)
  const state = () => invoke('state.get')
  const initial = await state()
  if (Object.keys(initial.tabs).length || initial.downloads.length || initial.profiles.length !== 1 || (await invoke('history.list', {})).length) throw Error('Requires a blank profile')
  const open = async (url, owner = shell) => {
    const tabId = await action(owner, 'tab.new', { url })
    const wc = await until(async () => {
      const id = (await action(owner, 'state.get')).tabs[tabId]?.webContentsId
      const page = id && webContents.fromId(id)
      if (!page || page.isDestroyed() || page.isLoading() || page.getURL() !== url) return
      if (url.startsWith('openarc:')) {
        const selector = url.startsWith('openarc://library/') ? 'aside input' : 'input[placeholder="Search history"]'
        if (!await page.executeJavaScript('!!window.openarc?.invoke && !!document.querySelector(' + JSON.stringify(selector) + ')')) return
      } else if (page.getTitle() !== 'Library journey') return
      return page
    }, url)
    return { wc, tabId }
  }
  const run = (wc, js) => wc.executeJavaScript(js).catch(error => { throw Error(wc.getURL() + ' ' + js + ' ' + error.message) })
  const shot = async (wc, name) => fs.writeFileSync(join(dir, name + '.png'), await require('./capture-view.cjs')(wc))
  const input = async (wc, selector, text) => {
    await run(wc, `(el => {
      el.focus()
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(el, ${JSON.stringify(text)})
      el.dispatchEvent(new Event('input', { bubbles: true }))
    })(document.querySelector(${JSON.stringify(selector)}))`)
    await wait(280)
  }
  const key = (wc, selector, value) => run(wc, `document.querySelector(${JSON.stringify(selector)})?.dispatchEvent(new KeyboardEvent("keydown", { key: ${JSON.stringify(value)}, bubbles: true, cancelable: true }))`)
  const select = async (wc, label) => {
    await run(wc, `[...document.querySelectorAll("aside button, nav button")].find(b => b.textContent.trim() === ${JSON.stringify(label)})?.click()`)
    await wait(300)
  }
  const confirmButton = (wc, label, answer) => run(wc, `(() => {
    const saved = window.confirm
    let prompted = false
    window.confirm = () => {
      prompted = true
      return ${answer}
    }
    try {
      if (window.confirm === saved) throw Error('Unable to intercept confirmation')
      document.querySelectorAll('button').forEach(b => {
        if (b.textContent.trim() === ${JSON.stringify(label)}) b.click()
      })
      return prompted
    } finally {
      window.confirm = saved
    }
  })()`)
  const checks = {}
  const contrasts = {}
  const calls = []
  const bitmap = Buffer.alloc(640 * 480 * 4)
  for (let i = 0; i < bitmap.length; i += 4) {
    const x = i / 4 % 640
    const y = Math.floor(i / 4 / 640)
    bitmap.writeUInt32LE((x - 320) ** 2 + (y - 240) ** 2 < 120 ** 2 ? 0xfff5a100 : 0xff224488, i)
  }
  const png = nativeImage.createFromBitmap(bitmap, { width: 640, height: 480 }).toPNG()
  const server = req('node:http').createServer((r, response) => {
    if (r.url.startsWith('/art/')) {
      return response.writeHead(200, { 'Content-Type': 'image/png', 'Content-Disposition': 'attachment; filename="library #1.png"' }).end(png)
    }
    response.writeHead(200, { 'Content-Type': 'text/html' }).end('<title>Library journey</title>')
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const base = 'http://127.0.0.1:' + server.address().port
  const savedOpen = native.openPath
  const savedReveal = native.showItemInFolder
  native.openPath = async () => { calls.push('open'); return '' }
  native.showItemInFolder = () => calls.push('reveal')
  try {
    if (native.openPath === savedOpen || native.showItemInFolder === savedReveal) throw Error('Native file actions were not intercepted')
    await invoke('settings.update', { downloadPath: profile, askWhereToSave: false, searchSuggestions: false })
    if ((await state()).settings.downloadPath !== profile) throw Error('Wrong download path')
    const source = await open(base + '/source')
    checks.untrusted = await run(source.wc, 'typeof window.openarc === "undefined"')
    source.wc.downloadURL(base + '/art/thumbnail-fixture')
    const file = await until(async () => (await state()).downloads.find(d => d.state === 'completed'), 'download')
    if (!fs.realpathSync(file.savePath).startsWith(fs.realpathSync(profile) + '/')) throw Error('Unexpected download destination')
    const closed = await open(base + '/restore')
    await invoke('tab.close', { tabId: closed.tabId })
    await invoke('command.run', { id: 'library.downloads' })
    await wait(600)
    const search = 'input[placeholder="Search Downloads…"]'
    // The panel is wider than the sidebar it replaces, and on the right the window buttons must stay clear of its search field.
    await invoke('settings.update', { sidebarPosition: 'right' })
    await wait(600)
    const clear = () => run(shell, `document.querySelector('${search}').getBoundingClientRect().x`).then(x => win.getWindowButtonPosition().x + 60 <= x)
    checks.windowButtons = await clear()
    await invoke('settings.update', { sidebarPosition: 'left' })
    await wait(600)
    await input(shell, search, 'thumbnail-fixture')
    checks.sourceFilter = await run(shell, 'document.body.innerText.includes("library #1.png")')
    await key(shell, search, 'Escape')
    await wait(500)
    checks.clearSearch = await run(shell, `document.activeElement.matches('${search}') && document.activeElement.value === ""`)
    if (!checks.clearSearch) {
      await invoke('command.run', { id: 'library.downloads' })
      await wait(500)
    }
    checks.panelKeyboard = await run(shell, `(() => {
      const button = document.querySelector('[title="Show in Finder"]')
      button?.focus()
      return !!button && document.activeElement === button && button.getBoundingClientRect().width > 0
    })()`)
    await select(shell, 'Media')
    await wait(600)
    const linkedImage = `!![...document.querySelectorAll('button[title="library #1.png"] img')].find(img => img.currentSrc.startsWith("data:image/") && img.naturalWidth > 0)`
    checks.panelThumbnail = await until(() => run(shell, linkedImage), 'panel thumbnail').catch(() => false)
    await shot(shell, 'panel-media')
    // The selected section's icon must stand out from its tile in light and dark themes.
    const { id: spaceId, theme: firstTheme } = initial.spaces[0]
    for (const [label, theme] of Object.entries({
      firstRun: firstTheme, light: { colors: ['#6f8df0'], mode: 'light', grain: 0, intensity: 0.6 }, dark: { colors: ['#2f7d4f'], mode: 'dark', grain: 0, intensity: 0.6 }
    })) {
      await invoke('space.update', { spaceId, theme })
      if (theme !== firstTheme) await until(() => run(shell, `getComputedStyle(document.documentElement).colorScheme === '${label}'`), label + ' panel')
      await wait(700)
      const tile = await run(shell, `(button => ({ dpr: devicePixelRatio, box: button.getBoundingClientRect().toJSON(), icon: button.querySelector('svg').getBoundingClientRect().toJSON() }))([...document.querySelectorAll('button[aria-pressed=true]')].find(b => b.textContent.trim() === 'Media'))`)
      const png = await require('./capture-view.cjs')(shell)
      fs.writeFileSync(join(dir, 'panel-' + label + '.png'), png)
      const image = nativeImage.createFromBuffer(png)
      const pixels = image.toBitmap()
      const across = image.getSize().width
      const scale = across / await run(shell, 'innerWidth')
      const light = (x, y) => {
        const at = (Math.round(y * scale) * across + Math.round(x * scale)) * 4
        const [b, g, r] = [...pixels.subarray(at, at + 3)].map(v => (v /= 255) <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4)
        return 0.2126 * r + 0.7152 * g + 0.0722 * b
      }
      const base = light(tile.box.x + 12, tile.icon.y + tile.icon.height / 2)
      let contrast = 1
      for (let y = 0; y < tile.icon.height; y += 0.5) {
        for (let x = 0; x < tile.icon.width; x += 0.5) {
          const ink = light(tile.icon.x + x, tile.icon.y + y)
          contrast = Math.max(contrast, (Math.max(ink, base) + 0.05) / (Math.min(ink, base) + 0.05))
        }
      }
      contrasts[label] = Math.round(contrast * 100) / 100
      checks[label + 'SelectedIcon'] = contrast >= 3
    }
    await invoke('space.update', { spaceId, theme: firstTheme })
    await select(shell, 'Archived Tabs')
    const deletion = 'button[title="Delete"]'
    checks.deleteKeyboard = await run(shell, `(() => {
      const button = document.querySelector('${deletion}')
      button?.focus()
      return !!button && document.activeElement === button
    })()`)
    await key(shell, deletion, 'Enter')
    await run(shell, `document.querySelector('${deletion}')?.click()`)
    await wait(400)
    const later = await state()
    checks.deleteNotRestore = !Object.values(later.tabs).some(t => t.url === base + '/restore') && !later.archive.some(e => e.url === base + '/restore')
    for (let i = 0; i < 210; i++) await invoke('tab.archive', { tabId: await invoke('tab.new', { url: base + '/long/' + i, background: true }) })
    const total = (await state()).archive.length
    const archived = () => run(shell, 'document.querySelectorAll(\'[data-sidebar], button[title="Restore"]\').length')
    checks.archivePage = total >= 210 && await until(async () => await archived() === 200, 'first archive page').catch(() => false)
    await run(shell, `(el => { el.scrollTop = el.scrollHeight })(document.querySelector('${deletion}').closest('.oa-scroll'))`)
    checks.archiveNextPage = await until(async () => await archived() === total, 'whole archive').catch(() => false)
    await run(shell, `document.querySelector('${deletion}').closest('.oa-scroll').scrollTop = 0`)
    await wait(200)
    await input(shell, 'input[placeholder="Search Archive…"]', '/long/')
    checks.archiveSearchPage = await until(async () => await archived() === 200, 'first search page').catch(() => false)
    await input(shell, 'input[placeholder="Search Archive…"]', '/long/209')
    checks.archiveSearch = await archived() === 1
    await run(shell, `document.querySelector('button[aria-label="Close Library"]')?.click()`)
    await wait(400)
    win.setSize(...win.getMinimumSize())
    const { wc: lib, tabId: libId } = await open('openarc://library/downloads')
    await input(lib, 'aside input', 'thumbnail-fixture')
    checks.pageUrlFilter = await run(lib, 'document.querySelector("main").innerText.includes("library #1.png")')
    await select(lib, 'Media')
    checks.separateSearch = await run(lib, 'document.querySelector("aside input").value === ""')
    await input(lib, 'aside input', '')
    await wait(600)
    checks.mediaThumbnail = await until(() => run(lib, linkedImage), 'media thumbnail').catch(() => false)
    await shot(lib, 'page-media')
    const getThumb = (wc, id = file.id) => action(wc, 'download.thumbnail', { id }).catch(() => null)
    const data = await getThumb(lib)
    checks.bounded = !!data && data.startsWith('data:image/') && data.length < 512 * 1024
    checks.unknown = !await getThumb(lib, file.savePath)
    await run(lib, `(() => {
      const tile = document.querySelector('main button,main [role="button"]')
      tile?.click()
      tile?.click()
      tile?.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }))
    })()`)
    await wait(450)
    checks.doubleClick = calls.join() === 'open'
    if (await run(lib, 'history.length > 1 && location.pathname === "/media"')) {
      await run(lib, 'history.back()')
      await wait(450)
      checks.back = await run(lib, 'location.pathname === "/downloads" && document.querySelector("main h1")?.textContent === "Downloads" && document.querySelector("aside input").value === "thumbnail-fixture"')
      await run(lib, 'history.forward()')
      await wait(450)
      checks.forward = await run(lib, 'location.pathname === "/media" && document.querySelector("main h1")?.textContent === "Media"')
    } else checks.back = checks.forward = false
    await select(lib, 'Downloads')
    await input(lib, 'aside input', '')
    await key(lib, 'main button[title="Show in Finder"]', 'Enter')
    await run(lib, `(() => {
      const btn = document.querySelector('main button[title="Show in Finder"]')
      btn?.click()
      btn?.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }))
    })()`)
    await wait(180)
    checks.revealOnly = calls.join() === 'open,reveal'
    await key(lib, 'main [role="group"]', 'Enter')
    await wait(180)
    checks.keyboardOpen = calls.join() === 'open,reveal,open'
    await invoke('overlay.open', { kind: 'downloads', anchor: { x: 15, y: 340, width: 25, height: 25 } })
    await wait(400)
    checks.popoverKeyboard = await run(overlay, `(() => {
      const btn = document.querySelector('[data-downloads] button[title="Show in Finder"]')
      btn?.focus()
      btn?.click()
      btn?.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }))
      return !!btn && document.activeElement === btn
    })()`)
    await wait(200)
    checks.popoverRevealOnly = calls.join() === 'open,reveal,open,reveal'
    await invoke('overlay.close')
    if (checks.back) {
      for (let i = 0; i < 15; i++) {
        const tabId = await invoke('tab.new', { url: base + '/archived/' + i, background: true })
        await invoke('tab.close', { tabId })
      }
      await select(lib, 'Archived Tabs')
      const scroller = 'document.querySelector("main").parentElement.parentElement'
      await run(lib, scroller + '.scrollTop = 190')
      await wait(240)
      const remembered = await run(lib, scroller + '.scrollTop')
      await select(lib, 'Downloads')
      await run(lib, 'history.back()')
      await wait(400)
      checks.restoreScroll = remembered > 0 && (await run(lib, scroller + '.scrollTop')) === remembered
      await input(lib, 'aside input', 'archived')
      checks.resetSearchScroll = (await run(lib, scroller + '.scrollTop')) === 0
      checks.noQueryInHistory = await run(lib, 'location.pathname === "/archive" && !location.search && !location.hash && !history.state')
      checks.cancelArchive = await confirmButton(lib, 'Clear Archive', false) && (await state()).archive.length >= 15
      checks.clearArchive = await confirmButton(lib, 'Clear Archive', true) && await until(async () => !(await state()).archive.length, 'cleared archive')
    } else checks.restoreScroll = checks.resetSearchScroll = checks.noQueryInHistory = false
    const { DatabaseSync } = req('node:sqlite')
    const db = new DatabaseSync(join(profile, 'history.sqlite'))
    try {
      const seed = db.prepare('INSERT INTO history (url, title, visited_at) VALUES (?, ?, ?)')
      const time = Date.now()
      for (let i = 1; i <= 206; i++) seed.run(base + '/history/' + i, 'Trace_100% ' + i, time)
      seed.run(base + '/history/decoy', 'TraceX100A', time)
      for (const year of [2000, 2028]) seed.run(base + '/days/' + year, 'Date sample ' + year, new Date(year, 2, 15, 12).getTime())
    } finally {
      db.close()
    }
    const { wc: history, tabId: historyId } = await open('openarc://history/')
    checks.unrelatedUi = !await getThumb(history)
    const historyInput = 'input[placeholder="Search history"]'
    await input(history, historyInput, 'Trace_100%')
    checks.firstPage = await until(() => run(history, 'document.querySelectorAll("section a").length === 200'), 'first history page')
    checks.historyWidth = await run(history, 'document.querySelector("section").parentElement.parentElement.parentElement.scrollWidth <= innerWidth')
    await shot(history, 'history-small')
    await run(history, '[...document.querySelectorAll("button")].find(b => b.textContent.trim() === "Load more")?.click()')
    await wait(300)
    checks.overflow = await until(() => run(history, 'new Set([...document.querySelectorAll("section a")].map(a=>a.href)).size === 206'), 'history overflow').catch(() => false)
    checks.historyKeyboard = await run(history, `(() => {
      const btn = document.querySelector("section button")
      btn?.focus()
      return !!btn && document.activeElement === btn && !!btn.ariaLabel
    })()`)
    await run(history, 'document.querySelector("section button")?.click()')
    await wait(300)
    const kept = await invoke('history.list', { query: 'Trace_100%', limit: 300 })
    checks.oneDeleted = kept.length === 205
    // Deleting rows alone leaves their text in free pages and in the write-ahead log.
    const stored = text => ['', '-wal'].some(end => fs.existsSync(join(profile, 'history.sqlite' + end)) && fs.readFileSync(join(profile, 'history.sqlite' + end), 'latin1').search(text) >= 0)
    const n = Array.from({ length: 206 }, (_, i) => i + 1).find(i => !kept.some(row => row.url === base + '/history/' + i))
    const rowText = i => new RegExp('/history/' + i + 'Trace_100% ' + i + '(?!\\d)')
    checks.oneUnreadable = stored(rowText(n === 1 ? 2 : 1)) && await until(() => !stored(rowText(n)), 'deleted address').catch(() => false)
    await input(history, historyInput, 'Date sample')
    await until(() => run(history, 'document.querySelector("section a")?.textContent.includes("Date sample")'), 'historical samples')
    checks.distinctYears = await run(history, 'document.querySelectorAll("section").length === 2')
    await key(history, historyInput, 'Escape')
    checks.escapeHistory = await until(() => run(history, 'document.querySelector("input").value === "" && document.querySelectorAll("section a").length === 200'), 'history escape')
    const otherId = await invoke('profile.new', { name: 'Temporary' })
    await invoke('space.new', { name: 'Temporary', profileId: otherId })
    await open(base + '/other-history')
    const other = await open('openarc://library/media')
    checks.otherProfile = !await getThumb(other.wc)
    const otherVisits = async () => (await action(other.wc, 'history.list', {})).some(row => row.url === base + '/other-history')
    await until(otherVisits, 'second profile history')
    await invoke('space.activate', { spaceId: initial.spaces[0].id })
    await invoke('tab.activate', { tabId: historyId })
    checks.cancelHistory = await confirmButton(history, 'Clear History', false) && !!(await invoke('history.list', {})).length
    checks.clearHistory = await confirmButton(history, 'Clear History', true) && await until(async () => !(await invoke('history.list', {})).length, 'cleared history')
    checks.clearedUnreadable = await until(() => !stored(/Trace_100%|Date sample/), 'cleared text').catch(() => false)
    checks.preserveOtherProfile = await otherVisits()
    await invoke('tab.activate', { tabId: libId })
    const { shell: inc, state: privateState } = await require('./open-test-window.cjs')(req, 'incognito', () => invoke('app.newWindow', { incognito: true }))
    if (privateState.settings.downloadPath !== profile) throw Error('Wrong private download path')
    const privatePage = await open(base + '/private', inc)
    if (privatePage.wc.session.isPersistent() || privatePage.wc.session === inc.session) throw Error('Expected an isolated Incognito page')
    privatePage.wc.downloadURL(base + '/art/private-thumbnail')
    const privateFile = await until(async () => (await action(inc, 'state.get')).downloads.find(d => d.state === 'completed'), 'private download')
    const privateLib = await open('openarc://library/media', inc)
    checks.privateWindow = !await getThumb(privateLib.wc) && await run(privateLib.wc, '![...document.querySelectorAll("aside button")].find(b=>b.textContent.includes("Archived Tabs"))')
    checks.privatePreview = !!await getThumb(privateLib.wc, privateFile.id) && !await getThumb(lib, privateFile.id)
    const copy = file.savePath + '-fixture'
    fs.renameSync(file.savePath, copy)
    fs.symlinkSync(copy, file.savePath)
    checks.ignoreSymlink = !await getThumb(lib)
    fs.unlinkSync(file.savePath)
    checks.missing = !await getThumb(lib)
    return { checks, calls, contrasts, failed: Object.keys(checks).filter(k => !checks[k]) }
  } finally {
    native.openPath = savedOpen
    native.showItemInFolder = savedReveal
    server.close()
    server.closeAllConnections()
  }
}
