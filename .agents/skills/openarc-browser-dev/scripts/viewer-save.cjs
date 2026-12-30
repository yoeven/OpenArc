// Save actual viewer documents. Only the destination is supplied in place of the native chooser.
const waitForStartup = require('./wait-for-startup.cjs')

module.exports = async (req, dir) => {
  const { app, BaseWindow, webContents, dialog, Menu } = req('electron')
  const fs = req('node:fs')
  const { basename, join } = req('node:path')
  const { pathToFileURL } = req('node:url')
  if (!dir || app.isPackaged || !globalThis.__prompts || !process.env.OA_TEST_WINDOW || !['user-data-dir', 'oa-isolated-test', 'use-mock-keychain'].every(k => app.commandLine.hasSwitch(k))) throw Error('Use the isolated runner')
  const shell = webContents.getAllWebContents().find(wc => wc.getURL().includes('view=shell'))
  const invoke = (wc, ...args) => wc.executeJavaScript('window.openarc.invoke(...' + JSON.stringify(args) + ')')
  const act = (...args) => invoke(shell, ...args)
  const state = () => act('state.get')
  if (!shell.isAudioMuted() || Object.keys((await state()).tabs).length) throw Error('Use a blank profile')
  // Save As should ask even if ordinary downloads are automatic.
  await act('settings.update', { askWhereToSave: false })
  const checks = {}
  const observed = {}
  const submissions = []
  const wav = Buffer.alloc(844, 128)
  Buffer.from('524946464403000057415645666d74201000000001000100401f0000401f0000010008006461746120030000', 'hex').copy(wav)
  const files = {
    'sample.png': ['image/png', Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2ZkAAAAASUVORK5CYII=', 'base64')],
    'note.txt': ['text/plain', Buffer.from('Example & <strong>untouched</strong>\r\nUnicode ✓')],
    'data.json': ['application/json', Buffer.from('{ "example":true }\n')],
    'clip.wav': ['audio/wav', wav],
    'vector.svg': ['image/svg+xml', Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="8" height="8"><circle cx="4" cy="4" r="3" /></svg>')],
    'doc.xml': ['application/xml', Buffer.from('<?xml version="1.0"?><example>original</example>')]
  }
  const server = req('node:http').createServer((request, response) => {
    if (request.url.endsWith('?form')) submissions.push(request.method)
    if (request.url === '/empty' || (request.url.endsWith('?form') && submissions.join() === 'POST,GET')) return response.writeHead(204).end()
    if (request.url === '/attachment') return response.writeHead(200, { 'Content-Disposition': 'attachment; filename="extra.txt"' }).end('attachment')
    const name = new URL(request.url, 'http://127.0.0.1').pathname.slice(1)
    if (!Object.hasOwn(files, name)) return response.writeHead(404).end()
    const [mime, bytes] = files[name]
    response.writeHead(200, { 'Content-Type': mime, 'Content-Length': bytes.length, 'Cache-Control': 'no-store' }).end(bytes)
  })
  const destination = fs.mkdtempSync(join(dir, 'save-'))
  const saveDialog = dialog.showSaveDialog
  await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve))
  const origin = 'http://127.0.0.1:' + server.address().port
  const uncommitted = async (wc, path) => {
    await wc.executeJavaScript('window.retainedDocument = true')
    await wc.loadURL(origin + path).catch(error => {
      if (error.code !== 'ERR_ABORTED' && error.code !== 'ERR_FAILED') throw error
    })
    checks['retained' + path] = await wc.executeJavaScript('window.retainedDocument === true')
  }
  try {
    for (const mode of ['file', 'web']) for (const [name, [mime, bytes]] of Object.entries(files)) {
      const label = mode + '-' + name
      const source = join(destination, name)
      if (mode === 'file') fs.writeFileSync(source, bytes)
      const url = mode === 'file' ? pathToFileURL(source).href : origin + '/' + name + '?sample=1'
      const id = await act('tab.new', { url })
      const wc = await waitForStartup(label, async () => {
        const page = webContents.fromId((await state()).tabs[id]?.webContentsId ?? -1)
        return page && page.getURL() === url && !page.isLoading() && page
      })
      const info = observed[label] = { mime: await wc.executeJavaScript('document.contentType'), dialogs: 0 }
      checks[label + '.document'] = info.mime === (mode === 'file' && name === 'doc.xml' ? 'text/xml' : mime)
      if (label === 'web-note.txt') await uncommitted(wc, '/empty')
      if (label === 'web-data.json') await uncommitted(wc, '/attachment')
      const output = join(destination, label)
      const listeners = wc.listenerCount('did-start-navigation')
      dialog.showSaveDialog = async (...args) => {
        info.dialogs++
        info.suggested = basename(args.at(-1).defaultPath)
        return { canceled: false, filePath: output }
      }
      const onDownload = (event, item, owner) => {
        if (owner !== wc || item.getURL() !== url) return event.preventDefault()
        const prompt = item.getSaveDialogOptions()?.defaultPath
        if (prompt && !item.getSavePath()) info.dialogs++
        info.suggested = basename(prompt || item.getFilename())
        info.download = 'pending'
        item.setSavePath(output)
        item.once('done', (_event, result) => { info.download = result })
      }
      wc.session.on('will-download', onDownload)
      try {
        if (mode === 'file') {
          const file = Menu.getApplicationMenu().items.find(item => item.label === 'File')
          file.submenu.items.find(item => item.label.startsWith('Save Page As')).click()
        } else await act('command.run', { id: 'page.saveAs' })
        const deadline = performance.now() + 5000
        while (!info.suggested || info.download === 'pending' || wc.listenerCount('did-start-navigation') !== listeners) {
          if (performance.now() >= deadline) throw Error('Save As did not settle for ' + label)
          await new Promise(resolve => setTimeout(resolve, 25))
        }
      } finally {
        wc.session.removeListener('will-download', onDownload)
        dialog.showSaveDialog = saveDialog
      }
      checks[label + '.choose'] = info.dialogs === 1
      checks[label + '.name'] = info.suggested === name
      checks[label + '.original'] = (!info.download || info.download === 'completed') && fs.existsSync(output) && fs.readFileSync(output).equals(bytes)
      checks[label + '.retained'] = wc.getURL() === url && (await state()).tabs[id]?.webContentsId === wc.id
    }
    // A GET of a POST result URL can silently save a different file. No request may replay.
    const selected = Object.values((await state()).windows)[0].focusedTabId
    const page = webContents.fromId((await state()).tabs[selected].webContentsId)
    const unexpected = []
    const prevent = event => {
      unexpected.push('download')
      event.preventDefault()
    }
    page.session.on('will-download', prevent)
    dialog.showSaveDialog = async () => {
      unexpected.push('save')
      return { canceled: true }
    }
    try {
      await page.loadURL(origin + '/note.txt?form', { postData: [{ type: 'rawData', bytes: Buffer.from('fixture=true') }] })
      // A GET of this same URL that returns 204 leaves the POST result in place.
      await uncommitted(page, '/note.txt?form')
      checks.formRequests = submissions.join() === 'POST,GET'
      await act('command.run', { id: 'page.saveAs' })
      await waitForStartup('explanation for a form result', async () => {
        const hud = webContents.getAllWebContents().find(w => w.getURL().includes('hud=toast'))
        return unexpected.length || (hud && (await hud.executeJavaScript('document.body.innerText')).includes('Couldn’t save the original file'))
      })
      checks.noReplay = submissions.join() === 'POST,GET'
      checks.noSubstitute = !unexpected.length
    } finally {
      page.session.off('will-download', prevent)
      dialog.showSaveDialog = saveDialog
    }

    // Favorites move one live page. Today tabs load a separate document in each window.
    const attached = (win, wc) => win.contentView.children.some(v => v.webContents === wc && v.getVisible())
    const favorite = Object.values((await state()).tabs).find(t => t.url === origin + '/sample.png?sample=1')
    const original = webContents.fromId(favorite.webContentsId)
    await act('tab.favorite', { tabId: favorite.id })
    await act('tab.activate', { tabId: favorite.id })
    const first = await waitForStartup('original image window', () => BaseWindow.getAllWindows().find(w => attached(w, original)))
    await act('command.run', { id: 'window.new' })
    const secondShell = await waitForStartup('second window', () => webContents.getAllWebContents().find(w => w !== shell && w.getURL().includes('view=shell') && !w.isLoading()))
    const second = BaseWindow.getAllWindows().find(w => w.contentView.children.some(v => v.webContents === secondShell))
    const saveInSecond = async (label, tabId, source) => {
      const imageUrl = source.getURL()
      await invoke(secondShell, 'tab.activate', { tabId })
      const image = await waitForStartup(label + ' in second window', async () => {
        const current = await invoke(secondShell, 'state.get')
        const wc = webContents.fromId(current.tabs[tabId]?.webContentsId ?? -1)
        return wc && attached(second, wc) && wc.getURL() === imageUrl && !wc.isLoading() && wc
      })
      const output = join(destination, label + '.png')
      const popup = Menu.prototype.popup
      const info = observed[label] = { first: first.id, second: second.id, originalPage: source.id, savingPage: image.id }
      const intercept = function (options) {
        info.menu = options?.window?.id
        this.items.find(item => item.label === 'Save Image As…').click()
        options?.callback?.()
      }
      // Inspect native save options before supplying a path so the real sheet stays closed.
      const download = (event, item, owner) => {
        if (owner !== image || item.getURL() !== imageUrl) return event.preventDefault()
        const options = item.getSaveDialogOptions()
        info.dialog = options.window?.id
        info.prompt = basename(options.defaultPath || '')
        item.setSavePath(output)
        item.once('done', (_event, result) => {
          info.result = result
          info.detached = !item.getSaveDialogOptions().window
        })
      }
      try {
        image.session.on('will-download', download)
        Menu.prototype.popup = intercept
        if (Menu.prototype.popup !== intercept) throw Error('Cannot safely intercept the image menu')
        image.emit('context-menu', {}, { x: 1, y: 1, frame: image.mainFrame, mediaType: 'image', srcURL: imageUrl, pageURL: imageUrl, linkURL: '', selectionText: '', editFlags: {}, mediaFlags: {} })
        await waitForStartup(label + ' download', () => info.result)
        checks[label + 'MenuOwner'] = info.menu === second.id
        checks[label + 'SaveOwner'] = info.dialog === second.id && info.prompt === 'sample.png'
        checks[label + 'SaveReleased'] = info.detached
        checks[label + 'Saved'] = info.result === 'completed' && fs.readFileSync(output).equals(files['sample.png'][1])
        const current = await invoke(secondShell, 'state.get')
        checks[label + 'StayedInSecond'] = attached(second, image) && !attached(first, image) &&
          current.windows[second.id].focusedTabId === tabId && current.tabs[tabId]?.webContentsId === image.id
        return image
      } finally {
        Menu.prototype.popup = popup
        image.session.off('will-download', download)
      }
    }
    try {
      const shared = await saveInSecond('image', favorite.id, original)
      checks.favoriteReused = shared === original && (await state()).tabs[favorite.id]?.location === 'favorite'
      const url = origin + '/sample.png?today'
      const today = await act('tab.new', { url })
      const source = await waitForStartup('Today image in first window', async () => {
        const wc = webContents.fromId((await state()).tabs[today]?.webContentsId ?? -1)
        return wc && attached(first, wc) && wc.getURL() === url && !wc.isLoading() && wc
      })
      await source.executeJavaScript('window.originalImage = true')
      const other = await saveInSecond('todayImage', today, source)
      const current = await state()
      checks.todayIndependent = other !== source && !await other.executeJavaScript('window.originalImage === true')
      checks.todayFirstIntact = current.windows[first.id].focusedTabId === today && current.tabs[today]?.location === 'today' &&
        current.tabs[today].webContentsId === source.id && attached(first, source) && await source.executeJavaScript('window.originalImage === true')
    } finally {
      second.close()
    }
    return { checks, observed, failed: Object.keys(checks).filter(key => !checks[key]) }
  } finally {
    server.closeAllConnections()
    server.close()
  }
}
