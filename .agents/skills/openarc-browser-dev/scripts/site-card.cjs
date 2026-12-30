// Run with check-browser.mjs. The frame capture stays in the overlay, with no drag or clipboard write.
module.exports = async (req, dir) => {
  const { app, BaseWindow, webContents } = req('electron')
  if (app.isPackaged || process.env.OA_TEST_WINDOW !== 'desktop' ||
      !['oa-isolated-test', 'user-data-dir', 'use-mock-keychain'].every(flag => app.commandLine.hasSwitch(flag))) throw Error('Requires an isolated development profile and mock Keychain')
  const view = kind => webContents.getAllWebContents().find(w => w.getURL().includes('view=' + kind))
  const shell = view('shell')
  const overlay = view('overlay')
  const win = BaseWindow.getAllWindows().find(w => w.contentView.children.some(v => v.webContents === shell))
  const act = (...args) => shell.executeJavaScript('window.openarc.invoke(...' + JSON.stringify(args) + ')')
  const ui = js => overlay.executeJavaScript(js)
  const wait = ms => new Promise(resolve => setTimeout(resolve, ms))
  const until = async (test, name) => {
    for (let i = 0; i < 120; i++) {
      const result = await test()
      if (result) return result
      await wait(50)
    }
    throw Error('Timed out waiting for ' + name)
  }
  const initial = await act('state.get')
  if (Object.keys(initial.tabs).length || initial.profiles.length !== 1) throw Error('Start with an empty profile')
  const checks = {}
  let documents = 0
  const server = req('node:http').createServer((q, res) => {
    if (q.url !== '/' && q.url !== '/next') return res.writeHead(204).end()
    res.writeHead(200, { 'Content-Type': 'text/html', 'Cache-Control': 'no-store' })
    res.end('<!doctype html><title>Site card ' + ++documents + '</title><p>Local page</p>')
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  try {
    const origin = 'http://127.0.0.1:' + server.address().port
    const tabId = await act('tab.new', { url: origin + '/' })
    const tab = async () => (await act('state.get')).tabs[tabId]
    const page = await until(async () => webContents.fromId((await tab())?.webContentsId ?? -1), 'page')
    await until(() => page.getTitle() === 'Site card 1' && !page.isLoading(), 'first page')
    const fs = req('node:fs')
    for (const name of ['Keyboard fixture', 'Tile two', 'Tile three', 'Tile four']) {
      const folder = fs.mkdtempSync(req('node:path').join(app.getPath('userData'), 'site-controls-'))
      fs.writeFileSync(folder + '/manifest.json', JSON.stringify({ manifest_version: 3, name, version: '1', action: {} }))
      await page.session.extensions.loadExtension(folder)
    }
    for (const [permission, setting] of [['notifications', 'block'], ['popups', 'block'], ['images', 'allow'], ['sound', 'block']]) {
      await act('site.setPermission', { tabId, permission, setting })
    }
    await until(async () => (await tab()).siteMuted, 'muted site')
    await ui(`(() => {
      window.row = label => [...document.querySelectorAll('button')].find(b => b.innerText.trim().split('\\n')[0].trim() === label)
      window.statusFor = label => row(label)?.innerText.split('\\n').at(-1).trim()
      window.card = () => document.querySelector('[data-scroll-behind]')
      window.capture = () => document.querySelector('[aria-label="Capture selection"] img')
      window.hasReload = () => !!row('Reload to apply changes')
    })()`)
    const anchor = { x: 195, y: 51, width: 22, height: 36 }
    const open = () => act('overlay.open', { kind: 'siteControls', tabId, anchor })
    const click = label => ui('row(' + JSON.stringify(label) + ').click()')
    const status = (label, value) => ui('statusFor(' + JSON.stringify(label) + ') === ' + JSON.stringify(value))
    await open()
    await until(() => status('Sound', 'Blocked'), 'initial permission rows')
    const pipLabel = 'Automatic Picture-In-Picture'
    const pipState = async () => (await act('site.permissions', { tabId })).find(p => p.permission === 'automaticPictureInPicture')?.setting
    checks.pipDefault = initial.settings.autoPip && await status(pipLabel, 'Allowed') && (await pipState()) === 'allow'
    await until(() => ui(`(() => {
      const dialog = card()?.querySelector('[role="dialog"]')
      return dialog?.querySelector('[title="Tile four"]') && Math.abs(dialog.getBoundingClientRect().width - dialog.offsetWidth) < 0.01 && getComputedStyle(dialog).opacity === '1'
    })()`), 'settled two-row extension grid')
    // ArcMod 1.168.0, dark at 1x. OpenArc has extra permission rows, so measure the footer relative to their bottom.
    const layout = await ui(`(() => {
      const dialog = card().querySelector('[role="dialog"]')
      const get = selector => dialog.querySelector(selector)
      const box = element => {
        const { x, y, width, height } = element.getBoundingClientRect()
        return [x, y, width, height].map(Math.round)
      }
      const style = element => {
        const { fontSize, fontWeight, borderRadius } = getComputedStyle(element)
        return [fontSize, fontWeight, borderRadius]
      }
      const actions = [...get('[title="Share"]').parentElement.children]
      const tiles = [...get('[title="Add Extensions"]').parentElement.children].map(el => el.matches('button') ? el : el.querySelector('button'))
      const headings = ['Manage Extensions', 'More Settings'].map(label => get('[aria-label="' + label + '"]').previousElementSibling)
      const dev = row('Developer Mode')
      const [title, status] = dev.lastElementChild.children
      const separator = get('[role="separator"]')
      const warning = get('[title="This connection is not secure"]')
      const more = get('[aria-label="More site actions"]')
      return {
        panel: box(dialog), radius: style(dialog)[2], pointer: box(dialog.firstElementChild),
        actions: actions.map(box), tiles: tiles.map(box), titles: tiles.map(el => el.title),
        tileRadius: [...actions, ...tiles].every(el => style(el)[2] === '6px'),
        glyphs: [...actions, ...tiles].map(el => box(el.firstElementChild)[2]),
        headings: headings.map(el => box(el).slice(0, 2)), fonts: [...headings, title, status, warning].map(el => style(el).slice(0, 2)),
        rows: box(dev.parentElement), circle: box(dev.firstElementChild), label: box(title), status: box(status),
        separator: box(separator), warning: box(warning), insecure: warning.disabled && warning.innerText.trim() === 'Insecure' && style(warning)[2] === '6px',
        more: box(more), height: dialog.querySelector('.oa-scroll').scrollHeight
      }
    })()`)
    checks.cardBounds = layout.panel.slice(0, 3).join() === '88,96,236' && layout.radius === '20px' && layout.pointer.join() === '192,85,28,11'
    checks.actionTiles = layout.actions.length === 4 && layout.actions.every(([x, y, w, h], i) => x === 98 + i * 56 && y === 106 && w === 48 && h === 32)
    const expected = ['Keyboard fixture', 'Tile two', 'Tile three', 'Tile four', 'Add Extensions']
    if (layout.titles.includes('uBlock Origin Lite')) expected.push('uBlock Origin Lite')
    checks.extensionTiles = [...layout.titles].sort().join() === expected.sort().join() && layout.tiles.every(([x, y, w, h], i) => x === 98 + i % 4 * 56 && y === (i < 4 ? 175 : 215) && w === 48 && h === 32)
    checks.tileStyle = layout.tileRadius && layout.glyphs.join() === [17, 17, 17, 17, ...layout.tiles.map(() => 16)].join()
    checks.typography = layout.headings.join() === '98,148,98,263' && layout.fonts.join() === '14px,600,14px,600,14px,600,13px,400,13px,600'
    checks.settingRows = layout.rows[1] === 289 && layout.circle[0] === 98 && layout.circle.slice(2).join() === '32,32' &&
      layout.label[0] === 138 && layout.label[1] === layout.circle[1] && layout.status[1] === layout.label[1] + 17
    const line = layout.rows[1] + layout.rows[3] + 16
    checks.footer = layout.separator.join() === [98, line, 216, 1].join() && layout.more.join() === [282, line + 11, 32, 32].join() &&
      layout.warning[0] === 98 && layout.warning[1] === line + 11 && layout.warning[3] === 32 && layout.height === 294 + layout.rows[3] - 32
    checks.insecure = layout.insecure
    await click(pipLabel)
    await until(() => status(pipLabel, 'Blocked'), 'site PiP disabled')
    checks.sitePip = (await act('state.get')).settings.autoPip && (await pipState()) === 'block'
    await click(pipLabel)
    await until(() => status(pipLabel, 'Allowed'), 'site PiP allowed')
    checks.sitePipRestored = (await pipState()) === 'allow' && !await ui('hasReload()')
    checks.initial = await status('Images', 'Allowed') && !await ui('hasReload()')
    await ui(`(() => {
      window.firstCard = card()
      window.rows = ['Images', 'Notifications', 'Pop-ups and Redirects', 'Sound'].map(row)
      window.stable = () => card() === firstCard && rows.every(el => el.isConnected)
    })()`)
    overlay.setBackgroundThrottling(false)
    overlay.debugger.attach('1.3')
    try {
      const cdp = (action, args) => overlay.debugger.sendCommand(action, args)
      const key = async (key, repeat = false) => {
        const enter = key === 'Enter'
        for (const type of [enter ? 'keyDown' : 'rawKeyDown', 'keyUp']) {
          await cdp('Input.dispatchKeyEvent', {
            type, key, code: key, windowsVirtualKeyCode: enter ? 13 : 9,
            text: type === 'keyDown' ? '\r' : '', autoRepeat: repeat && type !== 'keyUp'
          })
        }
      }
      await cdp('Emulation.setFocusEmulationEnabled', { enabled: true })
      await cdp('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 5, y: 5 })
      checks.hiddenActions = await until(() => ui(`['Manage Extensions', 'More Settings'].every(label =>
        getComputedStyle(card().querySelector('[aria-label="' + label + '"]')).opacity === '0')`), 'idle section actions')
      for (const [name, label, y] of [['manage', 'Manage Extensions', 156], ['settings', 'More Settings', 271]]) {
        await cdp('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 130, y })
        checks[name + 'Hover'] = await until(() => ui(`getComputedStyle(card().querySelector('[aria-label="${label}"]')).opacity === '1'`), label + ' on hover')
      }
      const original = win.getSize()
      const compact = win.getMinimumSize()
      try {
        win.setSize(...compact)
        await until(() => ui('innerHeight === ' + win.getContentBounds().height), 'minimum height')
        checks.compact = await ui(`(() => {
          const scroll = card().querySelector('.oa-scroll')
          return scroll.scrollHeight > scroll.clientHeight && scroll.scrollWidth === scroll.clientWidth &&
            scroll.getBoundingClientRect().bottom <= innerHeight - 8
        })()`)
        await cdp('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 206, y: 200 })
        await cdp('Input.dispatchMouseEvent', { type: 'mouseWheel', x: 206, y: 200, deltaX: 0, deltaY: 1000 })
        checks.footerReachable = await until(() => ui(`(() => {
          const button = card().querySelector('[aria-label="More site actions"]')
          const r = button.getBoundingClientRect()
          return card().querySelector('.oa-scroll').scrollTop > 0 && r.bottom <= innerHeight - 18 &&
            button.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2))
        })()`), 'footer at minimum height')
        if (dir) fs.writeFileSync(dir + '/site-card-compact.png', await require('./capture-view.cjs')(overlay))
      } finally {
        win.setSize(...original)
        await until(() => ui('innerHeight === ' + win.getContentBounds().height), 'restored height')
        await ui('card().querySelector(".oa-scroll").scrollTop = 0')
        await cdp('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 5, y: 5 })
      }
      const next = async (from, name) => {
        const target = 'card().querySelector(' + JSON.stringify('button[title="' + from + '"]') + ')'
        await until(() => ui('!!' + target), from)
        await ui(target + '.focus()')
        await key('Tab')
        return until(() => ui(`document.activeElement.ariaLabel === ${JSON.stringify(name)} && document.activeElement.checkVisibility({ opacityProperty: true, visibilityProperty: true })`), name + ' visible on Tab')
      }
      checks.manageKeyboard = await next('Capture the full page', 'Manage Extensions')
      checks.pinKeyboard = await next('Keyboard fixture', 'Pin Keyboard fixture')
      checks.settingsKeyboard = await next('Add Extensions', 'More Settings')
      await ui('row("Notifications").focus()')
      await key('Enter')
      await until(() => status('Notifications', 'Ask'), 'Notifications Ask')
      await key('Enter', true)
      checks.composition = await ui(`['Enter', ' '].every(key => !document.activeElement.dispatchEvent(
        new KeyboardEvent('keydown', { bubbles: true, cancelable: true, key, isComposing: true })
      ))`)
      await wait(120)
      checks.heldReturn = await ui('document.activeElement === row("Notifications") && statusFor("Notifications") === "Ask"') &&
        (await act('site.permissions', { tabId })).some(row => row.permission === 'notifications' && row.setting === 'ask')
    } finally {
      if (overlay.debugger.isAttached()) overlay.debugger.detach()
      overlay.setBackgroundThrottling(true)
    }
    await click('Pop-ups and Redirects')
    await until(() => status('Pop-ups and Redirects', 'Ask'), 'Pop-ups and Redirects Ask')
    await click('Images')
    await until(() => ui('hasReload() && statusFor("Images") === "Blocked"'), 'pending reload')
    await click('Sound')
    await until(async () => !(await tab()).siteMuted && await status('Sound', 'Allowed'), 'site unmuted')
    const sample = async name => {
      checks[name + 'Nodes'] = await ui('stable()')
      checks[name + 'Ask'] = await status('Notifications', 'Ask') && await status('Pop-ups and Redirects', 'Ask')
      checks[name + 'Reload'] = await ui('hasReload()') && await status('Images', 'Blocked')
    }
    await sample('mute')
    await page.executeJavaScript('history.pushState(null, "", "/next#same")')
    await until(async () => (await tab()).url === origin + '/next#same', 'same document')
    await wait(300)
    await sample('history')
    checks.stillSameDocument = documents === 1
    if (dir) req('node:fs').writeFileSync(req('node:path').join(dir, 'site-card.png'), await require('./capture-view.cjs')(overlay))
    await open()
    await until(() => ui('card() && card() !== firstCard && statusFor("Images") === "Blocked"'), 'fresh site controls')
    checks.freshCard = await ui('!firstCard.isConnected && !hasReload() && !row("Notifications") && !row("Pop-ups and Redirects")')
    await click('Images')
    await until(() => ui('hasReload() && statusFor("Images") === "Allowed"'), 're-enabled images')
    await click('Reload to apply changes')
    await until(() => page.getTitle() === 'Site card 2' && !page.isLoading(), 'real reload')
    await until(() => ui('!card()'), 'closed controls')
    checks.reloadedOnce = documents === 2 && page.getURL() === origin + '/next#same'
    await require('./capture-view.cjs')(page)
    const capture = () => act('overlay.open', { kind: 'captureArea', tabId })
    await capture()
    await until(() => ui('!!capture()?.naturalWidth'), 'first capture')
    await ui('Boolean(window.firstImage = capture())')
    await capture()
    await until(() => ui('!!capture()?.naturalWidth && capture() !== firstImage'), 'second capture')
    checks.freshFrame = await ui('!firstImage.isConnected && capture().src !== firstImage.src')
    await act('overlay.close')
    return { checks, layout, failed: Object.keys(checks).filter(key => !checks[key]) }
  } finally {
    server.close()
  }
}
