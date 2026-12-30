const waitForStartup = require('./wait-for-startup.cjs')

// Isolated browser UI with synthetic pages. No clipboard, external website or installed profile is used.
module.exports = async (req, dir) => {
  const { app, BaseWindow, webContents } = req('electron')
  if (app.isPackaged || !app.commandLine.hasSwitch('user-data-dir') || !process.env.OA_TEST_WINDOW) throw Error('Requires disposable development profile')
  const view = name => webContents.getAllWebContents().find(w => w.getURL().includes('view=' + name))
  const shell = view('shell')
  const bar = view('overlay')
  const invoke = (...args) => shell.executeJavaScript('window.openarc.invoke(...' + JSON.stringify(args) + ')')
  const state = () => invoke('state.get')
  if (Object.keys((await state()).tabs).length) throw Error('Start with an empty profile')
  const pause = ms => new Promise(r => setTimeout(r, ms))
  const read = code => bar.executeJavaScript(code)
  const waitFor = async (test, label) => {
    for (let i = 0; i < 100; i++) {
      if (await test()) return
      await pause(40)
    }
    throw Error('Timeout waiting for ' + label)
  }
  const checks = {}
  const samples = {}
  const probe = (cleared = false) => read(`(() => {
    const input = document.querySelector('input')
    const list = document.getElementById(input?.getAttribute('aria-controls'))
    const selected = document.getElementById(input?.getAttribute('aria-activedescendant'))
    const options = [...document.querySelectorAll('[data-cmd-index]')]
    const valid = input?.getAttribute('role') === 'combobox' && !!input.getAttribute('aria-label') &&
      input.getAttribute('aria-expanded') === String(options.length > 0) &&
      (options.length ? list?.getAttribute('role') === 'listbox' && (${cleared} ? !input.hasAttribute('aria-activedescendant') : options.includes(selected)) &&
        options.every(row => list.contains(row) && row.getAttribute('role') === 'option' && row.getAttribute('aria-selected') === String(row === selected))
        : !selected && !list)
    return { valid: !!valid, focus: document.activeElement === input, value: input?.value, start: input?.selectionStart,
      end: input?.selectionEnd, selected: options.indexOf(selected), names: options.map(el => el.innerText), label: input?.getAttribute('aria-label') }
  })()`)
  const selectedFavicon = () => read(`(() => {
    const icon = document.querySelector('[data-cmd-index][aria-selected="true"] img')
    if (!icon?.naturalWidth) return
    const tile = icon.parentElement
    return [tile.offsetWidth, tile.offsetHeight, getComputedStyle(tile).backgroundColor, icon.offsetWidth, icon.offsetHeight]
  })()`)
  const root = 'https://signal.example/'
  const blank = await invoke('tab.new', { url: 'about:blank' })
  const ses = webContents.fromId((await state()).tabs[blank].webContentsId).session
  const visit = async (url, first = false) => {
    const tabId = await invoke('tab.new', { url })
    const loaded = async () => {
      const tab = (await state()).tabs[tabId]
      const wc = webContents.fromId(tab?.webContentsId ?? -1)
      return tab?.url === url && tab.title === 'Fixture' && !tab.loading && wc?.getURL() === url && !wc.isLoading()
    }
    if (first) await waitForStartup(url, loaded)
    else await waitFor(loaded, url)
    return tabId
  }
  const key = async (key, extra = {}) => {
    await read('document.activeElement.dispatchEvent(new KeyboardEvent("keydown",' + JSON.stringify({ key, bubbles: true, cancelable: true, ...extra }) + '))')
    await pause(45)
  }
  const start = async (opts = {}) => {
    await invoke('overlay.open', { kind: 'commandBar', mode: 'new', ...opts })
    await waitFor(async () => await read('document.querySelectorAll("input").length === 1 && document.activeElement === document.querySelector("input")') &&
      (await probe()).value === (opts.query ?? ''), 'focused command field')
    await pause(170)
  }
  const replace = async text => {
    await read('document.querySelector("input").select()')
    await bar.insertText(text)
    await pause(210)
  }
  const end = async () => {
    await invoke('overlay.close')
    await pause(200)
  }
  const input = (method, params) => bar.debugger.sendCommand('Input.' + method, params)
  const changeSite = id => read(`(() => {
    const picker = document.querySelector('select[aria-label="Change search site"]')
    if (!picker) return false
    picker.value = ${JSON.stringify(id)}
    picker.dispatchEvent(new Event('change', { bubbles: true }))
    return document.activeElement === document.querySelector('input')
  })()`)
  const realKey = async (key, code, windowsVirtualKeyCode, modifiers = 0) => {
    for (const type of ['rawKeyDown', 'keyUp']) await input('dispatchKeyEvent', { type, key, code, windowsVirtualKeyCode, modifiers })
    await pause(55)
  }
  await invoke('settings.update', { searchSuggestions: false, showUrlInSidebar: true })
  const icon = 'data:image/svg+xml,' + encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16"><circle cx="8" cy="8" r="7" fill="#0384ce"/></svg>')
  ses.protocol.handle('https', () => new Response('<!doctype html><title>Fixture</title><link rel="icon" href="' + icon + '">', { headers: { 'content-type': 'text/html' } }))
  bar.setBackgroundThrottling(false)
  bar.debugger.attach()
  try {
    const first = await visit(root + 'old%20report', true)
    await visit('https://github.com/search?q=previous+query')
    await visit('https://github.com/search/settings?q=unrelated')
    const active = await visit('https://active.example/page')
    const spaceId = (await state()).tabs[active].spaceId
    const parentId = await invoke('folder.new', { name: 'Reviews', spaceId })
    await invoke('folder.new', { name: 'Cafe\u0301', parentId, spaceId })
    const byText = text => invoke('search.query', { text, limit: 15 })
    checks.decoded = (await byText('old report')).some(r => r.tabId === first)
    await start()
    samples.empty = await probe()
    checks.empty = samples.empty.valid && samples.empty.focus && samples.empty.selected === 0 && samples.empty.names.length > 0
    await replace('signal')
    samples.prefix = await probe()
    checks.suffix = samples.prefix.valid && samples.prefix.value === 'signal.example' && samples.prefix.start === 6 && samples.prefix.end === 14
    await waitFor(selectedFavicon, 'selected site icon')
    samples.centeredIcon = await selectedFavicon()
    checks.centeredIcon = samples.centeredIcon.join() === '24,24,rgb(255, 255, 255),16,16'
    checks.centeredDivider = await read(`(() => {
      const field = document.querySelector('[role="combobox"]').parentElement
      const card = field.parentElement.getBoundingClientRect()
      const row = field.getBoundingClientRect()
      return parseFloat(getComputedStyle(field).borderBottomWidth) > 0 && row.left - card.left === 11.5 && card.right - row.right === 11.5
    })()`)
    if (dir) req('node:fs').writeFileSync(dir + '/centered.png', await require('./capture-view.cjs')(bar))
    await key('ArrowDown')
    const down = await probe()
    checks.selected = down.valid && down.focus && down.selected === 1
    await key('ArrowUp')
    checks.wrap = (await probe()).selected === 0
    await replace('openarc://library/downloads')
    await key('ArrowDown')
    checks.searchGlyph = await read(`!!document.querySelector('input[role=combobox]').parentElement.querySelector('.lucide-search')`)
    await key('ArrowUp')
    checks.internalGlyph = await read(`!!document.querySelector('[aria-selected=true] .lucide-download') &&
      !!document.querySelector('input[role=combobox]').parentElement.querySelector('.lucide-download')`)
    for (const [keyword, title] of Object.entries({ logs: 'JavaScript Console', requests: 'Network Inspector', performance: 'Open Task Manager', html: 'View Source' })) {
      await replace(keyword)
      checks[keyword] = (await probe()).names.some(name => name.includes(title))
    }
    await replace('Reviews/Café')
    checks.path = (await probe()).names.some(name => name.normalize().includes('Café') && name.includes('Reviews') && name.includes('Open'))
    await replace('brave')
    await key('Tab')
    checks.brave = (await probe()).label === 'Search Brave'
    if (checks.brave) await key('Escape')
    await replace('github.com')
    await key('Tab')
    await pause(250)
    samples.site = await probe()
    checks.siteLabel = samples.site.valid && samples.site.label.includes('GitHub') && samples.site.names.includes('previous query')
    checks.siteScope = !samples.site.names.includes('unrelated')
    await replace('prev')
    await realKey('ArrowDown', 'ArrowDown', 40)
    const pickedTerm = await probe()
    const switched = await changeSite('wikipedia.org')
    const changedTerm = samples.changedTerm = await probe()
    checks.siteChoice = pickedTerm.value === 'previous query' && switched && changedTerm.label === 'Search Wikipedia' &&
      changedTerm.value === pickedTerm.value && changedTerm.start === changedTerm.end && changedTerm.end === changedTerm.value.length
    await key('Escape')
    await replace('signal')
    const before = await probe()
    // Exercise Blink's marked-text replacement over the selected inline suffix.
    await input('imeSetComposition', { text: '東京', selectionStart: 2, selectionEnd: 2 })
    await pause(220)
    samples.marked = await probe()
    checks.imeInsert = samples.marked.focus && samples.marked.value === before.value.slice(0, before.start) + '東京'
    await key('ArrowDown', { isComposing: true })
    await key('Enter', { isComposing: true })
    const during = await probe()
    checks.imeControls = during.value === samples.marked.value && during.focus && during.names.join() === samples.marked.names.join()
    await input('insertText', { text: '東京' })
    await pause(240)
    const after = await probe()
    checks.imeCommit = after.value === samples.marked.value && after.focus && after.start === after.value.length && after.end === after.value.length
    await replace('signal')
    await key('ArrowDown')
    await key('ArrowUp')
    await invoke('tab.close', { tabId: first })
    await pause(400)
    samples.removed = await probe(true)
    checks.removed = samples.removed.focus && samples.removed.valid && samples.removed.selected === -1 && samples.removed.value === 'signal' && !samples.removed.names.some(name => name.includes('Switch to Tab'))
    const remaining = Object.keys((await state()).tabs).sort().join()
    await realKey('Enter', 'Enter', 13)
    await pause(200)
    checks.noFallback = (await probe(true)).focus && Object.keys((await state()).tabs).sort().join() === remaining
    if (checks.noFallback) {
      await key('ArrowDown')
      const fresh = await probe()
      checks.fresh = fresh.valid && fresh.selected === 0
    }
    await end()

    const anchor = await shell.executeJavaScript(`(() => {
      const pill = document.querySelector('[data-sidebar] [title="Site controls"]').parentElement
      const rect = pill.getBoundingClientRect()
      pill.click()
      return rect.toJSON()
    })()`)
    const opts = { mode: 'current', tabId: active, query: 'https://active.example/page', anchor }
    await waitFor(async () => (await probe()).value === opts.query && await selectedFavicon(), 'sidebar address and selected site icon')
    await pause(170)
    const compact = await probe()
    checks.compact = compact.valid && compact.focus && compact.end === compact.value.length && compact.start === 0
    samples.compactIcon = await selectedFavicon()
    checks.compactIcon = samples.compactIcon.join() === '22,22,rgb(255, 255, 255),16,16'
    const card = samples.compactCard = await read(`(() => {
      const list = document.querySelector('[role="listbox"]')
      const card = list.parentElement
      return { x: card.offsetLeft, y: card.offsetTop, width: card.offsetWidth, rows: [...list.children].map(row => row.offsetHeight) }
    })()`)
    checks.compactAnchor = anchor.x === 8 && card.x === anchor.x - 4 && card.y === anchor.y - 4 && card.width === Math.round(anchor.width * 1.55)
    checks.compactRows = card.rows.length > 0 && card.rows.length <= 5 && card.rows.every(height => height === 40)
    if (dir) req('node:fs').writeFileSync(dir + '/compact.png', await require('./capture-view.cjs')(bar))
    await realKey('Tab', 'Tab', 9)
    checks.siteControls = await read('document.activeElement?.title === "Site Controls"')
    await realKey('Tab', 'Tab', 9, 8)
    checks.backToField = (await probe()).focus
    await realKey('Tab', 'Tab', 9)
    await realKey('Escape', 'Escape', 27)
    await pause(230)
    checks.secondaryEscape = await read('!document.querySelector("input")')
    await end()
    await start(opts)
    await replace('gith')
    const suffix = samples.compactCompletion = await probe()
    await realKey('ArrowDown', 'ArrowDown', 40)
    const choice = samples.compactChoice = await probe()
    checks.compactSearch = suffix.value === 'github.com' && suffix.start === 4 && suffix.end === 10 &&
      choice.valid && choice.focus && choice.selected === 1 && choice.value === 'gith' && choice.start === 4 && choice.end === 4 &&
      await read('!!document.activeElement.parentElement.querySelector(".lucide-search")')
    if (dir) req('node:fs').writeFileSync(dir + '/compact-choice.png', await require('./capture-view.cjs')(bar))
    await realKey('ArrowUp', 'ArrowUp', 38)
    const page = samples.compactPage = await probe()
    checks.compactPage = page.valid && page.focus && page.selected === 0 && page.value.includes('github.com/search') &&
      page.start === page.value.length && page.end === page.start
    const pointer = await read(`(() => {
      const box = document.querySelector('[data-cmd-index="1"]').getBoundingClientRect()
      return { x: Math.round(box.x + 40), y: Math.round(box.y + box.height / 2) }
    })()`)
    await input('dispatchMouseEvent', { type: 'mouseMoved', ...pointer })
    await pause(90)
    const hover = samples.compactHover = await probe()
    checks.compactHover = hover.selected === page.selected && hover.value === page.value && hover.start === page.start && hover.focus
    await bar.insertText('x')
    checks.compactEdit = (await probe()).value === page.value + 'x'
    await replace('github.com')
    const hint = samples.compactHint = await read(`(() => {
      const el = document.querySelector('input')
      const hint = [...el.parentElement.querySelectorAll('button')].find(b => b.innerText.includes('Search GitHub'))
      if (!hint) return null
      const box = hint.getBoundingClientRect()
      const info = el.parentElement.querySelector('[title="Site Controls"]').getBoundingClientRect()
      return { x: Math.round(box.x + box.width / 2), y: Math.round(box.y + box.height / 2),
        fits: hint.innerText.includes('Tab') && el.scrollWidth <= el.clientWidth && box.left >= el.getBoundingClientRect().right && box.right <= info.left }
    })()`)
    checks.compactHint = !!hint?.fits
    if (dir) req('node:fs').writeFileSync(dir + '/compact-hint.png', await require('./capture-view.cjs')(bar))
    await realKey('ArrowUp', 'ArrowUp', 38)
    const last = await probe()
    await realKey('ArrowDown', 'ArrowDown', 40)
    checks.compactWrap = last.names.length > 1 && last.selected === last.names.length - 1 && (await probe()).selected === 0
    await replace('github.com')
    await realKey('Tab', 'Tab', 9)
    await waitFor(async () => (await probe()).names.includes('previous query'), 'compact search history')
    await bar.insertText('preserve terms')
    await pause(120)
    checks.compactProvider = await changeSite('wikipedia.org')
    const scoped = samples.compactScope = await probe()
    checks.compactTerms = scoped.label === 'Search Wikipedia' && scoped.value === 'preserve terms' && scoped.focus && scoped.valid
    if (dir) req('node:fs').writeFileSync(dir + '/compact-site.png', await require('./capture-view.cjs')(bar))
    await realKey('Escape', 'Escape', 27)
    await replace('github.com')
    if (hint) {
      for (const type of ['mousePressed', 'mouseReleased']) await input('dispatchMouseEvent', { type, x: hint.x, y: hint.y, button: 'left', clickCount: 1 })
      await pause(180)
      const clicked = await probe()
      checks.compactHintClick = clicked.focus && clicked.label === 'Search GitHub' && clicked.value === ''
    }
    await end()
    await invoke('site.toggleDevMode', { tabId: active })
    await pause(160)
    const devAnchor = { x: 12, y: 8, width: 960, height: 40 }
    await start({ ...opts, developerAddress: 'click', anchor: devAnchor })
    const dev = await probe()
    checks.collapsed = dev.valid && dev.focus && dev.names.length === 0
    await key('ArrowUp')
    await pause(200)
    const up = await probe()
    checks.upExpands = up.valid && up.focus && up.names.length > 0
    await replace('active.example')
    const expanded = await probe()
    checks.expanded = expanded.valid && expanded.focus && expanded.names.length >= 2
    await end()
    await start({ ...opts, developerAddress: 'shortcut', anchor: devAnchor })
    const location = await probe()
    checks.location = location.valid && location.focus && location.end === opts.query.length && location.start === 0 &&
      location.selected === 0 && location.names[0] === 'Fixture' && location.names.length > 1 && location.names.length <= 5
    await replace('active.example')
    const replaced = await probe()
    checks.locationEdit = replaced.focus && replaced.valid && replaced.names.some(title => title.includes('active.example'))
    await end()

    await invoke('split.add', { tabId: active, withTabId: blank })
    const split = await state()
    const win = BaseWindow.fromId(Object.values(split.windows)[0].id)
    const panes = [active, blank].map(id => webContents.fromId(split.tabs[id].webContentsId))
    const attached = wc => win.contentView.children.some(v => v.webContents === wc && v.getVisible())
    await waitFor(() => panes.every(attached), 'both split panes')
    // The inactive test window can keep the same DOM activeElement even after a native page focus request.
    const originals = panes.map(wc => wc.focus)
    const requests = []
    const focusPane = arg => invoke('command.run', { id: 'split.focus', arg })
    try {
      await start()
      await replace('pane query')
      panes.forEach((wc, i) => {
        wc.focus = () => {
          requests.push(i + 1)
          originals[i].call(wc)
        }
      })
      for (const index of [1, 1, 2]) {
        await focusPane(index)
        const input = await probe()
        const selected = (await state()).windows[win.id].focusedTabId
        if (!input.focus || input.value !== 'pane query' || selected !== [active, blank][index - 1]) throw Error('Lost picker or pane selection on split ' + index)
      }
      checks.splitKeepsKeyboard = requests.length === 0
      await key('Escape')
      await waitFor(() => !attached(bar), 'picker dismissal')
      checks.splitReturnsKeyboard = requests.at(-1) === 2
      await focusPane(1)
      await start(opts)
      requests.length = 0
      await focusPane(2)
      await waitFor(() => !attached(bar), 'targeted editor dismissal')
      checks.splitDismissesEditor = requests.at(-1) === 2 && (await state()).windows[win.id].focusedTabId === blank
    } finally {
      panes.forEach((wc, i) => { wc.focus = originals[i] })
    }
    const address = root + 'report?period=week#summary'
    const current = await visit(address)
    const wc = webContents.fromId((await state()).tabs[current].webContentsId)
    for (const [name, options] of [['centered', {}], ['compact', { anchor }], ['developer', { developerAddress: 'shortcut', anchor: devAnchor }]]) {
      if (name === 'developer') await invoke('site.toggleDevMode', { tabId: current })
      const before = await wc.executeJavaScript('performance.timeOrigin')
      await start({ mode: 'current', tabId: current, query: address, ...options })
      await realKey('Enter', 'Enter', 13)
      await waitFor(() => !attached(bar) && !wc.isLoading(), name + ' address submission')
      await pause(220)
      const after = await state()
      checks[name + 'Refresh'] = after.windows[win.id].focusedTabId === current && wc.getURL() === address &&
        await wc.executeJavaScript('performance.timeOrigin !== ' + before + ' && performance.getEntriesByType("navigation")[0]?.type === "reload"')
    }
    const custom = { name: 'Product manuals and engineering documentation', keyword: '@manuals', url: 'https://docs.example/search?q=%s' }
    const next = await visit('https://other.example/start')
    const snapshot = await state()
    const shortcuts = snapshot.settings.siteSearches ?? [{ name: 'GitHub', keyword: 'github', url: 'https://github.com/search?q=%s' }]
    await invoke('settings.update', { siteSearches: [...shortcuts, custom] })
    await start({ mode: 'current', tabId: next, query: snapshot.tabs[next].url, anchor: { ...anchor, width: 200 } })
    await replace('@manuals')
    checks.narrowHint = await read(`(() => {
      const input = document.querySelector('input')
      const hint = input.parentElement.querySelector('[aria-keyshortcuts="Tab"]')
      return !!hint && hint.firstElementChild.scrollWidth > hint.firstElementChild.clientWidth &&
        hint.lastElementChild.offsetWidth >= 30 && input.clientWidth >= input.scrollWidth && input.parentElement.offsetWidth === 320
    })()`)
    if (dir) req('node:fs').writeFileSync(dir + '/narrow-hint.png', await require('./capture-view.cjs')(bar))
    await replace('github')
    await realKey('Tab', 'Tab', 9)
    await bar.insertText('prev')
    await waitFor(async () => (await probe()).names.includes('previous query'), 'previous site query')
    await realKey('ArrowDown', 'ArrowDown', 40)
    checks.changedCustom = await changeSite('custom-@manuals')
    const narrow = samples.narrow = await probe()
    checks.narrowPicker = narrow.label === 'Search ' + custom.name && narrow.value === 'previous query' && narrow.focus &&
      await read('document.activeElement.scrollWidth <= document.activeElement.clientWidth && document.activeElement.parentElement.scrollWidth <= 320')
    if (dir) req('node:fs').writeFileSync(dir + '/narrow-picker.png', await require('./capture-view.cjs')(bar))
    await realKey('Enter', 'Enter', 13)
    await waitFor(() => !attached(bar), 'compact custom site submission')
    const target = webContents.fromId(snapshot.tabs[next].webContentsId)
    await waitFor(() => !target.isLoading() && target.getURL() !== snapshot.tabs[next].url, 'compact search destination')
    const submitted = await state()
    checks.compactSubmit = submitted.windows[win.id].focusedTabId === next && Object.keys(submitted.tabs).length === Object.keys(snapshot.tabs).length &&
      target.getURL() === 'https://docs.example/search?q=previous%20query'

    // A suggested host may come from a tab with a path. Accepting just the host
    // should behave like entering the whole address, including the literal search.
    await start({ mode: 'current', tabId: next, query: target.getURL(), anchor })
    await replace('signal')
    const caret = await read(`(() => {
      const box = document.activeElement.getBoundingClientRect()
      return { x: Math.round(box.left + 4), y: Math.round(box.top + box.height / 2) }
    })()`)
    for (const type of ['mousePressed', 'mouseReleased']) await input('dispatchMouseEvent', { type, button: 'left', clickCount: 1, ...caret })
    await pause(150)
    const placed = samples.placed = await probe()
    checks.pointerHost = placed.focus && placed.start === placed.end && placed.start < 6 && placed.value === 'signal.example' &&
      placed.names[0] === placed.value && placed.names[1] === placed.value
    await bar.insertText('x')
    checks.pointerEdit = (await probe()).value === placed.value.slice(0, placed.start) + 'x' + placed.value.slice(placed.start)
    await end()
    await start()
    await replace('signal')
    const offered = samples.offered = await probe()
    checks.offerHost = offered.start === 6 && offered.end === 14 && offered.names[0].includes('Switch to Tab')
    await realKey('ArrowRight', 'ArrowRight', 39)
    const accepted = samples.accepted = await probe()
    checks.acceptHost = accepted.focus && accepted.start === 14 && accepted.end === 14 && accepted.value === 'signal.example' &&
      accepted.names[0] === accepted.value && accepted.names[1] === accepted.value
    if (dir) req('node:fs').writeFileSync(dir + '/accepted.png', await require('./capture-view.cjs')(bar))
    await realKey('Enter', 'Enter', 13)
    await waitFor(() => !attached(bar), 'accepted host submission')
    const early = await state()
    const opened = early.windows[win.id].focusedTabId
    const destination = webContents.fromId(early.tabs[opened].webContentsId)
    await waitFor(() => !destination.isLoading() && destination.getURL().startsWith('https://'), 'committed host')
    const result = await state()
    samples.hostDestination = { initial: early.tabs[opened].url, committed: destination.getURL(), stored: result.tabs[opened].url, source: result.tabs[current]?.url }
    checks.openAcceptedHost = !submitted.tabs[opened] && result.windows[win.id].focusedTabId === opened &&
      destination.getURL() === root && result.tabs[current]?.url === address
    return { checks, failed: Object.keys(checks).filter(k => !checks[k]), samples }
  } finally {
    bar.debugger.detach()
    ses.protocol.unhandle('https')
  }
}
