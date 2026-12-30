// Exercise the real shell and narrow hover view. Intercept the native popup at its final window coordinates.
module.exports = async (req, dir) => {
  const { app, BaseWindow, Menu, screen, webContents } = req('electron')
  if (app.isPackaged || process.env.OA_TEST_WINDOW !== 'desktop' ||
    !['oa-isolated-test', 'user-data-dir', 'use-mock-keychain'].every(flag => app.commandLine.hasSwitch(flag))) throw Error('Requires an isolated development profile and mock Keychain')
  const view = name => webContents.getAllWebContents().find(w => w.getURL().includes('view=' + name))
  const shell = view('shell')
  const bar = view('overlay')
  const win = BaseWindow.getAllWindows().find(w => w.contentView.children.some(v => v.webContents === shell))
  const invoke = (wc, ...args) => wc.executeJavaScript('window.openarc.invoke(...' + JSON.stringify(args) + ')')
  const act = (...args) => invoke(shell, ...args)
  const initial = await act('state.get')
  if (Object.keys(initial.tabs).length || Object.keys(initial.windows).length !== 1) throw Error('Start with one empty window')
  const spaceId = initial.spaces[0].id
  const wait = ms => new Promise(resolve => setTimeout(resolve, ms))
  const until = async (fn, hint) => {
    for (let i = 0; i < 90; i++) {
      const value = await fn()
      if (value) return value
      await wait(55)
    }
    throw Error('Missing ' + hint)
  }
  const server = req('node:http').createServer((q, r) => r.writeHead(200, { 'Content-Type': 'text/html' }).end('<title>Anchors</title>'))
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const noop = () => {}
  const display = screen.on('display-added', noop)
  display.off('display-added', noop)
  const cursor = display.getCursorScreenPoint
  const popup = Menu.prototype.popup
  const checks = {}
  const samples = {}
  let last
  try {
    for (const wc of [shell, bar]) wc.setBackgroundThrottling(false)
    win.setSize(1320, 740)
    Menu.prototype.popup = function (o) {
      last = { menu: this, win: o.window, x: o.x, y: o.y }
      o.callback?.()
    }
    await act('settings.update', { sidebarPosition: 'right', sidebarWidth: 240, developerModeOnLocalhost: true })
    await act('tab.new', { url: 'http://127.0.0.1:' + server.address().port + '/' })
    await until(() => shell.executeJavaScript('!!document.querySelector(\'button[title="Reload Options"]\')'), 'developer toolbar')
    await bar.executeJavaScript('window.offWatch = window.openarc.on("overlay", o => { if (o?.kind === "spaceEditor") window.lastIcon = o.anchor }); true')
    for (const [name, right, floating] of [['pinnedRight', true, false], ['hoverRight', true, true], ['hoverLeft', false, true], ['pinnedLeft', false, false]]) {
      const b = win.getContentBounds()
      display.getCursorScreenPoint = () => ({ x: b.x + (right ? b.width - 70 : 70), y: b.y + 185 })
      await act('settings.update', { sidebarPosition: right ? 'right' : 'left' })
      if (!!(await act('state.get')).windows[win.id].sidebarCollapsed !== floating) await act('sidebar.toggle')
      if (floating) await act('layout.edgeHover')
      const wc = floating ? bar : shell
      const native = await until(() => win.contentView.children.find(v => v.webContents === wc && v.getVisible()), name + ' view')
      await wait(420)
      const offset = await until(() => {
        const pos = native.getBounds()
        return (floating ? pos.width < b.width && (right ? pos.x > 0 : pos.x === 0) : pos.width === b.width) && pos
      }, name + ' bounds')
      last = null
      const point = await until(() => wc.executeJavaScript(`(() => {
        const b = document.querySelector('button[title="Reload Options"]')
        if (!b || !b.getClientRects().length) return null
        const r = b.getBoundingClientRect()
        if (r.left < 0 || r.right > innerWidth || !b.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2))) return null
        b.click()
        return { x: r.x, y: r.y, width: r.width, height: r.height }
      })()`), name + ' reload')
      await until(() => last, name + ' reload popup')
      const x = Math.round(point.x + offset.x)
      const y = Math.round(point.y + point.height + offset.y + 4)
      samples[name] = { offset, point, x, y, received: [last.x, last.y] }
      checks[name + 'Strip'] = x >= 0 && x < b.width && (right ? x > b.width / 2 : x < b.width / 2) && (floating && right ? offset.x > 0 : offset.x === 0)
      checks[name + 'Reload'] = last.win === win && last.x === x && last.y === y && last.menu.items.some(item => item.label === 'Hard Reload')
      last = null
      await invoke(wc, 'space.profileMenu', { spaceId, anchor: point })
      checks[name + 'Profile'] = !!last && last.win === win && last.x === x && last.y === y
      if (name === 'hoverRight' && dir) req('node:fs').writeFileSync(dir + '/right-sidebar.png', await require('./capture-view.cjs')(wc))
      last = null
      await bar.executeJavaScript('window.lastIcon = null')
      await invoke(wc, 'space.menu', { spaceId, anchor: point })
      last.menu.items.find(item => item.label === 'Change Space Icon…').click()
      const saved = await until(() => bar.executeJavaScript('window.lastIcon'), name + ' icon')
      checks[name + 'Icon'] = saved.x === point.x + offset.x && saved.y === point.y + offset.y
      await act('overlay.close')
      await wait(230)
      if (floating) await act('layout.edgeHover')
      await wait(340)
      await until(() => wc.executeJavaScript(`(() => {
        const label = document.querySelector('[data-sidebar] .oa-sidebar-tile:has([title="Site controls"])')
        const r = label?.getBoundingClientRect()
        if (!r || !label.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2))) return false
        label.click()
        return true
      })()`), name + ' address pill')
      await until(() => bar.executeJavaScript("!!document.querySelector('[data-scroll-behind] input')"), name + ' editor')
      await wait(330)
      const editor = await bar.executeJavaScript(`(() => {
        const input = document.querySelector('[data-scroll-behind] input')
        const card = input.closest('[data-scroll-behind]').firstElementChild
        // The controls can be clickable even when the sidebar paints above the glass between them.
        const sidebar = document.querySelector('[data-sidebar]')?.closest('[aria-hidden="false"]')
        const front = !sidebar || Number(getComputedStyle(card).zIndex) > Number(getComputedStyle(sidebar).zIndex)
        const b = input.getBoundingClientRect()
        const r = card.getBoundingClientRect()
        const hit = (x, y) => card.contains(document.elementFromPoint(x, y))
        const inside = [12, r.width / 2, r.width - 12].every(x => [12, r.height / 2, r.height - 12].every(y => hit(r.x + x, r.y + y)))
        return {
          edge: r.x < innerWidth / 2 ? 'left' : 'right', inside, front,
          focused: document.activeElement === input,
          editable: [1, b.width / 2, b.width - 1].every(x => document.elementFromPoint(b.left + x, b.top + b.height / 2) === input)
        }
      })()`)
      samples[name].editor = editor
      checks[name + 'Editor'] = editor.edge === (right ? 'right' : 'left') && editor.focused && editor.editable
      checks[name + 'PaintOrder'] = editor.inside && (!floating || editor.front)
      if (dir && floating) req('node:fs').writeFileSync(dir + '/' + name + '-editor.png', await require('./capture-view.cjs')(bar))
      await act('overlay.close')
      await wait(240)
    }
    // The reply to a released edge arrives before the patch with its saved width.
    samples.widths = await shell.executeJavaScript(`new Promise(resolve => {
      const panel = document.querySelector('[data-sidebar]')
      const handle = [...document.querySelectorAll('.no-drag')].find(el => el.style.cursor === 'col-resize')
      const { x } = handle.getBoundingClientRect()
      const send = (target, type, dx) => target.dispatchEvent(new PointerEvent(type, { bubbles: true, button: 0, pointerId: 1, screenX: x + dx }))
      const widths = []
      send(handle, 'pointerdown', 0)
      send(window, 'pointermove', 60)
      setTimeout(() => {
        widths.push(panel.style.width)
        new MutationObserver(() => widths.push(panel.style.width)).observe(panel, { attributes: true, attributeFilter: ['style'] })
        send(window, 'pointerup', 60)
        setTimeout(() => resolve(widths), 500)
      }, 100)
    })`)
    checks.resizeKeepsWidth = samples.widths.every(width => width === '300px') && (await act('state.get')).settings.sidebarWidth === 300
    return { checks, samples, failed: Object.keys(checks).filter(key => !checks[key]) }
  } finally {
    Menu.prototype.popup = popup
    display.getCursorScreenPoint = cursor
    server.close()
    await bar.executeJavaScript('window.offWatch?.()')
  }
}
