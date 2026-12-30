// Run via main-eval.mjs in a fresh isolated instance.
module.exports = async (req) => {
  const { app, nativeImage, webContents } = req('electron')
  if (!app.commandLine.hasSwitch('user-data-dir') || !process.env.OA_TEST_WINDOW) throw Error('must isolate')
  const shell = webContents.getAllWebContents().find((w) => w.getURL().includes('view=shell'))
  const action = (wc, ...args) => wc.executeJavaScript('window.openarc.invoke(...' + JSON.stringify(args) + ')')
  const inv = (...args) => action(shell, ...args),
    state = () => inv('state.get'),
    delay = (ms) => new Promise((r) => setTimeout(r, ms))
  const start = await state()
  if (Object.keys(start.tabs).length || start.profiles.length !== 1) throw Error('must start blank')
  const out = { extensions: Object.values(start.extensions).map((x) => x.map?.((y) => y.name)) }

  const dir = app.getPath('userData'),
    fs = require('fs'),
    path = require('path')
  await inv('settings.update', { downloadPath: dir, askWhereToSave: false })
  if ((await state()).settings.downloadPath !== dir) throw Error('download dir')
  const server = require('node:http').createServer((req, res) => {
    if (req.url === '/') return res.writeHead(200, { 'Content-Type': 'text/html' }).end('<title>Test</title><a id="file" href="/slow">Save file</a>')
    const chunks = req.url === '/slow' ? 160 : req.url === '/fast' ? 1 : 60
    const headers = { 'Content-Type': 'application/octet-stream', 'Content-Disposition': 'attachment; filename="oa-flow.txt"' }
    if (req.url !== '/unknown') headers['Content-Length'] = chunks * 32768
    res.writeHead(200, headers)
    let i = 0
    const timer = setInterval(() => {
      res.write(Buffer.alloc(32768, req.url === '/one' ? 65 : 66))
      if (++i === chunks) {
        clearInterval(timer)
        res.end()
      }
    }, 40)
    res.on('close', () => clearInterval(timer))
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const base = 'http://127.0.0.1:' + server.address().port
  const tabId = await inv('tab.new', { url: base + '/' })
  const wc = webContents.fromId((await state()).tabs[tabId].webContentsId)
  const overlay = webContents.getAllWebContents().find((w) => w.getURL().includes('view=overlay'))
  const dom = (wc, expr) => wc.executeJavaScript(expr)
  const shot = async (wc, name) => {
    const img = nativeImage.createFromBuffer(await require('./capture-view.cjs')(wc))
    if (img.isEmpty()) throw Error('Empty download screenshot: ' + name)
    fs.writeFileSync(path.join(dir, '..', name + '.png'), img.resize({ width: Math.min(850, img.getSize().width) }).toPNG())
  }
  const get = async () => {
    const d = (await state()).downloads[0]
    return d && [d.state, d.receivedBytes, d.totalBytes, d.filename, path.basename(d.savePath), await dom(shell, '!!document.querySelector(\'button[title="Downloads"]\')')]
  }
  try {
    for (let i = 0; i < 100 && (wc.getURL() !== base + '/' || wc.isLoadingMainFrame()); i++) await delay(50)
    if (wc.getURL() !== base + '/' || wc.isLoadingMainFrame()) throw Error('Download source failed to load')
    await inv('site.setPermission', { tabId, permission: 'automaticDownloads', setting: 'allow' })
    await dom(wc, 'document.querySelector("#file").click()')
    await delay(1100)
    out.active = await get()
    out.shell = await dom(shell, 'document.body.innerText.slice(-180)')
    await shot(shell, 'active')
    await dom(shell, 'document.querySelector(\'button[title="Downloads"]\')?.click()')
    await delay(450)
    out.popover = await dom(overlay, 'document.body.innerText')
    await shot(overlay, 'popover')
    const control = async (icon) => dom(overlay, '!!document.querySelector(".lucide-' + icon + '") && (document.querySelector(".lucide-' + icon + '").closest("button").click(),true)')
    out.pausePressed = await control('pause')
    await delay(900)
    out.paused = await get()
    out.resumePressed = await control('play')
    await delay(1000)
    out.resumed = await get()
    await inv('overlay.close')
    await inv('command.run', { id: 'library.downloads' })
    await delay(600)
    out.library = await dom(shell, 'document.body.innerText.includes("oa-flow.txt")')
    await shot(shell, 'library')
    await delay(4100)
    out.complete = await get()
    out.files = fs.readdirSync(dir).filter((n) => n.startsWith('oa-flow'))
    wc.downloadURL(base + '/fast')
    await delay(650)
    out.duplicate = await get()
    wc.downloadURL(base + '/unknown')
    await delay(1000)
    out.unknown = await get()
    const id = (await state()).downloads[0].id
    await inv('download.cancel', { id })
    await delay(600)
    out.cancel = await get()

    out.tests = []
    for (let i = 0; i < 3; i++) {
      const previous = new Set((await state()).downloads.map(d => d.id))
      wc.downloadURL(base + '/one')
      wc.downloadURL(base + '/two')
      const deadline = performance.now() + 12000
      while (true) {
        const pair = (await state()).downloads.filter(d => !previous.has(d.id))
        if (pair.length === 2 && pair.every(d => d.state === 'completed')) {
          out.tests.push(pair.map(d => [d.url.split('/').pop(), d.state, path.basename(d.savePath)]))
          break
        }
        if (pair.length > 2 || performance.now() > deadline) throw Error('Concurrent downloads did not finish: ' + pair.map(d => d.state).join())
        await delay(100)
      }
    }
    out.files = fs
      .readdirSync(dir)
      .filter((n) => n.startsWith('oa-flow'))
      .map((n) => {
        let data = fs.readFileSync(path.join(dir, n))
        return [n, data.length, data.every((x) => x === 65) ? 'one' : data.every((x) => x === 66) ? 'two' : 'mixed']
      })

    const checks = {
      active: out.active[0] === 'progressing' && out.active[5] && out.shell.includes('MB'),
      popover: out.popover.includes('oa-flow'),
      pause: out.pausePressed && out.paused[0] === 'paused' && out.paused[5],
      resume: out.resumePressed && out.resumed[0] === 'progressing',
      library: out.library,
      completed: out.complete[0] === 'completed' && out.complete[1] === out.complete[2],
      duplicate: out.duplicate[3] === 'oa-flow (1).txt' && out.duplicate[4] === out.duplicate[3],
      cancel: !out.unknown[2] && out.cancel[0] === 'cancelled',
      collision:
        new Set(out.tests.flat().map((t) => t[2])).size === 6 &&
        out.tests.flat().every(([source, status, file]) => status === 'completed' && out.files.some(([name, bytes, content]) => file === name && bytes === 60 * 32768 && content === source))
    }
    return { ...out, checks, failed: Object.keys(checks).filter((k) => !checks[k]) }
  } finally {
    server.close()
    server.closeAllConnections()
  }
}
