// Uses the real PDF renderer. Printers, dialogs and file writes are stubbed in this isolated process.
module.exports = async (req, dir) => {
  const { app, BaseWindow, webContents, dialog, Menu } = req('electron')
  if (app.isPackaged || !app.commandLine.hasSwitch('user-data-dir') || !process.env.OA_TEST_WINDOW || !globalThis.__prompts) throw Error('Requires a patched isolated development instance')
  const find = part => webContents.getAllWebContents().find(wc => wc.getURL().includes(part))
  const shell = find('view=shell')
  const invoke = (sender, ...args) => sender.executeJavaScript('window.openarc.invoke(...' + JSON.stringify(args) + ')')
  const act = (...args) => invoke(shell, ...args)
  const state = () => act('state.get')
  const command = (id, arg) => act('command.run', { id, arg })
  if (Object.keys((await state()).tabs).length) throw Error('Requires a blank profile')
  const checks = {}
  const wait = ms => new Promise(resolve => setTimeout(resolve, ms))
  const until = async (test, name) => {
    for (let i = 0; i < 120; i++) {
      const result = await test()
      if (result) return result
      await wait(40)
    }
    throw Error('Timed out waiting for ' + name)
  }
  const requests = []
  let pdf
  const server = req('node:http').createServer((request, response) => {
    if (request.url === '/submit') return response.writeHead(200, { 'Content-Type': 'text/html' }).end('<form method="POST" action="/doc"></form><script>document.forms[0].submit()</script>')
    if (request.url === '/doc') {
      requests.push(request.method)
      if (request.method !== 'POST' || !pdf) return response.writeHead(405).end()
      return response.writeHead(200, { 'Content-Type': 'application/pdf', 'Content-Length': pdf.length, 'Cache-Control': 'no-store' }).end(pdf)
    }
    response.writeHead(200, { 'Content-Type': 'text/html' })
    response.end('<!doctype html><title>Review ' + request.url + '</title><h1>OpenArc document</h1><p>Text for selection</p><script>window.printEvents=[];onbeforeprint=()=>printEvents.push("before");onafterprint=()=>printEvents.push("after")</script>')
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const base = 'http://127.0.0.1:' + server.address().port
  const prints = []
  const calls = []
  const saves = []
  const ready = (id, path, sender = shell) => until(async () => {
    const wc = webContents.fromId((await invoke(sender, 'state.get')).tabs[id]?.webContentsId ?? -1)
    if (!wc || wc.getURL() !== base + path || wc.isLoading()) return
    const print = (options, callback) => prints.push({ id: wc.id, options, callback })
    wc.print = print
    wc.savePage = async (...args) => calls.push({ id: wc.id, url: wc.getURL(), args })
    wc.downloadURL = () => { throw Error('Should use loaded document') }
    if (wc.print !== print) throw Error('Print stub unavailable')
    return wc
  }, path)
  const popup = Menu.prototype.popup
  const saveDialog = dialog.showSaveDialog
  let menu
  Menu.prototype.popup = function () { menu = this }
  dialog.showSaveDialog = (...args) => new Promise(resolve => saves.push({ parent: args[0].id, options: args.at(-1), resolve }))
  const context = (wc, selectionText = '') => {
    menu = undefined
    wc.emit('context-menu', { preventDefault() {} }, { x: 20, y: 20, linkURL: '', srcURL: '', pageURL: wc.getURL(), selectionText, mediaType: 'none', mediaFlags: {}, editFlags: {}, isEditable: false, frame: wc.mainFrame })
    return menu?.items ?? []
  }
  const fileMenu = () => Menu.getApplicationMenu().items.find(item => item.label === 'File').submenu.items
  const matchPrint = item => item.label.startsWith('Print')
  const toast = () => find('hud=toast')?.executeJavaScript('document.body.innerText')
  const output = (dir || app.getPath('userData')) + '/mock-only.html'
  try {
    checks.cmdP = fileMenu().find(matchPrint)?.accelerator === 'CmdOrCtrl+P'
    checks.saveAs = fileMenu().find(item => item.label.startsWith('Save Page As'))?.accelerator === 'CmdOrCtrl+Shift+S'
    const id = await act('tab.new', { url: base + '/page' })
    const wc = await ready(id, '/page')
    checks.windowPrint = await wc.executeJavaScript('typeof window.print === "function"')
    fileMenu().find(matchPrint)?.click()
    checks.commandTarget = prints.length === 1 && prints[0].id === wc.id
    checks.dialogRequired = prints[0]?.options?.silent === false
    await command('page.print')
    checks.noDuplicate = prints.length === 1
    prints[0]?.callback?.(false, 'Print job canceled')
    await wait(120)
    checks.cancelSilent = !globalThis.__prompts.length && !(await toast())?.includes('print')
    const original = context(wc)
    original.find(matchPrint)?.click()
    checks.contextTarget = prints.length === 2 && prints.at(-1).id === wc.id
    prints.at(-1)?.callback?.(true, '')
    context(wc, 'Text for selection').find(matchPrint)?.click()
    checks.selectionTarget = prints.length === 3 && prints.at(-1).id === wc.id
    prints.at(-1)?.callback?.(false, 'Invalid printer settings')
    checks.printFailure = !!await until(async () => (await toast())?.includes('Couldn’t print page'), 'print failure toast')
    const execute = wc.executeJavaScriptInIsolatedWorld
    let retried = 0
    try {
      wc.executeJavaScriptInIsolatedWorld = async (world, scripts, gesture) => {
        if (world === 1001 && scripts[0].code === 'window.print()' && gesture) retried++
      }
      if (wc.executeJavaScriptInIsolatedWorld === execute) throw Error('Could not isolate page print')
      await command('page.print')
      prints.at(-1).callback(false, 'No printers available on the network')
      await wait(50)
      checks.printerlessMac = retried === 1
    } finally {
      wc.executeJavaScriptInIsolatedWorld = execute
    }
    await act('settings.update', { shortcuts: { 'page.print': 'CmdOrCtrl+Alt+P' } })
    checks.printRemap = fileMenu().find(matchPrint)?.accelerator === 'CmdOrCtrl+Alt+P'
    await act('settings.update', { shortcuts: {} })
    checks.printReset = fileMenu().find(matchPrint)?.accelerator === 'CmdOrCtrl+P'
    const listenerCount = wc.listenerCount('did-start-navigation')
    const save = original.find(item => item.label.startsWith('Save As'))
    save?.click()
    await until(() => saves.length, 'Save As')
    checks.defaultName = saves[0].options.defaultPath === 'Review -page.html'
    checks.saveOwner = saves[0].parent === Object.values((await state()).windows)[0].id
    await command('page.saveAs')
    await wait(120)
    checks.oneDialog = saves.length === 1
    saves.splice(0).forEach(s => s.resolve({ canceled: true }))
    await wait(80)
    checks.cancelSave = !calls.length && wc.listenerCount('did-start-navigation') === listenerCount
    await command('page.saveAs')
    await until(() => saves.length, 'active dialog')
    // Electron never answers for a PDF that forbids printing. The next page in the tab must still print.
    await command('page.print')
    const unanswered = prints.length
    await act('tab.navigate', { tabId: id, input: base + '/other' })
    const other = await ready(id, '/other')
    await command('page.print')
    checks.printAfterUnanswered = prints.length === unanswered + 1
    if (checks.printAfterUnanswered) prints.at(-1).callback(true, '')
    saves.shift().resolve({ canceled: false, filePath: output })
    await wait(100)
    checks.navigationInvalidatesSave = !calls.length
    await command('page.saveAs')
    await until(() => saves.length, 'retry')
    saves.shift().resolve({ canceled: false, filePath: output })
    await wait(100)
    checks.retry = calls.length === 1 && calls[0].url === base + '/other' && calls[0].args.join() === [output, 'HTMLComplete'].join()
    other.savePage = async () => { throw Error('Simulated read-only target') }
    await command('page.saveAs')
    await until(() => saves.length, 'read-only dialog')
    saves.shift().resolve({ canceled: false, filePath: output })
    checks.saveFailure = !!await until(async () => (await toast())?.includes('Couldn’t save page'), 'save failure toast')
    await ready(id, '/other')
    await command('page.saveAs')
    await until(() => saves.length, 'reload dialog')
    let reloaded = false
    other.once('did-finish-load', () => { reloaded = true })
    other.reload()
    await until(() => reloaded, 'same URL reload')
    saves.shift().resolve({ canceled: false, filePath: output })
    await wait(100)
    checks.reloadInvalidatesSave = calls.length === 1
    pdf = await other.printToPDF({})
    await wait(100)
    checks.pdfBytes = pdf.length > 300 && pdf.subarray(0, 5).toString() === '%PDF-'
    checks.printEvents = await other.executeJavaScript('printEvents.join() === "before,after"')
    const id2 = await act('tab.new', { url: base + '/submit' })
    const viewer = await ready(id2, '/doc')
    checks.pdfViewer = await viewer.executeJavaScript('document.contentType === "application/pdf" && navigator.pdfViewerEnabled')
    const checkPdf = async (page, label) => {
      const frame = await until(() => page.mainFrame.frames.find(f => f.url === 'chrome-extension://mhjfbmdgcfjbbpaeojofohoefgiehjai/index.html'), 'PDF viewer')
      await until(() => frame.executeJavaScript('!!document.querySelector("pdf-viewer")?.shadowRoot?.querySelector("viewer-toolbar")'), 'toolbar')
      page.setBackgroundThrottling(false)
      await require('./capture-view.cjs')(page)
      await wait(550)
      if (dir) req('node:fs').writeFileSync(dir + '/' + label + '.png', await require('./capture-view.cjs')(page))
      const pickerReady = await frame.executeJavaScript(`(() => {
        const viewer = document.querySelector('pdf-viewer')
        if (!viewer.pdfGetSaveDataInBlocks_ || !viewer.pdfUseShowSaveFilePicker_) return false
        const picker = async options => {
          window.saveName = options.suggestedName
          const parts = []
          return { createWritable: async () => ({
            write: async bytes => parts.push(bytes),
            close: async () => { window.pdfData = Array.from(new Uint8Array(await new Blob(parts).arrayBuffer())) }
          }) }
        }
        window.showSaveFilePicker = picker
        return window.showSaveFilePicker === picker
      })()`)
      if (!pickerReady) return false
      await command('page.saveAs')
      await until(async () => saves.length || await frame.executeJavaScript('!!window.pdfData'), 'PDF output')
      const result = await frame.executeJavaScript('({ name: window.saveName, bytes: window.pdfData })')
      return !saves.length && /\.pdf$/i.test(result.name) && Buffer.from(result.bytes ?? []).equals(pdf)
    }
    checks.savePdf = await checkPdf(viewer, 'pdf')
    checks.postOnce = requests.join() === 'POST'
    const blob = await other.executeJavaScript('URL.createObjectURL(new Blob([Uint8Array.from(atob(' + JSON.stringify(pdf.toString('base64')) + '), c => c.charCodeAt(0))], { type:"application/pdf" }))')
    const id3 = await act('tab.new', { url: blob + '#toolbar=0' })
    const blobViewer = await until(async () => {
      const wc = webContents.fromId((await state()).tabs[id3]?.webContentsId ?? -1)
      return wc && wc.getURL().startsWith(blob) && !wc.isLoading() && wc
    }, 'blob viewer')
    await other.executeJavaScript('URL.revokeObjectURL(' + JSON.stringify(blob) + ')')
    checks.revokedBlob = await checkPdf(blobViewer, 'blob')
    await act('tab.close', { tabId: id3 })
    await act('split.add', { tabId: id, withTabId: id2, position: 'end' })
    for (const [index, target] of [[2, viewer], [1, other]]) {
      await command('split.focus', index)
      const before = prints.length
      await command('page.print')
      // The PDF viewer resolves pending text edits before dispatching native print.
      await until(() => prints.length > before, 'print focused pane ' + index)
      checks['pane' + index] = prints.length === before + 1 && prints.at(-1)?.id === target.id
      prints.at(-1)?.callback?.(true, '')
    }
    await act('peek.open', { url: base + '/preview' })
    const peekId = await until(async () => Object.values((await state()).windows)[0].peekTabId, 'Peek')
    const peek = await ready(peekId, '/preview')
    await command('page.print')
    checks.peekTarget = prints.at(-1)?.id === peek.id
    prints.at(-1)?.callback?.(true, '')

    // A Favorite can move while the printer or path chooser is still pending.
    await act('overlay.close')
    const first = BaseWindow.getAllWindows().find(w => w.contentView.children.some(v => v.webContents === shell))
    const favoriteId = await act('tab.new', { url: base + '/favorite' })
    await act('tab.favorite', { tabId: favoriteId })
    const favorite = await ready(favoriteId, '/favorite')
    await command('page.print')
    const pendingPrint = prints.at(-1)
    const writesBeforeMove = calls.length
    await command('page.saveAs')
    const pendingSave = await until(() => saves.shift(), 'Favorite save')
    await command('window.new')
    const secondShell = await until(() => webContents.getAllWebContents().find(w => w !== shell && w.getURL().includes('view=shell') && !w.isLoading()), 'second shell')
    const second = BaseWindow.getAllWindows().find(w => w.contentView.children.some(v => v.webContents === secondShell))
    await invoke(secondShell, 'tab.activate', { tabId: favoriteId })
    await until(() => second.contentView.children.some(v => v.webContents === favorite && v.getVisible()), 'Favorite moved to second window')
    const run = favorite.executeJavaScriptInIsolatedWorld
    let retries = 0
    try {
      favorite.executeJavaScriptInIsolatedWorld = async (world, scripts, gesture) => {
        if (scripts[0]?.code !== 'window.print()') return run.call(favorite, world, scripts, gesture)
        retries++
      }
      if (favorite.executeJavaScriptInIsolatedWorld === run) throw Error('Could not isolate print retry')
      pendingPrint.callback(false, 'No printers available on the network')
      pendingSave.resolve({ canceled: false, filePath: output })
      await wait(80)
      checks.movedPrint = pendingPrint.id === favorite.id && retries === 0
      checks.movedSave = pendingSave.parent === first.id && calls.length === writesBeforeMove
    } finally {
      favorite.executeJavaScriptInIsolatedWorld = run
    }

    // Same URL and sidebar row, different documents. Complete saves out of order.
    const shared = await act('tab.new', { url: base + '/two-windows' })
    const primary = await ready(shared, '/two-windows')
    await invoke(secondShell, 'tab.activate', { tabId: shared })
    const peer = await ready(shared, '/two-windows', secondShell)
    if (primary === peer) throw Error('Expected distinct Today documents')
    const inSecond = id => invoke(secondShell, 'command.run', { id })
    await inSecond('page.print')
    checks.secondPrint = prints.at(-1)?.id === peer.id
    prints.at(-1)?.callback?.(true, '')
    const priorWrites = calls.length
    await inSecond('page.saveAs')
    const secondSave = await until(() => saves.shift(), 'second save')
    await command('page.saveAs')
    const firstSave = await until(() => saves.shift(), 'first save')
    checks.twoSaveOwners = secondSave.parent === second.id && firstSave.parent === first.id
    firstSave.resolve({ canceled: true })
    first.emit('focus')
    secondSave.resolve({ canceled: false, filePath: output })
    await until(() => calls.length > priorWrites, 'second save after focus change')
    checks.secondAfterFocus = calls.length === priorWrites + 1 && calls.at(-1).id === peer.id
    await inSecond('page.saveAs')
    const late = await until(() => saves.shift(), 'pending second save')
    second.close()
    await until(() => second.isDestroyed() && peer.isDestroyed(), 'closed save owner')
    late.resolve({ canceled: false, filePath: output })
    await wait(100)
    checks.closedOwner = calls.length === priorWrites + 1 && !primary.isDestroyed() && (await state()).tabs[shared]?.webContentsId === primary.id
    return { checks, bytes: pdf.length, requests, failed: Object.keys(checks).filter(k => !checks[k]) }
  } finally {
    Menu.prototype.popup = popup
    dialog.showSaveDialog = saveDialog
    server.close()
  }
}
