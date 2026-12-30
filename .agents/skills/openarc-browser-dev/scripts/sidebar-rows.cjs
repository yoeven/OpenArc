// Run via main-eval.mjs with a fresh isolated profile.
module.exports = async (require, dir) => {
  const { app, webContents } = require('electron')
  if (!app.commandLine.hasSwitch('user-data-dir') || !process.env.OA_TEST_WINDOW) throw Error('must isolate')
  const shell = webContents.getAllWebContents().find((wc) => wc.getURL().includes('view=shell'))
  const run = (code) => shell.executeJavaScript(code)
  const invoke = (...args) => run('window.openarc.invoke(...' + JSON.stringify(args) + ')')
  const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
  const spaceId = (await invoke('state.get')).spaces[0].id
  await invoke('settings.update', { sidebarWidth: 246 })
  const theme = { arc: 'custom', mode: 'dark', colors: ['#666789'], intensity: 0.85, grain: 0 }
  await invoke('space.update', { spaceId, theme })
  // The "+" menu, to the sizes and dark colours in the recordings of 22 Oct 2026.
  const plusMenu = async () => {
    // A covered window can stop painting partway through. Ask for frames until the menu has settled.
    const pump = setInterval(() => shell.capturePage({ x: 0, y: 0, width: 8, height: 8 }).catch(() => {}), 16)
    try {
      return await openPlus()
    } finally {
      clearInterval(pump)
    }
  }
  const openPlus = () => run(`new Promise(done => {
    const button = document.querySelector('button[title="New…"]')
    const frames = []
    const began = performance.now()
    button.click()
    const look = () => {
      const menu = document.querySelector('body > div.fixed:last-child > div')
      const rows = menu ? [...menu.querySelectorAll('button')] : []
      if (rows.length) {
        const { a, f } = new DOMMatrix(getComputedStyle(menu).transform)
        frames.push([Number(getComputedStyle(menu).opacity), a, f])
      }
      const settled = rows.length && getComputedStyle(menu).opacity === '1' && getComputedStyle(button.firstElementChild).rotate === '45deg'
      if (performance.now() - began < (settled ? 250 : 4000)) return setTimeout(look, 8)
      const centre = el => { const r = el?.getBoundingClientRect(); return r ? r.x + r.width / 2 : NaN }
      done({
        frames, width: menu.offsetWidth, left: menu.getBoundingClientRect().x, right: menu.getBoundingClientRect().right, rows: rows.map(r => r.offsetHeight), background: getComputedStyle(menu).backgroundColor,
        icons: rows.map(r => r.querySelector('svg').getBoundingClientRect().width), separators: menu.querySelectorAll('[role=separator]').length,
        pointer: Math.abs(centre(menu.querySelector(':scope > svg')) - centre(button)), cross: getComputedStyle(button.firstElementChild).rotate,
        above: menu.getBoundingClientRect().bottom < button.getBoundingClientRect().top, off: rows.filter(r => r.disabled).map(r => r.innerText.split('\\n')[0])
      })
    }
    look()
  })`)
  const closePlus = async () => {
    await run('window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }))')
    await wait(400)
  }
  const blankMenu = await plusMenu()
  await closePlus()
  const ids = []
  for (const title of ['Reading list', 'Document Processing Benchmarks', 'Still paying Firecrawl for 3 more months', 'Kernel · Accurate data analytics', 'Travel', 'Mail']) {
    const tabId = await invoke('tab.new', { url: 'about:blank' })
    ids.push(tabId)
    await invoke('tab.rename', { tabId, title })
  }
  await invoke('tab.activate', { tabId: ids[2] })
  const rows = () => run(`[...document.querySelectorAll('[data-tab-row], [data-split]')].map(el => {
    const { x, y, width, height } = el.getBoundingClientRect()
    const label = el.querySelector('.oa-tab-label')
    const close = el.querySelector('[title="Archive"]')
    return { x, y, width, height, active: el.dataset.active === 'true', shadow: getComputedStyle(el).boxShadow,
      text: label?.getBoundingClientRect().x, close: close?.getBoundingClientRect().width,
      segments: [...el.querySelectorAll('.oa-split-segment')].map(s => s.getBoundingClientRect().height) }
  })`)
  // The background window may only get its first animation frame once the debugger is attached.
  shell.debugger.attach()
  try {
    // The width can still be settling after the row spacing reaches 41 pt.
    let list = []
    for (let i = 0; i < 60; i++) {
      await wait(100)
      list = await rows()
      if (list.length === ids.length && list[0].x === 8 && list.every((r, i) => !i || r.y - list[i - 1].y === 41)) break
    }
    const row = list.find((r) => r.active)
    const checks = {
      layout: row.height === 36 && row.width === 230 && row.x === 8 && row.text === 44 && list.every((r, i) => !i || r.y - list[i - 1].y === 41),
      flat: row.shadow === 'none' && row.close === 0
    }
    checks.blankAddress = await run(`(() => {
      const controls = document.querySelector('[data-sidebar] button[title="Site controls"]')
      const pill = controls?.parentElement
      return pill?.textContent.includes('about:blank') && !pill.querySelector('[title="Copy URL"]') &&
        controls.querySelector('svg')?.getBoundingClientRect().width === 16 && controls.querySelectorAll('circle').length === 2
    })()`)
    checks.footer = await run(`(() => {
      const panel = document.querySelector('[data-sidebar]')
      const side = panel.getBoundingClientRect()
      const center = title => {
        const r = panel.querySelector('button[title="' + title + '"]').getBoundingClientRect()
        return r.x + r.width / 2
      }
      return center('Library') - side.left === 24 && side.right - center('New…') === 24
    })()`)
    const pageMenu = await plusMenu()
    const { data } = await shell.debugger.sendCommand('Page.captureScreenshot', { format: 'png' })
    require('node:fs').writeFileSync(dir + '/plus.png', data, 'base64')
    await closePlus()
    require('node:fs').writeFileSync(dir + '/plus.json', JSON.stringify([blankMenu, pageMenu]))
    checks.plusMenu = [blankMenu, pageMenu].every(m => m.width === 210 && m.rows.join() === '40,40,40,40' && m.background === 'rgb(12, 12, 15)' && m.icons.every(w => w === 20) &&
      m.separators === 1 && m.pointer < 1 && m.above && m.cross === '45deg' && m.frames.every(([, scale, y]) => scale === 1 && y >= 0 && y <= 9.5) && m.frames.at(-1).join() === '1,1,0')
    checks.plusSplit = blankMenu.off.join() === 'New Split' && !pageMenu.off.length
    const capture = async (name, clip = { x: 0, y: row.y - 45, width: 255, height: 130 }) => {
      const { data } = await shell.debugger.sendCommand('Page.captureScreenshot', { format: 'png', clip: { ...clip, scale: 1 } })
      require('node:fs').writeFileSync(dir + '/' + name + '.png', data, 'base64')
    }
    const move = async (y) => {
      await shell.debugger.sendCommand('Input.dispatchMouseEvent', { type: 'mouseMoved', x: row.x + 66, y })
      await wait(225)
    }
    await capture('normal')
    await move(row.y + 14)
    await capture('close')
    const hovered = (await rows()).find((r) => r.active)
    checks.close = hovered.close === 24 && hovered.shadow === 'none' && hovered.text === row.text
    await move(row.y - 22)
    await capture('hover')
    for (const variant of [{ ...theme, arc: 'default' }, { ...theme, mode: 'light' }]) {
      await invoke('space.update', { spaceId, theme: variant })
      await wait(500)
      const name = variant.mode === 'light' ? 'light' : 'default'
      await capture(name)
      checks[name] = (await rows()).find((r) => r.active).shadow === 'none'
    }
    await invoke('space.update', { spaceId, theme })
    await invoke('tab.favorite', { tabId: ids[5] })
    await invoke('tab.pin', { tabId: ids[4] })
    await invoke('split.add', { tabId: ids[2], withTabId: ids[1] })
    await move(12)
    await wait(800)
    await capture('sidebar', { x: 0, y: 0, width: 255, height: 540 })
    await capture('footer', { x: 0, y: await run('innerHeight - 60'), width: 255, height: 60 })
    const split = (await rows()).find((r) => r.segments.length)
    checks.split = split?.segments.join() === '28,28' && split.shadow === 'none'
    await invoke('tab.activate', { tabId: ids[4] })
    await wait(400)
    const pinned = (await rows()).find((r) => r.active)
    checks.pinned = pinned?.shadow === 'none' && pinned.text === row.text
    await invoke('tab.navigate', { tabId: ids[4], input: 'openarc://library/downloads' })
    const reset = `[data-tab-row="${ids[4]}"] button[title="Back to about:blank"]`
    for (let i = 0; i < 100 && !await run(`!!document.querySelector('${reset}')`); i++) await wait(50)
    checks.pinMarker = await run(`(() => {
      const button = document.querySelector('${reset}')
      const marker = button?.querySelector('svg[width="4"]')
      if (!marker) return false
      const box = marker.getBoundingClientRect()
      const row = button.closest('[data-tab-row]')
      const edge = row.getBoundingClientRect()
      return box.left - edge.left === 30 && box.width === 4 && box.height === 15 &&
        box.y + box.height / 2 === edge.y + edge.height / 2 && getComputedStyle(marker).pointerEvents === 'none' &&
        row.querySelector('.oa-tab-label').getBoundingClientRect().left - edge.left === 38
    })()`)
    await capture('pin-marker', { x: 0, y: pinned.y - 8, width: 255, height: 52 })
    await run(`document.querySelector('${reset}')?.click()`)
    for (let i = 0; i < 100 && await run(`!!document.querySelector('${reset}')`); i++) await wait(50)
    checks.pinReset = (await invoke('state.get')).tabs[ids[4]].url === 'about:blank' && (await rows()).find(r => r.active)?.text === row.text

    // Inherited object names in a path or saved icon must never become React elements.
    const tabId = await invoke('tab.new', { url: 'openarc://library/constructor' })
    const hasIcon = async name => {
      const selector = `[data-tab-row="${tabId}"][data-active="true"] [data-tab-icon] .lucide-${name}`
      for (let i = 0; i < 120; i++) {
        if (await run(`!!document.querySelector('${selector}')`)) return true
        if (!await run(`!!document.querySelector('[data-sidebar]')`)) return false
        await wait(50)
      }
      return false
    }
    checks.internalIconFallback = await hasIcon('library')
    await invoke('tab.setIcon', { tabId, icon: 'icon:constructor' })
    checks.customIconFallback = await hasIcon('sparkles')
    await invoke('tab.setIcon', { tabId, icon: 'icon:Rocket' })
    checks.customIconAfterFallback = await hasIcon('rocket')

    // React stores each commit's props on the row, so a write there is one render of that row.
    const otherSpace = await invoke('space.new', { name: 'Unchanged rows' })
    for (let i = 0; i < 4; i++) await invoke('tab.new', { url: 'about:blank' })
    await invoke('space.activate', { spaceId })
    await invoke('tab.activate', { tabId: ids[0] })
    await wait(300)
    await run(`(() => {
      window.rowRenders = []
      window.rowReads = 0
      for (const el of document.querySelectorAll('[data-sidebar] [data-tab-row]')) {
        const key = Object.keys(el).find(k => k.startsWith('__reactProps$'))
        let props = el[key]
        Object.defineProperty(el, key, { configurable: true, enumerable: true, get: () => props, set: next => { props = next; window.rowRenders.push(el.dataset.tabRow) } })
      }
      const rect = Element.prototype.getBoundingClientRect
      Element.prototype.getBoundingClientRect = function () {
        if (this.dataset?.tabRow) window.rowReads++
        return rect.call(this)
      }
    })()`)
    // A slow Mac can still be loading the new tabs, and each load change is a real render of that row.
    for (let quiet = 0, i = 0; quiet < 6 && i < 100; i++) {
      await run('window.rowRenders = []')
      await wait(100)
      quiet = await run('window.rowRenders.length') ? 0 : quiet + 1
    }
    const cost = async (...args) => {
      await run('window.rowRenders = []; window.rowReads = 0')
      const result = await invoke(...args)
      await wait(500)
      return { result, rows: await run('window.rowRenders'), reads: await run('window.rowReads') }
    }
    const samples = { mounted: await run(`document.querySelectorAll('[data-sidebar] [data-tab-row]').length`) }
    samples.rename = await cost('tab.rename', { tabId: ids[3], title: 'One changed row' })
    checks.renameRendersOneRow = samples.rename.rows.join() === ids[3]
    samples.select = await cost('tab.activate', { tabId: ids[3] })
    checks.selectRendersTwoRows = samples.select.rows.toSorted().join() === [ids[0], ids[3]].toSorted().join()
    samples.open = await cost('tab.new', { url: 'about:blank', background: true })
    samples.close = await cost('tab.archive', { tabId: samples.open.result })
    const elsewhere = await run(`[...document.querySelectorAll('[data-space-page="${otherSpace}"] [data-tab-row]')].map(el => el.dataset.tabRow)`)
    checks.otherSpaceIdle = elsewhere.length === 4 && [samples.open, samples.close].every(({ rows }) => rows.length && !rows.some(id => elsewhere.includes(id)))
    checks.idleRowsUnmeasured = [samples.open, samples.close].every(({ reads }) => reads === 0)
    await invoke('settings.update', { sidebarWidth: 180 })
    await wait(400)
    samples.narrowMenu = await plusMenu()
    checks.narrowPlusMenu = samples.narrowMenu.left >= 0 && samples.narrowMenu.right <= 180 && samples.narrowMenu.pointer < 1
    await closePlus()
    return { checks, samples, failed: Object.keys(checks).filter((k) => !checks[k]) }
  } finally {
    shell.debugger.detach()
  }
}
