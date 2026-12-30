// A real Chromium PDF viewer with generated pages. Save to a memory stream, never an OS dialog.
module.exports = async (req, dir) => {
  const { app, webContents } = req('electron')
  if (app.isPackaged || !globalThis.__prompts || !process.env.OA_TEST_WINDOW || !['user-data-dir', 'oa-isolated-test', 'use-mock-keychain'].every(k => app.commandLine.hasSwitch(k))) throw Error('Use a patched disposable profile')
  const contents = () => webContents.getAllWebContents()
  const shell = contents().find(wc => wc.getURL().includes('view=shell'))
  const act = (...args) => shell.executeJavaScript('window.openarc.invoke(...' + JSON.stringify(args) + ')')
  const { dialog } = req('electron')
  const { join } = req('node:path')
  const fs = req('node:fs')
  const { PDFDocument, PDFName } = require('pdf-lib')
  if (app.getPath('home') !== join(app.getPath('userData'), 'home')) throw Error('Requires an isolated user home')
  const cloud = join(app.getPath('home'), 'Library', 'CloudStorage', 'GoogleDrive-Fixture')
  fs.mkdirSync(cloud, { recursive: true })
  const initial = await act('state.get')
  if (Object.keys(initial.tabs).length || initial.downloads.length) throw Error('Requires a fresh profile')
  const wait = ms => new Promise(resolve => setTimeout(resolve, ms))
  const until = async (read, label) => {
    const end = Date.now() + 6000
    do {
      const result = await read()
      if (result) return result
      await wait(40)
    } while (Date.now() < end)
    throw Error('Timed out waiting for ' + label)
  }

  let openAction, pdf, edited, drive, printed, prints, wc, frame
  const checks = {}
  const viewer = 'chrome-extension://mhjfbmdgcfjbbpaeojofohoefgiehjai/index.html'
  const server = req('node:http').createServer((request, response) => {
    if (request.url === '/page') return response.writeHead(200, { 'Content-Type': 'text/html' }).end('<!doctype html><title>Fixture document</title><style>h1{break-before:page}</style><h1>North</h1>Check north<h1>East</h1>Check east<h1>South</h1>Check south')
    if (request.url === '/go') return response.writeHead(302, { Location: '/report.pdf' }).end()
    const data = request.url === '/report.pdf' ? pdf : request.url === '/drive.pdf' ? drive : request.url === '/printed.pdf' ? printed : request.url === '/open-action.pdf' ? openAction : ['/edited.pdf', '/revised.pdf', '/deleted.pdf'].includes(request.url) ? edited : null
    if (!data) return response.writeHead(404).end()
    response.writeHead(200, { 'Content-Type': 'application/pdf', 'Content-Length': data.length, 'Cache-Control': 'no-store' }).end(data)
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const base = 'http://127.0.0.1:' + server.address().port
  const read = source => frame.executeJavaScript(`(() => {
    const pdf = document.querySelector('pdf-viewer')
    const root = pdf.shadowRoot
    const toolbar = root.querySelector('viewer-toolbar')
    const bar = toolbar.shadowRoot
    const downloads = bar.querySelector('viewer-download-controls').shadowRoot
    const page = bar.querySelector('viewer-page-selector').shadowRoot.querySelector('#pageSelector')
    const zoom = bar.querySelector('#zoom-controls input')
    const layer = root.querySelector('#pdf-text-layer')
    const editor = root.querySelector('ink-text-annotations')?.shadowRoot?.querySelector('ink-text-box')
    const input = editor?.shadowRoot?.querySelector('textarea')
    const side = root.querySelector('#sidenav-container')
    const thumbnails = root.querySelector('#sidenav').shadowRoot.querySelector('#thumbnail-bar').shadowRoot.querySelectorAll('viewer-thumbnail')
    const visible = el => !!el?.getBoundingClientRect().width && !el.disabled && getComputedStyle(el).visibility === 'visible'
    return (${source})
  })()`)
  const load = async path => {
    await wc.loadURL(base + path)
    frame = await until(() => wc.mainFrame.frames.find(f => f.url === viewer), 'PDF viewer')
    await until(() => frame.executeJavaScript('!!document.querySelector("pdf-viewer")?.shadowRoot?.querySelector("viewer-toolbar")?.shadowRoot?.querySelector("#zoom-controls input")'), 'viewer toolbar')
    await until(() => read('thumbnails.length === 3 && !!thumbnails[0].shadowRoot?.querySelector("canvas")?.width'), 'first page thumbnail')
    await until(() => read('visible(bar.querySelector("#text-annotate")) && !!layer'), 'installed text editor')
    const ready = await read(`(() => {
      if (!pdf.pdfGetSaveDataInBlocks_ || !pdf.pdfUseShowSaveFilePicker_) return false
      const picker = async options => {
        const parts = []
        return { createWritable: async () => ({
          write: async bytes => parts.push(bytes),
          close: async () => {
            window.savedFixture = { name: options.suggestedName, bytes: Array.from(new Uint8Array(await new Blob(parts).arrayBuffer())) }
          }
        }) }
      }
      window.showSaveFilePicker = picker
      return window.showSaveFilePicker === picker
    })()`)
    if (!ready) throw Error('Cannot intercept PDF output')
  }
  const send = (method, params) => wc.debugger.sendCommand('Input.' + method, params)
  const mouse = (type, x, y) => send('dispatchMouseEvent', { type, x, y, button: 'left', clickCount: 1, buttons: type === 'mouseReleased' ? 0 : 1 })
  const click = async target => {
    await frame.executeJavaScript('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve(true))))')
    const rect = await read('(' + target + ').getBoundingClientRect().toJSON()')
    // CDP uses the page's zoom while Chromium keeps the viewer toolbar at native size.
    const factor = wc.getZoomFactor()
    if (!rect.width || !rect.height) throw Error('Hidden control ' + target)
    for (const type of ['mousePressed', 'mouseReleased']) await mouse(type, (rect.x + rect.width / 2) / factor, (rect.y + rect.height / 2) / factor)
  }
  const button = name => click('bar.querySelector("#' + name + '")')
  const expect = async (name, test) => {
    checks[name] = !!await until(() => read(test), name)
  }
  const shoot = async name => {
    if (dir) req('node:fs').writeFileSync(req('node:path').join(dir, name + '.png'), await require('./capture-view.cjs')(wc))
  }
  const find = async text => {
    let matches
    const found = (_event, result) => {
      if (result.requestId === search && result.finalUpdate) matches = result.matches
    }
    wc.on('found-in-page', found)
    const search = wc.findInPage(text)
    try {
      await until(() => matches !== undefined, 'search saved text')
      return matches
    } finally {
      wc.off('found-in-page', found)
      wc.stopFindInPage('clearSelection')
    }
  }
  const download = async choice => {
    await read('delete window.savedFixture')
    await click('downloads.querySelector("#save")')
    await until(() => read('visible(downloads.querySelector("#save-' + choice + '"))'), 'save ' + choice)
    await click('downloads.querySelector("#save-' + choice + '")')
    return Buffer.from((await until(() => read('window.savedFixture'), choice + ' bytes')).bytes)
  }
  // The document has no content in the middle of any page except our stroke.
  const ink = `(() => {
    const canvas = thumbnails[0].shadowRoot.querySelector('canvas')
    if (!canvas?.width || !canvas.height) return false
    const ctx = canvas.getContext('2d')
    const pixels = ctx.getImageData(0, Math.floor(canvas.height / 4), canvas.width, Math.floor(canvas.height / 2)).data
    return pixels.some((v, i) => i % 4 === 0 && v < 180)
  })()`

  try {
    const id = await act('tab.new', { url: base + '/page' })
    wc = await until(async () => {
      const current = webContents.fromId((await act('state.get')).tabs[id]?.webContentsId ?? -1)
      return current && current.getURL() === base + '/page' && !current.isLoading() && current
    }, 'printable HTML')
    wc.setBackgroundThrottling(false)
    pdf = await wc.printToPDF({})
    wc.debugger.attach('1.3')
    await load('/go')
    checks.redirect = wc.getURL() === base + '/report.pdf' && await wc.executeJavaScript('document.contentType === "application/pdf" && navigator.pdfViewerEnabled')
    checks.initialPage = await read('page.value === "1" && !' + ink)
    checks.title = await read('bar.querySelector("#title").innerText === "Fixture document"')
    checks.printAndDownload = await read('visible(bar.querySelector("#print")) && visible(downloads.querySelector("#save"))')
    prints = require('./pdf-print.cjs')(req, { checks, act, contents, until, wait, viewer })
    await prints.unedited(wc, () => button('print'))
    await expect('textTool', 'visible(bar.querySelector("#text-annotate")) && !!layer')
    const driveBytes = async () => Buffer.from(await read('pdf.openArcDriveBytes_().then(bytes => Array.from(bytes))'))
    checks.driveOriginal = (await driveBytes()).equals(pdf)
    await expect('driveControl', 'visible(bar.querySelector("#openarc-drive"))')
    await shoot('pdf-toolbar')
    const originalDialog = dialog.showSaveDialog
    const local = join(cloud, 'local copy.pdf')
    const outside = join(app.getPath('home'), 'outside.pdf')
    let dialogs = 0
    try {
      dialog.showSaveDialog = async (_owner, options) => {
        dialogs++
        checks.desktopAccount = options.defaultPath.startsWith(cloud + '/') && options.defaultPath.endsWith('.pdf')
        if (dialogs === 1) return { canceled: true }
        return { canceled: false, filePath: dialogs === 2 ? outside : local }
      }
      await read('bar.querySelector("#openarc-drive").click()')
      await wait(60)
      checks.untrustedClick = dialogs === 0
      for (let i = 1; i <= 3; i++) {
        await button('openarc-drive')
        await until(async () => dialogs === i && await read('!bar.querySelector("#openarc-drive").hasAttribute("disabled")'), 'Save to Drive ' + i)
        if (i === 1) checks.cancelDrive = !fs.existsSync(local)
        if (i === 2) checks.outsideDrive = !fs.existsSync(outside)
      }
      checks.localCopy = fs.existsSync(local) && fs.readFileSync(local).equals(pdf)
      checks.localQuarantine = checks.localCopy && !!req('node:child_process').execFileSync('/usr/bin/xattr', ['-p', 'com.apple.quarantine', local]).length
    } finally {
      dialog.showSaveDialog = originalDialog
    }

    await button('annotate')
    await expect('draw', 'toolbar.getAttribute("annotation-mode") !== "off" && visible(root.querySelector("viewer-side-panel"))')
    await wait(350)
    const { x, y, width, height } = await read('root.querySelector("#plugin").getBoundingClientRect().toJSON()')
    await mouse('mousePressed', x + width * 0.3, y + height / 2)
    for (let i = 1; i <= 18; i++) await mouse('mouseMoved', x + width * (0.3 + i / 45), y + height * (0.5 - Math.sin(i * Math.PI / 18) / 10))
    await mouse('mouseReleased', x + width * 0.7, y + height / 2)
    await expect('stroke', 'visible(bar.querySelector("#undo"))')
    await button('undo')
    await expect('undo', 'visible(bar.querySelector("#redo"))')
    await button('redo')
    await expect('redo', 'visible(bar.querySelector("#undo")) && !visible(bar.querySelector("#redo"))')
    await button('annotate')
    await expect('drawClosed', 'toolbar.getAttribute("annotation-mode") === "off"')
    await click('thumbnails[1].shadowRoot.querySelector("#thumbnail")')
    await expect('textPage', 'page.value === "2"')
    await button('text-annotate')
    await expect('textMode', 'toolbar.getAttribute("annotation-mode") === "text" && !!editor')
    await wait(350)
    const place = async (fraction = .3) => {
      const point = await read(`(() => {
        const rect = pdf.viewport.getPageScreenRect(1)
        const bounds = layer.getBoundingClientRect()
        return { x: bounds.left + rect.x + rect.width * ${fraction}, y: bounds.top + rect.y + rect.height * .35 }
      })()`)
      const factor = wc.getZoomFactor()
      for (const type of ['mousePressed', 'mouseReleased']) await mouse(type, point.x / factor, point.y / factor)
      await until(() => read('visible(input) && editor.shadowRoot.activeElement === input'), 'editing on page two')
    }
    const escape = async () => {
      for (const type of ['keyDown', 'keyUp']) await send('dispatchKeyEvent', { type, key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27, nativeVirtualKeyCode: 53 })
    }
    await place()
    await send('insertText', { text: 'Cancelled' })
    await escape()
    await expect('cancelText', '!visible(input) && !layer.childElementCount')
    await place()
    await send('insertText', { text: 'Draft' })
    await button('text-annotate')
    await expect('textCommit', 'layer.textContent === "Draft" && !!layer.firstElementChild?.getClientRects().length')
    await button('text-annotate')
    await expect('editMode', 'toolbar.getAttribute("annotation-mode") === "text" && !!editor')
    await wait(300)
    await click('layer.firstElementChild')
    await expect('editText', 'visible(input) && input.value === "Draft" && editor.shadowRoot.activeElement === input')
    await read('input.select()')
    await send('insertText', { text: 'OpenArc proof' })
    await shoot('pdf-text-edit')
    await button('text-annotate')
    await expect('textUpdated', 'layer.textContent === "OpenArc proof" && visible(bar.querySelector("#undo"))')
    await button('undo')
    await expect('undoText', 'layer.textContent === "Draft"')
    await button('redo')
    await expect('redoText', 'layer.textContent === "OpenArc proof"')
    const anchor = `(() => {
      const pageBounds = pdf.viewport.getPageScreenRect(1)
      const bounds = layer.getBoundingClientRect()
      const label = layer.firstElementChild.getBoundingClientRect()
      return [(label.left - bounds.left - pageBounds.x) / pageBounds.width, (label.top - bounds.top - pageBounds.y) / pageBounds.height, label.width]
    })()`
    const [left, top, textWidth] = await read(anchor)
    await click('bar.querySelectorAll("#zoom-controls cr-icon-button")[1]')
    await expect('zoomText', `((v) => Math.abs(v[0] - ${left}) < 0.002 && Math.abs(v[1] - ${top}) < 0.002 && v[2] > ${textWidth})(${anchor})`)
    await click('bar.querySelectorAll("#zoom-controls cr-icon-button")[0]')
    drive = await driveBytes()
    checks.driveKeepsEdits = !drive.equals(pdf) && await read('pdf.hasUnsavedEdits_ && visible(bar.querySelector("#undo"))')
    printed = await prints.edited(wc, () => button('print'), 'OpenArc proof')
    await act('command.run', { id: 'page.saveAs' })
    await expect('saveChoices', 'visible(downloads.querySelector("#save-edited")) && visible(downloads.querySelector("#save-original"))')
    await click('downloads.querySelector("#save-edited")')
    const saved = await until(() => read('window.savedFixture'), 'edited bytes')
    edited = Buffer.from(saved.bytes)
    checks.saved = saved.name === 'report.pdf' && edited.subarray(0, 5).toString() === '%PDF-' && !edited.equals(pdf)
    checks.original = (await download('original')).equals(pdf)
    await load('/edited.pdf')
    await expect('inkAfterReopen', ink)
    await expect('textAfterReopen', ink.replace('thumbnails[0]', 'thumbnails[1]'))
    checks.searchableText = await find('OpenArc proof') === 1
    await shoot('pdf-edited')

    const reopenEditor = async value => {
      await click('thumbnails[1].shadowRoot.querySelector("#thumbnail")')
      await until(() => read('page.value === "2"'), 'saved text page')
      await button('text-annotate')
      await until(() => read('toolbar.getAttribute("annotation-mode") === "text" && !!editor'), 'saved text mode')
      await wait(350)
      await place(.33)
      await until(() => read('input.value === ' + JSON.stringify(value)), 're-editing a saved annotation')
      await read('input.select()')
    }
    await reopenEditor('OpenArc proof')
    await send('insertText', { text: 'Cancelled' })
    await escape()
    await expect('cancelReopened', '!visible(input) && !layer.childElementCount && !visible(bar.querySelector("#undo"))')
    await place(.33)
    await expect('restoredText', 'input.value === "OpenArc proof"')
    await read('input.select()')
    const revised = 'OpenArc revised\n東京の検証'
    await send('insertText', { text: revised })
    await button('text-annotate')
    await expect('editReopened', 'layer.textContent === ' + JSON.stringify(revised))
    await button('undo')
    await expect('undoReopened', '!layer.childElementCount && visible(bar.querySelector("#redo"))')
    await button('redo')
    await expect('redoReopened', 'layer.textContent === ' + JSON.stringify(revised))
    await shoot('pdf-text-revised')
    checks.preserveOriginalOnEdit = (await download('original')).equals(edited)
    edited = await download('edited')
    await load('/revised.pdf')
    checks.replaceWithoutDuplicate = await find('OpenArc proof') === 0 && await find('OpenArc revised') === 1
    checks.unicodeSearch = await find('東京の検証') === 1
    await reopenEditor(revised)
    await shoot('pdf-text-reopened')
    for (const type of ['keyDown', 'keyUp']) await send('dispatchKeyEvent', { type, key: 'Backspace', code: 'Backspace', windowsVirtualKeyCode: 8, nativeVirtualKeyCode: 51 })
    await expect('deleteReopened', 'input.value === ""')
    await button('text-annotate')
    await expect('deleteCommitted', '!layer.childElementCount && visible(bar.querySelector("#undo"))')
    await prints.removed(wc, 'OpenArc revised', 'Check south')
    edited = await download('edited')
    await load('/deleted.pdf')
    await expect('preserveOtherInk', ink)
    checks.deletedTextGone = await find('OpenArc revised') === 0 && await find('東京の検証') === 0

    await button('sidenavToggle')
    await expect('hideSidebar', 'side.getBoundingClientRect().width < 2')
    await button('sidenavToggle')
    await expect('showSidebar', 'side.getBoundingClientRect().width >= 300 && root.querySelector("#sidenav").getBoundingClientRect().x === 0 && !side.getAnimations().length')
    await click('thumbnails[1].shadowRoot.querySelector("#thumbnail")')
    await expect('thumbnailPage', 'page.value === "2" && thumbnails[1].ariaSelected === "true"')
    await click('page')
    await read('page.select()')
    await send('insertText', { text: '3' })
    for (const type of ['keyDown', 'keyUp']) await send('dispatchKeyEvent', { type, key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 36, text: type === 'keyDown' ? '\r' : '' })
    await expect('jumpByNumber', 'page.value === "3" && thumbnails[2].ariaSelected === "true"')
    const initialZoom = await read('parseInt(zoom.value)')
    await click('bar.querySelectorAll("#zoom-controls cr-icon-button")[1]')
    await expect('zoomIn', 'parseInt(zoom.value) > ' + initialZoom)
    await click('bar.querySelectorAll("#zoom-controls cr-icon-button")[0]')
    await expect('zoomOut', 'parseInt(zoom.value) === ' + initialZoom)
    await button('fit')
    await expect('fitPage', 'bar.querySelector("#fit").getAttribute("iron-icon").endsWith("width")')
    await button('fit')
    await expect('fitWidth', 'bar.querySelector("#fit").getAttribute("iron-icon").endsWith("height")')
    await button('rotate')
    await expect('rotate', 'thumbnails[2].shadowRoot.querySelector("canvas")?.style.transform === "rotate(270deg)"')
    await button('more')
    await expect('menu', '["twoPageViewButton","show-annotations-button","presentButton","properties-button"].every(id => visible(bar.querySelector("#" + id)))')
    await button('twoPageViewButton')
    await expect('twoPages', 'bar.querySelector("#twoPageViewButton").ariaChecked === "true"')

    await act('command.run', { id: 'find.open' })
    const hud = await until(() => contents().find(w => URL.parse(w.getURL())?.searchParams.get('hud') === 'find'), 'Find panel')
    await until(() => hud.executeJavaScript('!!document.querySelector("input")'), 'Find input')
    await hud.executeJavaScript(`(() => {
      const input = document.querySelector('input')
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, 'Check')
      input.dispatchEvent(new Event('input', { bubbles: true }))
    })()`)
    checks.search = !!await until(() => hud.executeJavaScript('document.body.innerText.trim().endsWith("/3")'), 'Find matches')
    const first = await hud.executeJavaScript('document.body.innerText.trim()')
    await hud.executeJavaScript('document.querySelector("input").dispatchEvent(new KeyboardEvent("keydown", {key:"Enter", bubbles:true}))')
    checks.searchNext = !!await until(async () => {
      const current = await hud.executeJavaScript('document.body.innerText.trim()')
      return current !== first && current.endsWith('/3')
    }, 'next PDF match')
    await act('find.stop')
    await load('/drive.pdf')
    await expect('driveInk', ink)
    checks.driveText = await find('OpenArc proof') === 1
    await load('/printed.pdf')
    await expect('printedInk', ink)
    checks.printedText = await find('OpenArc proof') === 1 && await find('Check south') === 1
    const source = await PDFDocument.load(pdf)
    source.catalog.set(PDFName.of('OpenAction'), source.context.obj([source.getPage(2).ref, 'Fit']))
    openAction = Buffer.from(await source.save())
    await prints.lifetime(base + '/open-action.pdf', base + '/page')
    checks.noFiles = !req('node:fs').readdirSync(app.getPath('downloads')).length && !globalThis.__prompts.length
    return { checks, failed: Object.keys(checks).filter(k => !checks[k]) }
  } finally {
    prints?.restore()
    if (wc && !wc.isDestroyed() && wc.debugger.isAttached()) wc.debugger.detach()
    server.close()
    server.closeAllConnections()
  }
}
