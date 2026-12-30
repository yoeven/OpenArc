// Real Chromium fullscreen in both modes. Only --visible may change macOS Spaces.
module.exports = async (req, mode) => {
  const { app, BaseWindow, webContents } = req('electron')
  const visible = mode === 'visible'
  if (app.isPackaged || (visible ? process.platform !== 'darwin' || process.env.OA_TEST_WINDOW : mode !== 'background' || process.env.OA_TEST_WINDOW !== 'desktop') ||
      visible !== app.commandLine.hasSwitch('oa-visible-test') ||
      !['user-data-dir', 'oa-isolated-test', 'use-mock-keychain'].every(key => app.commandLine.hasSwitch(key))) throw Error('Requires the matching isolated launcher')
  const shell = webContents.getAllWebContents().find(w => w.getURL().includes('view=shell'))
  const win = BaseWindow.getAllWindows().find(w => w.contentView.children.some(v => v.webContents === shell))
  const act = (...args) => shell.executeJavaScript('window.openarc.invoke(...' + JSON.stringify(args) + ')')
  const initial = await act('state.get')
  if (!win || win.isFullScreen() || win.isFocused() !== visible || Object.keys(initial.windows).length !== 1 || Object.keys(initial.tabs).length) throw Error('Expected one empty ' + mode + ' window')
  // Electron 44 omits this native preference from getLastWebPreferences(). Verify the built tab defaults before any request.
  const file = req('node:path').resolve(__dirname, '../../../../out/main/index.js')
  if (!require.cache[file]) throw Error('Expected the development main bundle')
  const bundle = req('node:fs').readFileSync(file, 'utf8')
  if (!/preload:\s*[\w$]+\([\x60'"]tab[\x60'"]\)(?:[^{}]|\{[^{}]*\})*disableHtmlFullscreenWindowResize:\s*(?:true|!0)\b/.test(bundle)) throw Error('Cannot confirm Electron fullscreen resize is disabled')
  const realFull = win.isFullScreen.bind(win)
  const realFocus = win.isFocused.bind(win)
  const calls = []
  const html = []
  let native = false
  let focused = false
  const onFocus = () => { focused = true }
  const enter = () => { native = true; calls.push(true) }
  const leave = () => { native = false; calls.push(false) }
  if (visible) {
    if (!win.isFullScreenable()) throw Error('Native fullscreen unavailable')
    win.on('enter-full-screen', enter)
    win.on('leave-full-screen', leave)
  } else {
    win.setFullScreenable(false)
    if (win.isFullScreenable()) throw Error('Native fullscreen must be disabled')
    Object.defineProperties(win, {
      setFullScreen: { configurable: true, value: on => {
        calls.push(on)
        native = on
        win.emit(on ? 'enter-full-screen' : 'leave-full-screen')
      } },
      isFocused: { configurable: true, value: () => true },
      isFullScreen: { configurable: true, value: () => native }
    })
  }
  win.on('focus', onFocus)
  const wait = ms => new Promise(resolve => setTimeout(resolve, ms))
  const until = async (fn, label) => {
    for (let i = 0; i < 120; i++) {
      const value = await fn()
      if (value) return value
      await wait(50)
    }
    if (!label) return false
    throw Error('Timed out waiting for ' + label + ' ' + JSON.stringify({ calls, html }))
  }
  const view = wc => win.contentView.children.find(v => v.webContents === wc && v.getVisible())
  const finish = (checks, transitions) => {
    checks.transitionCount = calls.length === transitions && calls.every((on, i) => on === (i % 2 === 0))
    if (visible) checks.nativeExit = realFocus() && !realFull() && win.isFullScreenable()
    else checks.stayedInBackground = !focused && !realFocus() && !realFull() && !win.isFullScreenable()
    const gaps = visible
      ? ['Input sent to the isolated page. No physical key presses.']
      : ['Window focus and fullscreen transitions simulated. Run the separate fullscreen-native launcher for macOS Spaces.']
    return { checks, calls, html, failed: Object.keys(checks).filter(key => !checks[key]), gaps }
  }
  const cleanup = () => {
    win.off('focus', onFocus)
    if (visible) {
      win.off('enter-full-screen', enter)
      win.off('leave-full-screen', leave)
      if (!win.isDestroyed() && realFull()) win.setFullScreen(false)
    } else {
      delete win.setFullScreen
      delete win.isFocused
      delete win.isFullScreen
    }
  }
  return { act, calls, cleanup, finish, html, native: () => native, realFocus, until, view, visible, webContents, win }
}
