// Count attempted playback even when the isolated launcher mutes every WebContents.
module.exports = async (req, dir) => {
  const { app, webContents, BaseWindow } = req('electron')
  if (!app.commandLine.hasSwitch('user-data-dir') || !process.env.OA_TEST_WINDOW) throw Error('Requires the isolated test runner')
  const find = (part) => webContents.getAllWebContents().find((wc) => wc.getURL().includes(part))
  const shell = find('view=shell')
  const invoke = (...args) => shell.executeJavaScript('window.openarc.invoke(...' + JSON.stringify(args) + ')')
  const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
  if (Object.keys((await invoke('state.get')).tabs).length) throw Error('Requires a blank profile')
  await invoke('tab.new', { url: 'about:blank' })
  await invoke('sidebar.toggle')
  await wait(1900)
  const toast = find('hud=toast')
  await toast.executeJavaScript(`(() => {
    window.attempts = 0
    AudioScheduledSourceNode.prototype.start = () => { window.attempts++ }
    HTMLMediaElement.prototype.play = async () => { window.attempts++ }
  })()`)
  const win = BaseWindow.getAllWindows().find(w => w.contentView.children.some(v => v.webContents === shell))
  const checks = {}
  checks.detachedPrewarm = !win.contentView.children.some(v => v.webContents === toast)
  const hudState = await toast.executeJavaScript("window.openarc.invoke('state.get')")
  checks.lightweight = Object.keys(hudState.windows).length === 1 && !Object.keys(hudState.tabs).length && Object.keys((await invoke('state.get')).tabs).length === 1
  checks.controls = [shell, find('view=overlay'), toast].every((wc) => wc.isAudioMuted())
  await invoke('tab.new', { url: 'about:blank', background: true, notify: true })
  await wait(550)
  checks.toastShown = win.contentView.children.some(v => v.webContents === toast && v.getVisible())
  checks.newTab = await toast.executeJavaScript('document.body.innerText.includes("New Tab Created")')
  toast.debugger.attach()
  try {
    const { data } = await toast.debugger.sendCommand('Page.captureScreenshot')
    req('fs').writeFileSync(dir + '/toast.png', data, 'base64')
  } finally {
    toast.debugger.detach()
  }
  await invoke('command.run', { id: 'zoom.in' })
  await wait(550)
  checks.zoom = await toast.executeJavaScript('document.body.innerText.includes("110%")')
  const attempts = await toast.executeJavaScript('window.attempts')
  checks.silent = attempts === 0
  return { checks, attempts, failed: Object.keys(checks).filter((key) => !checks[key]) }
}
