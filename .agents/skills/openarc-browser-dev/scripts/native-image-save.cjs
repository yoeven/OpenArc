// Optional macOS check. Only approve the named fixture in the isolated download directory.
const waitForStartup = require('./wait-for-startup.cjs')
const { join } = require('node:path')

module.exports = async (req, dir) => {
  const { app, BaseWindow, Menu, webContents } = req('electron')
  const flags = app.commandLine
  if (process.platform !== 'darwin' || app.isPackaged || process.env.OA_TEST_WINDOW !== 'desktop' || !globalThis.__prompts ||
      !['oa-isolated-test', 'use-mock-keychain', 'disable-background-networking'].every(k => flags.hasSwitch(k)) ||
      flags.getSwitchValue('proxy-server') !== 'http://127.0.0.1:1' || flags.getSwitchValue('user-data-dir') !== join(dir, 'profile')) throw Error('Use the isolated loopback runner')
  const respond = req(join(dir, 'prompt-test.node'))
  const shell = webContents.getAllWebContents().find(wc => wc.getURL().includes('view=shell'))
  const invoke = (wc, ...args) => wc.executeJavaScript('window.openarc.invoke(...' + JSON.stringify(args) + ')')
  const initial = await invoke(shell, 'state.get')
  if (!shell.isAudioMuted() || Object.keys(initial.windows).length !== 1 || Object.keys(initial.tabs).length) throw Error('Use one blank test window')
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2ZkAAAAASUVORK5CYII=', 'base64')
  let held
  const server = req('node:http').createServer((request, res) => {
    if (request.url === '/running.bin') {
      held = res
      res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': 8192 })
      res.write(Buffer.alloc(4096))
      return
    }
    res.writeHead(200, { 'Content-Type': 'image/png' }).end(png)
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const url = 'http://127.0.0.1:' + server.address().port + '/fixture.png'
  const owner = wc => BaseWindow.getAllWindows().find(win => win.contentView.children.some(v => v.webContents === wc && v.getVisible()))
  const number = win => Number(win.getMediaSourceId().split(':')[1])
  const original = Menu.prototype.popup
  try {
    const tabId = await invoke(shell, 'tab.new', { url })
    await invoke(shell, 'tab.favorite', { tabId })
    const page = await waitForStartup('first document', () => webContents.getAllWebContents().find(wc => wc.getURL() === url && !wc.isLoading() && owner(wc)))
    const first = owner(page)
    await invoke(shell, 'command.run', { id: 'window.new' })
    const other = await waitForStartup('second window', () => webContents.getAllWebContents().find(wc => wc !== shell && wc.getURL().includes('view=shell') && !wc.isLoading() && owner(wc)))
    const second = owner(other)
    await invoke(other, 'tab.activate', { tabId })
    await waitForStartup('ownership transfer', () => owner(page) === second)
    await invoke(other, 'settings.update', { downloadPath: dir, askWhereToSave: true })
    const { settings } = await invoke(other, 'state.get')
    if (settings.downloadPath !== dir || !settings.askWhereToSave) throw Error('Downloads not isolated')
    const checks = {}
    const history = join(dir, 'profile', 'Profiles', Object.values(initial.windows)[0].profileId, 'extension-downloads.json')
    const savedTransfers = next => waitForStartup('extension history write', () => {
      const fs = req('node:fs')
      if (!fs.existsSync(history)) return
      const record = JSON.parse(fs.readFileSync(history, 'utf8'))
      if (record.next === next) return record.items
    })
    const observeFlight = () => other.executeJavaScript(`(() => {
      window.downloadFlew = false
      window.flightObserver = new MutationObserver(records => {
        for (const record of records) {
          if (!record.target.closest('button[title="Library"]')) continue
          for (const node of record.addedNodes) {
            if (node.matches?.('.lucide-download') || node.querySelector?.('.lucide-download')) window.downloadFlew = true
          }
        }
      })
      window.flightObserver.observe(document.body, { childList: true, subtree: true })
    })()`)
    const checkSheet = async (name, start) => {
      let result
      let started = false
      await observeFlight()
      page.session.once('will-download', (event, item, source) => {
        if (source !== page || item.getURL() !== url) return event.preventDefault()
        started = true
        item.once('done', (_event, state) => { result = state })
      })
      await start()
      await waitForStartup(name + ' request', () => started)
      await new Promise(resolve => setTimeout(resolve, 180))
      checks[name + 'PendingHidden'] = !(await invoke(other, 'state.get')).downloads.length
      checks[name + 'NoPendingRecord'] = (await savedTransfers(name === 'image' ? 2 : 3)).length === 0
      const parent = await waitForStartup(name + ' AppKit save sheet', () => respond('CancelSave'))
      checks[name + 'Window'] = parent === number(second) && parent !== number(first)
      checks[name + 'Cancelled'] = await waitForStartup(name + ' cancelled save', () => result) === 'cancelled'
      checks[name + 'Retained'] = owner(page) === second
      await new Promise(resolve => setTimeout(resolve, 180))
      checks[name + 'NoHistory'] = !(await invoke(other, 'state.get')).downloads.length
      checks[name + 'NoAnimation'] = await other.executeJavaScript('window.flightObserver.disconnect(); !window.downloadFlew')
    }
    Menu.prototype.popup = function (options) {
      checks.menu = options?.window === second
      this.items.find(item => item.label === 'Save Image As…').click()
      options?.callback?.()
    }
    await checkSheet('image', () => page.emit('context-menu', {}, { x: 1, y: 1, frame: page.mainFrame, mediaType: 'image', srcURL: url, pageURL: url, linkURL: '', selectionText: '', editFlags: {}, mediaFlags: {} }))
    Menu.prototype.popup = original
    const download = () => page.executeJavaScript(`(() => {
      const link = document.createElement('a')
      link.download = 'site.png'
      link.href = location.href
      link.click()
    })()`, true)
    await checkSheet('site', download)

    const reduced = await other.executeJavaScript('matchMedia("(prefers-reduced-motion: reduce)").matches')
    // Use fresh tabs so the repeated automatic download policy doesn't apply.
    const controls = process.env.OA_TEST_APPROVE_SAVE === '1' ? ['approved', 'automatic'] : ['automatic']
    for (const name of controls) {
      const askWhereToSave = name === 'approved'
      await invoke(other, 'settings.update', { askWhereToSave })
      const config = (await invoke(other, 'state.get')).settings
      if (config.askWhereToSave !== askWhereToSave || config.downloadPath !== dir) throw Error('Downloads not isolated')
      const control = new URL('/' + name + '.png', url).href
      await invoke(other, 'tab.new', { url: control })
      const fresh = await waitForStartup('control document', () => webContents.getAllWebContents().find(wc => wc.getURL() === control && !wc.isLoading() && owner(wc) === second))
      await observeFlight()
      fresh.downloadURL(control)
      if (askWhereToSave) {
        checks.approvedWindow = await waitForStartup('fixture Save button', () => respond('ShowSaveFixture', String(number(second)))) === number(second)
        req('node:fs').writeFileSync(join(dir, 'verified-window'), String(number(second)))
        for (let i = 0; i < 350 && !req('node:fs').existsSync(join(dir, 'approved.png')); i++) await new Promise(resolve => setTimeout(resolve, 200))
      }
      const saved = await waitForStartup('browser download', async () =>
        (await invoke(other, 'state.get')).downloads.find(d => d.state === 'completed' && d.url === control))
      checks[name + 'File'] = saved.savePath === join(dir, name + '.png') && req('node:fs').readFileSync(saved.savePath).equals(png)
      await new Promise(resolve => setTimeout(resolve, 180))
      checks[name + 'Animation'] = await other.executeJavaScript('window.flightObserver.disconnect(); window.downloadFlew') === !reduced
    }
    const records = await savedTransfers(3 + controls.length)
    checks.onlySavedTransfers = records.length === controls.length && controls.every(name =>
      records.some(record => record.filename === join(dir, name + '.png') && record.state === 'complete'))

    const downloads = async () => (await invoke(other, 'state.get')).downloads
    const freshPage = async name => {
      const address = new URL('/' + name + '.png', url).href
      await invoke(other, 'tab.new', { url: address })
      return waitForStartup(name, () => webContents.getAllWebContents().find(wc => wc.getURL() === address && !wc.isLoading() && owner(wc) === second))
    }
    const sender = await freshPage('sender')
    sender.downloadURL(new URL('/running.bin', url).href)
    const running = await waitForStartup('active transfer', async () =>
      (await downloads()).find(d => d.state === 'progressing' && d.savePath === join(dir, 'running.bin')))
    const concurrent = await freshPage('concurrent')
    await invoke(other, 'settings.update', { askWhereToSave: true })
    await new Promise(resolve => setTimeout(resolve, 1200))
    const sampleTransfer = () => other.executeJavaScript(`({
      visible: document.visibilityState,
      active: !!document.querySelector('[aria-label="running.bin"][role=progressbar]'),
      flights: document.querySelectorAll('button[title="Library"] .lucide-download').length,
      animations: [...document.querySelectorAll('button[title="Library"]')].flatMap(b => b.getAnimations({ subtree: true }).map(a => [a.currentTime, a.playState]))
    })`)
    const pending = await sampleTransfer()
    const before = (await downloads()).map(d => d.id).join()
    await observeFlight()
    let cancelled
    concurrent.session.once('will-download', (event, item, source) => {
      if (source !== concurrent || item.getURL() !== concurrent.getURL()) return event.preventDefault()
      item.once('done', (_, state) => { cancelled = state })
    })
    concurrent.downloadURL(concurrent.getURL())
    const intact = async () => {
      const rows = await downloads()
      return rows.map(d => d.id).join() === before && rows.some(d => d.id === running.id && d.state === 'progressing')
    }
    await new Promise(resolve => setTimeout(resolve, 250))
    checks.concurrentPending = await intact()
    checks.concurrentWindow = await waitForStartup('second sheet', () => respond('CancelSave')) === number(second)
    checks.concurrentCancel = await waitForStartup('second transfer', () => cancelled) === 'cancelled'
    await new Promise(resolve => setTimeout(resolve, 180))
    checks.concurrentUnchanged = await intact() && !req('node:fs').existsSync(join(dir, 'concurrent.png'))
    checks.concurrentQuiet = await other.executeJavaScript('window.flightObserver.disconnect(); !window.downloadFlew')
    const dismissed = await sampleTransfer()
    checks.concurrentProgress = pending.active && dismissed.active
    checks.noStaleFlights = pending.flights === 0 && dismissed.flights === 0
    const remaining = await savedTransfers(5 + controls.length)
    checks.concurrentHistory = remaining.length === records.length + 1 && remaining.some(r => r.filename === running.savePath && r.state === 'in_progress')
    held.end(Buffer.alloc(4096))
    await waitForStartup('first transfer finished', async () => (await downloads()).some(d => d.id === running.id && d.state === 'completed'))
    checks.concurrentFinished = req('node:fs').readFileSync(running.savePath).equals(Buffer.alloc(8192))
    return { checks, pending, dismissed, failed: Object.keys(checks).filter(k => !checks[k]) }
  } finally {
    Menu.prototype.popup = original
    server.closeAllConnections()
    server.close()
  }
}
