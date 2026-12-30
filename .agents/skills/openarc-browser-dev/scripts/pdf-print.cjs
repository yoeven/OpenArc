// Part of pdf-controls.cjs. No print panel can open: every contents' print and the viewer's last print message are stubbed.
module.exports = (req, { checks, act, contents, until, wait, viewer }) => {
  const { app, BrowserWindow, Menu, session } = req('electron')
  const { PDFDocument, PDFName } = require('pdf-lib')
  const jobs = []
  let created
  const guard = target => {
    const print = (options, callback) => jobs.push({ page: target, options, callback })
    target.print = print
    if (target.print !== print) throw Error('Cannot stub printing')
  }
  const watch = (_event, target) => {
    guard(target)
    created?.(target)
  }
  for (const target of contents()) guard(target)
  app.on('web-contents-created', watch)

  const copies = () => contents().filter(w => w.session === session.fromPartition('pdf-print', { cache: false }))
  const viewerOf = page => page.mainFrame.frames.find(f => f.url === viewer)
  // A PDF frame inside the viewer kills the browser. Record the attempt and keep the frame out, so its print can never run either.
  const stub = frame => frame.executeJavaScript(`(() => {
    window.nested ??= 0
    window.nativePrints ??= 0
    if (window.stubbed) return true
    const append = document.body.append
    document.body.append = function (child, ...rest) { child instanceof HTMLIFrameElement ? window.nested++ : append.call(this, child, ...rest) }
    const controller = document.querySelector('pdf-viewer').pluginController_
    const post = controller.postMessage_
    const last = function (message) { message.type === 'print' ? window.nativePrints++ : post.call(this, message) }
    controller.postMessage_ = last
    return window.stubbed = controller.postMessage_ === last
  })()`).then(ok => { if (!ok) throw Error('Cannot stub the viewer print') })
  const nested = frame => frame.executeJavaScript('window.nested')
  const nativePrints = frame => frame.executeJavaScript('window.nativePrints')
  const command = () => Menu.getApplicationMenu().items.find(i => i.label === 'File').submenu.items.find(i => i.label.startsWith('Print')).click()
  const next = async (start, frame) => {
    const before = jobs.length
    await start()
    return until(async () => {
      if (frame && await nested(frame)) throw Error('A PDF frame was added inside the PDF viewer')
      return jobs[before]
    }, 'print request')
  }
  const closed = () => until(() => !copies().length, 'closed print copy')
  const toast = async () => (await Promise.all(contents().filter(w => w.getURL().includes('hud=toast')).map(w => w.executeJavaScript('document.body.innerText')))).join()
  const find = async (page, text) => {
    let matches
    const found = (_event, result) => { if (result.requestId === search && result.finalUpdate) matches = result.matches }
    page.on('found-in-page', found)
    const search = page.findInPage(text)
    try {
      await until(() => matches !== undefined, 'text in the print copy')
      return matches
    } finally {
      page.off('found-in-page', found)
      page.stopFindInPage('clearSelection')
    }
  }
  const bytesOf = async page => Buffer.from(await viewerOf(page).executeJavaScript(`(async () => {
    const block = await document.querySelector('pdf-viewer').pluginController_.getSaveDataBlock('ORIGINAL', 0, 0)
    return Array.from(new Uint8Array(block.dataToSave))
  })()`))
  const failure = 'Couldn’t print the PDF with text. Your edits are still open.'

  const unedited = async (page, button) => {
    const frame = viewerOf(page)
    await stub(frame)
    await button()
    await until(() => nativePrints(frame), 'viewer print')
    checks.uneditedButton = await nativePrints(frame) === 1 && !jobs.length
    const job = await next(command)
    job.callback(true, '')
    await wait(60)
    checks.uneditedCommand = job.page === page && job.options.silent === false && !copies().length
  }

  // Returns what the copy would print, so the caller can open and search it.
  const edited = async (page, button, text) => {
    const frame = viewerOf(page)
    await stub(frame)
    const used = await nativePrints(frame)
    const before = contents().length
    const state = await act('state.get')
    const first = await next(button, frame)
    const copy = first.page
    const win = BrowserWindow.fromWebContents(copy)
    checks.printCopy = copy !== page && copy.session !== page.session && first.options.silent === false && copies().length === 1 && viewerOf(copy) && await find(copy, text) === 1
    checks.copyHidden = !win.isVisible() && !win.isFocused() && win.getTitle() === state.tabs[Object.keys(state.tabs).find(id => state.tabs[id].webContentsId === page.id)].title
    checks.copyPrivate = !copy.session.isPersistent() && !copy.session.getStoragePath() && (await copy.session.fetch(page.getURL())).status === 404 && (await copy.session.fetch(copy.getURL())).status === 404
    const after = await act('state.get')
    checks.copyNotATab = !JSON.stringify(after).includes('.invalid') && Object.keys(after.tabs).length === Object.keys(state.tabs).length && Object.keys(after.windows).length === Object.keys(state.windows).length
    const printed = await copy.printToPDF({})
    command()
    await button()
    await wait(5000)
    checks.oneCopy = jobs.at(-1) === first && copies().length === 1
    checks.copyStaysOpen = !copy.isDestroyed() && !page.isCrashed() && await nested(frame) === 0 && page.mainFrame.framesInSubtree.filter(f => f.url === viewer).length === 1
    first.callback(false, 'Print job canceled')
    await closed()
    checks.cancelPrint = !(await toast()).includes('print')

    const second = await next(command, frame)
    checks.commandCopy = second.page !== page && second.page !== copy && await find(second.page, text) === 1
    second.callback(false, 'Print job failed')
    await closed()
    checks.failedPrint = !!await until(async () => (await toast()).includes(failure), 'print failure')

    // Without a printer Electron refuses first. The copy's own viewer prints next and reports the end through afterprint.
    const third = await next(command, frame)
    const inner = viewerOf(third.page)
    await stub(inner)
    third.callback(false, 'No printers available on the network')
    await until(() => nativePrints(inner), 'print from the copy')
    await wait(500)
    checks.printerlessCopy = await nativePrints(inner) === 1 && await nativePrints(frame) === used && copies().length === 1
    await inner.frames[0].executeJavaScript('void dispatchEvent(new Event("afterprint"))')
    await closed()
    const last = await next(button, frame)
    last.callback(true, '')
    await closed()
    checks.retryPrint = last.page !== page && await page.executeJavaScript('document.contentType') === 'application/pdf' && await frame.executeJavaScript('document.querySelector("pdf-viewer").hasUnsavedEdits_')
    checks.noCopiesLeft = contents().filter(w => !w.getURL().includes('hud=')).length <= before && !BrowserWindow.getAllWindows().some(w => w.webContents.getURL().includes('.invalid'))
    return printed
  }

  // Text the user removed is still in the original document, so it needs the copy as well.
  const removed = async (page, gone, kept) => {
    const frame = viewerOf(page)
    await stub(frame)
    const job = await next(command, frame)
    checks.printRemovedText = job.page !== page && await find(job.page, gone) === 0 && await find(job.page, kept) > 0
    job.callback(true, '')
    await closed()
  }

  const open = async (invoke, url, text) => {
    const id = await invoke('tab.new', { url })
    const page = await until(async () => {
      const current = req('electron').webContents.fromId((await invoke('state.get')).tabs[id]?.webContentsId ?? -1)
      return current?.getURL() === url && !current.isLoading() && viewerOf(current) && current
    }, 'PDF tab')
    page.setBackgroundThrottling(false)
    const frame = viewerOf(page)
    await until(() => frame.executeJavaScript('!!document.querySelector("pdf-viewer")?.openArcPrintBytes_ && document.querySelector("pdf-viewer").loadState_ === "success"'), 'text editor')
    await stub(frame)
    await frame.executeJavaScript(`(async () => {
      const { Ink2Manager } = await import('./pdf_viewer_wrapper.js')
      const manager = Ink2Manager.getInstance()
      await manager.initializeTextAnnotations()
      manager.commitTextAnnotation({
        id: 900, pageIndex: 0, text: ${JSON.stringify(text)}, textOrientation: 0, pdfZoom: 1, viewportOrientation: 0,
        textAttributes: { size: 24, color: { r: 0, g: 0, b: 0 }, typeface: 'sans-serif', alignment: 'left', styles: { bold: false, italic: false, underline: false, strikethrough: false } },
        textBoxRect: { locationX: 80, locationY: 200, width: 320, height: 60 }
      }, true, [])
      document.querySelector('pdf-viewer').setShowBeforeUnloadDialog_(false)
    })()`)
    return { id, page, frame }
  }
  const lifetime = async (url, other) => {
    // The page leaves, hides or closes while its copy is loading. Nothing may print and nothing may stay behind.
    const interrupted = async (name, action) => {
      const before = jobs.length
      let copy
      created = target => {
        if (copy || target.session.isPersistent()) return
        copy = target
        void action()
      }
      try {
        command()
        await until(() => copy, name + ' copy')
        await until(() => copy.isDestroyed(), name + ' copy to close')
        await wait(300)
        checks[name] = jobs.length === before && !copies().length
      } finally {
        created = undefined
      }
    }
    const first = await open(act, url, 'Lifetime check')
    const visible = await next(command, first.frame)
    const source = await PDFDocument.load(await bytesOf(first.page))
    const output = await PDFDocument.load(await bytesOf(visible.page))
    checks.noOpenAction = source.catalog.has(PDFName.of('OpenAction')) && !output.catalog.has(PDFName.of('OpenAction')) && output.getPageCount() === source.getPageCount()
    visible.callback(true, '')
    await closed()
    await interrupted('hiddenTab', () => act('tab.new', { url: other }))
    await act('tab.activate', { tabId: first.id })
    await until(async () => (await act('state.get')).tabs[first.id].webContentsId === first.page.id, 'PDF tab again')
    await interrupted('navigatedTab', () => first.page.loadURL(other))
    const second = await open(act, url, 'Lifetime check')
    await interrupted('closedTab', () => act('tab.close', { tabId: second.id }))
    const third = await open(act, url, 'Lifetime check')
    const pending = await next(command, third.frame)
    await act('tab.close', { tabId: third.id })
    await closed()
    pending.callback(false, 'Print job failed')
    // A page's own frame may log the same words. Only the viewer of a PDF counts.
    const plain = await act('tab.new', { url: other })
    const page = await until(async () => {
      const current = req('electron').webContents.fromId((await act('state.get')).tabs[plain]?.webContentsId ?? -1)
      return current?.getURL() === other && !current.isLoading() && current
    }, 'web page')
    const before = jobs.length
    await page.executeJavaScript('console.info("openarc-pdf-print")')
    await wait(300)
    checks.pageCannotPrint = jobs.length === before && !copies().length

    const { shell: hidden, win } = await require('./open-test-window.cjs')(req, 'incognito', () => act('command.run', { id: 'window.incognito' }))
    const invoke = (...args) => hidden.executeJavaScript('window.openarc.invoke(...' + JSON.stringify(args) + ')')
    const secret = await open(invoke, url, 'Private check')
    const run = () => invoke('command.run', { id: 'page.print' })
    const job = await next(run, secret.frame)
    checks.incognito = job.page.session !== secret.page.session && !job.page.session.isPersistent() && await find(job.page, 'Private check') === 1
    win.destroy()
    await closed()
    checks.incognitoClosed = !JSON.stringify(await act('state.get')).includes('.invalid')
  }
  return { unedited, edited, removed, lifetime, restore: () => app.off('web-contents-created', watch) }
}
