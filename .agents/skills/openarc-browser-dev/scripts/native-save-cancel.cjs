// Optional macOS check. Cancel a real AppKit Save sheet from each route. Nothing may look saved.
const waitForStartup = require('./wait-for-startup.cjs')
const { join } = require('node:path')

module.exports = async (req, dir) => {
  const { app, BaseWindow, Menu, dialog, webContents } = req('electron')
  const fs = req('node:fs')
  const flags = app.commandLine
  if (process.platform !== 'darwin' || app.isPackaged || process.env.OA_TEST_WINDOW !== 'desktop' || !globalThis.__testSheets ||
      !['oa-isolated-test', 'use-mock-keychain', 'disable-background-networking'].every(k => flags.hasSwitch(k)) ||
      flags.getSwitchValue('proxy-server') !== 'http://127.0.0.1:1' || flags.getSwitchValue('user-data-dir') !== join(dir, 'profile')) throw Error('Use the isolated loopback runner')
  const respond = req(join(dir, 'prompt-test.node'))
  const all = () => webContents.getAllWebContents()
  const shells = () => all().filter(wc => wc.getURL().includes('view=shell') && !wc.isLoading())
  const main = shells()[0]
  const invoke = (wc, ...args) => wc.executeJavaScript('window.openarc.invoke(...' + JSON.stringify(args) + ')')
  const initial = await invoke(main, 'state.get')
  if (shells().length !== 1 || !main.isAudioMuted() || Object.keys(initial.tabs).length || initial.downloads.length) throw Error('Use one blank test window')
  const saveDialog = dialog.showSaveDialog
  dialog.showSaveDialog = globalThis.__testSheets.save
  const popup = Menu.prototype.popup
  const wait = ms => new Promise(resolve => setTimeout(resolve, ms))
  const number = wc => Number(BaseWindow.getAllWindows().find(win => win.contentView.children.some(v => v.webContents === wc)).getMediaSourceId().split(':')[1])
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2ZkAAAAASUVORK5CYII=', 'base64')
  const server = req('node:http').createServer((request, res) => {
    const path = request.url.split('?')[0]
    if (path === '/page') return res.writeHead(200, { 'Content-Type': 'text/html' }).end('<!doctype html><title>Save fixture</title><a href="/large.bin" download>Large file</a>')
    if (path === '/reset') return request.socket.destroy()
    if (path === '/redirect') return res.writeHead(302, { Location: '/fixture.png' }).end()
    if (path === '/large.bin') return res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': 8e6 }).end(Buffer.alloc(8e6))
    res.writeHead(200, { 'Content-Type': 'image/png' }).end(png)
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const base = 'http://127.0.0.1:' + server.address().port
  const files = join(dir, 'files')
  fs.mkdirSync(files)
  const checks = {}
  const views = () => all().filter(wc => /view=(shell|hud)/.test(wc.getURL()))
  // The arrow, a transfer row or a notice.
  const watch = () => Promise.all(views().map(wc => wc.executeJavaScript(`(() => {
    window.saveSigns = []
    window.saveObserver?.disconnect()
    window.saveObserver = new MutationObserver(records => {
      for (const { addedNodes } of records) for (const node of addedNodes) {
        if (node.nodeType !== 1) continue
        for (const el of [node, ...node.querySelectorAll('*')]) {
          if (el.matches('button[title="Library"] .lucide-download')) window.saveSigns.push('arrow')
          if (el.matches('[role=progressbar]')) window.saveSigns.push('row')
          if (el.matches('[role=status]')) window.saveSigns.push('notice ' + el.textContent)
        }
      }
    })
    window.saveObserver.observe(document.documentElement, { childList: true, subtree: true })
  })()`)))
  const signs = async () => (await Promise.all(views().map(wc => wc.executeJavaScript('window.saveSigns ?? []')))).flat()
  const open = async (shell, path) => {
    const id = await invoke(shell, 'tab.new', { url: base + path })
    return waitForStartup(path, async () => {
      const wc = webContents.fromId((await invoke(shell, 'state.get')).tabs[id]?.webContentsId ?? -1)
      return wc && wc.getURL() === base + path && !wc.isLoading() && wc
    })
  }
  const cancel = async (name, shell, page, start, transfer = true) => {
    let result
    const before = (await invoke(shell, 'state.get')).downloads.length
    const started = (_event, item) => item.once('done', (_e, state) => { result = state })
    page.session.once('will-download', started)
    await watch()
    await start()
    // Let the bytes arrive while the sheet is open.
    await wait(350)
    const parent = await waitForStartup(name + ' save sheet', () => respond('CancelSave'))
    checks[name + 'Window'] = parent === number(shell)
    if (transfer) checks[name + 'Cancelled'] = await waitForStartup(name + ' cancelled', () => result) === 'cancelled'
    await wait(300)
    page.session.off('will-download', started)
    const seen = await signs()
    if (seen.length) console.info('Signs of a save after Cancel', name, seen.join())
    checks[name + 'Quiet'] = !seen.length
    checks[name + 'NoRecord'] = (await invoke(shell, 'state.get')).downloads.length === before && !respond('CancelSave')
  }
  const choose = (page, label, params) => () => {
    Menu.prototype.popup = function (options) {
      Menu.prototype.popup = popup
      this.items.find(item => item.label === label).click()
      options?.callback?.()
    }
    page.emit('context-menu', {}, { x: 1, y: 1, frame: page.mainFrame, mediaType: 'none', srcURL: '', pageURL: page.getURL(), linkURL: '', selectionText: '', editFlags: {}, mediaFlags: {}, ...params })
  }
  const image = (page, srcURL) => choose(page, 'Save Image As…', { mediaType: 'image', srcURL })
  const link = (page, linkURL) => choose(page, 'Save Link As…', { linkURL })
  const site = page => () => page.executeJavaScript('document.querySelector("a").click()', true)
  try {
    await invoke(main, 'settings.update', { downloadPath: files, askWhereToSave: false })
    const page = await open(main, '/page')
    await cancel('image', main, page, image(page, base + '/fixture.png'))
    await cancel('redirect', main, page, image(page, base + '/redirect'))
    await cancel('data', main, page, image(page, 'data:image/png;base64,' + png.toString('base64')))
    await cancel('blob', main, page, image(page, await page.executeJavaScript('URL.createObjectURL(new Blob(["fixture"], { type: "image/png" }))')))
    await cancel('large', main, page, link(page, base + '/large.bin'))
    await cancel('failed', main, page, link(page, base + '/reset'))
    await cancel('html', main, page, () => invoke(main, 'command.run', { id: 'page.saveAs' }), false)
    // Notices replace the arrow while the sidebar is hidden.
    await invoke(main, 'command.run', { id: 'sidebar.toggle' })
    await wait(500)
    await cancel('hidden', main, page, image(page, base + '/fixture.png'))
    await invoke(main, 'command.run', { id: 'sidebar.toggle' })
    await wait(500)

    await invoke(main, 'command.run', { id: 'window.incognito' })
    const other = await waitForStartup('private window', () => shells().find(wc => wc !== main))
    const hidden = await open(other, '/page')
    await cancel('private', other, hidden, image(hidden, base + '/fixture.png'))
    await invoke(main, 'settings.update', { askWhereToSave: true })
    await cancel('privateSite', other, hidden, site(hidden))
    await cancel('site', main, page, site(page))
    checks.noFiles = !fs.readdirSync(files).length

    // The same signs must appear for a file that is saved.
    await invoke(main, 'settings.update', { askWhereToSave: false })
    const reduced = await main.executeJavaScript('matchMedia("(prefers-reduced-motion: reduce)").matches')
    const saved = await open(main, '/control.png')
    await watch()
    saved.downloadURL(base + '/control.png')
    await waitForStartup('saved file', () => fs.existsSync(join(files, 'control.png')))
    await wait(300)
    const control = await signs()
    checks.savedArrow = control.includes('arrow') === !reduced
    checks.savedRow = control.includes('row')
    return { checks, control, failed: Object.keys(checks).filter(k => !checks[k]) }
  } finally {
    Menu.prototype.popup = popup
    dialog.showSaveDialog = saveDialog
    server.closeAllConnections()
    server.close()
  }
}
