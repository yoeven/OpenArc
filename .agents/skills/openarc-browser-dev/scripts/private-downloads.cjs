// Two Incognito windows on the same profile. Real loopback transfers in a disposable bg-instance.
module.exports = async (req, dir) => {
  const { app, BaseWindow, webContents } = req('electron')
  const fs = req('node:fs')
  const path = req('node:path')
  if (app.isPackaged || !app.commandLine.hasSwitch('oa-isolated-test') || !app.commandLine.hasSwitch('use-mock-keychain') ||
      !process.env.OA_TEST_WINDOW || !Array.isArray(globalThis.__prompts)) throw Error('Requires a patched bg-instance')
  const root = fs.realpathSync(app.getPath('userData'))
  if (root !== fs.realpathSync(app.commandLine.getSwitchValue('user-data-dir'))) throw Error('Profile mismatch')
  const shells = () => webContents.getAllWebContents().filter(w => w.getURL().includes('view=shell'))
  const [regular] = shells()
  const invoke = (wc, ...args) => wc.executeJavaScript('window.openarc.invoke(...' + JSON.stringify(args) + ')')
  const state = wc => invoke(wc, 'state.get')
  const initial = await state(regular)
  if (shells().length !== 1 || !regular.isAudioMuted() || Object.keys(initial.tabs).length || initial.downloads.length || initial.profiles.length !== 1) throw Error('Fresh muted profile required')
  const folder = fs.mkdtempSync(path.join(root, 'private-transfers-'))
  await invoke(regular, 'settings.update', { downloadPath: folder, askWhereToSave: false })
  const { settings } = await state(regular)
  if (settings.downloadPath !== folder || settings.askWhereToSave) throw Error('Downloads not isolated')
  const until = async (read, label) => {
    for (let n = 0; n < 180; n++) {
      const result = await read()
      if (result) return result
      await new Promise(resolve => setTimeout(resolve, 50))
    }
    throw Error('Timed out waiting for ' + label)
  }
  const checks = {}
  const windows = []
  const marker = 'oa-private-file-'
  const name = key => marker + key + '.txt'
  const stalled = ['paused', 'unfinished', 'forced'].map(name)
  const bodies = new Map(['first', 'second', 'retry', 'held', 'after', 'paused', 'unfinished', 'forced'].map(key =>
    [name(key), Buffer.from(key.repeat(key === 'held' || stalled.includes(name(key)) ? 65536 : 8))]))
  const requests = []
  const answer = globalThis.__answer
  let retryReady = false
  let held
  const server = req('node:http').createServer((request, response) => {
    if (request.url === '/source') return response.writeHead(200, { 'Content-Type': 'text/html' }).end('<title>Private downloads</title>')
    const filename = request.url.slice(1)
    const body = bodies.get(filename)
    if (!body) return response.writeHead(204).end()
    requests.push(filename)
    if (filename === name('retry') && !retryReady) return response.writeHead(404, { 'Cache-Control': 'no-store' }).end('Unavailable')
    response.writeHead(200, {
      'Cache-Control': 'no-store', 'Content-Type': 'application/octet-stream',
      'Content-Disposition': 'attachment; filename="' + filename + '"', 'Content-Length': body.length
    })
    if (filename === name('held')) {
      held = response
      return response.write(body.subarray(0, body.length / 2))
    }
    if (stalled.includes(filename)) return response.write(body.subarray(0, body.length / 2))
    response.end(body)
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const base = 'http://127.0.0.1:' + server.address().port + '/'
  const url = key => base + name(key)
  const watch = wc => wc.executeJavaScript(`(() => {
    const urls = window.transferUrls = new Set()
    window.stopTransfers = window.openarc.on('statePatch', p => {
      if (p.download) urls.add(p.download.url)
      for (const file of p.set?.downloads || []) urls.add(file.url)
    })
    return true
  })()`)
  const seen = async (wc, keys) => (await wc.executeJavaScript('[...window.transferUrls]')).sort().join() === keys.map(url).sort().join()
  const openWindow = async () => {
    const before = new Set(shells())
    await invoke(regular, 'app.newWindow', { incognito: true })
    const shell = await until(() => shells().find(w => !before.has(w) && !w.isLoading()), 'private shell')
    await until(() => shell.executeJavaScript('!!window.openarc'), 'private bridge')
    const win = BaseWindow.getAllWindows().find(w => w.contentView.children.some(view => view.webContents === shell))
    if (!win) throw Error('Private shell has no window')
    windows.push(win)
    const owner = (await state(shell)).windows[win.id]
    if (owner?.kind !== 'incognito' || owner.profileId !== initial.profiles[0].id) throw Error('Wrong private profile')
    await watch(shell)
    await invoke(shell, 'overlay.close')
    const tabId = await invoke(shell, 'tab.new', { url: base + 'source' })
    const page = await until(async () => webContents.fromId((await state(shell)).tabs[tabId]?.webContentsId ?? -1), 'private source')
    await until(() => !page.isLoading() && page.getURL() === base + 'source', 'committed private page')
    await invoke(shell, 'site.setPermission', { tabId, permission: 'automaticDownloads', setting: 'allow' })
    return { shell, win, page, tabId }
  }
  const library = async owner => {
    await invoke(owner.shell, 'command.run', { id: 'library.downloads' })
    const page = await until(async () => {
      const tab = Object.values((await state(owner.shell)).tabs).find(t => t.windowScope === owner.win.id && t.url.startsWith('openarc://library/downloads'))
      return tab?.webContentsId && webContents.fromId(tab.webContentsId)
    }, 'private Library tab')
    await until(() => !page.isLoading() && page.executeJavaScript('document.querySelector("main h1")?.innerText === "Downloads"'), 'Downloads view')
    return page
  }
  const rows = wc => wc.executeJavaScript('[...document.querySelectorAll("main [role=group][aria-label]")].map(row => row.getAttribute("aria-label"))')
  const find = (owner, key, status) => until(async () => (await state(owner.shell)).downloads.find(d => d.url === url(key) && d.state === status), key + ' ' + status)
  const stall = async (owner, key) => {
    let terminal
    owner.page.session.once('will-download', (_event, item) => {
      if (item.getURL() === url(key)) item.once('done', (_event, result) => { terminal = result })
    })
    owner.page.downloadURL(url(key))
    const record = await until(async () => (await state(owner.shell)).downloads.find(d =>
      d.url === url(key) && d.state === 'progressing' && d.receivedBytes > 0 && d.receivedBytes < d.totalBytes), key + ' partial transfer')
    return { id: record.id, terminal: () => terminal }
  }
  const saved = (record, key) => {
    const body = bodies.get(name(key))
    return record.filename === name(key) && record.receivedBytes === body.length && path.dirname(record.savePath) === folder &&
      fs.existsSync(record.savePath) && fs.readFileSync(record.savePath).equals(body)
  }
  const diskClean = async searchSuggestions => {
    // Observe a new serialization while the windows are open, then another after both have closed.
    await invoke(regular, 'settings.update', { searchSuggestions })
    const file = path.join(root, 'state.json')
    await until(() => {
      if (!fs.existsSync(file)) return false
      const s = JSON.parse(fs.readFileSync(file, 'utf8')).settings
      return s.downloadPath === folder && s.searchSuggestions === searchSuggestions
    }, 'persisted settings')
    return [file, file + '.bak'].filter(f => fs.existsSync(f)).every(f => {
      const text = fs.readFileSync(f, 'utf8')
      return !text.includes(marker) && !JSON.parse(text).downloads?.length
    })
  }
  try {
    await watch(regular)
    const a = await openWindow()
    await a.page.executeJavaScript('localStorage.privateDownloads = "shared"')
    const b = await openWindow()
    checks.shared = a.page.session === b.page.session && !a.page.session.isPersistent() &&
      await b.page.executeJavaScript('localStorage.privateDownloads === "shared"')
    a.page.downloadURL(url('first'))
    b.page.downloadURL(url('second'))
    const first = await find(a, 'first', 'completed')
    const second = await find(b, 'second', 'completed')
    checks.files = saved(first, 'first') && saved(second, 'second') && first.id !== second.id
    checks.separate = (await state(a.shell)).downloads.length === 1 && (await state(b.shell)).downloads.length === 1
    a.page.downloadURL(url('retry'))
    const failed = await find(a, 'retry', 'interrupted')
    checks.terminal = !failed.canResume
    const left = await library(a)
    const right = await library(b)
    const retry = 'document.querySelector(\'main button[title="Retry download"]\')'
    await until(() => left.executeJavaScript('!!' + retry), 'private retry button')
    await until(async () => (await rows(right)).includes(second.filename), 'second private download row')
    const leftRows = await rows(left)
    const rightRows = await rows(right)
    checks.library = leftRows.length === 2 && leftRows.includes(first.filename) && leftRows.includes(failed.filename) &&
      rightRows.length === 1 && rightRows[0] === second.filename && !await right.executeJavaScript('!!' + retry)
    if (dir) {
      fs.writeFileSync(path.join(dir, 'private-first.png'), await require('./capture-view.cjs')(left))
      fs.writeFileSync(path.join(dir, 'private-second.png'), await require('./capture-view.cjs')(right))
    }
    await invoke(right, 'download.retry', { id: failed.id })
    await invoke(regular, 'download.retry', { id: failed.id })
    checks.openDisk = await diskClean(!settings.searchSuggestions)
    checks.foreignRetry = requests.filter(f => f === name('retry')).length === 1
    retryReady = true
    await left.executeJavaScript(retry + '.click()')
    const retried = await find(a, 'retry', 'completed')
    await until(() => left.executeJavaScript(`[...document.querySelectorAll('main [role=group]')].some(row =>
      row.getAttribute('aria-label') === ${JSON.stringify(retried.filename)} && row.querySelector('button[title="Show in Finder"]'))`), 'completed retry row')
    checks.retry = retried.id !== failed.id && saved(retried, 'retry') && requests.filter(f => f === name('retry')).length === 2 &&
      (await rows(right)).join() === second.filename && (await state(b.shell)).downloads.length === 1 && !(await state(regular)).downloads.length

    await invoke(b.shell, 'tab.activate', { tabId: b.tabId })
    b.page.downloadURL(url('held'))
    const pending = await find(b, 'held', 'progressing')
    await invoke(a.shell, 'download.cancel', { id: pending.id })
    checks.firstPatches = await seen(a.shell, ['first', 'retry'])
    a.win.close()
    await until(() => a.win.isDestroyed() && a.page.isDestroyed(), 'first private window close')
    checks.survives = !b.page.isDestroyed() && !held.destroyed && await b.page.executeJavaScript('localStorage.privateDownloads === "shared"')
    const body = bodies.get(name('held'))
    held.end(body.subarray(body.length / 2))
    const completed = await find(b, 'held', 'completed')
    checks.inFlight = pending.id === completed.id && saved(completed, 'held') && requests.filter(f => f === name('held')).length === 1
    b.page.downloadURL(url('after'))
    checks.afterClose = saved(await find(b, 'after', 'completed'), 'after')
    await library(b)
    await until(async () => (await rows(right)).includes(name('after')), 'surviving Library update')
    checks.siblingRows = (await rows(right)).sort().join() === ['second', 'held', 'after'].map(name).sort().join()
    checks.secondPatches = await seen(b.shell, ['second', 'held', 'after'])
    await invoke(b.shell, 'tab.activate', { tabId: b.tabId })
    const paused = await stall(b, 'paused')
    await invoke(b.shell, 'download.pause', { id: paused.id })
    await find(b, 'paused', 'paused')
    const running = await stall(b, 'unfinished')
    checks.noEarlyPrompts = !globalThis.__prompts.length
    globalThis.__answer = 0
    b.win.close()
    await until(() => globalThis.__prompts.length || b.win.isDestroyed(), 'private close prompt')
    if (b.win.isDestroyed()) throw Error('Closed the last Incognito window without consent')
    checks.continueDownloading = (await find(b, 'paused', 'paused')).id === paused.id && (await find(b, 'unfinished', 'progressing')).id === running.id &&
      !paused.terminal() && !running.terminal()
    globalThis.__answer = 1
    b.win.close()
    await until(() => b.win.isDestroyed() && b.page.isDestroyed(), 'second private window close')
    checks.retiredPaused = await until(paused.terminal, 'paused transfer cancellation') === 'cancelled'
    checks.retiredRunning = await until(running.terminal, 'active transfer cancellation') === 'cancelled'
    checks.privatePrompts = globalThis.__prompts.length === 2 && globalThis.__prompts.every(prompt =>
      prompt.buttons?.join() === 'Continue Downloading,Cancel Downloads' && !JSON.stringify(prompt).includes(marker))
    const replacement = await openWindow()
    checks.fresh = !(await state(replacement.shell)).downloads.length
    const forced = await stall(replacement, 'forced')
    replacement.win.destroy()
    await until(() => replacement.win.isDestroyed() && replacement.page.isDestroyed(), 'abrupt private close')
    checks.forced = await until(forced.terminal, 'abrupt close cancellation') === 'cancelled'
    checks.savedAfterClose = saved(completed, 'held')
    if (process.platform === 'darwin') {
      checks.quarantine = checks.savedAfterClose && fs.lstatSync(completed.savePath).isFile() &&
        req('node:child_process').execFileSync('/usr/bin/xattr', ['-s', completed.savePath], { encoding: 'utf8' }).split('\n').includes('com.apple.quarantine')
    }
    checks.closedDisk = await diskClean(settings.searchSuggestions)
    checks.regular = await seen(regular, []) && !(await state(regular)).downloads.length &&
      !(await invoke(regular, 'history.list', {})).some(visit => visit.url.startsWith(base))
    checks.noOtherPrompts = globalThis.__prompts.length === 2
    return { checks, failed: Object.keys(checks).filter(key => !checks[key]) }
  } finally {
    globalThis.__answer = answer
    server.close()
    server.closeAllConnections()
    for (const win of windows) if (!win.isDestroyed()) win.close()
    if (!regular.isDestroyed()) await regular.executeJavaScript('window.stopTransfers?.()')
  }
}
