// A blank New Window keeps the flush sidebar after Escape. A selected about:blank tab is a live page.
module.exports = async (req, dir) => {
  const { app, BaseWindow, webContents } = req('electron')
  if (app.isPackaged || !app.commandLine.hasSwitch('user-data-dir') || !process.env.OA_TEST_WINDOW) throw Error('Requires an isolated development instance')
  const wait = ms => new Promise(resolve => setTimeout(resolve, ms))
  const until = async predicate => {
    for (let i = 0; i < 100; i++) {
      const value = await predicate()
      if (value) return value
      await wait(60)
    }
    throw Error('Timed out ' + predicate)
  }
  const ui = (kind, id) => webContents.getAllWebContents().find(wc => {
    const params = URL.parse(wc.getURL())?.searchParams
    return params?.get('view') === kind && (!id || params.get('windowId') === String(id))
  })
  const invoke = (wc, ...args) => wc.executeJavaScript('window.openarc.invoke(...' + JSON.stringify(args) + ')')
  const source = ui('shell')
  const initial = await invoke(source, 'state.get')
  if (Object.keys(initial.windows).length !== 1 || Object.keys(initial.tabs).length) throw Error('Requires one blank window')
  const capture = async (wc, name) => {
    if (dir) req('node:fs').writeFileSync(dir + '/' + name + '.png', await require('./capture-view.cjs')(wc))
  }
  const checks = {}
  const samples = {}
  for (const side of ['left', 'right']) {
    const mode = side === 'left' ? 'dark' : 'light'
    await invoke(source, 'settings.update', { sidebarWidth: 228, sidebarPosition: side, frameGap: 7, searchSuggestions: false })
    const previous = new Set(BaseWindow.getAllWindows())
    await invoke(source, 'command.run', { id: 'window.new' })
    const win = await until(() => BaseWindow.getAllWindows().find(w => !previous.has(w) && w.isVisible() && ui('overlay', w.id)))
    try {
      const shell = ui('shell', win.id)
      const bar = ui('overlay', win.id)
      const attached = () => win.contentView.children.some(view => view.webContents === bar && view.getVisible())
      const measure = async stage => {
        await wait(300)
        const name = side + '-' + stage
        await capture(shell, name)
        const m = await shell.executeJavaScript(`(() => {
          const sidebar = document.querySelector('[data-sidebar]')
          const s = sidebar.getBoundingClientRect()
          const pane = document.querySelector('.oa-round')
          const blank = pane.querySelector(':scope > .relative > .h-full.w-full')
          const p = pane.getBoundingClientRect()
          const style = getComputedStyle(sidebar)
          const right = ${side === 'right'}
          return {
            active: !!document.querySelector('[data-slot]'),
            scheme: getComputedStyle(pane).colorScheme,
            tint: blank && getComputedStyle(blank).backgroundColor,
            sidebar: [right ? innerWidth - s.right : s.left, s.top, innerHeight - s.bottom, s.width],
            stroke: style.boxShadow, radius: style.borderRadius,
            pane: [right ? p.left : innerWidth - p.right, p.top, innerHeight - p.bottom],
            gap: right ? s.left - p.right : p.left - s.right
          }
        })()`)
        samples[name] = m
        const active = stage === 'active'
        if (!active) checks[name + '-tint'] = m.scheme === mode && m.tint === (mode === 'dark' ? 'rgba(255, 255, 255, 0.1)' : 'rgba(255, 255, 255, 0.55)')
        if (stage === 'unpinned') {
          checks[name + '-sidebar'] = m.sidebar.join() === '5,5,5,228'
          checks[name + '-frame'] = m.stroke !== 'none' && m.radius === '12px'
          checks[name + '-pane'] = !m.active && m.pane.every(x => x === 10) && m.gap === -223
          return
        }
        checks[name + '-sidebar'] = m.sidebar.join() === '0,0,0,228'
        checks[name + '-frame'] = m.stroke === 'none' && m.radius === '0px'
        checks[name + '-pane'] = m.active === active && m.pane.every(x => x === (active ? 7 : 10)) && m.gap === 0
      }
      await until(() => bar.executeJavaScript('document.activeElement?.tagName === "INPUT"'))
      await bar.executeJavaScript('window.pickerField = document.activeElement; true')
      const focused = () => bar.executeJavaScript('window.pickerField?.isConnected && document.activeElement === window.pickerField')
      await invoke(source, 'space.update', { spaceId: initial.spaces[0].id, theme: { ...initial.spaces[0].theme, mode } })
      checks[side + '-open'] = attached()
      await measure('open')
      checks[side + '-theme-focus'] = await focused()
      await capture(bar, side + '-picker')
      for (const type of ['keyDown', 'keyUp']) bar.sendInputEvent({ type, keyCode: 'S', modifiers: ['meta'] })
      await measure('unpinned')
      checks[side + '-shortcut'] = attached() && await focused()
      for (const type of ['keyDown', 'keyUp']) bar.sendInputEvent({ type, keyCode: 'S', modifiers: ['meta'] })
      await measure('repinned')
      checks[side + '-repinned-focus'] = attached() && await focused()
      checks[side + '-repinned'] = JSON.stringify(samples[side + '-open']) === JSON.stringify(samples[side + '-repinned'])
      await bar.executeJavaScript('document.activeElement.dispatchEvent(new KeyboardEvent("keydown", {key: "Escape", bubbles: true, cancelable: true}))')
      await until(() => !attached())
      await measure('dismissed')
      checks[side + '-stable'] = JSON.stringify(samples[side + '-open']) === JSON.stringify(samples[side + '-dismissed'])
      await invoke(shell, 'tab.new', { url: 'about:blank' })
      await until(() => shell.executeJavaScript('!!document.querySelector("[data-slot]")'))
      await measure('active')
    } finally {
      if (!win.isDestroyed()) win.close()
      await until(() => win.isDestroyed())
    }
  }
  return { checks, samples, failed: Object.keys(checks).filter(key => !checks[key]) }
}
