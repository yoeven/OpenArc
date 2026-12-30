// Closing a Little, Incognito or previewing window must ask a page that wants to keep its draft. Run in a fresh isolated instance.
module.exports = async req => {
  const { app, BaseWindow, dialog, webContents } = req('electron')
  const open = require('./open-test-window.cjs')
  const wait = ms => new Promise(resolve => setTimeout(resolve, ms))
  const until = async (label, read) => {
    for (let i = 0; i < 150; i++) {
      const value = await read()
      if (value) return value
      await wait(40)
    }
    throw Error('Timed out waiting for ' + label)
  }
  const shell = webContents.getAllWebContents().find(w => w.getURL().includes('view=shell'))
  const act = (wc, ...args) => wc.executeJavaScript('window.openarc.invoke(...' + JSON.stringify(args) + ')')
  const state = () => act(shell, 'state.get')
  await act(shell, 'settings.update', { onboarded: true, warnBeforeQuit: false })
  const main = BaseWindow.getAllWindows().find(w => w.contentView.children.some(v => v.webContents === shell))
  const server = req('node:http').createServer((request, response) => {
    response.writeHead(200, { 'Content-Type': 'text/html', 'Cache-Control': 'no-store' })
    response.end('<!doctype html><title>Draft</title><input autofocus><script>' + (request.url === '/plain' ? '' : 'onbeforeunload = e => { e.preventDefault(); return "" }') + '</script>')
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const base = 'http://127.0.0.1:' + server.address().port
  const original = dialog.showMessageBoxSync
  const asked = []
  let leave = false
  dialog.showMessageBoxSync = (parent, options) => {
    asked.push({ parent, message: options?.message, buttons: options?.buttons })
    const stay = options?.cancelId ?? 1
    return leave ? 1 - stay : stay
  }
  const checks = {}
  const page = (label, find) => until(label, async () => {
    const wc = webContents.fromId((await find())?.webContentsId ?? -1)
    return wc && !wc.isLoading() && wc.getTitle() === 'Draft' && wc
  })
  const type = async wc => {
    await wc.executeJavaScript('document.querySelector("input").focus()', true)
    await wc.insertText('keep me')
    await until('typed draft', () => wc.executeJavaScript('document.querySelector("input").value === "keep me"'))
  }
  const alive = async (win, wc) => !win.isDestroyed() && !wc.isDestroyed() && await wc.executeJavaScript('document.querySelector("input").value === "keep me"')
  const verify = async (name, win, wc) => {
    asked.length = 0
    leave = false
    win.close()
    win.close()
    await until(name + ' question', () => asked.length || win.isDestroyed())
    await wait(300)
    checks[name + 'Asks'] = asked.length === 1 && asked[0].parent === win
    checks[name + 'Keeps'] = await alive(win, wc)
    leave = true
    if (!win.isDestroyed()) win.close()
    await until(name + ' window to close', () => win.isDestroyed())
    checks[name + 'Closes'] = wc.isDestroyed() && asked.length === 2
  }
  const scoped = async (id, url) => Object.values((await state()).tabs).find(t => t.windowScope === id && t.url === url)
  try {
    const little = await open(req, 'little', () => act(shell, 'app.openLittleArc', { url: base + '/little' }))
    const littlePage = await page('Little page', () => scoped(little.win.id, base + '/little'))
    await type(littlePage)
    await verify('little', little.win, littlePage)

    const priv = await open(req, 'incognito', () => act(shell, 'app.newWindow', { incognito: true }))
    const first = await act(priv.shell, 'tab.new', { url: base + '/private' })
    const privateTab = async id => (await act(priv.shell, 'state.get')).tabs[id]
    const privatePage = await page('Incognito page', () => privateTab(first))
    await type(privatePage)
    await verify('incognito', priv.win, privatePage)

    // Pages that never asked to stay must not cost the user a question.
    const quiet = await open(req, 'incognito', () => act(shell, 'app.newWindow', { incognito: true }))
    for (const path of ['/plain', '/plain']) {
      const id = await act(quiet.shell, 'tab.new', { url: base + path })
      await page('plain page', async () => (await act(quiet.shell, 'state.get')).tabs[id])
    }
    asked.length = 0
    quiet.win.close()
    await until('plain Incognito window to close', () => quiet.win.isDestroyed())
    checks.plainCloses = !asked.length

    const second = await open(req, 'main', () => act(shell, 'command.run', { id: 'window.blank' }))
    const under = await act(second.shell, 'tab.new', { url: base + '/plain' })
    await page('page under the preview', async () => (await state()).tabs[under])
    await act(second.shell, 'peek.open', { url: base + '/peek' })
    const peek = await page('preview', () => scoped(second.win.id, base + '/peek'))
    await type(peek)
    await verify('peek', second.win, peek)
    checks.mainUnaffected = !main.isDestroyed()

    // A page that stops answering cannot hold its window open.
    const stuck = await open(req, 'little', () => act(shell, 'app.openLittleArc', { url: base + '/stuck' }))
    const stuckPage = await page('stuck page', () => scoped(stuck.win.id, base + '/stuck'))
    await type(stuckPage)
    leave = true
    void stuckPage.executeJavaScript('setTimeout(() => { const end = Date.now() + 20000; while (Date.now() < end); }, 0); 1').catch(() => {})
    await wait(300)
    const started = Date.now()
    stuck.win.close()
    await until('window of a stuck page to close', () => stuck.win.isDestroyed()).then(() => { checks.stuckCloses = Date.now() - started < 6000 }, () => { checks.stuckCloses = false })
    return { checks, failed: Object.keys(checks).filter(key => !checks[key]) }
  } finally {
    dialog.showMessageBoxSync = original
    server.close()
    server.closeAllConnections()
  }
}
