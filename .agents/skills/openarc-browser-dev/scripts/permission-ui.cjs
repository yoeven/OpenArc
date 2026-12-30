// Synthetic overlays and Electron events on a loopback page. No hardware or OS permission is requested.
module.exports = async (req, dir) => {
  const { app, webContents, BaseWindow } = req('electron')
  if (app.isPackaged || !app.commandLine.hasSwitch('user-data-dir') || !process.env.OA_TEST_WINDOW) throw Error('Requires isolated development instance')
  const view = name => webContents.getAllWebContents().find(w => w.getURL().includes('view=' + name))
  const shell = view('shell')
  const overlay = view('overlay')
  const win = BaseWindow.getAllWindows().find(w => w.contentView.children.some(v => v.webContents === shell))
  const invoke = (...args) => shell.executeJavaScript('window.openarc.invoke(...' + JSON.stringify(args) + ')')
  const ui = js => overlay.executeJavaScript(js)
  const keydown = (key, options = {}) => ui(`document.activeElement.dispatchEvent(new KeyboardEvent('keydown', ${JSON.stringify({ key, bubbles: true, cancelable: true, ...options })}))`)
  const wait = ms => new Promise(resolve => setTimeout(resolve, ms))
  if (Object.keys((await invoke('state.get')).tabs).length) throw Error('Requires empty test profile')
  const tabId = await invoke('tab.new', { url: 'openarc://history/' })
  const checks = {}
  const samples = {}
  const long = 'https://' + ('a'.repeat(62) + '.').repeat(3) + 'example.test:8443'
  const requests = [
    'camera', 'microphone', 'camera+microphone', 'notifications', 'geolocation', 'geolocation-approximate',
    'local-fonts', 'local-network', 'local-network-access', 'loopback-network', 'clipboard-read', 'midi',
    'midiSysex', 'window-management', 'idle-detection', 'storage-access', 'top-level-storage-access',
    'fileSystem', 'persistent-storage', 'captured-surface-control', 'automatic-fullscreen',
    'ar', 'vr', 'hand-tracking', 'openExternal:mailto'
  ]
  const until = async (expr, name) => {
    for (let i = 0; i < 125; i++) {
      if (await ui(expr)) return
      await wait(40)
    }
    throw Error('Timed out waiting for ' + name + ' — ' + await ui('document.body.innerText.slice(-250)'))
  }
  const escape = async (next = null) => {
    await ui("document.activeElement.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))")
    await until('window.fixtureRequest === ' + JSON.stringify(next), 'Escape → ' + next)
  }
  const open = async state => {
    const id = (state.permission || state.chooser).requestId
    await invoke('overlay.open', state)
    await until(`window.fixtureRequest === ${JSON.stringify(id)} && (() => {
      const el = window.fixturePanel()
      return el && Math.abs(el.getBoundingClientRect().width - el.offsetWidth) < 0.01 && getComputedStyle(el).opacity === '1'
    })()`, id)
  }
  const inspect = async (name, host, shot = false) => {
    if (dir && shot) req('node:fs').writeFileSync(dir + '/' + name + '.png', await require('./capture-view.cjs')(overlay))
    const result = samples[name] = await ui(`(async () => {
      const panel = window.fixturePanel()
      const { x, y, width, height, right, bottom } = panel.getBoundingClientRect()
      const controls = [...panel.querySelectorAll('button:enabled, input:enabled')]
      const bad = []
      for (const el of controls) {
        el.focus({ preventScroll: true })
        el.scrollIntoView({ block: 'center', inline: 'nearest', behavior: 'instant' })
        await new Promise(requestAnimationFrame)
        const r = el.getBoundingClientRect()
        const hit = document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2)
        if (!r.width || !r.height || !el.contains(hit) || document.activeElement !== el) {
          bad.push(el.title || el.textContent.trim() || el.tagName)
        }
      }
      return {
        box: [x, y, width, height],
        inside: width > 0 && height > 0 && x >= 0 && y >= 0 && right <= innerWidth && bottom <= innerHeight && panel.scrollWidth <= panel.clientWidth,
        host: panel.textContent.includes(${JSON.stringify(host)}),
        labels: controls.filter(el => !el.hasAttribute('aria-pressed')).map(el => el.textContent.trim() || el.title),
        bad
      }
    })()`)
    checks[name + '.bounds'] = result.inside
    checks[name + '.host'] = result.host
    checks[name + '.focusAndHit'] = !result.bad.length && result.labels.length >= 2
    return result.labels
  }
  overlay.setBackgroundThrottling(false)
  await ui(`(() => {
    window.fixturePanel = () => document.querySelector('[role=dialog], .oa-card') || document.querySelector('button[title=Close]')?.parentElement.parentElement
    window.stopFixture = window.openarc.on('overlay', state => {
      window.fixtureRequest = state?.permission?.requestId ?? state?.chooser?.requestId ?? null
    })
  })()`)
  try {
    for (const sidebarPosition of ['left', 'right']) {
      const compact = sidebarPosition === 'right'
      const origin = compact ? long : 'https://example.test'
      const host = new URL(origin).host
      const anchor = { x: compact ? 16 : 250, y: 56, height: 1, width: 1 }
      const prompt = (id, permission, extra) => ({
        tabId, kind: 'permission', anchor,
        permission: { requestId: 'fixture-' + sidebarPosition + '-' + id, origin, permission, ...extra }
      })
      const key = id => sidebarPosition + '-' + id
      win.setSize(...(compact ? win.getMinimumSize() : [1200, 800]))
      await invoke('settings.update', { sidebarPosition, sidebarWidth: 238, showUrlInSidebar: true })
      await wait(500)
      for (const permission of requests) {
        const name = key(permission)
        await open(prompt(permission, permission, permission === 'storage-access' ? { storageParent: 'https://host.example' } : undefined))
        const siteRequest = ['camera', 'microphone', 'camera+microphone', 'notifications', 'geolocation', 'geolocation-approximate', 'clipboard-read', 'midi', 'midiSysex', 'window-management', 'local-fonts', 'storage-access'].includes(permission)
        if (siteRequest) await until(`[...document.querySelectorAll('[aria-labelledby="site-request"]:not([inert]) button:enabled')].some(b => b.textContent.trim() === 'Allow')`, name + ' approval enabled')
        const labels = await inspect(name, host, ['notifications', 'camera+microphone', 'local-network', 'storage-access'].includes(permission))
        checks[name + '.copy'] = await ui('!window.fixturePanel().textContent.includes(' + JSON.stringify('Use ' + permission) + ')')
        if (siteRequest) checks[name + '.actions'] = labels.join('|') === 'Not Now|Allow'
        await escape()
      }

      for (const kind of ['bluetooth', 'usb', 'hid', 'serial']) {
        const name = key(kind)
        const deviceOrigin = compact ? origin : 'http://127.0.0.1:60987'
        const deviceHost = new URL(deviceOrigin).host
        const chooser = devices => ({ tabId, kind: 'deviceChooser', anchor, chooser: { kind, requestId: 'fixture-' + name, origin: deviceOrigin, devices } })
        const devices = Array.from({ length: 10 }, (_, i) => ({ name: 'Mock ' + i + ' ' + 'x'.repeat(140), id: 'mock-' + i }))
        const confirm = kind === 'bluetooth' ? 'Pair' : 'Connect'
        const disabled = `[...window.fixturePanel().querySelectorAll('button')].find(b => b.textContent.trim() === '${confirm}')?.disabled`
        const cancelFocused = "document.activeElement.textContent.trim() === 'Cancel'"
        const rows = "window.fixturePanel().querySelectorAll('[aria-pressed]')"
        await open(chooser([]))
        checks[name + '.empty'] = await ui(disabled + ' && ' + cancelFocused)
        if (kind === 'bluetooth') {
          const labels = await inspect(name + '-empty', deviceHost)
          checks[name + '.settings'] = labels.some(label => label.includes('System Settings'))
          await ui("[...window.fixturePanel().querySelectorAll('button')].find(b => b.textContent.includes('System Settings')).focus()")
        }
        await invoke('overlay.open', chooser(devices))
        await until(rows + '.length === 10 && ' + cancelFocused, name + ' first device')
        checks[name + '.arrivalFocus'] = await ui(disabled)
        await keydown('ArrowUp', { metaKey: true })
        checks[name + '.modified'] = await ui(disabled + ' && ' + cancelFocused)
        await keydown('ArrowUp')
        await until(`document.activeElement === ${rows}[9] && document.activeElement.getAttribute('aria-pressed') === 'true'`, name + ' reverse entry')
        await keydown('Home')
        await until(`document.activeElement === ${rows}[0] && document.activeElement.getAttribute('aria-pressed') === 'true'`, name + ' first row')
        await invoke('overlay.open', chooser(devices.map(d => ({ ...d, id: d.id + '-new' }))))
        await until(disabled + ' && ' + cancelFocused, name + ' replacement with same name')
        checks[name + '.replaced'] = await ui('!window.fixturePanel().querySelector("[aria-pressed=true]")')
        await ui(`void (window.replacedRow = ${rows}[0])`)
        await invoke('overlay.open', chooser(devices))
        await until('!window.replacedRow.isConnected && ' + rows + '.length === 10 && ' + cancelFocused, name + ' original list')
        await ui('delete window.replacedRow')
        await ui(rows + '[0].focus()')
        await keydown('Enter', { repeat: true })
        checks[name + '.repeatIgnored'] = await ui(disabled)
        await invoke('overlay.open', chooser(devices.slice(1)))
        await until(rows + '.length === 9 && ' + cancelFocused, name + ' unselected row removed')
        checks[name + '.unselectedRemoved'] = await ui(disabled)
        await ui(rows + '[0].focus()')
        await invoke('overlay.open', chooser(devices))
        await until(rows + '.length === 10', name + ' restored')
        checks[name + '.survivingFocus'] = await ui('document.activeElement === ' + rows + '[1]')
        await ui("window.fixturePanel().querySelector('[aria-pressed]').click()")
        await until(disabled + ' === false', name + ' selection')
        await ui(`(() => {
          const first = window.fixturePanel().querySelector('[aria-pressed]')
          first.focus()
          first.dispatchEvent(new KeyboardEvent('keydown', { key: 'End', bubbles: true, cancelable: true }))
        })()`)
        checks[name + '.keyboard'] = await ui(`new Promise(resolve => requestAnimationFrame(() => {
          const last = window.fixturePanel().querySelectorAll('[aria-pressed]')[9]
          resolve(document.activeElement === last && last.getAttribute('aria-pressed') === 'true')
        }))`)
        await inspect(name, deviceHost, !compact || kind === 'bluetooth')
        if (!compact && kind !== 'bluetooth') {
          const [x, y, width, height] = samples[name].box
          checks[name + '.geometry'] = x === 376 && y === 50 && width === 448 && height === (kind === 'usb' ? 420 : 444)
        }
        await invoke('overlay.open', chooser(devices.slice(1, 9)))
        await until(disabled + ' && ' + cancelFocused, name + ' disconnect')
        checks[name + '.disconnect'] = await ui('!window.fixturePanel().querySelector("[aria-pressed=true]")')
        await escape()
      }

      const sources = ['tab', 'window', 'screen'].flatMap(type => Array.from({ length: 9 }, (_, i) => ({
        id: 'mock-' + type + i, name: type + ' ' + i + ' ' + 'x'.repeat(120), isScreen: type === 'screen', isTab: type === 'tab'
      })))
      const share = { ...prompt('share', 'screenShare'), kind: 'screenShare', screenTypes: ['tab', 'window', 'screen'], screenSources: sources, canShareSystemAudio: true, canShareTabAudio: true }
      await open(share)
      for (const type of share.screenTypes) {
        const name = key('share-' + type)
        const tab = 'document.querySelector("[role=tab][aria-selected=true]")'
        if (type !== 'tab') await ui(tab + ".dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }))")
        await until(`document.querySelector('[role=tabpanel]')?.dataset.type === '${type}'`, name)
        checks[name + '.focus'] = await ui('document.activeElement === ' + tab)
        checks[name + '.categoryShortcut'] = await keydown('ArrowRight', { ctrlKey: true }) &&
          await keydown('ArrowLeft', { isComposing: true }) && await ui(`document.activeElement.id === 'share-category-${type}'`)
        checks[name + '.reset'] = await ui('document.querySelector(".share-buttons .primary")?.disabled === true')
        await ui(`document.querySelector('.share-sources button').dispatchEvent(new KeyboardEvent('keydown', { key: 'End', bubbles: true }))`)
        await until("document.querySelector('.share-sources button:last-child[aria-pressed=true]') !== null", name + ' End')
        checks[name + '.selected'] = await ui("document.activeElement.matches('.share-sources button:last-child') && !document.querySelector('.share-buttons .primary').disabled")
        checks[name + '.sourceShortcut'] = await keydown('Home', { metaKey: true }) && await keydown('ArrowLeft', { altKey: true }) &&
          await keydown('ArrowUp', { isComposing: true }) && await ui("document.activeElement.matches('.share-sources button:last-child[aria-pressed=true]')")
        // Measure before inspect() scrolls the controls. A focused tile can show only the icon.
        checks[name + '.visibleLabel'] = await ui(`new Promise(resolve => requestAnimationFrame(() => {
          const label = document.activeElement.querySelector('.share-name bdi')
          const rect = label?.getBoundingClientRect()
          resolve(!!rect && rect.width > 0 && rect.height > 0 && label.contains(document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2)))
        }))`)
        await inspect(name, host, type === 'screen')
      }
      await escape()

      if (!compact) continue
      for (const directory of [true, false]) {
        for (const readOnly of [true, false]) {
          const name = 'file-' + directory + '-' + readOnly
          const file = { name: 'x'.repeat(240) + '.txt', directory, readOnly }
          await open(prompt(name, 'fileSystem', { file }))
          const labels = await inspect(name, host)
          checks[name + '.actions'] = labels.join('|') === 'Close|Cancel|Allow'
          checks[name + '.scope'] = await ui('window.fixturePanel().textContent.includes(' + JSON.stringify((readOnly ? 'Read ' : 'Read and edit ') + (directory ? 'the folder' : 'the file')) + ')')
          await escape()
        }
      }

      for (const target of ['camera', 'microphone', 'location', 'notifications']) {
        for (const status of ['denied', 'restricted', 'unavailable', ...(target === 'location' ? ['disabled'] : [])]) {
          const name = target + '-' + status
          await open(prompt(name, target === 'location' ? 'geolocation' : target, { system: { target, status } }))
          const labels = await inspect(name, host, status === 'denied')
          const heading = { camera: 'Camera access', microphone: 'Microphone access', location: 'Location Services access', notifications: 'Notifications' }[target]
          checks[name + '.heading'] = await ui('document.getElementById("permission-heading").textContent') === heading + ' for OpenArc'
          checks[name + '.actions'] = labels.includes('Retry') && labels.includes('Cancel') &&
            ['Open System Settings', 'Restart OpenArc'].every(action => labels.includes(action) === (status !== 'restricted'))
          await escape()
        }
      }

      for (const status of ['denied', 'restricted', 'unknown', 'unavailable']) {
        const name = 'screen-' + status
        const request = { ...prompt(name, 'screenShare'), kind: 'screenShare', screenTypes: ['screen'], screenSources: [] }
        overlay.ipc.handle('action', (_, action, payload) => {
          if (action !== 'screenShare.sources' || payload.requestId !== request.permission.requestId) throw Error('Unexpected mock action ' + action)
          return { status, sources: [] }
        })
        try {
          await open(request)
          await until("!!document.querySelector('.share-access')", name)
          const showSettings = status === 'denied' || status === 'unknown'
          const labels = await inspect(name, host, showSettings)
          checks[name + '.actions'] = labels.includes('Retry') && labels.includes('Cancel') &&
            ['Open System Settings', 'Restart OpenArc'].every(action => labels.includes(action) === showSettings)
        } finally {
          overlay.ipc.removeHandler('action')
        }
        await escape()
      }

      const first = prompt('first', 'camera')
      const second = prompt('second', 'microphone')
      await open(first)
      await invoke('overlay.open', first)
      await invoke('overlay.open', second)
      await invoke('overlay.open', second)
      checks.queue = await ui("window.fixturePanel().textContent.includes('camera') && !window.fixturePanel().textContent.includes('microphone')")
      await escape(second.permission.requestId)
      await until("window.fixturePanel()?.textContent.includes('microphone')", 'next queued request')
      checks.noStalePrompt = await ui("!document.body.innerText.includes('camera')")
      await escape()
      await wait(250)
      checks.noDuplicates = await ui('window.fixtureRequest === null') && !win.contentView.children.some(v => v.webContents === overlay)
    }
    // Drive the real session handlers and the overlay's IPC reply without calling a hardware API.
    const server = req('node:http').createServer((_request, response) => response.writeHead(200, { 'Content-Type': 'text/html' }).end('<title>Device fixture</title>'))
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
    try {
      const origin = 'http://127.0.0.1:' + server.address().port
      const owner = await invoke('tab.new', { url: origin + '/' })
      const tabs = (await invoke('state.get')).tabs
      const page = webContents.fromId(tabs[owner].webContentsId)
      const history = webContents.fromId(tabs[tabId].webContentsId)
      const saved = async () => (await history.executeJavaScript("window.openarc.invoke('browser.permissions')")).filter(row => row.origin === origin)
      const ready = () => page.getTitle() === 'Device fixture' && !page.isLoading() && win.contentView.children.some(view => view.webContents === page && view.getVisible())
      for (let n = 0; n < 120 && !ready(); n++) await wait(50)
      if (!ready() || history.session !== page.session) throw Error('Device fixture needs a visible page in the test profile')
      const device = { name: 'Test HID', deviceName: 'Test Bluetooth', productName: 'Test USB', portName: 'Test serial', deviceId: 'native-id', portId: 'native-id', vendorId: 1, productId: 2, serialNumber: 'fixture' }
      const request = kind => {
        const answers = []
        const reply = value => answers.push(value)
        const event = { preventDefault() { checks[kind + '.handled'] = true } }
        if (kind === 'bluetooth') page.emit('select-bluetooth-device', event, [device], reply)
        else if (kind === 'serial') page.session.emit('select-serial-port', event, [device], page, reply)
        else page.session.emit('select-' + kind + '-device', event, { frame: page.mainFrame, deviceList: [device] }, reply)
        return answers
      }
      const picker = `document.getElementById('device-cancel-' + window.fixtureRequest)?.closest('[role=dialog]')`
      for (const kind of ['bluetooth', 'usb', 'hid', 'serial']) {
        const answers = request(kind)
        await until(`${picker}?.querySelector('[aria-pressed]') && ${picker}.textContent.includes('${origin}')`, kind + ' device request')
        const requestId = await ui('window.fixtureRequest')
        await invoke('device.choose', { requestId, deviceId: null })
        checks[kind + '.overlayOnly'] = !answers.length && await ui('window.fixtureRequest') === requestId
        await ui(`${picker}.querySelector('[aria-pressed]').click()`)
        await until(`!!${picker}?.querySelector('[aria-pressed=true]')`, kind + ' selected')
        const action = kind === 'bluetooth' ? 'Pair' : 'Connect'
        await ui(`[...${picker}.querySelectorAll('button:enabled')].find(b => b.textContent.trim() === '${action}').click()`)
        await until('window.fixtureRequest === null', kind + ' reply')
        checks[kind + '.reply'] = answers.length === 1 && answers[0] === device.deviceId
        const grants = await saved()
        checks[kind + '.grant'] = kind === 'bluetooth' ? !grants.length :
          grants.length === 1 && grants[0].permission === 'device:' + kind + ':1:2:fixture' && grants[0].setting === 'allow'
        if (kind !== 'bluetooth') {
          page.session.emit(kind === 'serial' ? 'serial-port-revoked' : kind + '-device-revoked', {}, { origin, device, port: device })
          checks[kind + '.revoke'] = !(await saved()).length
        }
      }
      const pending = request('usb')
      await until(`!!${picker}?.querySelector('[aria-pressed]')`, 'pending USB request')
      await invoke('settings.update', { blockedPermissions: ['usb'] })
      await until('window.fixtureRequest === null', 'USB blocked while waiting')
      checks.usbCancelled = pending.length === 1 && pending[0] === undefined && !(await saved()).length
      await invoke('settings.update', { blockedPermissions: [] })
    } finally {
      server.close()
      server.closeAllConnections()
    }
  } finally {
    await ui('void window.stopFixture()')
    overlay.setBackgroundThrottling(true)
  }
  return { checks, failed: Object.keys(checks).filter(k => !checks[k]), samples }
}
