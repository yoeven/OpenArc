// Use in an empty development profile with Electron's background launcher.
module.exports = async (req, dir) => {
  const { app, webContents, BaseWindow } = req('electron')
  if (app.isPackaged || !app.commandLine.hasSwitch('user-data-dir') || !process.env.OA_TEST_WINDOW) throw Error('Requires an isolated development instance')
  const shell = webContents.getAllWebContents().find(w => w.getURL().includes('view=shell'))
  const overlay = webContents.getAllWebContents().find(w => w.getURL().includes('view=overlay'))
  const win = BaseWindow.getAllWindows().find(w => w.contentView.children.some(v => v.webContents === shell))
  const read = code => shell.executeJavaScript(code)
  const act = (...args) => read('window.openarc.invoke(...' + JSON.stringify(args) + ')')
  const state = () => act('state.get')
  const initial = await state()
  if (Object.keys(initial.windows).length !== 1 || Object.keys(initial.tabs).length || initial.spaces.length !== 1 || Object.keys(initial.folders).length) throw Error('Start with one blank window')
  const checks = {}
  const samples = {}
  const wait = ms => new Promise(resolve => setTimeout(resolve, ms))
  const until = async test => {
    for (let i = 0; i < 30; i++) {
      if (await test()) return true
      await wait(40)
    }
    return false
  }
  const focus = selector => read(`(() => {
    const el = document.querySelector(${JSON.stringify(selector)})
    el?.focus({ preventScroll: true })
    return !!el && el === document.activeElement
  })()`)
  const key = async (name, modifiers = 0, autoRepeat = false) => {
    const code = { Enter: 13, Space: 32, Escape: 27, Tab: 9, ArrowLeft: 37, ArrowRight: 39 }[name]
    // A native button needs the Return character to activate. Sidebar rows also handle raw keydown.
    for (const type of [name === 'Enter' ? 'keyDown' : 'rawKeyDown', 'keyUp']) {
      await shell.debugger.sendCommand('Input.dispatchKeyEvent', {
        type, key: name === 'Space' ? ' ' : name, code: name, windowsVirtualKeyCode: code, modifiers,
        text: type === 'keyDown' ? '\r' : '', autoRepeat: autoRepeat && type !== 'keyUp'
      })
    }
    await wait(65)
  }
  const active = async id => (await state()).windows[win.id].focusedTabId === id
  const tab = async title => {
    const tabId = await act('tab.new', { url: 'about:blank' })
    await act('tab.rename', { tabId, title })
    return tabId
  }
  const first = initial.spaces[0].id
  const space = id => '[data-space-page="' + id + '"]'
  const row = id => '[data-tab-row="' + id + '"]'
  win.setSize(1160, 780)
  await act('settings.update', { sidebarWidth: 246, sidebarPosition: 'left', searchSuggestions: false })
  if (initial.windows[win.id].sidebarCollapsed) await act('sidebar.toggle')
  const favorite = await tab('Favorite')
  await act('tab.favorite', { tabId: favorite })
  const folder = await act('folder.new', { spaceId: first, name: 'Project' })
  const child = await tab('Nested page')
  await act('tab.pin', { tabId: child, folderId: folder })
  const a = await tab('Alpha')
  const b = await tab('Beta')
  const second = await act('space.new', { name: 'Secondary', icon: '2' })
  const other = await tab('Other Space')
  await act('space.activate', { spaceId: first })
  await act('tab.activate', { tabId: a })
  const folderRow = '[data-folder-row="' + folder + '"]'
  shell.debugger.attach('1.3')
  try {
    await shell.debugger.sendCommand('Emulation.setFocusEmulationEnabled', { enabled: true })
    await wait(540)
    const current = () => read(`(() => {
      const el = document.activeElement
      const page = document.querySelector('${space(first)}')
      return { label: el.innerText?.slice(0, 32), space: el.closest('[data-space-page]')?.dataset.spacePage, left: page.getBoundingClientRect().x }
    })()`)
    const dot = id => '[data-space-dot="' + id + '"]'
    const selected = async id => (await state()).windows[win.id].activeSpaceId === id &&
      await read(`document.querySelector('${dot(id)}').getAttribute('aria-current') === 'true'`)
    await read(`(() => {
      const dot = document.querySelector('${dot(second)}')
      for (const event of [{ button: 2 }, { button: 1 }, { button: 0, ctrlKey: true }]) {
        dot.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, ...event }))
      }
    })()`)
    await wait(150)
    checks.secondaryKeepsSpace = await selected(first)
    checks.spaceDotFocus = await focus(dot(second))
    await key('Enter')
    checks.switchByEnter = await until(() => selected(second))
    const returning = await focus(dot(first)) && await selected(second)
    await key('Space')
    checks.switchBySpace = returning && await until(() => selected(first))
    await wait(300)
    checks.focusFirst = await focus(row(a))
    await key('Tab')
    await key('Tab')
    samples.afterTab = await current()
    checks.visibleTabOrder = samples.afterTab.space !== second && Math.abs(samples.afterTab.left) < 1
    checks.skipInactive = !await focus(row(other))
    await focus(row(a))
    checks.noRedundantIconStop = !await focus(row(a) + ' [data-tab-icon]')
    checks.focusBeta = await focus(row(b))
    await key('Space', 8)
    checks.rangeSelection = await active(a) && await read(`['${row(a)}', '${row(b)}'].every(s => document.querySelector(s).getAttribute('aria-pressed') === 'true')`)
    await key('Escape')
    checks.clearSelection = await read(`document.querySelector('${row(b)}').getAttribute('aria-pressed') === null`)
    await focus(row(b))
    await key('Tab')
    const focusedAction = (selector, width) => read(`document.activeElement.matches('${selector}') && document.activeElement.getBoundingClientRect().width === ${width}`)
    checks.archiveReachable = await focusedAction(row(b) + ' button[title="Archive"]', 24)
    await key('Tab', 8)
    checks.archiveReturn = await read(`document.activeElement.matches('${row(b)}')`)
    await focus(row(b))
    await key('Enter')
    checks.enter = await until(() => active(b))
    await act('tab.activate', { tabId: a })
    await wait(150)
    await focus(row(b))
    await key('Space', 0, true)
    checks.noRepeat = await active(a)
    await key('Space')
    checks.space = await until(() => active(b))
    const doubleClick = selector => read(`document.querySelector('${selector}').dispatchEvent(new MouseEvent('dblclick', { bubbles: true, detail: 2 }))`)
    await doubleClick(row(b) + ' [data-tab-icon]')
    await wait(100)
    checks.iconNoRename = !await read(`!!document.querySelector('${row(b)} input')`)
    await doubleClick(row(b) + ' .oa-tab-label')
    checks.rename = await until(() => read(`document.activeElement.matches('${row(b)} input')`))
    await key('Escape')
    checks.cancelReturnsFocus = await until(() => read(`document.activeElement.matches('${row(b)}')`))
    await act('tab.activate', { tabId: b })
    await wait(180)
    await focus(folderRow)
    await key('ArrowLeft')
    checks.left = await until(async () => !(await state()).folders[folder].open)
    await wait(260)
    checks.hideChildren = !await focus(row(child))
    await focus(folderRow)
    await key('ArrowRight')
    checks.right = await until(async () => (await state()).folders[folder].open)
    await wait(300)
    checks.nestedFocus = await focus(row(child))
    await key('Enter')
    checks.nestedActivation = await until(() => active(child))
    const fav = '[data-favorite="' + favorite + '"]'
    checks.favoriteFocus = await focus(fav)
    await key('Space')
    checks.favoriteActivation = await until(() => active(favorite))
    // The address and the player card each hold other buttons. Their own action needs a stop of its own.
    await focus('[data-sidebar] button[aria-label="Reload"]')
    await key('Tab')
    samples.address = await read('document.activeElement.getAttribute("aria-label")')
    checks.addressStop = samples.address === 'Edit address, about:blank'
    await key('Enter')
    checks.addressReturn = checks.addressStop && await until(() => overlay.executeJavaScript('!!document.querySelector("[data-scroll-behind] input")'))
    await act('overlay.close')
    await wait(200)
    shell.send('statePatch', { set: {}, entries: { tabs: { [b]: { ...(await state()).tabs[b], live: true, media: { title: 'Synthetic Radio', artist: 'Station', playing: true } } } } })
    const player = '[...document.querySelectorAll("[data-sidebar] button")].find(el => el.innerText.includes("Synthetic Radio"))'
    checks.playerStop = await until(() => read(`(() => { const el = ${player}; el?.focus(); return !!el && el === document.activeElement })()`))
    await key('Enter')
    checks.playerReturn = checks.playerStop && await until(() => active(b))
    await act('split.add', { tabId: a, withTabId: b })
    const splitId = (await state()).tabs[a].splitId
    const split = '[data-split="' + splitId + '"]'
    await act('tab.activate', { tabId: child })
    await wait(350)
    checks.firstSegment = await focus(split + ' .oa-split-segment:first-child')
    await key('Tab')
    checks.removePaneReachable = await focusedAction(split + ' .oa-split-segment:first-child button[title="Remove from Split View"]', 22)
    await key('Tab')
    checks.nextSegment = await read(`document.activeElement.matches('${split} .oa-split-segment:last-child')`)
    await key('Tab', 8)
    checks.previousPaneAction = await focusedAction(split + ' .oa-split-segment:first-child button[title="Remove from Split View"]', 22)
    await focus(split + ' .oa-split-segment:first-child')
    await key('Enter')
    checks.activateFirst = await until(() => active(a))
    checks.secondSegment = await focus(split + ' .oa-split-segment:last-child')
    await key('Space')
    checks.activateSecond = await until(() => active(b))
    await act('split.rename', { splitId, title: 'Pair' })
    await act('tab.activate', { tabId: child })
    await wait(250)
    checks.namedSplit = await focus(split)
    await key('Enter')
    checks.activateNamed = await until(() => active(a))
    if (dir) req('node:fs').writeFileSync(dir + '/named-split.png', await require('./capture-view.cjs')(shell))
    checks.newTab = await focus(space(first) + ' [data-new-tab]')
    await key('Enter')
    checks.openPicker = await until(() => overlay.executeJavaScript('document.activeElement instanceof HTMLInputElement'))
    await act('overlay.close')
    await wait(220)
    await act('sidebar.toggle')
    await wait(360)
    checks.noHiddenFocus = !await focus(folderRow)
    await act('sidebar.toggle')
    const nested = await act('folder.new', { spaceId: first, parentId: folder, name: 'Deep folder' })
    const x = await tab('First pane')
    const y = await tab('Second pane')
    await act('tab.pin', { tabId: x, folderId: nested })
    await act('tab.pin', { tabId: y, folderId: nested })
    await act('split.add', { tabId: x, withTabId: y })
    const nestedSplit = '[data-split="' + (await state()).tabs[y].splitId + '"]'
    for (let n = 0; n < 19; n++) await tab('Page ' + n)
    await act('tab.activate', { tabId: y })
    await act('folder.toggle', { folderId: nested, open: false })
    await act('folder.toggle', { folderId: folder, open: false })
    await act('space.togglePinned', { spaceId: first, open: false })
    await wait(450)
    const list = space(first) + ' .oa-scroll'
    await read(`document.querySelector('${list}').scrollTop = 10000`)
    await wait(200)
    checks.startScrolled = await read(`document.querySelector('${list}').scrollTop > 300`)
    await act('sidebar.toggle')
    await wait(400)
    // Deliver the floating sidebar's last saved scroll position after the
    // pinned sidebar starts revealing the split.
    const oldTop = await read(`document.querySelector('${list}').scrollTop`)
    await act('command.run', { id: 'tab.reveal' })
    checks.revealStarted = await until(() => read(`document.querySelector('${list}').scrollTop < ${oldTop - 5}`))
    shell.send('sidebarScroll', { spaceId: first, top: oldTop })
    await wait(1300)
    const revealed = await state()
    checks.revealAncestors = !!(revealed.folders[folder].open && revealed.folders[nested].open && revealed.spaces[0].pinnedOpen)
    checks.revealSplit = await read(`(() => {
      const row = document.querySelector('${nestedSplit}')
      const list = document.querySelector('${list}').getBoundingClientRect()
      if (!row || row.closest('[inert]')) return false
      const r = row.getBoundingClientRect()
      return Math.abs(list.x) < 1 && r.y >= list.y && r.bottom <= list.bottom
    })()`)
    checks.focusRetained = await active(y)
    if (dir) req('node:fs').writeFileSync(dir + '/reveal-split.png', await require('./capture-view.cjs')(shell))
    // Overflow must retain both edges, including after switching from a keyboard shortcut.
    const motion = value => shell.debugger.sendCommand('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value }] })
    await motion('reduce')
    await act('settings.update', { sidebarWidth: 180 })
    const team = await act('profile.new', { name: 'Team' })
    let last
    for (let i = 0; i < 10; i++) last = await act('space.new', {
      name: 'Project ' + i, icon: 'icon:Star', profileId: i === 1 ? team : initial.profiles[0].id
    })
    const route = (await state()).spaces.slice(0, 4)
    const colors = ['#263276', '#448953', '#874580', '#cb6611']
    for (const [i, sp] of route.entries()) {
      const theme = { colors: [colors[i]], mode: 'dark', grain: i / 10, intensity: 0.6 }
      await act('space.update', { spaceId: sp.id, theme })
    }
    await act('space.activate', { spaceId: route[3].id })
    const teamTab = await tab('Team page')
    await act('space.activate', { spaceId: last })
    const visibleDot = id => read(`(() => {
      const button = document.querySelector('${dot(id)}[aria-current=true]')
      if (!button) return false
      const strip = button.parentElement
      const r = button.getBoundingClientRect()
      const b = strip.getBoundingClientRect()
      return strip.scrollWidth > strip.clientWidth && r.left >= b.left - 0.5 && r.right <= b.right + 0.5 &&
        button.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2))
    })()`)
    checks.lastDot = await until(() => visibleDot(last))
    if (dir) req('node:fs').writeFileSync(dir + '/space-overflow.png', await require('./capture-view.cjs')(shell))
    await focus(dot(last))
    await key('ArrowLeft')
    checks.railFocus = await selected(last) && await read(`document.activeElement === document.querySelector('${dot(last)}').previousElementSibling`)
    await act('space.activate', { spaceId: first })
    checks.firstDot = await until(() => visibleDot(first))
    const pull = () => read(`(() => {
      document.querySelector('[data-sidebar]').dispatchEvent(new WheelEvent('wheel', { deltaX: 12, bubbles: true }))
      const group = document.querySelector('[data-space-backdrop]')
      if (!group) return null
      return {
        isolation: getComputedStyle(group).isolation,
        opacity: Array.from(group.children, el => Number(getComputedStyle(el).opacity)),
        blend: Array.from(group.children, el => getComputedStyle(el).mixBlendMode)
      }
    })()`)
    samples.reducedPull = await pull()
    checks.reducedPull = samples.reducedPull?.opacity.join() === '1,0'
    await motion('no-preference')
    await wait(350)
    samples.crossfade = await pull()
    const fade = samples.crossfade
    checks.crossfade = fade?.isolation === 'isolate' && fade.blend.join() === 'plus-lighter,plus-lighter' &&
      fade.opacity.every(value => value > 0 && value < 1) && Math.abs(fade.opacity[0] + fade.opacity[1] - 1) < 0.0001
    const settledTint = id => read(`(() => {
      const strip = document.querySelector('${space(id)}').parentElement
      const layers = [...document.querySelector('[data-space-backdrop]').children]
      return [strip, ...layers].every(el => !el.getAnimations().length) &&
        getComputedStyle(layers[${id === first ? 0 : 1}]).opacity === '1'
    })()`)
    checks.cancelPull = await until(() => settledTint(first)) && await selected(first)
    // Seek the Web Animations timeline without a renderer frame in between.
    // The tint should follow the strip even when JS cannot paint the next frame.
    const probe = async (id, name, gesture) => {
      const data = samples[name] = await read(`new Promise(resolve => {
        const page = document.querySelector('${space(id)}')
        const strip = page.parentElement
        const group = document.querySelector('[data-space-backdrop]')
        const layers = Array.from(group.children)
        const deadline = performance.now() + 900
        const inspect = () => {
          const slide = strip.getAnimations()[0]
          if (!slide) return performance.now() < deadline ? requestAnimationFrame(inspect) : resolve([])
          const animations = [slide, ...layers.flatMap(layer => layer.getAnimations())]
          const samples = [0.05, 0.16, 0.4, 0.8].map(fraction => {
            for (const animation of animations) animation.currentTime = slide.effect.getTiming().duration * fraction
            const width = strip.getBoundingClientRect().width
            const position = -new DOMMatrix(getComputedStyle(strip).transform).m41 / width
            return [position, ...layers.map(el => Number(getComputedStyle(el).opacity))]
          })
          for (const animation of animations) {
            if (!${gesture}) animation.finish()
            else {
              animation.pause()
              animation.currentTime = slide.effect.getTiming().duration * 0.16
            }
          }
          resolve(samples)
        }
        if (${gesture}) document.querySelector('[data-sidebar]').dispatchEvent(new WheelEvent('wheel', { deltaX: -51, bubbles: true }))
        else document.querySelector('${dot(id)}').click()
        requestAnimationFrame(inspect)
      })`)
      checks[name] = data.length === 4 && data.some(([position]) => position > 0.1 && position < 0.9) &&
        data.every(([position, a, b]) => Math.abs(a + b - 1) < 0.001 && Math.abs(b - position) < 0.002)
      if (gesture) await motion('reduce')
      checks[name + 'Settled'] = await until(() => settledTint(id)) && await selected(id)
      if (gesture) {
        await motion('no-preference')
        await wait(80)
        checks.noFadeReplay = await settledTint(id)
      }
      await wait(300)
    }
    await probe(second, 'dotTint', false)
    await probe(first, 'releaseTint', true)
    // The grain setting identifies the actual Space painted by each layer.
    // Reverse a three-Space jump while its list is between two rows.
    const jump = async (id, name, reverse, pauseAt = 0.23) => {
      const data = samples[name] = await read(`new Promise(resolve => {
        const strip = document.querySelector('${space(id)}').parentElement
        const group = document.querySelector('[data-space-backdrop]')
        const previous = strip.getAnimations()[0]
        const deadline = performance.now() + 1000
        const inspect = () => {
          const slide = strip.getAnimations().find(a => a !== previous)
          if (!slide) return performance.now() < deadline ? requestAnimationFrame(inspect) : resolve([])
          const layers = Array.from(group.children)
          const animations = [slide, ...layers.flatMap(layer => layer.getAnimations())]
          for (const a of animations) a.pause()
          const values = [0, 0.05, 0.12, 0.23, 0.5, 0.86].map(fraction => {
            for (const a of animations) a.currentTime = slide.effect.getTiming().duration * fraction
            const position = -new DOMMatrix(getComputedStyle(strip).transform).m41 / strip.getBoundingClientRect().width
            const weights = [0, 0, 0, 0]
            for (const layer of layers) {
              const style = getComputedStyle(layer)
              const index = Math.round(Number(style.getPropertyValue('--oa-grain')) * 10)
              weights[index] += Number(style.opacity)
            }
            return [position, ...weights]
          })
          for (const a of animations) {
            if (${reverse}) a.finish()
            else a.currentTime = slide.effect.getTiming().duration * ${pauseAt}
          }
          resolve(values)
        }
        document.querySelector('${dot(id)}').click()
        requestAnimationFrame(inspect)
      })`)
      checks[name] = data.length === 6 && data.some(([p]) => p > 1 && p < 3) &&
        data.every(([p, ...weights]) => weights.every((w, i) => Math.abs(w - Math.max(0, 1 - Math.abs(p - i))) < 0.002))
    }
    await jump(route[3].id, 'jumpTint', false)
    checks.jumpProfile = await active(teamTab) && (await state()).windows[win.id].profileId === team
    if (dir) req('node:fs').writeFileSync(dir + '/profile-jump.png', await require('./capture-view.cjs')(shell))
    await jump(first, 'reverseTint', true)
    checks.reverseStart = !!samples.reverseTint.length && Math.abs(samples.reverseTint[0][0] - samples.jumpTint[3]?.[0]) < 0.002
    checks.jumpSettled = await until(() => settledTint(first)) && await selected(first) && await active(y) &&
      await read('document.querySelector("[data-space-backdrop]").childElementCount === 2')
    // Interrupt the dot jump before it reaches the adjacent Space in the reverse direction.
    for (const [from, to, direction] of [[0, 3, -1], [3, 0, 1]]) {
      const name = 'pullFrom' + from
      const target = route[to + direction].id
      await act('space.activate', { spaceId: route[from].id })
      await until(() => settledTint(route[from].id))
      await jump(route[to].id, name + 'Jump', false, 0.05)
      await until(() => selected(route[to].id))
      shell.send('sidebarPhase', 'begin')
      const trace = samples[name] = await read(`(() => {
        const strip = document.querySelector('${space(target)}').parentElement
        const group = document.querySelector('[data-space-backdrop]')
        const position = () => -new DOMMatrix(getComputedStyle(strip).transform).m41 / strip.getBoundingClientRect().width
        const pull = () => document.querySelector('[data-sidebar]').dispatchEvent(new WheelEvent('wheel', { deltaX: ${direction * 10}, bubbles: true }))
        const start = position()
        pull()
        const first = position()
        const tint = [...group.children].reduce((sum, el) => {
          const style = getComputedStyle(el)
          return sum + Math.round(Number(style.getPropertyValue('--oa-grain')) * 10) * Number(style.opacity)
        }, 0)
        pull()
        return { start, first, tint, release: position(), animated: strip.getAnimations().length === 1 }
      })()`)
      shell.send('sidebarPhase', 'end')
      const delta = (trace.first - trace.start) * direction
      checks[name + 'Continuous'] = delta > 0 && delta < 0.05 && Math.abs(trace.tint - trace.first) < 0.002 &&
        trace.animated && Math.abs((trace.release - trace.first) * direction - delta) < 0.002
      checks[name + 'Selected'] = await until(() => selected(target)) && await until(() => read(`(() => {
        const page = document.querySelector('${space(target)}')
        return !page.parentElement.getAnimations().length && Math.abs(page.getBoundingClientRect().left - page.parentElement.parentElement.getBoundingClientRect().left) < 1
      })()`))
    }
    await act('space.activate', { spaceId: first })
    await until(() => settledTint(first))
    checks.longJump = await read(`new Promise(resolve => {
      const strip = document.querySelector('${space(last)}').parentElement
      const group = document.querySelector('[data-space-backdrop]')
      const deadline = performance.now() + 1000
      const inspect = () => {
        const slide = strip.getAnimations()[0]
        if (!slide) return performance.now() < deadline ? requestAnimationFrame(inspect) : resolve(false)
        const animations = [slide, ...group.getAnimations({ subtree: true })]
        for (const a of animations) {
          a.pause()
          a.currentTime = slide.effect.getTiming().duration * 0.12
        }
        const weights = Array.from(group.children, layer => Number(getComputedStyle(layer).opacity))
        resolve(weights.filter(w => w > 0 && w < 1).length === 2 && Math.abs(weights.reduce((a, b) => a + b, 0) - 1) < 0.001)
      }
      document.querySelector('${dot(last)}').click()
      requestAnimationFrame(inspect)
    })`)
    await motion('reduce')
    checks.longJumpReduced = await until(() => settledTint(last)) && await selected(last) &&
      await read('document.querySelector("[data-space-backdrop]").childElementCount === 2')
    await motion('no-preference')
    await wait(80)
    // Library edits reorder the strip in every window, even those staying on the same Space.
    const stationary = async (name, id, action, payload, grain) => {
      const index = (await state()).spaces.findIndex(sp => sp.id === id)
      const sample = samples[name] = await read(`new Promise(resolve => {
        const page = document.querySelector('${space(id)}')
        const strip = page.parentElement
        const group = document.querySelector('[data-space-backdrop]')
        const deadline = performance.now() + 1000
        const inspect = () => {
          const slot = Array.from(strip.children).indexOf(page)
          if (slot === ${index}) return performance.now() < deadline ? requestAnimationFrame(inspect) : resolve(null)
          const layers = Array.from(group.children).filter(el => Number(getComputedStyle(el).opacity) > 0)
          resolve({
            shift: page.getBoundingClientRect().left - strip.parentElement.getBoundingClientRect().left,
            moving: strip.getAnimations().length + group.getAnimations({ subtree: true }).length,
            tints: layers.map(el => Number(getComputedStyle(el).getPropertyValue('--oa-grain')))
          })
        }
        window.openarc.invoke('${action}', ${JSON.stringify(payload)})
        requestAnimationFrame(inspect)
      })`)
      checks[name] = sample && Math.abs(sample.shift) < 1 && !sample.moving && sample.tints.length === 1 &&
        (grain === undefined || sample.tints[0] === grain) && await selected(id)
      await until(() => read(`!document.querySelector('${space(id)}').parentElement.getAnimations().length`))
    }
    await stationary('removeEarlier', last, 'space.delete', { spaceId: route[2].id })
    const teamSpace = route[3].id
    await act('space.activate', { spaceId: teamSpace })
    checks.afterRemovalSlide = await until(() => read(`!!document.querySelector('${space(teamSpace)}').parentElement.getAnimations().length`))
    await until(() => read(`!document.querySelector('${space(teamSpace)}').parentElement.getAnimations().length`))
    await stationary('moveToStart', teamSpace, 'space.reorder', { spaceId: teamSpace, index: 0 }, 0.3)
    const end = (await state()).spaces.length - 1
    await stationary('moveToEnd', teamSpace, 'space.reorder', { spaceId: teamSpace, index: end }, 0.3)
    await act('space.activate', { spaceId: first })
    // Layer opacity alone can match before the renderer sees the new selection.
    checks.firstBeforeReorder = await until(async () => await selected(first) && await settledTint(first))
    checks.pausedSwitch = await read(`new Promise(resolve => {
      const strip = document.querySelector('${space(first)}').parentElement
      const group = document.querySelector('[data-space-backdrop]')
      const deadline = performance.now() + 1000
      const inspect = () => {
        const slide = strip.getAnimations()[0]
        if (!slide) return performance.now() < deadline ? requestAnimationFrame(inspect) : resolve(false)
        for (const a of [slide, ...group.getAnimations({ subtree: true })]) {
          a.pause()
          a.currentTime = slide.effect.getTiming().duration * 0.12
        }
        resolve(true)
      }
      document.querySelector('${dot(teamSpace)}').click()
      requestAnimationFrame(inspect)
    })`)
    checks.teamBeforeReorder = await until(() => selected(teamSpace))
    await stationary('moveDuringSwitch', teamSpace, 'space.reorder', { spaceId: teamSpace, index: 1 }, 0.3)
    checks.keptTeam = await active(teamTab) && (await state()).windows[win.id].profileId === team
    if (dir) req('node:fs').writeFileSync(dir + '/team-reordered.png', await require('./capture-view.cjs')(shell))
    // Favorites are renamed in a dialog over the page instead of inline.
    await act('space.activate', { spaceId: first })
    await act('tab.activate', { tabId: favorite })
    await act('tab.rename', { tabId: favorite, title: '' })
    await until(() => active(favorite))
    const page = webContents.fromId((await state()).tabs[favorite].webContentsId)
    const title = text => page.executeJavaScript('document.title = ' + JSON.stringify(text))
    await title('Inbox (3)')
    checks.dialogSetup = await until(async () => (await state()).tabs[favorite].title === 'Inbox (3)')
    overlay.setBackgroundThrottling(false)
    overlay.debugger.attach('1.3')
    const press = async (name, code) => {
      for (const type of ['rawKeyDown', 'keyUp']) await overlay.debugger.sendCommand('Input.dispatchKeyEvent', { type, key: name, code: name, windowsVirtualKeyCode: code })
      await wait(300)
    }
    const field = label => until(() => overlay.executeJavaScript(`document.activeElement?.matches('input') && document.body.innerText.includes('${label}')`))
    const renameTo = async text => {
      await act('command.run', { id: 'tab.rename' })
      const open = await field('Rename Tab')
      await wait(150)
      if (text) await overlay.insertText(text)
      else if (text === '') await press('Backspace', 8)
      await press('Enter', 13)
      return open && (await state()).tabs[favorite].customTitle
    }
    samples.dialogNames = [await renameTo(), await renameTo('Mail'), await renameTo(), await renameTo('')]
    checks.dialogKeepsPageTitle = samples.dialogNames[0] === null
    checks.dialogRename = samples.dialogNames[1] === 'Mail' && samples.dialogNames[2] === 'Mail'
    checks.dialogClear = samples.dialogNames[3] === null
    await act('overlay.open', { kind: 'rename', folderId: folder })
    checks.dialogFolder = await field('Rename Folder')
    await overlay.insertText('Plans')
    await press('Enter', 13)
    checks.dialogFolder &&= (await state()).folders[folder].name === 'Plans'
    // Both clicks land before the first reply.
    const profiles = (await state()).profiles.length
    await act('overlay.open', { kind: 'newProfile', spaceId: second })
    await field('New Profile')
    await overlay.insertText('Once')
    await overlay.executeJavaScript(`(() => {
      const button = [...document.querySelectorAll('button')].find(b => b.textContent === 'Create Profile')
      button.click()
      button.click()
    })()`)
    await wait(500)
    const created = (await state()).profiles.filter(p => p.name === 'Once')
    checks.oneProfile = created.length === 1 && (await state()).profiles.length === profiles + 1 && (await state()).spaces.find(sp => sp.id === second).profileId === created[0].id
    // One Escape closes the picker and leaves the hover sidebar it was opened from.
    await act('sidebar.toggle')
    await wait(400)
    const { screen } = req('electron')
    const pointer = screen.getCursorScreenPoint
    const bounds = win.getContentBounds()
    screen.getCursorScreenPoint = () => ({ x: bounds.x + 90, y: bounds.y + 300 })
    try {
      await act('overlay.open', { kind: 'sidebar' })
      await wait(300)
      await act('overlay.open', { kind: 'tabIcon', tabId: favorite, anchor: { x: 40, y: 200, width: 24, height: 24 } })
      const picker = () => overlay.executeJavaScript('!!document.querySelector("input[placeholder=Search]")')
      const floating = () => win.contentView.children.some(v => v.webContents === overlay && v.getVisible()) && overlay.executeJavaScript('!!document.querySelector("[data-sidebar]")')
      checks.iconPicker = await until(picker) && await floating()
      await press('Escape', 27)
      checks.iconPickerEscape = !await picker() && await floating()
    } finally {
      screen.getCursorScreenPoint = pointer
    }
    return { checks, samples, failed: Object.keys(checks).filter(k => !checks[k]) }
  } finally {
    if (!overlay.isDestroyed() && overlay.debugger.isAttached()) overlay.debugger.detach()
    if (!shell.isDestroyed() && shell.debugger.isAttached()) shell.debugger.detach()
  }
}
