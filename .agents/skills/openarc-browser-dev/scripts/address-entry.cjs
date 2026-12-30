// Use a disposable process and intercept HTTPS locally so none of the example URLs reach a website.
module.exports = async (req, dir) => {
  const { app, webContents } = req('electron')
  if (!app.commandLine.hasSwitch('user-data-dir') || !process.env.OA_TEST_WINDOW) throw Error('Requires a disposable instance')
  const get = (view) => webContents.getAllWebContents().find((w) => w.getURL().includes('view=' + view))
  const shell = get('shell')
  const bar = get('overlay')
  const act = (...args) => shell.executeJavaScript('window.openarc.invoke(...' + JSON.stringify(args) + ')')
  const state = () => act('state.get')
  const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
  const checks = {}
  if (Object.keys((await state()).tabs).length) throw Error('Must start blank')
  await act('settings.update', { searchSuggestions: false })
  const blank = await act('tab.new', { url: 'about:blank' })
  const ses = webContents.fromId((await state()).tabs[blank].webContentsId).session
  const hits = []
  const slowHome = Promise.withResolvers()
  ses.protocol.handle('http', (request) => {
    hits.push(request.url)
    return new Response('<title>Local device</title>', { headers: { 'Content-Type': 'text/html' } })
  })
  ses.protocol.handle('https', async (request) => {
    const url = new URL(request.url)
    hits.push(url.href)
    if (url.href === 'https://youtube.com/') await slowHome.promise
    if (url.hostname === 'suggestqueries.google.com') return Response.json(['local test', ['one', 'two', { phrase: 33 }]])
    return new Response('<title>Test page ' + url.pathname + '</title><body>Test</body>', { headers: { 'Content-Type': 'text/html' } })
  })
  const query = (text) => act('search.query', { text, limit: 15 })
  const type = async (text) => {
    await act('command.run', { id: 'tab.new' })
    await wait(400)
    await bar.executeJavaScript('document.querySelector("input").focus()')
    await bar.insertText(text)
    await wait(450)
    return bar.executeJavaScript('Array.from(document.querySelectorAll("[data-cmd-index]"), e=>e.innerText)')
  }
  const key = (name) => bar.executeJavaScript('document.querySelector("input").dispatchEvent(new KeyboardEvent("keydown",{key:' + JSON.stringify(name) + ',bubbles:true,cancelable:true}))')
  try {
    for (const domain of ['youtube.com', 'github.com']) {
      const host = domain === 'youtube.com' ? 'www.' + domain : domain
      const id = await act('tab.new', { url: 'https://' + host + '/watch?v=1' })
      await wait(700)
      const prefix = await query(domain.split('.')[0])
      checks[domain + 'Prefix'] = prefix[0].tabId === id
      const rows = await query(domain)
      checks[domain + 'Order'] = rows[0].kind === 'url' && rows[0].url === 'https://' + domain && rows[1].kind === 'search' && new URL(rows[1].url).searchParams.get('q') === domain && rows[2].tabId === id
      const drawn = await type(domain)
      checks[domain + 'Drawn'] = drawn[0] === domain && drawn[2]?.includes('Switch to Tab')
      // A background overlay's capturePage can return the previous query's frame.
      bar.debugger.attach()
      try {
        const shot = await bar.debugger.sendCommand('Page.captureScreenshot', { format: 'png' })
        req('fs').writeFileSync(dir + '/' + domain + '.png', Buffer.from(shot.data, 'base64'))
      } finally {
        bar.debugger.detach()
      }
      const previous = await state()
      const requestIndex = hits.length
      const target = 'https://' + domain
      await key('Enter')
      await wait(650)
      const s = await state()
      const active = Object.values(s.windows)[0].focusedTabId
      // Enter must select a new home tab even if its response is still pending.
      checks[domain + 'Enter'] = !previous.tabs[active] && s.tabs[id]?.url === 'https://' + host + '/watch?v=1' && [target, target + '/'].includes(s.tabs[active]?.url)
      slowHome.resolve()
      const loaded = async () => {
        for (let i = 0; i < 200; i++) {
          const current = await state()
          const tab = current.tabs[active]
          if (!tab || Object.values(current.windows)[0].focusedTabId !== active) return false
          if (tab.url === target + '/' && tab.title === 'Test page /' && !tab.loading && hits.slice(requestIndex).includes(tab.url)) return true
          await wait(60)
        }
        return false
      }
      checks[domain + 'Loaded'] = await loaded()
      const exact = await query(domain)
      checks[domain + 'Exact'] = exact[0].kind === 'url' && exact.some((r) => r.tabId === active)
    }
    const path = 'https://github.com/org/project?q=Abc#Readme'
    checks.path = (await query(path))[0].url === path
    checks.port = (await query('localhost:3333'))[0].url === 'http://localhost:3333'
    checks.search = (await query('ordinary words'))[0].kind === 'search'
    checks.spaces = (await query('example.com/a path'))[0].url === 'https://example.com/a path'
    const suggest = (text) => act('search.suggest', { text })
    await act('settings.update', { searchEngine: 'kagi', searchSuggestions: true })
    const count = hits.length
    checks.noFallback = !(await suggest('local test')).length && hits.length === count
    await act('settings.update', { searchEngine: 'google' })
    for (const term of ['email@example.com', 'john_doe:secret', '1user:secret', '/fixture/home/path', 'file:/private', 'localhost:3000', 'example.com/a path']) await suggest(term)
    checks.privateInput = hits.length === count
    for (const term of ['127.', '127.0.0', '192.168.', '10.0.0.1:', '[::', '[fe80::1]:', '::1', 'dev.localhost:']) await suggest(term)
    checks.partialNetworkAddress = hits.length === count
    checks.suggestions = (await suggest('local test')).join() === 'one,two' && hits.length === count + 1
    checks.shorterDomain = (await query('youtube.co'))[0].url === 'https://youtube.co'
    // Moving the caret while local results are pending must not cause a suffix to steal it.
    await act('command.run', { id: 'tab.new' })
    await wait(400)
    const edit = async (value, start, middle = false) => {
      await bar.executeJavaScript(`(() => {
        const el = document.querySelector('input')
        el.focus()
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(el, ${JSON.stringify(value)})
        // At input dispatch Chromium already has the resulting caret for a mid-text edit.
        if (${middle}) el.setSelectionRange(${start}, ${start})
        el.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText' }))
        if (!${middle}) el.setSelectionRange(${start}, ${start})
        document.dispatchEvent(new Event('selectionchange'))
      })()`)
      await wait(300)
      return bar.executeJavaScript(`(() => {
        const el = document.querySelector('input')
        return el === document.activeElement && el.value === ${JSON.stringify(value)} && el.selectionStart === ${start} && el.selectionEnd === ${start}
      })()`)
    }
    checks.caret = await edit('gith', 2)
    checks.middle = await edit('githu', 3, true)
    await key('Escape')
    await wait(280)
    // Synthetic composition over a prefix with both local matches and remote suggestions.
    await act('command.run', { id: 'tab.new' })
    await wait(400)
    const suggestions = () => hits.filter(h => h.startsWith('https://suggestqueries.google.com/')).length
    const before = suggestions()
    await bar.executeJavaScript(`(() => {
      const el = document.querySelector('input')
      el.focus()
      el.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }))
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(el, 'gith')
      el.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertCompositionText', isComposing: true, data: 'gith' }))
    })()`)
    await wait(500)
    checks.imePending = suggestions() === before && await bar.executeJavaScript('document.querySelector("input").value === "gith"')
    await bar.executeJavaScript('document.querySelector("input").dispatchEvent(new CompositionEvent("compositionend", { bubbles: true, data: "gith" }))')
    await wait(500)
    checks.imeCommit = suggestions() === before + 1 && await bar.executeJavaScript(`(() => {
      const el = document.querySelector('input')
      return el.value === 'github.com' && el.selectionStart === 4 && el.selectionEnd === el.value.length
    })()`)
    await key('Escape')
    await wait(280)
    await act('settings.update', { searchSuggestions: false })
    // Return on a typed local address must reach the device over HTTP and never a search engine.
    const submit = async (text) => {
      const from = hits.length
      await type(text)
      await key('Enter')
      await wait(650)
      const s = await state()
      return { hits: hits.slice(from), url: s.tabs[Object.values(s.windows)[0].focusedTabId]?.url }
    }
    const samples = {}
    for (const [text, url] of [
      ['homeassistant.local:8123', 'http://homeassistant.local:8123/'],
      ['raspberrypi:8080/admin', 'http://raspberrypi:8080/admin'],
      ['example.com:443/secure', 'https://example.com/secure']
    ]) {
      const result = samples[text] = await submit(text)
      checks[text] = result.url === url && result.hits.includes(url) && !result.hits.some((h) => h.includes('/search?'))
    }
    for (const text of ['name:secret@example.com:99999', 'fixture://name:secret@example.com/a']) {
      const result = samples[text] = await submit(text)
      checks[text] = !result.hits.some((h) => h.includes('google')) && !result.url?.includes('google')
    }
    // An intercepted request cannot carry credentials, so sign in to a real loopback server.
    ses.protocol.unhandle('http')
    const signIns = []
    const server = req('node:http').createServer((request, response) => {
      signIns.push(request.headers.authorization)
      response.writeHead(request.headers.authorization ? 200 : 401, { 'Content-Type': 'text/html', 'WWW-Authenticate': 'Basic realm="fixture"' })
      response.end('<title>Signed in</title>')
    })
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
    try {
      samples.signIn = await submit('name:secret@127.0.0.1:' + server.address().port + '/path')
      checks.signIn = signIns.includes('Basic ' + Buffer.from('name:secret').toString('base64')) && !samples.signIn.hits.some((h) => h.includes('google'))
    } finally {
      server.close()
      server.closeAllConnections()
    }
    samples.port = await submit('example.com:99999')
    checks.invalidPort = samples.port.url === 'https://www.google.com/search?q=example.com%3A99999'
    // A partial port still completes to a known device, as it does for localhost.
    await type('raspberrypi:80')
    const field = () => bar.executeJavaScript('(() => { const el = document.querySelector("input"); return [el.value, el.selectionStart, el.selectionEnd].join() })()')
    samples.partialPort = await field()
    checks.partialPort = samples.partialPort === 'raspberrypi:8080,14,16'
    await key('Escape')
    await wait(280)
    // The field completes to the site here, so the answer cannot also claim to be the current choice.
    await act('tab.new', { url: 'https://1-800-flowers.com/' })
    await wait(650)
    samples.completed = await type('1-800')
    checks.completionFirst = await field() === '1-800-flowers.com,5,17' && samples.completed[0].includes('Switch to Tab') && samples.completed.findIndex((row) => row.includes('-799')) === 1
    await key('Escape')
    return { samples, checks, failed: Object.keys(checks).filter((k) => !checks[k]) }
  } finally {
    slowHome.resolve()
    ses.protocol.unhandle('https')
    if (ses.protocol.isProtocolHandled('http')) ses.protocol.unhandle('http')
  }
}
