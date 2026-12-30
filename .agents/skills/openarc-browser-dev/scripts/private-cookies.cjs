// Exercise the same loopback controls in real private windows without changing the launch flag.
module.exports = async (req, dir) => {
  const { app, webContents, BaseWindow } = req('electron')
  if (app.isPackaged || !process.env.OA_TEST_WINDOW || !['oa-isolated-test', 'user-data-dir', 'use-mock-keychain'].every(key => app.commandLine.hasSwitch(key))) throw Error('Isolated Electron only')
  const wait = require('./wait-for-startup.cjs')
  const view = (name, id) => webContents.getAllWebContents().find(wc => {
    const params = URL.parse(wc.getURL())?.searchParams
    return params?.get('view') === name && (!id || params.get('windowId') === String(id))
  })
  const root = view('shell')
  const invoke = (wc, ...args) => wc.executeJavaScript('window.openarc.invoke(...' + JSON.stringify(args) + ')')
  const state = await invoke(root, 'state.get')
  if (Object.keys(state.tabs).length || Object.keys(state.windows).length !== 1 || state.settings.thirdPartyCookies !== 'incognito') throw Error('Requires fresh default settings')
  const checks = {}
  const samples = {}
  for (const fixture of ['native-cookies', 'cookie-grant']) {
    const existing = new Set(BaseWindow.getAllWindows())
    await invoke(root, 'app.newWindow', { incognito: true })
    const win = await wait('Incognito window', () => BaseWindow.getAllWindows().find(w => !existing.has(w) && w.isVisible() && view('shell', w.id)))
    try {
      const shell = view('shell', win.id)
      const overlay = await wait('private command bar', async () => {
        const wc = view('overlay', win.id)
        return wc && !wc.isLoadingMainFrame() && await wc.executeJavaScript('document.activeElement?.tagName === "INPUT"') && wc
      })
      await invoke(shell, 'overlay.close')
      const result = await require('./' + fixture + '.cjs')(req, dir, { shell, overlay, root })
      for (const [name, passed] of Object.entries(result.checks)) checks[fixture + '.' + name] = passed
      samples[fixture] = result.samples
    } finally {
      if (!win.isDestroyed()) win.close()
      await wait('close private window', () => win.isDestroyed())
    }
  }
  return { checks, samples, failed: Object.keys(checks).filter(k => !checks[k]) }
}
