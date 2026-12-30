// The default case injects app events. Opt-in GPU loss stays inside this disposable browser.
const waitForStartup = require('./wait-for-startup.cjs')
const capture = require('./capture-view.cjs')

module.exports = async (req, dir) => {
  const { app, BaseWindow, nativeImage, webContents } = req('electron')
  const { join, basename } = req('node:path')
  const { writeFileSync } = req('node:fs')
  const actual = process.env.OA_GPU_PROCESS_LOSS === '1'
  const flags = app.commandLine
  if (app.isPackaged || process.env.OA_TEST_WINDOW !== 'desktop' || !Array.isArray(globalThis.__prompts) ||
      !dir || basename(dir) !== 'gpu-recovery' || flags.getSwitchValue('user-data-dir') !== join(dir, 'profile') ||
      flags.getSwitchValue('proxy-server') !== 'http://127.0.0.1:1' || !flags.hasSwitch('use-mock-keychain') || !flags.hasSwitch('oa-isolated-test') ||
      ['single-process', 'in-process-gpu', 'no-sandbox', 'disable-gpu-sandbox'].some(flag => flags.hasSwitch(flag))) throw Error('Requires the loopback-only gpu-recovery runner')

  const shell = webContents.getAllWebContents().find(wc => wc.getURL().includes('view=shell'))
  const win = BaseWindow.getAllWindows().find(w => w.contentView.children.some(v => v.webContents === shell))
  const act = (...args) => shell.executeJavaScript('window.openarc.invoke(...' + JSON.stringify(args) + ')')
  const state = () => act('state.get')
  const initial = await state()
  if (!win || initial.windows[win.id]?.kind !== 'main' || Object.keys(initial.windows).length !== 1 || Object.keys(initial.tabs).length) throw Error('Expected a fresh main window')
  const until = async (name, read) => {
    const end = performance.now() + 8000
    do {
      const value = await read()
      if (value) return value
      await new Promise(resolve => setTimeout(resolve, 35))
    } while (performance.now() < end)
    throw Error('Timed out waiting for ' + name)
  }
  const attached = wc => win.contentView.children.some(v => v.webContents === wc && v.getVisible())
  const requests = new Map()
  const server = req('node:http').createServer((request, response) => {
    requests.set(request.url, (requests.get(request.url) ?? 0) + 1)
    response.writeHead(200, { 'Content-Type': 'text/html', 'Cache-Control': 'no-store' })
    response.end('<!doctype html><title>GPU fixture</title><style>html{background:#c4382a}</style><input id="draft"><button onclick="this.textContent=\'Done\'">Check</button>')
  })
  await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve))
  const origin = 'http://127.0.0.1:' + server.address().port
  const open = async path => {
    const id = await act('tab.new', { url: origin + path })
    const wc = await waitForStartup(path, async () => {
      const wc = webContents.fromId((await state()).tabs[id]?.webContentsId ?? -1)
      return wc && wc.getURL() === origin + path && !wc.isLoadingMainFrame() && attached(wc) && wc
    })
    await wc.executeJavaScript('draft.value = ' + JSON.stringify('unsent ' + path))
    return { wc, id, path, pid: wc.getOSProcessId() }
  }
  const pixel = (wc, after) => until(after ? 'new green frame' : 'initial red frame', async () => {
    const bytes = await capture(wc)
    const image = nativeImage.createFromBuffer(bytes)
    const { width, height } = image.getSize()
    const bitmap = image.toBitmap()
    const offset = 4 * (Math.floor(height / 2) * width + Math.floor(width / 2))
    const [first, green, third] = bitmap.subarray(offset, offset + 4)
    const other = Math.max(first, third)
    if (!(after ? green > other + 50 : other > green + 70)) return false
    writeFileSync(join(dir, after ? 'after.png' : 'before.png'), bytes)
    return true
  })
  const checks = {}
  const exits = []
  let paints = 0
  let updates = 0
  const watch = (_event, details) => { if (details.type === 'GPU') exits.push(details.reason) }
  const changed = () => { updates++ }
  const restore = []
  const gpu = () => app.getAppMetrics().filter(m => m.type === 'GPU')
  try {
    win.setSize(1140, 740)
    await act('settings.update', { developerModeOnLocalhost: false, searchSuggestions: false })
    const background = await open('/background')
    const left = await open('/left')
    const right = await open('/right')
    const pages = [background, left, right]
    await act('split.add', { tabId: left.id, withTabId: right.id, direction: 'row' })
    const split = () => attached(left.wc) && attached(right.wc) && !attached(background.wc)
    await until('both live panes', split)
    const before = await state()
    const shellPid = shell.getOSProcessId()
    checks.initialFrame = await pixel(right.wc, false)
    const [original] = gpu()
    if (actual) {
      if (!original || gpu().length !== 1 || original.pid <= 1 || [process.pid, shellPid, ...pages.map(p => p.pid)].includes(original.pid) ||
          BaseWindow.getAllWindows().length !== 1 || Object.keys(before.tabs).length !== pages.length || !split() ||
          pages.some(p => p.wc.isDestroyed() || p.wc.getURL() !== origin + p.path || p.wc.mainFrame.frames.length || p.wc.debugger.isAttached() || p.wc.isDevToolsOpened()) ||
          shell.debugger.isAttached() || shell.isDevToolsOpened() || !shell.getURL().startsWith('openarc://ui/')) throw Error('Refusing GPU loss outside a dedicated fixture')
    }
    for (const view of win.contentView.children) {
      const wc = view.webContents
      if (!wc || wc.isDestroyed()) continue
      const invalidate = wc.invalidate
      wc.invalidate = function () {
        paints++
        return invalidate.call(this)
      }
      restore.push(() => { if (!wc.isDestroyed()) wc.invalidate = invalidate })
    }
    app.on('child-process-gone', watch)
    app.on('gpu-info-update', changed)
    if (actual) {
      shell.debugger.attach('1.3')
      try {
        await shell.debugger.sendCommand('Browser.crashGpuProcess')
      } finally {
        if (!shell.isDestroyed() && shell.debugger.isAttached()) shell.debugger.detach()
      }
      await until('GPU loss event', () => exits.some(reason => reason !== 'clean-exit'))
      checks.replacement = await until('new GPU process', () => gpu().some(m => m.pid > 1 && m.pid !== original.pid))
    } else {
      app.emit('child-process-gone', {}, { type: 'GPU', reason: 'crashed', exitCode: 1 })
      await until('first repaint', () => paints > 0)
      app.emit('gpu-info-update')
    }
    checks.repaint = await until('native repaint', () => paints > 0)
    if (!actual) checks.followUp = await until('repaint after initialization', () => paints === 2)
    const after = await state()
    checks.splitIntact = split() && before.windows[win.id].focusedTabId === after.windows[win.id].focusedTabId &&
      !!before.tabs[left.id].splitId && [left, right].every(p => before.tabs[p.id].splitId === after.tabs[p.id].splitId)
    checks.shellIntact = shell.getOSProcessId() === shellPid && !shell.isCrashed() && attached(shell)
    for (const { id, wc, path, pid } of pages) {
      const tab = after.tabs[id]
      checks[path.slice(1) + 'Intact'] = !!tab && !tab.failure && !tab.crashed && !wc.isDestroyed() && wc.getOSProcessId() === pid &&
        wc.id === tab.webContentsId && await wc.executeJavaScript('draft.value') === 'unsent ' + path && requests.get(path) === 1
    }
    await right.wc.executeJavaScript('document.documentElement.style.backgroundColor = "#21b356"')
    checks.newFrame = await pixel(right.wc, true)
    const point = await right.wc.executeJavaScript(`(() => {
      const r = document.querySelector('button').getBoundingClientRect()
      return { x: r.x + r.width / 2, y: r.y + r.height / 2 }
    })()`)
    const cdp = right.wc.debugger
    cdp.attach('1.3')
    try {
      for (const type of ['mousePressed', 'mouseReleased']) await cdp.sendCommand('Input.dispatchMouseEvent', { type, ...point, button: 'left', clickCount: 1 })
      checks.pageInput = await until('page click', () => right.wc.executeJavaScript('document.querySelector("button").textContent === "Done"'))
    } finally {
      if (!right.wc.isDestroyed() && cdp.isAttached()) cdp.detach()
    }
    await act('tab.activate', { tabId: background.id })
    checks.switch = await until('switch to preserved background page', () => attached(background.wc) && !attached(left.wc) && !attached(right.wc))
    checks.noReload = pages.every(p => requests.get(p.path) === 1)
    checks.accelerationUnchanged = initial.settings.hardwareAcceleration === (await state()).settings.hardwareAcceleration
    return { actual, exits, updates, paints, checks, failed: Object.keys(checks).filter(k => !checks[k]) }
  } finally {
    app.off('child-process-gone', watch)
    app.off('gpu-info-update', changed)
    for (const undo of restore) undo()
    server.close()
    server.closeAllConnections()
  }
}
