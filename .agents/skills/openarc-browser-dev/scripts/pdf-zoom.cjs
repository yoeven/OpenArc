// A full PDF owns its zoom. The web page around an embedded PDF still follows the host.
module.exports = async req => {
  const { app, webContents } = req('electron')
  if (app.isPackaged || !process.env.OA_TEST_WINDOW || !['user-data-dir', 'oa-isolated-test', 'use-mock-keychain'].every(k => app.commandLine.hasSwitch(k))) throw Error('Requires an isolated development instance')
  const shell = webContents.getAllWebContents().find(w => w.getURL().includes('view=shell'))
  const act = (...args) => shell.executeJavaScript('window.openarc.invoke(...' + JSON.stringify(args) + ')')
  const state = () => act('state.get')
  const command = (id, arg) => act('command.run', { id, arg })
  if (Object.keys((await state()).tabs).length) throw Error('Requires a fresh profile')
  const until = async (read, name) => {
    const end = Date.now() + 6000
    do {
      const result = await read()
      if (result) return result
      await new Promise(resolve => setTimeout(resolve, 40))
    } while (Date.now() < end)
    const tabs = Object.values((await state()).tabs)
    throw Error('Timed out waiting for ' + name + ' at zoom ' + tabs.map(t => t.zoom).join(','))
  }
  const checks = {}
  let bytes
  const server = req('node:http').createServer((request, response) => {
    if (request.url === '/go') return response.writeHead(302, { Location: '/report' }).end()
    if (request.url === '/report' && bytes) return response.writeHead(200, { 'Content-Type': 'application/pdf', 'Content-Length': bytes.length }).end(bytes)
    if (request.url === '/embedded.pdf') return response.writeHead(200, { 'Content-Type': 'text/html' }).end('<!doctype html><embed type="application/pdf" src="/report" width="500" height="600">')
    if (request.url === '/empty') return response.writeHead(204).end()
    response.writeHead(200, { 'Content-Type': 'text/html' }).end('<!doctype html><title>Report</title><h1>Zoom fixture</h1>')
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const base = 'http://127.0.0.1:' + server.address().port
  const open = async path => {
    const id = await act('tab.new', { url: base + path })
    const wc = await until(async () => {
      const page = webContents.fromId((await state()).tabs[id]?.webContentsId ?? -1)
      return page && page.getURL() === base + path && !page.isLoading() && page
    }, path)
    wc.setBackgroundThrottling(false)
    return { id, wc }
  }
  const viewer = 'chrome-extension://mhjfbmdgcfjbbpaeojofohoefgiehjai/index.html'
  const bar = 'document.querySelector("pdf-viewer")?.shadowRoot?.querySelector("viewer-toolbar")?.shadowRoot'
  const zoomed = (wc, factor) => Math.abs(wc.getZoomFactor() - factor) < 0.001
  try {
    const sibling = await open('/sibling')
    const { wc, id } = await open('/page')
    bytes = await wc.printToPDF({})
    const verify = async (name, pageFactor, siblingFactor, pdf = true) => {
      checks[name] = !!await until(async () => {
        if (!zoomed(wc, pageFactor) || !zoomed(sibling.wc, siblingFactor) || wc.getZoomMode() !== (pdf ? 'isolated' : 'default')) return false
        const { tabs } = await state()
        if (tabs[id].zoom !== pageFactor || tabs[sibling.id].zoom !== siblingFactor) return false
        if (!pdf) return true
        const frame = wc.mainFrame.frames.find(f => f.url === viewer)
        return frame && await frame.executeJavaScript(bar + '?.querySelector("#zoom-controls input")?.value') === Math.round(pageFactor * 100) + '%'
      }, name)
    }
    await command('zoom.in')
    await command('zoom.in')
    await verify('sharedHTML', 1.25, 1.25, false)
    await wc.loadURL(base + '/go')
    await verify('documentDefault', 1, 1.25)
    const frame = wc.mainFrame.frames.find(f => f.url === viewer)
    await until(() => frame.executeJavaScript(bar + '?.querySelector("#progress")?.value === 100'), 'PDF render')
    await frame.executeJavaScript(bar + '.querySelectorAll("#zoom-controls cr-icon-button")[1].click()')
    await verify('toolbar', 1.1, 1.25)
    await command('zoom.in')
    await verify('keyboard', 1.25, 1.25)
    await command('zoom.reset')
    await verify('reset', 1, 1.25)
    await command('zoom.out')
    await verify('zoomOut', 0.9, 1.25)
    await wc.loadURL(base + '/empty').catch(error => {
      if (error.code !== 'ERR_ABORTED' && error.code !== 'ERR_FAILED') throw error
    })
    await verify('retainedAfter204', 0.9, 1.25)
    await act('tab.back', { tabId: id })
    await until(() => wc.getURL() === base + '/page' && !wc.isLoading(), 'HTML history')
    await verify('backToHTML', 1.25, 1.25, false)
    await act('tab.forward', { tabId: id })
    await verify('forwardToPDF', 1, 1.25)
    await wc.loadURL(base + '/embedded.pdf')
    await until(() => wc.mainFrame.framesInSubtree.some(f => f.url === viewer) && !wc.isLoading(), 'embedded viewer')
    await verify('embedded', 1.25, 1.25, false)
    await wc.loadURL(base + '/report#zoom=175')
    await verify('fragment', 1.75, 1.25)
    await act('split.add', { tabId: sibling.id, withTabId: id, position: 'end' })
    await command('split.focus', 2)
    await command('zoom.out')
    await verify('splitPDF', 1.5, 1.25)
    await command('split.focus', 1)
    await command('zoom.out')
    await verify('splitHTML', 1.5, 1.1)
    await act('settings.update', { defaultZoom: 0.9 })
    await verify('defaultChanged', 1.5, 1.1)
    await wc.loadURL(base + '/page')
    await verify('leavePDF', 1.1, 1.1, false)
    return { checks, failed: Object.keys(checks).filter(k => !checks[k]) }
  } finally {
    server.close()
    server.closeAllConnections()
  }
}
