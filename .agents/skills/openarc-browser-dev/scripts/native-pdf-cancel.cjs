// Opt in with check-browser.mjs --jobs=1 --strict native-pdf-cancel.
// The only permitted print targets are this one generated PDF and OpenArc's own copy of it with added text.
const { basename, dirname, join, resolve } = require('node:path')

module.exports = async (req, dir) => {
  const { app, BaseWindow, webContents } = req('electron')
  const flags = app.commandLine
  if (process.platform !== 'darwin' || app.isPackaged || process.env.OA_TEST_WINDOW !== 'desktop' || !Array.isArray(globalThis.__prompts) ||
      !['oa-isolated-test', 'use-mock-keychain', 'disable-background-networking'].every(key => flags.hasSwitch(key)) ||
      flags.getSwitchValue('proxy-server') !== 'http://127.0.0.1:1' || flags.hasSwitch('oa-visible-test') ||
      basename(dir) !== 'native-pdf-cancel' || flags.getSwitchValue('user-data-dir') !== join(dir, 'profile')) {
    throw Error('Requires a loopback-only, isolated macOS development fixture')
  }
  const shell = webContents.getAllWebContents().find(wc => wc.getURL().includes('view=shell'))
  const owner = BaseWindow.getAllWindows().find(w => w.contentView.children.some(v => v.webContents === shell))
  const act = (...args) => shell.executeJavaScript('window.openarc.invoke(...' + JSON.stringify(args) + ')')
  const state = () => act('state.get')
  const initial = await state()
  if (Object.keys(initial.windows).length !== 1 || !initial.windows[owner.id] || Object.keys(initial.tabs).length || initial.downloads.length) throw Error('Requires a clean test window')
  const arm = req(join(dir, 'native-pdf-cancel.node'))
  const { PDFDocument } = require('pdf-lib')
  const pdf = await PDFDocument.create()
  pdf.addPage().drawText('OpenArc print cancellation fixture')
  const bytes = Buffer.from(await pdf.save())
  const server = req('node:http').createServer((request, response) => {
    if (request.url !== '/fixture.pdf') return response.writeHead(404).end()
    response.writeHead(200, { 'Content-Type': 'application/pdf', 'Content-Length': bytes.length, 'Cache-Control': 'no-store' }).end(bytes)
  })
  await new Promise((ok, fail) => server.once('error', fail).listen(0, '127.0.0.1', ok))
  const url = 'http://127.0.0.1:' + server.address().port + '/fixture.pdf'
  const wait = ms => new Promise(resolve => setTimeout(resolve, ms))
  const until = async (test, label) => {
    const deadline = Date.now() + 8000
    do {
      const value = await test()
      if (value) return value
      await wait(50)
    } while (Date.now() < deadline)
    throw Error('Timed out waiting for ' + label)
  }
  try {
    const id = await act('tab.new', { url })
    const page = await until(async () => {
      const tab = (await state()).tabs[id]
      const wc = webContents.fromId(tab?.webContentsId ?? -1)
      return wc && wc.getURL() === url && !wc.isLoading() && wc
    }, 'generated PDF')
    page.setBackgroundThrottling(false)
    const viewer = await until(() => page.mainFrame.frames.find(f => f.url === 'chrome-extension://mhjfbmdgcfjbbpaeojofohoefgiehjai/index.html'), 'PDF viewer')
    await until(() => viewer.executeJavaScript(`(() => {
      const root = document.querySelector('pdf-viewer')?.shadowRoot
      const thumb = root?.querySelector('#sidenav')?.shadowRoot?.querySelector('#thumbnail-bar')?.shadowRoot?.querySelector('viewer-thumbnail')
      return !!thumb?.shadowRoot?.querySelector('canvas')?.width
    })()`), 'PDF rendering')
    const ready = await state()
    const visible = () => owner.contentView.children.some(v => v.getVisible() && v.webContents === page)
    if (page === shell || !visible() || ready.windows[owner.id].focusedTabId !== id || Object.keys(ready.tabs).length !== 1 ||
        !await page.executeJavaScript('document.contentType === "application/pdf" && navigator.pdfViewerEnabled')) throw Error('Wrong print target')

    let attempts = 0
    let outcome
    const original = page.print.bind(page)
    const guard = (options, callback) => {
      if (++attempts !== 1 || options?.silent !== false || Object.keys(options).length !== 1 || typeof callback !== 'function' ||
          !visible() || page.getURL() !== url || !page.mainFrame.frames.includes(viewer)) throw Error('Refusing unexpected print request')
      original({ silent: false }, (success, reason) => {
        outcome = { success, noPrinters: reason === 'No printers available on the network', cancellation: /cancelled|canceled/i.test(reason) }
        callback(success, reason)
      })
    }
    page.print = guard
    if (page.print !== guard) throw Error('Unable to guard the PDF print request')
    // Refuse even a future command routing regression that targets the shell or a HUD.
    const refuse = () => { throw Error('Print request outside the PDF') }
    for (const other of webContents.getAllWebContents()) {
      if (other === page) continue
      other.print = refuse
      if (other.print !== refuse) throw Error('Unable to isolate the PDF print target')
    }
    // pdfPrint.ts keeps an edited copy open until this event. It must arrive from the real panel, even after Cancel.
    const plugin = viewer.frames[0]
    await plugin.executeJavaScript('window.printEvents = []; for (const type of ["beforeprint", "afterprint"]) addEventListener(type, () => printEvents.push(type)); true')
    const report = arm(process.pid, Number(owner.getMediaSourceId().split(':')[1]))
    await act('command.run', { id: 'page.print' })
    await until(() => outcome, 'native print cancellation')
    const panel = await until(() => {
      const current = JSON.parse(report())
      return current.calls === 1 && current.closed && current
    }, 'print panel dismissal')
    const events = await until(() => plugin.executeJavaScript('printEvents.includes("afterprint") && printEvents.join()'), 'end of printing')
    const final = await state()
    const checks = {
      target: attempts === 1,
      shown: panel.calls === 1 && ['modal', 'sheet'].includes(panel.presentation),
      nativeCancellation: panel.cancelled && panel.closed,
      noJob: outcome.success === false && (outcome.cancellation || outcome.noPrinters) && panel.cancelled,
      endReported: events === 'beforeprint,afterprint',
      retained: final.windows[owner.id].focusedTabId === id && page.getURL() === url && visible(),
      noDialogsOrDownloads: !globalThis.__prompts.length && !final.downloads.length
    }

    // Added text prints from a hidden copy. A PDF inside the viewer page once ended the browser here while the panel was open.
    await until(() => viewer.executeJavaScript('!!document.querySelector("pdf-viewer").openArcPrintBytes_'), 'text editor')
    await viewer.executeJavaScript(`(async () => {
      const { Ink2Manager } = await import('./pdf_viewer_wrapper.js')
      const manager = Ink2Manager.getInstance()
      await manager.initializeTextAnnotations()
      manager.commitTextAnnotation({
        id: 900, pageIndex: 0, text: 'Added text', textOrientation: 0, pdfZoom: 1, viewportOrientation: 0,
        textAttributes: { size: 24, color: { r: 0, g: 0, b: 0 }, typeface: 'sans-serif', alignment: 'left', styles: { bold: false, italic: false, underline: false, strikethrough: false } },
        textBoxRect: { locationX: 80, locationY: 200, width: 320, height: 60 }
      }, true, [])
    })()`)
    const before = webContents.getAllWebContents().length
    let copy, copyPrints = 0
    app.on('web-contents-created', (_event, wc) => {
      const print = wc.print.bind(wc)
      wc.print = (options, callback) => {
        if (copy || options?.silent !== false || Object.keys(options).length !== 1 || !/^https:\/\/[\w-]+\.invalid\/document\.pdf$/.test(wc.getURL()) || wc.session.isPersistent()) throw Error('Refusing unexpected print request')
        copy = wc
        copyPrints++
        print({ silent: false }, callback)
      }
    })
    await act('command.run', { id: 'page.print' })
    const edited = await until(() => {
      const current = JSON.parse(report())
      return current.calls === 2 && current.closed && current
    }, 'print panel for the edited PDF')
    await until(() => copy.isDestroyed(), 'the hidden copy to close')
    const kept = await state()
    Object.assign(checks, {
      editedTarget: copyPrints === 1 && attempts === 1,
      editedCancellation: edited.cancelled && ['modal', 'sheet'].includes(edited.presentation),
      editedRetained: kept.windows[owner.id].focusedTabId === id && !page.isCrashed() && await viewer.executeJavaScript('document.querySelector("pdf-viewer").hasUnsavedEdits_ === true'),
      noCopyLeft: webContents.getAllWebContents().length <= before,
      editedNoDialogs: !globalThis.__prompts.length && !kept.downloads.length
    })
    return { checks, panel, outcome, failed: Object.keys(checks).filter(key => !checks[key]) }
  } finally {
    server.close()
  }
}

module.exports.prepare = async (dir, env, run) => {
  if (process.platform !== 'darwin' || env.OA_LOOPBACK_ONLY !== '1' || basename(dir) !== 'native-pdf-cancel') throw Error('Use the isolated macOS runner')
  const helper = join(dir, 'native-pdf-cancel.node')
  await run('clang', ['-fobjc-arc', '-DNAPI_VERSION=8', '-DNODE_GYP_MODULE_NAME=oa_native_pdf_cancel',
    '-I' + resolve(dirname(process.execPath), '../include/node'), '-bundle', '-undefined', 'dynamic_lookup',
    '-framework', 'AppKit', join(__dirname, 'native-pdf-cancel.m'), '-o', helper], env)
  await run('codesign', ['--force', '--sign', '-', helper], env)
}
