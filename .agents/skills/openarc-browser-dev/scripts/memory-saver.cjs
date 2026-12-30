// Exercise the same eligibility check used by automatic maintenance and the Memory usage list.
module.exports = async req => {
  const { app, webContents } = req('electron')
  if (app.isPackaged || !app.commandLine.hasSwitch('user-data-dir') || !process.env.OA_TEST_WINDOW) throw Error('Requires an isolated development instance')
  const shell = webContents.getAllWebContents().find(w => w.getURL().includes('view=shell'))
  const invoke = (...args) => shell.executeJavaScript('window.openarc.invoke(...' + JSON.stringify(args) + ')')
  const state = () => invoke('state.get')
  if (Object.keys((await state()).tabs).length || !shell.isAudioMuted()) throw Error('Requires a fresh muted profile')
  const wait = ms => new Promise(resolve => setTimeout(resolve, ms))
  const until = async (predicate, label) => {
    for (let i = 0; i < 140; i++) {
      const value = await predicate()
      if (value) return value
      await wait(40)
    }
    throw Error('Timed out waiting for ' + label)
  }
  const checks = {}
  const samples = {}
  const downloads = new Map()
  const server = req('node:http').createServer((request, response) => {
    if (request.url === '/stall') return
    if (request.url.startsWith('/file-')) {
      const name = request.url.slice(1)
      downloads.set(name, response)
      response.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Disposition': 'attachment; filename="' + name + '.txt"', 'Content-Length': 32769 })
      response.write(Buffer.alloc(32768, 65))
      return
    }
    response.writeHead(200, { 'Content-Type': 'text/html' })
    const setup = request.url === '/manual' ? 'history.scrollRestoration = "manual"' : request.url === '/managed' ? 'window.addEventListener("pageshow", () => requestAnimationFrame(() => window.scrollTo(0, 350)))' : ''
    response.end('<!doctype html><title>' + request.url + '</title><body style="height:5000px">Synthetic page<script>' + setup + '</script></body>')
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const base = 'http://127.0.0.1:' + server.address().port
  const page = async id => webContents.fromId((await state()).tabs[id]?.webContentsId ?? -1)
  const loaded = (id, path) => until(async () => {
    const wc = await page(id)
    return wc && !wc.isLoading() && wc.getURL() === base + path && wc.getTitle() === path.split('#')[0] && wc
  }, path)
  const add = async path => {
    const id = await invoke('tab.new', { url: base + path })
    return { id, wc: await loaded(id, path) }
  }
  const blocker = async id => (await invoke('browser.tabMemory')).tabs.find(t => t.tabId === id)?.sleepBlocker
  const eligible = async id => await blocker(id) === null
  const file = async name => (await state()).downloads.find(d => d.filename === name + '.txt')
  try {
    const path = app.getPath('userData')
    await invoke('settings.update', { downloadPath: path, askWhereToSave: false })
    if ((await state()).settings.downloadPath !== path) throw Error('Unisolated download path')
    const a = await add('/sender')
    await invoke('site.setPermission', { tabId: a.id, permission: 'automaticDownloads', setting: 'allow' })
    const b = await add('/other')
    const active = await add('/front')
    await until(async () => await eligible(a.id) && await eligible(b.id), 'background tabs')
    checks.visible = await blocker(active.id) === 'visible'
    await invoke('settings.update', { keepActiveSites: ['127.0.0.1'] })
    checks.kept = await blocker(a.id) === 'kept active'
    await invoke('settings.update', { keepActiveSites: ['27.0.0.1'] })
    checks.hostBoundary = await eligible(a.id)
    await invoke('settings.update', { keepActiveSites: [] })
    await invoke('tab.navigate', { tabId: b.id, input: base + '/stall' })
    await until(() => b.wc.isLoadingMainFrame(), 'navigation')
    samples.navigation = await blocker(b.id)
    checks.navigating = samples.navigation === 'loading'
    await invoke('tab.stop', { tabId: b.id })
    checks.navigationReleased = await until(() => eligible(b.id), 'stop') && b.wc.getURL() === base + '/other'
    for (const name of ['file-1', 'file-2']) {
      a.wc.downloadURL(base + '/' + name)
      await until(async () => (await file(name))?.state === 'progressing', name)
    }
    samples.transfer = await blocker(a.id)
    checks.transfer = samples.transfer === 'download'
    checks.unrelated = await eligible(b.id)
    await invoke('download.cancel', { id: (await file('file-1')).id })
    await until(async () => (await file('file-1'))?.state === 'cancelled', 'one cancellation')
    checks.partialRelease = await blocker(a.id) === 'download'
    if (checks.transfer && checks.partialRelease) {
      checks.reclaim = await invoke('browser.unloadTab', {}) === 1
      await until(() => b.wc.isDestroyed(), 'unrelated tab unloaded')
      checks.reclaimScope = !a.wc.isDestroyed() && !active.wc.isDestroyed()
    }
    downloads.get('file-2').end('B')
    await until(async () => (await file('file-2'))?.state === 'completed', 'completion')
    checks.downloadReleased = await eligible(a.id)
    const scrollCase = async (name, current, path, expected, navigate = false) => {
      const { id, wc } = current
      await invoke('tab.activate', { tabId: id })
      await until(() => wc.executeJavaScript('!document.hidden'), name + ' visible')
      if (name === 'managed') await until(() => wc.executeJavaScript('scrollY === 350'), 'site-managed position')
      await wc.executeJavaScript('scrollTo(0, 1111)')
      await until(() => wc.executeJavaScript('scrollY === 1111'), name + ' scrolled')
      await invoke('tab.activate', { tabId: active.id })
      await until(() => wc.executeJavaScript('document.hidden'), name + ' hidden')
      await until(() => eligible(id), name + ' ready')
      checks[name + 'Sleep'] = await invoke('browser.unloadTab', { tabId: id }) === 1
      await until(() => wc.isDestroyed(), name + ' asleep')
      if (navigate) await invoke('tab.navigate', { tabId: id, input: base + path })
      await invoke('tab.activate', { tabId: id })
      const restored = await loaded(id, path)
      checks[name + 'Wake'] = !restored.isDestroyed() && !(await state()).tabs[id].asleep
      await until(() => restored.executeJavaScript('!document.hidden'), name + ' shown')
      await wait(600)
      samples[name] = await restored.executeJavaScript('scrollY')
      checks[name + 'Position'] = samples[name] === expected
    }
    await scrollCase('recent', a, '/sender', 1111)
    await scrollCase('manual', await add('/manual'), '/manual', 0)
    await scrollCase('managed', await add('/managed'), '/managed', 350)
    await scrollCase('fragment', await add('/article#section'), '/article#section', 0)
    await scrollCase('newUrl', await add('/old'), '/replacement', 0, true)
    return { checks, samples, failed: Object.keys(checks).filter(key => !checks[key]) }
  } finally {
    server.close()
    server.closeAllConnections()
  }
}
