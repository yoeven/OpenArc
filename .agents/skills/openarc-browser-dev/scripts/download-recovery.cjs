// Run in a disposable instance. Record the OS handoff without opening a file or invoking Finder.
module.exports = async (require) => {
  const { app, dialog, webContents } = require('electron')
  if (app.isPackaged || !app.commandLine.hasSwitch('oa-isolated-test') || !app.commandLine.hasSwitch('use-mock-keychain') ||
      !app.commandLine.hasSwitch('user-data-dir') || !process.env.OA_TEST_WINDOW || !Array.isArray(globalThis.__prompts)) throw Error('must isolate')
  const shell = webContents.getAllWebContents().find((w) => w.getURL().includes('view=shell'))
  const action = (wc, ...args) => wc.executeJavaScript('window.openarc.invoke(...' + JSON.stringify(args) + ')')
  const inv = (...args) => action(shell, ...args),
    state = () => inv('state.get'),
    delay = (ms) => new Promise((r) => setTimeout(r, ms))
  const start = await state()
  if (Object.keys(start.tabs).length || start.profiles.length !== 1) throw Error('must start blank')
  const out = {}

  const dir = app.getPath('userData'),
    fs = require('node:fs'),
    native = require('electron').shell
  await inv('settings.update', { downloadPath: dir, askWhereToSave: false })
  let fail = true
  let missingOnServer = true
  const server = require('node:http').createServer((req, res) => {
    if (req.url === '/') return res.writeHead(200, { 'Content-Type': 'text/html' }).end('<title>Download recovery</title>')
    if (req.url === '/favicon.ico') return res.writeHead(204).end()
    if (req.url === '/terminal' && missingOnServer) return res.writeHead(404).end('No file')
    if (req.url.startsWith('/installer?')) {
      return res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Disposition': 'attachment; filename="fixture.pkg"' }).end('inert download test')
    }
    if (req.url === '/older' || req.url === '/newer') {
      res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Disposition': 'attachment; filename="' + req.url.slice(1) + '.txt"', 'Content-Length': '120000' })
      res.write(Buffer.alloc(30000))
      return
    }
    res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Disposition': 'attachment; filename="check.txt"', 'Content-Length': '120000' })
    if (!fail) return res.end(Buffer.alloc(120000, 70))
    res.write(Buffer.alloc(30000, 40))
    setTimeout(() => res.destroy(), 300)
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const base = 'http://127.0.0.1:' + server.address().port
  const tabId = await inv('tab.new', { url: base + '/' })
  const wc = webContents.fromId((await state()).tabs[tabId].webContentsId)
  const overlay = webContents.getAllWebContents().find((w) => w.getURL().includes('view=overlay'))
  const original = { open: native.openPath, reveal: native.showItemInFolder, drag: shell.startDrag, prompt: dialog.showMessageBox }
  const calls = []
  native.openPath = async (path) => {
    calls.push(['open', path])
    return ''
  }
  native.showItemInFolder = (path) => calls.push(['reveal', path])
  shell.startDrag = ({ file }) => calls.push(['drag', file])
  try {
    for (let i = 0; i < 100 && (wc.getURL() !== base + '/' || wc.isLoading()); i++) await delay(50)
    if (wc.getURL() !== base + '/' || wc.isLoading()) throw Error('Download source failed to load')
    await inv('site.setPermission', { tabId, permission: 'automaticDownloads', setting: 'allow' })
    wc.downloadURL(base + '/test')
    await delay(2400)
    const interrupted = (await state()).downloads[0]
    out.interrupted = [interrupted.state, interrupted.canResume]
    fail = false
    const recover = async (transfer) => {
      await inv('command.run', { id: 'library.downloads' })
      await delay(600)
      const expected = transfer.canResume ? 'Resume' : 'Retry download'
      const result = await shell.executeJavaScript(`(() => {
        const btn = document.querySelector('button[title="${expected}"]')
        if (!btn) return false
        btn.click()
        return true
      })()`)
      await delay(500)
      await shell.executeJavaScript(`document.querySelector('button[aria-label="Close Library"]')?.click()`)
      await delay(400)
      return result
    }
    out.recovered = await recover(interrupted)
    await delay(1400)
    const file = (await state()).downloads[0]
    out.resumed = [file.state, file.receivedBytes, file.id === interrupted.id]
    if (file.state === 'completed') {
      await shell.executeJavaScript('document.querySelector("[title=Library]")?.dispatchEvent(new MouseEvent("mouseover",{bubbles:true}))')
      await delay(800)
      out.hover = await overlay.executeJavaScript('document.body.innerText.includes("check.txt")')
      await inv('overlay.close')
      for (const command of ['open', 'reveal', 'drag']) await inv('download.' + command, { id: file.id })
      out.actions = calls.map(([key, path]) => [key, path === file.savePath])
      if (!file.savePath.startsWith(dir + '/')) throw Error('unexpected path')
      fs.unlinkSync(file.savePath)
      for (const command of ['open', 'reveal', 'drag']) await inv('download.' + command, { id: file.id })
      out.missing = calls.length === 3
    }
    // How long an arrow travels to the Library. A transfer that fails at once must not look saved.
    const watchArrow = () => shell.executeJavaScript(`(() => {
      const seen = new Map()
      const read = () => {
        const now = performance.now()
        for (const arrow of document.querySelectorAll('button[title="Library"] .lucide-download')) seen.set(arrow, [seen.get(arrow)?.[0] ?? now, now])
      }
      const observer = new MutationObserver(read)
      observer.observe(document.body, { childList: true, subtree: true })
      const timer = setInterval(read, 20)
      window.arrowTime = () => (clearInterval(timer), observer.disconnect(), Math.max(0, ...[...seen.values()].map(([from, to]) => to - from)))
    })()`)
    const arrowTime = () => shell.executeJavaScript('window.arrowTime()')
    await watchArrow()
    wc.downloadURL(base + '/terminal')
    await delay(1300)
    out.failedArrow = Math.round(await arrowTime())
    const terminal = (await state()).downloads[0]
    missingOnServer = false
    out.terminal = [terminal.state, terminal.canResume]
    out.retried = await recover(terminal)
    await delay(900)
    const retried = (await state()).downloads[0]
    out.retry = [retried.state, retried.receivedBytes, retried.id !== terminal.id]
    await watchArrow()
    for (const name of ['older', 'newer']) {
      wc.downloadURL(base + '/' + name)
      for (let i = 0; i < 50; i++) {
        if (await shell.executeJavaScript(`Array.from(document.querySelectorAll('button[title="Downloads"]')).some(b => b.innerText.includes('${name}.txt'))`)) break
        await delay(60)
      }
    }
    await shell.executeJavaScript(`Array.from(document.querySelectorAll('button[title="Downloads"]')).find(b => b.innerText.includes('older.txt'))?.click()`)
    await delay(450)
    out.savingArrow = Math.round(await arrowTime())
    out.selected = await overlay.executeJavaScript(`document.querySelector('[data-downloads] > :first-child')?.innerText.includes('older.txt')`)
    await overlay.executeJavaScript(`document.querySelector('[data-downloads] > :first-child button[title="Cancel download"]')?.click()`)
    await delay(600)
    const pair = (await state()).downloads.filter((d) => ['older.txt', 'newer.txt'].includes(d.filename))
    out.cancelled = pair.some((d) => d.filename === 'older.txt' && d.state === 'cancelled') && pair.some((d) => d.filename === 'newer.txt' && d.state === 'progressing')
    for (const d of pair) if (d.state === 'progressing') await inv('download.cancel', { id: d.id })
    const installerUrl = base + '/installer?private=hidden'
    wc.downloadURL(installerUrl)
    let installer
    for (let i = 0; i < 100; i++) {
      installer = (await state()).downloads.find(d => d.url === installerUrl && d.state === 'completed')
      if (installer) break
      await delay(50)
    }
    if (!installer || installer.savePath !== dir + '/fixture.pkg' || fs.readFileSync(installer.savePath, 'utf8') !== 'inert download test') throw Error('Missing isolated installer fixture')
    if (process.platform === 'darwin') {
      const marker = path => {
        if (!path.startsWith(dir + '/') || !fs.lstatSync(path).isFile()) throw Error('Unexpected quarantine check path')
        const xattr = (...args) => require('node:child_process').execFileSync('/usr/bin/xattr', ['-s', ...args, path], { encoding: 'utf8' })
        return xattr().split('\n').includes('com.apple.quarantine') && xattr('-p', 'com.apple.quarantine').trim()
      }
      const helper = require(require('node:path').resolve(__dirname, '../../../../resources/native/openarc-windows.node'))
      const quarantine = (path, install) => new Promise(resolve => {
        if (!helper.downloadQuarantine(path, install, resolve)) resolve(false)
      })
      const existing = marker(installer.savePath)
      const other = dir + '/plain-fixture.txt'
      const link = dir + '/fixture-link.pkg'
      fs.writeFileSync(other, 'inert link target', { flag: 'wx' })
      fs.symlinkSync(other, link)
      out.quarantine = {
        text: !!marker(retried.savePath), installer: !!existing,
        preserved: !!existing && await quarantine(installer.savePath, true) && existing === marker(installer.savePath),
        readOnly: !(await quarantine(other, false)) && !marker(other),
        link: !(await quarantine(link, true)) && !marker(other)
      }
    }
    const prompts = []
    const openInstaller = () => inv('download.open', { id: installer.id })
    dialog.showMessageBox = async (owner, options) => {
      prompts.push({ owner, options })
      return { response: prompts.length === 1 ? 0 : 1 }
    }
    out.noAutoOpen = calls.length === 3
    await openInstaller()
    const warning = prompts[0]?.options
    out.cancelledOpen = calls.length === 3 && warning?.cancelId === 0 && warning.defaultId === 0 && warning.buttons.join() === 'Cancel,Open' &&
      warning.detail.includes('fixture.pkg') && warning.detail.includes(base) && !warning.detail.includes('hidden') && !warning.detail.includes('couldn’t verify')
    await openInstaller()
    out.confirmedOpen = prompts.length === 2 && calls.length === 4 && calls[3][0] === 'open' && calls[3][1] === installer.savePath
    let cleared = false
    dialog.showMessageBox = async () => {
      await inv('download.clear')
      cleared = !(await state()).downloads.some(d => d.id === installer.id)
      return { response: 1 }
    }
    await openInstaller()
    out.clearedOpen = cleared && calls.length === 4
    const checks = {
      selected: out.selected,
      cancelled: out.cancelled,
      interrupted: out.interrupted[0] === 'interrupted' && out.interrupted[1],
      resume: out.recovered && out.resumed[0] === 'completed' && out.resumed[1] === 120000 && out.resumed[2],
      terminal: out.terminal[0] === 'interrupted' && !out.terminal[1],
      failedArrow: out.failedArrow < 100,
      savingArrow: out.savingArrow > 150 || await shell.executeJavaScript('matchMedia("(prefers-reduced-motion: reduce)").matches'),
      retry: out.retried && out.retry[0] === 'completed' && out.retry[1] === 120000 && out.retry[2],
      hover: out.hover,
      actions: out.actions?.map(([action]) => action).join() === 'open,reveal,drag' && out.actions.every(([, ok]) => ok),
      missing: out.missing,
      quarantine: process.platform !== 'darwin' || Object.values(out.quarantine).every(Boolean),
      noAutoOpen: out.noAutoOpen,
      cancelledOpen: out.cancelledOpen,
      confirmedOpen: out.confirmedOpen,
      clearedOpen: out.clearedOpen
    }
    return { ...out, checks, failed: Object.keys(checks).filter((key) => !checks[key]) }
  } finally {
    dialog.showMessageBox = original.prompt
    native.openPath = original.open
    native.showItemInFolder = original.reveal
    shell.startDrag = original.drag
    server.close()
    server.closeAllConnections()
  }
}
