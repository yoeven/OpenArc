// Synthetic trusted-overlay checks. No permission, hardware or actual screen source is requested.
module.exports = async (req, dir) => {
  const { app, webContents, BaseWindow } = req('electron')
  if (app.isPackaged || !app.commandLine.hasSwitch('user-data-dir') || !process.env.OA_TEST_WINDOW) throw Error('Requires isolated development instance')
  const view = (name) => webContents.getAllWebContents().find((w) => w.getURL().includes('view=' + name))
  const shell = view('shell')
  const overlay = view('overlay')
  overlay.setBackgroundThrottling(false)
  const win = BaseWindow.getAllWindows().find((w) => w.contentView.children.some((v) => v.webContents === shell))
  const invoke = (...args) => shell.executeJavaScript('window.openarc.invoke(...' + JSON.stringify(args) + ')')
  const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
  const attached = () => win.contentView.children.some(v => v.webContents === overlay)
  const until = async (label, ready) => {
    for (let i = 0; i < 100; i++) {
      if (await ready()) return
      await wait(40)
    }
    throw Error('Timed out waiting for ' + label)
  }
  if (Object.keys((await invoke('state.get')).tabs).length) throw Error('Requires empty test profile')
  const tabId = await invoke('tab.new', { url: 'openarc://history/' })
  const checks = {}
  const samples = {}
  // Observe mount and inert changes even if Chromium skips the first or last compositor frame.
  function traceMotion() {
    const frames = []
    let start, frame
    const sample = raf => {
      const panel = document.querySelector('#site-request')?.closest('[role=dialog]')
      if (!panel) return
      const [deny, allow] = panel.querySelectorAll('button')
      const tip = panel.firstElementChild.getBoundingClientRect()
      const now = performance.now()
      start ??= now
      frames.push({
        ms: Math.round(now - start), raf, scale: panel.getBoundingClientRect().width / panel.offsetWidth,
        x: tip.x + tip.width / 2, y: tip.y, inert: !!panel.closest('[inert]'),
        deny: deny?.textContent === 'Not Now' && !deny.disabled, allow: allow?.textContent === 'Allow' ? !allow.disabled : null
      })
    }
    const observe = new MutationObserver(() => sample(false))
    observe.observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ['inert', 'disabled'] })
    const tick = () => {
      sample(true)
      frame = requestAnimationFrame(tick)
    }
    frame = requestAnimationFrame(tick)
    window.stopPermissionTrace = () => {
      cancelAnimationFrame(frame)
      observe.disconnect()
      delete window.stopPermissionTrace
      return { frames, reduced: matchMedia('(prefers-reduced-motion: reduce)').matches }
    }
  }
  const checkMotion = async result => {
    const { frames, reduced } = await overlay.executeJavaScript('window.stopPermissionTrace()')
    const active = frames.filter(f => !f.inert)
    const ready = active.find(f => f.allow)
    const small = active.find(f => f.scale < 0.7)
    const live = active.filter(f => f.raf && f.ms <= 450)
    samples.motion = { frames, reduced, allowMs: ready?.ms }
    checks.notNowAvailable = active.length > 0 && active.every(f => f.deny)
    checks.allowDelayed = active[0]?.allow === false && !!ready && ready.ms >= 500 && ready.ms <= 850
    checks.opening = reduced ? active.every(f => Math.abs(f.scale - 1) < 0.001) :
      !!small && small.ms < 120 && live.some(f => f.ms > small.ms && f.scale > small.scale && f.scale < 0.99) &&
        live.some(f => f.ms > small.ms && f.scale >= 0.9)
    checks.pivot = !!result.pointer && live.length > 0 && live.every(f => Math.abs(f.x - result.siteControls) <= 2 && Math.abs(f.y - result.pointer[1]) <= 3)
    checks.inertOnExit = !!ready && frames.some(f => f.inert && f.ms > ready.ms)
  }
  const measure = async (name, permission, origin, { floating, bottom }) => {
    const result = samples[name] = await overlay.executeJavaScript(`(() => {
      const note = document.querySelector('#site-request')
      const panel = document.querySelector('[role=dialog]')
      const buttons = [...panel.querySelectorAll('button:not([aria-pressed])')]
      const box = el => {
        const { x, y, width, height } = el.getBoundingClientRect()
        return [x, y, width, height]
      }
      const hit = el => {
        const [x, y, w, h] = box(el)
        return el.contains(document.elementFromPoint(x + w / 2, y + h / 2))
      }
      const [x, y, w, h] = box(panel)
      return {
        panel: box(panel), buttons: buttons.map(box), viewport: [innerWidth, innerHeight],
        pointer: note && !panel.firstElementChild.contains(note) ? box(panel.firstElementChild) : null,
        icon: note ? box(note.previousElementSibling) : null,
        inside: x >= 0 && y >= 0 && x + w <= innerWidth && y + h <= innerHeight && panel.scrollWidth <= panel.clientWidth,
        hit: buttons.every(hit) && [...panel.querySelectorAll('input')].every(hit)
      }
    })()`)
    checks[name + 'Bounds'] = result.inside
    checks[name + 'Hit'] = result.hit
    if (permission !== 'screenShare') {
      const [x, y, width, height] = result.panel
      checks[name + 'Size'] = width === 236 && result.icon?.[2] === 32 && result.icon[3] === 32 && result.buttons.length === 2 && result.buttons.every(([, , w, h]) => w === 104 && h === 32)
      if (origin.startsWith('http://')) checks[name + 'Height'] = height === (['camera+microphone', 'window-management'].includes(permission) ? 136 : 119)
      if (bottom) {
        checks[name + 'Fallback'] = !result.pointer && y + height <= result.viewport[1] - 8
      } else {
        const target = await (floating ? overlay : shell).executeJavaScript(`(() => {
          const control = document.querySelector('button[title="Site controls"]')
          if (!control) return null
          const r = control.getBoundingClientRect()
          const sidebar = control.closest('[data-sidebar]').getBoundingClientRect()
          return { x: r.x + r.width / 2, y: r.y + r.height / 2, visible: sidebar.left >= 0 && sidebar.right <= innerWidth && control.checkVisibility({ opacityProperty: true, visibilityProperty: true }) }
        })()`)
        result.siteControls = target?.x
        result.target = target
        const [px, py, pw, ph] = result.pointer ?? []
        checks[name + 'Arrow'] = pw === 28 && ph === 11 && py + ph === y
        checks[name + 'Anchor'] = !!target?.visible && Math.abs(px + pw / 2 - target.x) <= 1 && y === target.y + 27 && y === (floating ? 96 : 91)
        const right = (await invoke('state.get')).settings.sidebarPosition === 'right'
        checks[name + 'Placement'] = right ? result.viewport[0] - x - width <= 4 : Math.abs(x + width / 2 - target?.x) <= 1
      }
    }
    if (dir) req('node:fs').writeFileSync(req('node:path').join(dir, name + '.png'), await require('./capture-view.cjs')(overlay))
    return result
  }
  const open = async (name, permission, origin = 'http://127.0.0.1:60987', options = {}) => {
    const sharing = permission === 'screenShare'
    if (options.motion) {
      // Keep a live compositor in hidden test windows across the measured transition.
      await invoke('overlay.open', { kind: 'siteControls', tabId, anchor: { x: 580, y: 46, width: 20, height: 36 } })
      // Site Controls grows from nothing. Until it has size there is little to paint, and a covered window can skip the next frames.
      await until('warm-up card at full size', () => overlay.executeJavaScript(`(() => {
        const card = document.querySelector('[role=dialog]')
        return !!card && card.getBoundingClientRect().width === card.offsetWidth
      })()`))
      await overlay.executeJavaScript('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve(true))))')
      await overlay.executeJavaScript('(' + traceMotion + ')()')
    }
    await invoke('overlay.open', {
      tabId, kind: sharing ? 'screenShare' : 'permission', anchor: { x: 250, y: options.bottom ? win.getContentBounds().height - 20 : 56, height: 1, width: 1 },
      permission: { permission, origin, requestId: 'mock-' + name },
      canShareSystemAudio: sharing,
      screenTypes: sharing ? ['screen'] : undefined,
      screenSources: sharing ? Array.from({ length: 12 }, (_, i) => ({ name: 'Display ' + i, id: 'screen:' + i, isScreen: true, thumbnail: 'data:image/gif;base64,R0lGODlhAQABAAD/ACwAAAAAAQABAAACADs=' })) : undefined
    })
    await until(name + ' settled', () => overlay.executeJavaScript(`(() => {
      const el = document.querySelector('[role=dialog]')
      if (!el || el.closest('[inert]') || el.getBoundingClientRect().width !== el.offsetWidth || getComputedStyle(el).opacity !== '1') return false
      return ${sharing} ? !!el.querySelector('button[aria-pressed]') : [...el.querySelectorAll('button:enabled')].some(b => b.textContent === 'Allow')
    })()`))
    if (sharing) {
      await overlay.executeJavaScript('document.querySelector("button[aria-pressed]").click()')
      await wait(140)
    }
    const result = await measure(name, permission, origin, options)
    if (options.bottom) {
      win.setSize(...win.getMinimumSize())
      const { width, height } = win.getContentBounds()
      await until('resized prompt viewport', () => overlay.executeJavaScript(`innerWidth === ${width} && innerHeight === ${height}`))
      const resized = await measure(name + 'Resized', permission, origin, options)
      checks.bottomResized = resized.viewport[1] < result.viewport[1]
    }
    if (options.floating) {
      checks[name + 'Unpinned'] = attached() && (await invoke('state.get')).windows[win.id].sidebarCollapsed
      await overlay.executeJavaScript(`document.querySelector('#site-request').closest('[role=dialog]').querySelector('button').click()`)
    } else await invoke('overlay.close')
    await until(name + ' detached', () => !attached())
    if (options.motion) await checkMotion(result)
  }
  await invoke('settings.update', { sidebarPosition: 'left', sidebarWidth: 238, showUrlInSidebar: true })
  win.setSize(1200, 800)
  await wait(600)
  await open('notificationLeft', 'notifications')
  win.setSize(...win.getMinimumSize())
  await invoke('settings.update', { sidebarPosition: 'right' })
  await wait(500)
  for (const kind of ['camera', 'microphone', 'geolocation', 'clipboard-read', 'midi', 'window-management', 'local-fonts']) await open(kind + 'Right', kind)
  await open('notificationRight', 'notifications', undefined, { motion: true })
  const long = 'https://' + ('a'.repeat(61) + '.').repeat(3) + 'example.test'
  await open('notificationLong', 'notifications', long)
  await open('camera', 'camera+microphone')
  await open('cameraLong', 'camera+microphone', long)
  await open('share', 'screenShare')
  await open('shareLong', 'screenShare', long)

  win.setSize(1200, 800)
  await invoke('settings.update', { sidebarPosition: 'left', showUrlInSidebar: false })
  await until('hidden URL pill', () => shell.executeJavaScript(`innerHeight > 600 && !document.querySelector('button[title="Site controls"]')`))
  await open('notificationBottom', 'notifications', undefined, { bottom: true })

  await invoke('settings.update', { showUrlInSidebar: true })
  await invoke('sidebar.toggle')
  const hidden = async () => !attached() && (await invoke('state.get')).windows[win.id].sidebarCollapsed && shell.executeJavaScript(`(() => {
    const el = document.querySelector('[data-sidebar]')
    const box = el.getBoundingClientRect()
    return el.inert && (box.right <= 0 || box.left >= innerWidth)
  })()`)
  for (const side of ['left', 'right']) {
    await invoke('settings.update', { sidebarPosition: side })
    await until('unpinned sidebar ' + side, hidden)
    await open('floating-' + side, 'notifications', undefined, { floating: true })
    checks[side + 'HiddenAgain'] = await hidden()
  }

  const ui = expression => overlay.executeJavaScript(expression)
  const storage = { requestId: 'mock-embedded', permission: 'storage-access', origin: 'https://embed.test:8443', storageParent: 'https://parent.test:9443' }
  const camera = { requestId: 'mock-queued-camera', permission: 'camera', origin: 'https://queued.test' }
  const request = permission => invoke('overlay.open', { kind: 'permission', tabId, permission, anchor: { x: 250, y: 56, width: 1, height: 1 } })
  await ui(`(() => {
    const t = window.promptTrace = {
      ids: [],
      panel: () => document.querySelector('[aria-labelledby="site-request"]:not([inert])'),
      allow: panel => [...panel.querySelectorAll('button')].find(button => button.textContent === 'Allow')
    }
    t.stop = window.openarc.on('overlay', state => {
      t.state = state
      const id = state?.permission?.requestId
      if (id && id !== t.ids.at(-1)) t.ids.push(id)
    })
  })()`)
  try {
    await request(storage)
    await until('embedded site prompt', () => ui(`(() => {
      const panel = promptTrace.panel()
      return promptTrace.state?.permission?.requestId === 'mock-embedded' && panel?.getBoundingClientRect().width === 236 &&
        promptTrace.allow(panel)?.disabled === false
    })()`))
    checks.storageOrigins = await ui(`(() => {
      const t = promptTrace
      t.first = t.panel()
      t.button = t.allow(t.first)
      t.owner = t.state.overlayId
      t.observer = new MutationObserver(changes => {
        if (!t.pressed && changes.some(change => change.target === t.button && change.attributeName === 'disabled')) t.regated = true
        const panel = t.panel()
        if (panel && panel !== t.first && panel.innerText.includes('queued.test')) {
          t.cameraDisabled ??= t.allow(panel)?.disabled
        }
      })
      t.observer.observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ['disabled'] })
      return ['embed.test:8443', 'parent.test:9443'].every(host => t.first.innerText.includes(host))
    })()`)
    await request(camera)
    for (const [name, floating] of [['embedded', true], ['embeddedPinned', false], ['embeddedFloating', true]]) {
      if (name !== 'embedded') await invoke('sidebar.toggle')
      await until(name + ' sidebar position', () => (floating ? overlay : shell).executeJavaScript(`(() => {
        const side = document.querySelector('[data-sidebar]')?.getBoundingClientRect()
        return !!side && innerWidth - side.right === ${floating ? 5 : 0} && side.top === ${floating ? 5 : 0}
      })()`))
      await until(name + ' prompt position', () => ui(`promptTrace.panel()?.getBoundingClientRect().y === ${floating ? 96 : 91}`))
      checks[name + 'Owner'] = await ui(`(() => {
        const t = promptTrace
        const sidebar = document.querySelector('[data-prompt-sidebar]')
        return t.panel() === t.first && t.allow(t.first) === t.button && !t.button.disabled && !t.regated &&
          t.state.overlayId === t.owner && t.ids.join() === 'mock-embedded' &&
          (${floating} ? sidebar?.inert && sidebar.getAttribute('aria-hidden') === 'true' : !sidebar)
      })()`)
      await measure(name, storage.permission, storage.origin, { floating })
    }
    // Hit-test the actual Site Controls button's position. One press must reach the backdrop, never the sidebar.
    samples.outsidePress = await ui(`(() => {
      const t = promptTrace
      const control = document.querySelector('[data-prompt-sidebar] button[title="Site controls"]')
      const r = control.getBoundingClientRect()
      const x = r.x + r.width / 2, y = r.y + r.height / 2
      const hit = document.elementFromPoint(x, y)
      if (hit !== t.first.closest('[data-scroll-behind]')) throw Error('Permission backdrop missed the inert sidebar')
      t.pressed = true
      hit.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, clientX: x, clientY: y, buttons: 1 }))
      return { x, y }
    })()`)
    await until('queued camera approval', () => ui(`(() => {
      const t = promptTrace
      const panel = t.panel()
      return t.state?.permission?.requestId === 'mock-queued-camera' && panel?.innerText.includes('camera') &&
        panel.getBoundingClientRect().width === 236 && t.allow(panel)?.disabled === false
    })()`))
    checks.cameraGateReset = await ui('promptTrace.cameraDisabled === true')
    checks.singleAdvance = await ui(`(() => {
      const t = promptTrace
      return !t.first.isConnected && t.state.overlayId !== t.owner && t.ids.join() === 'mock-embedded,mock-queued-camera' &&
        document.querySelectorAll('[role="dialog"]').length === 1 && document.querySelector('[data-prompt-sidebar]')?.inert
    })()`)
    await measure('queuedCamera', camera.permission, camera.origin, { floating: true })
    await ui(`document.activeElement.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))`)
    await until('fresh prompt sidebar closed after Escape', async () => await hidden() && ui('!promptTrace.state'))
    checks.queuedEscape = await hidden() && await ui('promptTrace.ids.join() === "mock-embedded,mock-queued-camera"')
  } finally {
    await ui(`(() => {
      promptTrace.observer?.disconnect()
      promptTrace.stop()
      delete window.promptTrace
    })()`)
  }
  return { checks, failed: Object.keys(checks).filter((k) => !checks[k]), samples }
}
