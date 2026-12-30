const startup = require('./wait-for-startup.cjs')

// A new native window can be visible before its own shell has committed a URL.
module.exports = async (req, kind, open) => {
  const { app, BaseWindow } = req('electron')
  if (app.isPackaged || !process.env.OA_TEST_WINDOW || !['oa-isolated-test', 'user-data-dir', 'use-mock-keychain'].every(key => app.commandLine.hasSwitch(key))) throw Error('Requires an isolated development instance')
  const before = new Set(BaseWindow.getAllWindows())
  await open()
  const win = await startup(kind + ' window', () => BaseWindow.getAllWindows().find(w => !before.has(w) && w.isVisible()))
  const view = kind === 'little' ? 'little' : 'shell'
  const shell = await startup(kind + ' shell', () => win.contentView.children.map(v => v.webContents).find(w => {
    if (!w || w.isDestroyed() || w.isLoading()) return false
    const params = URL.parse(w.getURL())?.searchParams
    return params?.get('view') === view && params.get('windowId') === String(win.id)
  }))
  await startup(kind + ' bridge', () => shell.executeJavaScript('!!window.openarc?.invoke'))
  const state = await shell.executeJavaScript('window.openarc.invoke("state.get")')
  if (state.windows[win.id]?.kind !== kind || (kind === 'incognito' && shell.session.isPersistent())) throw Error('Expected a new ' + kind + ' window')
  return { win, shell, state }
}
