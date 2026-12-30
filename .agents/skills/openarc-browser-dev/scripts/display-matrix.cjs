// Native window geometry and Chromium page emulation are separate measurements.
const waitForStartup = require('./wait-for-startup.cjs')
const capture = require('./capture-view.cjs')

function player() {
  const canvas = document.createElement('canvas')
  canvas.width = 320
  canvas.height = 180
  const ctx = canvas.getContext('2d')
  const video = document.querySelector('video')
  video.srcObject = canvas.captureStream(12)
  let tick = 0
  let resizes = 0
  window.addEventListener('resize', () => resizes++)
  setInterval(() => {
    ctx.fillStyle = '#223657'
    ctx.fillRect(0, 0, 320, 180)
    ctx.fillStyle = '#69e3bf'
    ctx.fillRect(tick++ * 8 % 320, 0, 10, 180)
    ctx.fillStyle = 'white'
    ctx.font = 'bold 20px system-ui'
    ctx.fillText('Display matrix', 32, 96)
  }, 84)
  window.measure = () => {
    const { totalVideoFrames, droppedVideoFrames } = video.getVideoPlaybackQuality()
    return {
      width: innerWidth, height: innerHeight, dpr: devicePixelRatio, resizes,
      screen: [screen.width, screen.height], orientation: screen.orientation.type, angle: screen.orientation.angle,
      portrait: matchMedia('(orientation: portrait)').matches,
      density: matchMedia('(resolution: ' + devicePixelRatio + 'dppx)').matches,
      fills: video.clientWidth === innerWidth && video.clientHeight === innerHeight && document.elementFromPoint(innerWidth / 2, innerHeight / 2) === video,
      playing: !video.paused && video.readyState >= 2 && video.muted && video.srcObject.getAudioTracks().length === 0,
      frames: totalVideoFrames - droppedVideoFrames
    }
  }
}

function shellLayout() {
  const sidebar = document.querySelector('[data-sidebar]:not([inert])')
  const slot = document.querySelector('[data-slot]')
  if (!sidebar || !slot) return null
  const side = sidebar.getBoundingClientRect()
  const clipped = []
  for (const selector of ['[title^="Toggle Sidebar"]', '[aria-label="Reload"]', '[title="Copy URL"]', '[title="Site controls"]', '[data-space-page]:not([inert]) [data-new-tab]', '[data-tab-row]']) {
    const el = sidebar.querySelector(selector)
    const r = el?.getBoundingClientRect()
    if (!r || !r.width || !r.height || r.left < side.left || r.right > side.right || r.top < 0 || r.bottom > innerHeight ||
        !el.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2))) clipped.push(selector)
  }
  return { width: innerWidth, height: innerHeight, dpr: devicePixelRatio, side: side.toJSON(), slot: slot.getBoundingClientRect().toJSON(), clipped }
}

function pickerLayout() {
  const input = document.querySelector('input[role="combobox"]')
  const list = document.getElementById(input?.getAttribute('aria-controls'))
  const selected = document.getElementById(input?.getAttribute('aria-activedescendant'))
  if (!input || !list || !selected) return null
  const card = list.parentElement.getBoundingClientRect()
  const hit = el => {
    const r = el.getBoundingClientRect()
    return el.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2))
  }
  return {
    width: innerWidth, height: innerHeight, x: card.x, y: card.y, cardWidth: card.width, cardHeight: card.height,
    stable: input === window.displayInput && input === document.activeElement && input.value === 'display matrix',
    centered: Math.abs(card.x + card.width / 2 - innerWidth / 2) <= 0.5,
    visible: card.x >= 0 && card.y >= 0 && card.right <= innerWidth && card.bottom <= innerHeight && list.scrollWidth <= list.clientWidth && hit(input) && hit(selected)
  }
}

module.exports = async (req, dir) => {
  const { app, BaseWindow, webContents, screen } = req('electron')
  if (app.isPackaged || process.env.OA_TEST_WINDOW !== 'desktop' || app.commandLine.hasSwitch('oa-visible-test') ||
      !['user-data-dir', 'oa-isolated-test', 'use-mock-keychain'].every(key => app.commandLine.hasSwitch(key))) throw Error('Requires the guarded background launcher')
  const ui = name => webContents.getAllWebContents().find(w => w.getURL().includes('view=' + name))
  const shell = ui('shell')
  const overlay = ui('overlay')
  const win = BaseWindow.getAllWindows().find(w => w.contentView.children.some(v => v.webContents === shell))
  const invoke = (...args) => shell.executeJavaScript('window.openarc.invoke(...' + JSON.stringify(args) + ')')
  const initial = await invoke('state.get')
  if (!win || win.isFocused() || win.isFullScreen() || Object.keys(initial.windows).length !== 1 || Object.keys(initial.tabs).length) throw Error('Expected one empty background window')
  const view = wc => win.contentView.children.find(v => v.webContents === wc && v.getVisible())
  const wait = ms => new Promise(resolve => setTimeout(resolve, ms))
  const until = async (fn, label) => {
    for (let i = 0; i < 100; i++) {
      const value = await fn()
      if (value) return value
      await wait(40)
    }
    throw Error('Timed out waiting for ' + (typeof label === 'function' ? label() : label))
  }
  const shot = async (wc, name) => {
    if (dir) req('node:fs').writeFileSync(req('node:path').join(dir, name + '.png'), await capture(wc))
  }
  const layout = (wc, fn) => wc.executeJavaScript('(' + fn + ')()')
  const original = win.getBounds()
  const [minWidth, minHeight] = win.getMinimumSize()
  const primary = screen.getPrimaryDisplay()
  const displays = [primary, ...screen.getAllDisplays().filter(d => d.id !== primary.id)]
  const checks = {}
  const native = {}
  const emulated = {}
  const server = req('node:http').createServer((request, res) => {
    res.writeHead(200, { 'Content-Type': 'text/html' })
    if (request.url !== '/') return res.end('<title>' + (request.url === '/tab/4' ? 'Unbreakable_documentation_page_title_4' : 'Documentation page ' + request.url.slice(5)) + '</title>')
    res.end(`<!doctype html><title>Display matrix</title>
      <style>body{margin:0;background:#101823}video{display:block;width:100vw;height:100vh;object-fit:contain}</style>
      <video muted playsinline autoplay></video><script>(${player})()</script>`)
  })
  await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve))
  try {
    await invoke('settings.update', { autoPip: false, developerModeOnLocalhost: false, searchSuggestions: false, showUrlInSidebar: true })
    const url = 'http://127.0.0.1:' + server.address().port + '/'
    const tabId = await invoke('tab.new', { url })
    const page = await waitForStartup(url, () => webContents.getAllWebContents().find(w => w.getURL() === url && w.getTitle() === 'Display matrix' && view(w) && !w.isLoading()))
    page.setBackgroundThrottling(false)
    overlay.setBackgroundThrottling(false)
    const measure = () => page.executeJavaScript('measure()')
    await until(async () => (await measure()).frames > 0, 'muted player')
    await invoke('overlay.open', { kind: 'commandBar', mode: 'new', query: 'display matrix' })
    await until(async () => view(overlay) && await overlay.executeJavaScript('document.activeElement?.value === "display matrix"'), 'active command field')
    await overlay.executeJavaScript('!!(window.displayInput = document.activeElement)')
    const aligned = (a, b) => ['x', 'y', 'width', 'height'].every(k => Math.abs(a[k] - b[k]) <= 1)
    const sample = async (label, width, height, side, sidebarWidth, display = primary) => {
      const area = display.workArea
      const fitted = { x: area.x, y: area.y, width: Math.min(width, area.width), height: Math.min(height, area.height) }
      const before = await measure()
      await invoke('settings.update', { sidebarPosition: side, sidebarWidth })
      win.setBounds(fitted)
      let latest
      const snapshot = await until(async () => {
        const content = win.getContentBounds()
        const bounds = view(page)?.getBounds()
        const bar = view(overlay)?.getBounds()
        const [frame, picker, video] = await Promise.all([layout(shell, shellLayout), layout(overlay, pickerLayout), measure()])
        latest = { requested: { width, height }, actual: win.getBounds(), content, bounds, bar, frame, picker, video }
        if (!bounds || !bar || !frame || !picker || frame.width !== content.width || frame.height !== content.height ||
            frame.side.width !== sidebarWidth || !aligned(bounds, frame.slot) || video.width !== bounds.width || video.height !== bounds.height ||
            picker.width !== content.width || picker.height !== content.height || video.frames <= before.frames || frame.dpr !== display.scaleFactor ||
            video.dpr !== display.scaleFactor || !picker.centered || Math.abs(picker.cardWidth - Math.min(765, content.width - 161)) > 0.5) return
        return latest
      }, () => label + ' layout ' + JSON.stringify(latest))
      const { actual, content, bounds, bar, frame, picker, video } = native[label] = snapshot
      checks[label + 'Placement'] = aligned(actual, fitted) && screen.getDisplayMatching(actual).id === display.id
      checks[label + 'Sidebar'] = !frame.clipped.length && (side === 'right' ? frame.side.right === frame.width && frame.slot.right <= frame.side.left : frame.side.x === 0 && frame.slot.left >= frame.side.right)
      checks[label + 'Page'] = bounds.x >= 0 && bounds.y >= 0 && bounds.x + bounds.width <= content.width && bounds.y + bounds.height <= content.height && video.fills
      checks[label + 'Playback'] = video.playing && video.portrait === (bounds.height >= bounds.width) && video.density
      checks[label + 'Picker'] = aligned(bar, { ...content, x: 0, y: 0 }) && picker.visible && picker.stable
      if (label.startsWith('minimum') || label === 'workArea') {
        await shot(shell, label + '-shell')
        await shot(overlay, label + '-picker')
      }
    }
    await sample('minimumLeft', minWidth, minHeight, 'left', 180)
    await sample('minimumRight', minWidth, minHeight, 'right', 420)
    await sample('compact', 1024, 768, 'left', 242)
    await sample('laptop', 1280, 720, 'right', 242)
    await sample('desktop', 1920, 1080, 'left', 242)
    for (const [index, display] of displays.entries()) {
      if (index && display.workArea.width >= minWidth && display.workArea.height >= minHeight) {
        await sample('external' + index, 1280, 720, 'right', 242, display)
      }
    }
    await sample('workArea', primary.workArea.width, primary.workArea.height, 'left', 242)
    await invoke('overlay.close')
    await until(() => !view(overlay), 'picker dismissal')
    const baseline = await measure()
    const pageRect = view(page).getBounds()
    page.debugger.attach('1.3')
    try {
      for (const [label, width, height, deviceScaleFactor] of [
        ['portrait', 390, 844, 3], ['rotated', 844, 390, 3], ['fractional', 1024, 768, 1.25],
        ['scaleOnly', 1024, 768, 2], ['portraitDisplay', 1080, 1920, 1], ['laptop', 1440, 900, 1.5],
        ['retina', 1920, 1080, 2], ['uhd', 3840, 2160, 1]
      ]) {
        const before = await measure()
        const portrait = height > width
        const screenOrientation = portrait ? { type: 'portraitPrimary', angle: 0 } : { type: 'landscapePrimary', angle: 90 }
        await page.debugger.sendCommand('Emulation.setDeviceMetricsOverride', {
          width, height, screenWidth: width, screenHeight: height, mobile: false, deviceScaleFactor, screenOrientation
        })
        let current
        const video = emulated[label] = await until(async () => {
          current = await measure()
          if (current.frames > before.frames && current.width === width && current.height === height && current.dpr === deviceScaleFactor &&
              (label === 'scaleOnly' || current.resizes > before.resizes)) return current
        }, () => label + ' emulated page ' + JSON.stringify(current))
        checks[label + 'Metrics'] = video.screen[0] === width && video.screen[1] === height && video.density && (label === 'scaleOnly' || video.resizes > before.resizes)
        checks[label + 'Rotation'] = video.portrait === portrait && video.orientation === (portrait ? 'portrait-primary' : 'landscape-primary') && video.angle === screenOrientation.angle
        checks[label + 'Video'] = video.playing && video.fills
        if (label === 'portrait' || label === 'rotated') await shot(page, label)
      }
    } finally {
      if (!page.isDestroyed() && page.debugger.isAttached()) {
        try { await page.debugger.sendCommand('Emulation.clearDeviceMetricsOverride') } finally { page.debugger.detach() }
      }
    }
    const restored = await until(async () => {
      const v = await measure()
      if (v.width === baseline.width && v.height === baseline.height && v.dpr === baseline.dpr && v.frames > emulated.uhd.frames) return v
    }, 'restored live viewport')
    checks.recovered = aligned(view(page).getBounds(), pageRect) && restored.playing && restored.fills && restored.screen.every((v, i) => v === baseline.screen[i])
    checks.samePage = (await invoke('state.get')).windows[win.id].focusedTabId === tabId && view(page).webContents === page && !win.isFocused()
    // Every tab in the switcher stays on screen at the size of its tile, whatever the window's width.
    const switchers = {}
    for (let i = 1; i < 9; i++) await invoke('tab.new', { url: url + 'tab/' + i })
    await until(async () => Object.values((await invoke('state.get')).tabs).filter(t => t.title.includes('ocumentation')).length === 8, 'switcher tabs')
    for (const [label, width, height, rows] of [['Minimum', minWidth, minHeight, 3], ['Narrow', 900, 640, 2], ['Wide', 1210, 760, 1]]) {
      if (width > primary.workArea.width) continue
      win.setBounds({ x: primary.workArea.x, y: primary.workArea.y, width, height })
      await invoke('overlay.open', { kind: 'tabSwitcher', query: label })
      const switcher = () => overlay.executeJavaScript(`(() => {
        const card = document.querySelector('.oa-card')
        const tiles = [...card?.querySelectorAll('button') ?? []]
        if (innerWidth !== ${width} || tiles.length !== 9 || card.style.opacity !== '1') return
        const outer = card.getBoundingClientRect()
        const boxes = tiles.map(tile => tile.getBoundingClientRect())
        return {
          rows: new Set(boxes.map(box => box.y)).size,
          selected: tiles.findIndex(tile => tile.style.background.includes('accent')),
          full: boxes.every(box => Math.abs(box.width - 120) < 0.5),
          visible: outer.x >= 0 && outer.y >= 0 && outer.right <= innerWidth && outer.bottom <= innerHeight &&
            boxes.every((box, i) => box.x > outer.x && box.right < outer.right && box.bottom < outer.bottom && tiles[i].contains(document.elementFromPoint(box.x + 60, box.y + 20))),
          titles: tiles.every(tile => tile.lastElementChild.scrollWidth <= tile.lastElementChild.clientWidth)
        }
      })()`)
      let layout = await until(switcher, label + ' tab switcher')
      switchers[label] = layout
      checks['switcher' + label] = layout.visible && layout.full && layout.titles && layout.rows === rows
      await shot(overlay, 'switcher-' + label.toLowerCase())
      const steps = [layout.selected]
      for (let i = 0; i < 8; i++) {
        await overlay.executeJavaScript(`window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', ctrlKey: true, bubbles: true, cancelable: true }))`)
        await wait(40)
        layout = await switcher()
        steps.push(layout.selected)
      }
      checks['switcherSteps' + label] = steps.join() === '1,2,3,4,5,6,7,8,0'
      await overlay.executeJavaScript(`window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))`)
      await until(() => !view(overlay), label + ' switcher dismissal')
    }
    return { checks, failed: Object.keys(checks).filter(k => !checks[k]), displays: displays.length, native, emulated, restored, switchers }
  } finally {
    server.close()
    if (!win.isDestroyed()) win.setBounds(original)
  }
}
