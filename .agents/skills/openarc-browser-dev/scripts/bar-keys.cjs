// Real Command Bar with synthetic HTTPS pages. No query, search or URL leaves the test profile.
module.exports = async (req, dir) => {
  const { app, webContents } = req('electron')
  if (app.isPackaged || !['user-data-dir', 'oa-isolated-test', 'use-mock-keychain'].every(flag => app.commandLine.hasSwitch(flag)) || !process.env.OA_TEST_WINDOW) throw Error('Use a disposable development instance')
  const view = name => webContents.getAllWebContents().find(w => w.getURL().includes('view=' + name))
  const shell = view('shell')
  const bar = view('overlay')
  const act = (...args) => shell.executeJavaScript('window.openarc.invoke(...' + JSON.stringify(args) + ')')
  const state = () => act('state.get')
  const wait = ms => new Promise(resolve => setTimeout(resolve, ms))
  const until = async (condition, label) => {
    for (let i = 0; i < 150; i++) {
      if (await condition()) return
      await wait(50)
    }
    throw Error('Timed out waiting for ' + label)
  }
  const read = expr => bar.executeJavaScript(expr)
  const field = () => read(`(() => {
    const input = document.querySelector('input')
    const rows = [...document.querySelectorAll('[data-cmd-index]')]
    return {
      value: input?.value, focus: input === document.activeElement, placeholder: input?.placeholder,
      tail: input && input.selectionStart === input.value.length && input.selectionEnd === input.value.length,
      rows: rows.map(r => r.innerText), selected: rows.findIndex(r => r.firstElementChild.style.background !== '')
    }
  })()`)
  const key = async (key, ctrlKey = false) => {
    await read(`document.querySelector('input').dispatchEvent(new KeyboardEvent('keydown', { key: ${JSON.stringify(key)}, ctrlKey: ${ctrlKey}, bubbles: true, cancelable: true }))`)
    await wait(60)
  }
  if (Object.keys((await state()).tabs).length) throw Error('Requires an empty profile')
  await act('settings.update', { searchSuggestions: false })
  const blank = await act('tab.new', { url: 'about:blank' })
  const ses = webContents.fromId((await state()).tabs[blank].webContentsId).session
  const delayed = Promise.withResolvers()
  ses.protocol.handle('https', async request => {
    if (request.url.endsWith('/api/first%20%2F%20last')) await delayed.promise
    return new Response('<title>Key fixture</title>', { headers: { 'Content-Type': 'text/html' } })
  })
  const checks = {}
  const samples = {}
  const active = async () => {
    const s = await state()
    return s.tabs[Object.values(s.windows)[0].focusedTabId]
  }
  const seed = async url => {
    const id = await act('tab.new', { url })
    await until(async () => {
      const tab = (await state()).tabs[id]
      return tab?.url === url && tab.title === 'Key fixture' && !tab.loading
    }, url)
    return id
  }
  const open = async text => {
    await act('command.run', { id: 'tab.new' })
    await until(() => read('document.activeElement?.matches("input[role=combobox]") && document.activeElement.value === ""'), 'empty focused Command Bar')
    await bar.insertText(text)
    await until(async () => {
      const current = await field()
      if (current.value !== text || !current.rows.length) return false
      return !['wrap.example', 'github.com'].includes(text) || current.rows.some(row => row.includes('Key fixture'))
    }, 'Command Bar results')
  }
  // Hold just one dispatch, without pausing the worker shared by site search.
  const slowHistory = async (prefix, edits, site, switchTo) => {
    const { Worker } = req('node:worker_threads')
    const post = Worker.prototype.postMessage
    const sent = []
    let release
    Worker.prototype.postMessage = function (msg, ...args) {
      if (typeof msg?.text === 'string' && (msg.text.startsWith(prefix) || (switchTo && msg.text === 'gith')) && typeof msg.limit === 'number') {
        sent.push(msg.text)
        if (sent.length === 1) {
          release = () => post.call(this, msg, ...args)
          return
        }
      }
      return post.call(this, msg, ...args)
    }
    try {
      await open(prefix)
      await until(() => release, 'held history read')
      if (switchTo) {
        await read('document.activeElement.select()')
        await bar.insertText('gith')
        await until(async () => (await field()).value === 'github.com', 'replacement tab while first query waits')
        const result = await field()
        checks.queuedTab = result.selected === 0 && result.rows[0].includes('Switch to Tab') && sent.length === 1
        await key('Enter')
        await until(async () => (await active()).id === switchTo, 'switch before history returns')
        checks.switchBeforeHistory = Object.keys((await state()).tabs).length === 3
        return
      }
      if (!site) {
        await until(async () => (await field()).rows.some(row => row.includes('Key fixture')), 'open tab before history')
        checks.tabBeforeHistory = (await field()).value === 'wrap.example'
      }
      for (const text of edits) {
        await bar.insertText(text)
        await wait(95)
      }
      const entered = await read('document.activeElement.value.slice(0, document.activeElement.selectionStart)')
      checks[prefix + 'Waits'] = sent.length === 1 && entered === prefix + edits.join('')
      if (site) {
        await key('Tab')
        await until(async () => (await field()).rows.includes('old term'), 'site search during history read')
      }
      release()
      release = undefined
      if (site) {
        await wait(200)
        const current = await field()
        checks.siteSkipsQueued = sent.length === 1 && current.focus && current.rows.includes('old term')
        await key('Escape')
      } else {
        await until(async () => sent.length >= 2 && (await field()).rows.some(row => row.includes('Key fixture')), 'latest history result')
        checks.burstLatest = sent.length === 2 && sent[1] === prefix + edits.join('') && (await field()).focus
      }
      samples[prefix + 'Reads'] = sent
      await key('Escape')
      await wait(370)
    } finally {
      Worker.prototype.postMessage = post
      release?.()
    }
  }
  const largeHistory = async () => {
    const { realpathSync } = req('node:fs')
    const { join } = req('node:path')
    const profile = app.getPath('userData')
    if (!dir || realpathSync(profile) !== realpathSync(join(dir, 'profile'))) throw Error('Use the isolated test runner')
    const text = 'série panorama urbain'
    const db = new (req('node:sqlite').DatabaseSync)(join(profile, 'history.sqlite'))
    try {
      db.exec('BEGIN')
      const insert = db.prepare('INSERT INTO history(url, title, visited_at, visit_count) VALUES(?, ?, ?, ?)')
      for (let i = 0; i < 500000; i++) {
        const url = 'https://volume.test/topic/' + i + (i % 5 ? '' : '?q=red+fox')
        insert.run(url, (i % 7 ? 'Item ' : 'Série ') + i + ' — notes about topic ' + (i % 180), 1530000000000 + i, i % 26 + 1)
      }
      insert.run('https://volume.test/collection', 'Collection — ' + text, Date.now(), 1)
      db.exec('COMMIT')
    } finally {
      db.close()
    }
    await open(text[0])
    for (const c of text.slice(1)) {
      await wait(60)
      await bar.insertText(c)
    }
    const start = performance.now()
    await until(async () => (await field()).rows.some(row => row.includes('Collection — ' + text)), 'matching history after rapid edits')
    samples.largeHistoryMs = Math.round(performance.now() - start)
    const current = await field()
    checks.largeHistory = current.focus && current.value === text
  }
  try {
    const github = await seed('https://github.com/search?q=old+term')
    const tab = await seed('https://wrap.example/test')
    bar.setBackgroundThrottling(false)
    await slowHistory('wra', ['p', '.', 'e'], false)
    await slowHistory('git', ['hub.com'], true)
    await slowHistory('unmatched', [], false, github)
    await wait(350)
    await open('wrap.example')
    samples.start = await field()
    checks.start = samples.start.focus && samples.start.value === 'wrap.example' && samples.start.rows.length === 3
    // The IME can still own a key immediately after compositionend.
    checks.ime = await read(`(async () => {
      const input = document.querySelector('input')
      input.setSelectionRange(2, 6)
      for (const flags of [{ isComposing: true }, { keyCode: 229, isComposing: false }]) {
        for (const key of ['ArrowDown', 'Tab', 'Escape', 'Enter']) {
          const event = new KeyboardEvent('keydown', { ...flags, key, bubbles: true, cancelable: true })
          if (!event.isComposing && event.keyCode !== 229) throw Error('Missing IME key flags')
          if (!input.dispatchEvent(event)) return false
        }
      }
      await new Promise(resolve => setTimeout(resolve, 100))
      const kept = input === document.activeElement && input.value === 'wrap.example' && input.selectionStart === 2 && input.selectionEnd === 6
      input.setSelectionRange(input.value.length, input.value.length)
      return kept
    })()`) && (await active()).id === github
    await key('ArrowUp')
    samples.last = await field()
    checks.wrapUp = samples.last.value === 'wrap.example/test' && samples.last.tail
    await key('ArrowDown')
    checks.wrapDown = (await field()).value === 'wrap.example'
    await key('p', true)
    checks.ctrlP = (await field()).value === 'wrap.example/test'
    await key('n', true)
    checks.ctrlN = (await field()).value === 'wrap.example'
    await key('ArrowUp')
    await key('Enter')
    await wait(350)
    checks.activate = (await active()).id === tab
    await open('github.com')
    checks.siteHint = await read('document.body.innerText.includes("Search GitHub")')
    await key('Tab')
    await wait(260)
    samples.site = await field()
    checks.site = samples.site.focus && samples.site.value === '' && samples.site.placeholder === 'Search...' && samples.site.rows.includes('old term')
    if (dir) req('node:fs').writeFileSync(dir + '/site.png', await require('./capture-view.cjs')(bar))
    await key('Backspace')
    checks.backspace = (await field()).placeholder === 'Search or Enter URL...'
    await bar.insertText('github.com')
    await wait(220)
    await key('Tab')
    await bar.insertText('new & term')
    await wait(200)
    await key('Escape')
    const escaped = await field()
    checks.exitSite = escaped.focus && escaped.placeholder === 'Search or Enter URL...' && escaped.value === 'new & term'
    await key('Escape')
    await wait(350)
    checks.close = !(await field()).focus
    await open('github.com')
    await key('Tab')
    await bar.insertText('new & term')
    await key('Enter')
    await wait(650)
    checks.siteEnter = (await active()).url === 'https://github.com/search?q=new%20%26%20term'
    await open('wrap.example')
    // Change the query and immediately press Down, before the debounced results are available.
    await read(`(() => {
      const el = document.querySelector('input')
      el.select()
      document.execCommand('insertText', false, 'fresh.example')
      window.oldRows = document.querySelector('[data-cmd-index="0"]')?.innerText
      el.dispatchEvent(new KeyboardEvent('keydown', {key:'ArrowDown', bubbles:true, cancelable:true}))
    })()`)
    await wait(300)
    samples.fast = await field()
    checks.freshRows = await read('window.oldRows?.includes("fresh.example")')
    checks.freshArrow = samples.fast.value === 'fresh.example'
    // A host arriving above an explicitly selected search must not steal Enter.
    await read(`(() => {
      const el = document.querySelector('input')
      el.select()
      document.execCommand('insertText', false, 'wrap')
      el.dispatchEvent(new KeyboardEvent('keydown', {key:'ArrowDown', bubbles:true, cancelable:true}))
    })()`)
    await wait(300)
    samples.promoted = await field()
    await key('Enter')
    await wait(600)
    checks.keepPickedSearch = (await active()).url === 'https://www.google.com/search?q=wrap'
    await open('wrap.example')
    await read(`(() => {
      const el = document.querySelector('input')
      el.select()
      document.execCommand('insertText', false, 'newer.example/next')
      el.dispatchEvent(new KeyboardEvent('keydown', {key:'Enter', bubbles:true, cancelable:true}))
    })()`)
    await wait(650)
    samples.fastEnter = (await active()).url
    checks.freshEnter = samples.fastEnter === 'https://newer.example/next'
    await open('search github')
    await key('Enter')
    await until(async () => (await field()).placeholder === 'Search...', 'search action')
    await bar.insertText('preserve terms')
    checks.scopeChange = await read(`(() => {
      const picker = document.querySelector('select[aria-label="Change search site"]')
      if (!picker || picker.value !== 'github.com') return false
      picker.value = 'wikipedia.org'
      picker.dispatchEvent(new Event('change', { bubbles: true }))
      return document.activeElement.value === 'preserve terms'
    })()`)
    await key('Enter')
    await until(async () => (await active()).url.includes('wikipedia.org'), 'selected search provider')
    checks.scopeTarget = (await active()).url === 'https://en.wikipedia.org/w/index.php?search=preserve%20terms'
    // Submit in the same task so no history result can arrive between the
    // visible action taking first place and Return.
    const fastAction = async text => {
      await open('wrap.example')
      const first = await read(`(() => {
        const el = document.querySelector('input')
        el.select()
        document.execCommand('insertText', false, ${JSON.stringify(text)})
        const selected = document.getElementById(el.getAttribute('aria-activedescendant'))?.innerText
        el.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }))
        return selected
      })()`)
      await wait(500)
      return first
    }
    await fastAction('Open Search Settings')
    checks.fastCommand = (await active()).url === 'openarc://browser-settings/search'
    samples.prefixAction = await fastAction('Open Security Set')
    checks.fastPrefix = !!samples.prefixAction?.includes('Open Security Settings') && (await active()).url === 'openarc://browser-settings/privacy/security'
    const beforeSite = (await active()).id
    samples.prefixSite = await fastAction('Search GitH')
    checks.fastSite = !!samples.prefixSite?.includes('Search GitHub') && (await field()).placeholder === 'Search...' && (await active()).id === beforeSite
    if ((await field()).focus) {
      await key('Escape')
      await key('Escape')
      await wait(350)
    }
    await seed('https://history.example/removeme')
    const removeTab = (await active()).id
    await act('tab.navigate', { tabId: removeTab, input: 'https://history.example/keepme' })
    await until(async () => (await active()).url.endsWith('/keepme'), 'replacement visit')
    await open('removeme')
    await until(() => read(`!!document.querySelector('[aria-label="Remove from History"]')`), 'history suggestion')
    await read(`document.querySelector('[aria-label="Remove from History"]').click()`)
    await until(async () => !(await act('history.list', { query: 'removeme' })).length, 'history suggestion removal')
    checks.removal = (await field()).focus && (await act('history.list', { query: 'keepme' })).length === 1
    await key('Escape')
    await wait(350)
    await act('tab.navigate', { tabId: removeTab, input: 'https://history.example/next' })
    await until(async () => (await active()).url.endsWith('/next'), 'next visit')
    await open('keepme')
    const removable = '[aria-label="Remove from History"]'
    await until(() => read(`!!document.querySelector('${removable}')`), 'keyboard history suggestion')
    const count = (await field()).rows.length
    for (let i = 0; i < count; i++) {
      await key('ArrowDown')
      if (await read(`!!document.querySelector('[aria-selected=true] ${removable}')`)) break
    }
    await read(`document.activeElement.dispatchEvent(new KeyboardEvent('keydown', { key: 'Delete', shiftKey: true, bubbles: true, cancelable: true }))`)
    await until(async () => !(await act('history.list', { query: 'keepme' })).length && await read(`!document.querySelector('${removable}')`), 'keyboard history removal')
    await wait(180)
    await key('Enter')
    await wait(230)
    const afterRemoval = await field()
    checks.removedChoice = afterRemoval.focus && afterRemoval.value === 'keepme' && afterRemoval.selected === -1 && (await active()).id === removeTab
    if (afterRemoval.focus) await key('Escape')
    await wait(350)
    const sites = [
      { name: 'Docs', keyword: '@docs', url: 'https://docs.example.test/find?section=manual&filter%5Bterm%5D=%s' },
      { name: 'API', keyword: '@api', url: 'https://docs.example.test/api/%s' }
    ]
    await act('settings.update', { siteSearches: sites })
    await seed('https://docs.example.test/find?section=private&filter%5Bterm%5D=outside')
    await seed('https://docs.example.test/find?section=manual&section=private&filter%5Bterm%5D=ambiguous')
    await seed('https://docs.example.test/api/reference/edit')
    await seed('https://docs.example.test/api/earlier')
    await seed('https://docs.example.test/find?section=manual&filter%5Bterm%5D=within')
    await open('@docs')
    await key('Tab')
    await until(async () => (await field()).rows.includes('within'), 'custom shortcut history')
    checks.scopedHistory = !(await field()).rows.some(row => row === 'outside' || row === 'ambiguous')
    await bar.insertText('one & two')
    await key('Enter')
    await until(async () => (await active()).url.includes('one%20%26'), 'custom shortcut submission')
    checks.customSite = (await active()).url === 'https://docs.example.test/find?section=manual&filter%5Bterm%5D=one%20%26%20two'
    await open('search api')
    await key('Enter')
    await until(async () => (await field()).placeholder === 'Search...', 'custom search action')
    await bar.insertText('first / last')
    await key('Enter')
    await until(async () => (await active()).url.includes('/api/'), 'path shortcut')
    checks.customPath = (await active()).url === 'https://docs.example.test/api/first%20%2F%20last'
    await open('@api')
    await key('Tab')
    await until(async () => (await field()).placeholder === 'Search...', 'reopen before the previous visit commits')
    await until(async () => (await field()).rows.includes('earlier'), 'previous site terms before commit')
    await key('ArrowDown')
    checks.sitePending = !(await field()).rows.includes('first / last')
    delayed.resolve()
    await until(async () => (await act('history.list', { query: '/api/first' })).length, 'delayed visit committed')
    await until(async () => (await field()).rows.includes('first / last'), 'encoded path suggestion')
    const refreshed = await field()
    checks.siteSelection = refreshed.focus && refreshed.value === 'earlier' && refreshed.rows[refreshed.selected] === 'earlier'
    checks.singlePath = !(await field()).rows.includes('reference')
    if (dir) req('node:fs').writeFileSync(dir + '/site-path.png', await require('./capture-view.cjs')(bar))
    await read('document.activeElement.select()')
    await bar.insertText('unfinished')
    await act('settings.update', { siteSearches: [sites[0]] })
    await until(async () => (await field()).placeholder === 'Search or Enter URL...', 'retired shortcut')
    checks.retiredShortcut = (await field()).value === 'unfinished'
    await key('Escape')
    await wait(350)
    const literal = 'https://sample:dummy@www.literal.example/p@th/?q=u@v#fragment/'
    await open(literal)
    checks.literal = (await field()).value === literal
    await key('ArrowDown')
    await key('ArrowUp')
    checks.literalRestored = (await field()).value === literal
    await key('Escape')
    if (process.env.OA_HISTORY_STRESS === '1') {
      await wait(370)
      await largeHistory()
    }
    return { checks, failed: Object.keys(checks).filter(k => !checks[k]), samples }
  } finally {
    delayed.resolve()
    ses.protocol.unhandle('https')
  }
}
