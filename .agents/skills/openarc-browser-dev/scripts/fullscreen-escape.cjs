// Watch only the loopback media fixture inside the guarded development process.
module.exports = async req => {
  const { app, BaseWindow } = req('electron')
  const { cleanup, win, view } = await require('./fullscreen-window.cjs')(req, 'visible')
  cleanup()
  const started = performance.now()
  const trace = []
  const note = (...details) => trace.push([Math.round(performance.now() - started), ...details])
  globalThis.__nativeEscape = trace
  app.on('browser-window-created', (_, child) => {
    const id = child.id
    for (const name of ['show', 'focus', 'blur', 'close', 'closed']) child.on(name, () => note('popup', id, name, BaseWindow.getFocusedWindow()?.id))
    child.once('closed', () => setTimeout(() => note('after popup', BaseWindow.getAllWindows().map(w => [w.id, w === win ? 'main' : w.contentView.children.some(v => v.webContents?.getURL().includes('view=pip')) ? 'panel' : 'other', w.isFocused(), w.isVisible()])), 300))
  })
  for (const name of ['enter-full-screen', 'leave-full-screen', 'focus', 'blur']) win.on(name, () => note('window', name, win.isFullScreen()))
  app.on('web-contents-created', (_, wc) => {
    wc.once('did-finish-load', () => {
      if (!/^http:\/\/127\.0\.0\.1:\d+\/$/.test(wc.getURL()) || wc.getTitle() !== 'Local player') return
      // Distinguish an explicit OpenArc exit from a Chromium-initiated one. No URLs or file paths.
      const send = wc.send
      wc.send = function (name, ...args) {
        if (name === 'openarc-exit-fullscreen') note('explicit exit', ...[...new Error().stack.matchAll(/\bat ([\w$.]+) \(/g)].slice(1, 6).map(match => match[1]))
        return send.call(this, name, ...args)
      }
      for (const name of ['enter', 'leave']) wc.on(name + '-html-full-screen', () => note(name, win.isFullScreen(), win.isFocused(), wc.isFocused(), view(wc)?.getBounds()))
      for (const name of ['focus', 'blur', 'did-start-navigation', 'media-paused', 'media-started-playing']) wc.on(name, () => note('page', name))
      for (const name of ['before-input-event', 'input-event']) wc.on(name, (event, input) => {
        if (/key/i.test(input.type)) note(name, input.type, input.key === 'Escape' ? 'escape' : 'other', !!input.isAutoRepeat, !!event.defaultPrevented)
      })
    })
  })
  return true
}
