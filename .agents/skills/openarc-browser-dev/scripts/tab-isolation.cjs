// A page that hangs or dies takes nothing else with it. Really blocks and kills renderers, so it needs a fresh isolated window.
const waitForStartup = require('./wait-for-startup.cjs')

module.exports = async req => {
  const { app, BaseWindow, webContents } = req('electron')
  if (app.isPackaged || !['user-data-dir', 'oa-isolated-test', 'use-mock-keychain'].every(flag => app.commandLine.hasSwitch(flag)) || !process.env.OA_TEST_WINDOW) throw Error('Requires an isolated development instance')
  const find = part => webContents.getAllWebContents().find(wc => wc.getURL().includes(part))
  const shell = find('view=shell')
  const act = (...args) => shell.executeJavaScript('window.openarc.invoke(...' + JSON.stringify(args) + ')')
  const state = () => act('state.get')
  if (Object.keys((await state()).tabs).length) throw Error('Start with one blank main window')
  const wait = ms => new Promise(resolve => setTimeout(resolve, ms))
  const until = async (label, read) => {
    for (const end = Date.now() + 15000; Date.now() < end; await wait(50)) {
      const value = await read()
      if (value) return value
    }
    throw Error('Timed out waiting for ' + label)
  }
  const requests = {}
  const server = req('node:http').createServer((request, response) => {
    requests[request.url] = (requests[request.url] ?? 0) + 1
    response.writeHead(200, { 'Content-Type': 'text/html', 'Cache-Control': 'no-store' })
    response.end('<!doctype html><title>Isolation fixture</title><input id="draft"><script>let ticks = 0; setInterval(() => ticks++, 50)</script>')
  })
  await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve))
  const { port } = server.address()
  const checks = {}
  const gone = []
  const watch = (_event, wc) => gone.push(wc.id)
  app.on('render-process-gone', watch)
  try {
    await act('settings.update', { developerModeOnLocalhost: false, searchSuggestions: false })
    const open = async (host, path) => {
      const url = 'http://' + host + ':' + port + path
      const id = await act('tab.new', { url })
      const wc = await waitForStartup(path, async () => {
        const wc = webContents.fromId((await state()).tabs[id]?.webContentsId ?? -1)
        return wc && !wc.isLoading() && wc.getURL() === url && wc
      })
      await wc.executeJavaScript('draft.value = ' + JSON.stringify('draft ' + path))
      return { id, wc, path, pid: wc.getOSProcessId() }
    }
    const other = await open('two.localhost', '/other-site')
    const sibling = await open('127.0.0.1', '/same-site')
    const victim = await open('127.0.0.1', '/victim')
    const survivors = [other, sibling]
    const controls = await until('control views', () => {
      const views = [find('view=overlay'), find('hud=toast')]
      return views.every(Boolean) && views
    })
    await shell.executeJavaScript('window.isolationMark = 1')
    const pids = [shell, controls[0], other.wc, sibling.wc, victim.wc].map(wc => wc.getOSProcessId())
    checks.ownProcesses = pids.every(Boolean) && new Set(pids).size === pids.length
    const shellPid = shell.getOSProcessId()
    const intact = async () => {
      if (await shell.executeJavaScript('window.isolationMark') !== 1 || shell.getOSProcessId() !== shellPid) return false
      for (const { id, wc, path, pid } of survivors) {
        const tab = (await state()).tabs[id]
        if (wc.isDestroyed() || wc.isCrashed() || tab.webContentsId !== wc.id || tab.crashed || tab.failure || wc.getOSProcessId() !== pid || requests[path] !== 1) return false
        if (await wc.executeJavaScript('draft.value') !== 'draft ' + path) return false
        const ticks = await wc.executeJavaScript('ticks')
        await until('timers in ' + path, async () => await wc.executeJavaScript('ticks') > ticks)
      }
      return true
    }
    const responseTime = async wc => {
      const times = []
      for (let i = 0; i < 30; i++) {
        const start = performance.now()
        await wc.executeJavaScript('new Promise(resolve => requestIdleCallback(() => resolve(1), { timeout: 5 }))')
        times.push(performance.now() - start)
      }
      return +times.sort((a, b) => a - b)[15].toFixed(1)
    }
    const measure = async () => ({ page: await responseTime(other.wc), controls: await responseTime(shell) })
    checks.intactBefore = await intact()
    await act('tab.activate', { tabId: other.id })
    const calm = await measure()

    let answered = false
    void victim.wc.executeJavaScript('for (;;) {}').then(() => { answered = true }, () => {})
    await wait(300)
    void victim.wc.executeJavaScript('1').then(() => { answered = true }, () => {})
    const during = await measure()
    checks.intactDuringHang = await intact()
    const fresh = await open('three.localhost', '/opened-during-hang')
    survivors.push(fresh)
    await act('tab.activate', { tabId: sibling.id })
    checks.switchDuringHang = await until('tab change during a hang', async () => sibling.wc.executeJavaScript('document.visibilityState === "visible"'))
    checks.reallyHung = !answered

    victim.wc.forcefullyCrashRenderer()
    await until('crashed tab', async () => (await state()).tabs[victim.id].crashed)
    await wait(500)
    checks.intactAfterCrash = await intact()
    checks.onlyVictimDied = gone.length === 1 && gone[0] === victim.wc.id

    await act('tab.activate', { tabId: victim.id })
    const failure = (await state()).tabs[victim.id].failure
    if (failure) await act('tab.recover', { tabId: victim.id, failureId: failure.id, action: 'reload' })
    checks.victimReturns = await until('reloaded page', async () => {
      const tab = (await state()).tabs[victim.id]
      const wc = webContents.fromId(tab.webContentsId ?? -1)
      return !tab.crashed && !tab.failure && wc && !wc.isCrashed() && !wc.isLoading() && await wc.executeJavaScript('ticks > 0')
    })

    // The HUDs share one process with the overlay. Pages must not notice when it dies.
    controls[0].forcefullyCrashRenderer()
    await until('restarted controls', () => !controls[0].isDestroyed() && !controls[0].isCrashed() && !controls[0].isLoading())
    checks.intactAfterControlCrash = await intact()
    return { checks, failed: Object.keys(checks).filter(name => checks[name] !== true), responseMs: { calm, duringHang: during } }
  } finally {
    app.off('render-process-gone', watch)
    server.closeAllConnections()
    server.close()
  }
}
