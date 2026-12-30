// Compile prompt-test.m in this fixture's private directory first (testing.md).
module.exports = async (req, dir) => {
  const { app, BrowserWindow, dialog, webContents } = req('electron')
  if (app.isPackaged || !process.env.OA_TEST_WINDOW || !app.commandLine.hasSwitch('user-data-dir') || !globalThis.__prompts) throw Error('Requires the patched isolated runner')
  const respond = req(dir + '/prompt-test.node')
  const shell = webContents.getAllWebContents().find((wc) => wc.getURL().includes('view=shell'))
  const invoke = (...args) => shell.executeJavaScript('window.openarc.invoke(...' + JSON.stringify(args) + ')')
  const state = () => invoke('state.get')
  if (Object.keys((await state()).tabs).length) throw Error('Requires a blank profile')
  const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
  const checks = {}
  const server = req('node:http').createServer((request, response) => {
    if (request.url === '/challenge') return response.writeHead(401, { 'WWW-Authenticate': 'Basic realm="Fixture"', 'Cache-Control': 'no-store' }).end()
    response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
    if (request.url === '/frame') return response.end('<script>window.firstPrompt = prompt</script><title>Child</title>')
    if (request.url === '/sandbox') return response.end('<iframe src="/nested"></iframe>')
    if (request.url !== '/') return response.end('<title>Child</title>')
    response.end(`<!doctype html><title>Dialog fixture</title>
      <body style="background:#242424;color:white;font:16px system-ui">
      <button style="width:140px;height:60px" onclick="window.child=open('/login','login','popup,width=440,height=380')">Open popup</button>
      <iframe src="/frame"></iframe>
      <iframe sandbox="allow-scripts allow-same-origin allow-modals" src="/allowed"></iframe>
      <iframe sandbox="allow-scripts allow-same-origin" src="/sandbox"></iframe>
      <iframe src="http://localhost:${server.address().port}/other"></iframe>
      <dialog>Test</dialog></body>`)
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const base = 'http://127.0.0.1:' + server.address().port
  try {
    const tabId = await invoke('tab.new', { url: base })
    const page = webContents.fromId((await state()).tabs[tabId].webContentsId)
    const run = (js) => page.executeJavaScript(js)
    const sheet = () => JSON.parse(respond())
    const ask = async (target, js, key, text) => {
      const pending = target.executeJavaScript(js)
      for (let i = 0; i < 60 && !sheet(); i++) {
        if (await Promise.race([pending.then(() => true), wait(50)])) break
      }
      await wait(350)
      const info = sheet()
      if (!info) throw Error('No prompt for ' + js)
      if (!checks.prompt) {
        const image = respond('SheetImage', new URL(base).host)
        if (image) req('node:fs').writeFileSync(dir + '/prompt.png', image)
      }
      if (text === undefined) respond(key)
      else respond(key, text)
      const answer = await Promise.race([pending, wait(2000).then(() => { throw Error('Stuck prompt after ' + key) })])
      return { answer, info }
    }
    await require('./wait-for-startup.cjs')('web dialog frames', () =>
      page.getURL() === base + '/' && !page.isLoading() && page.mainFrame.frames.length === 4)
    const message = 'Please type in the project name "demo-site" to confirm deletion'
    const { info, answer } = await ask(page, 'prompt(' + JSON.stringify(message) + ')', 'OK', 'demo-site')
    checks.prompt = answer === 'demo-site' && !!info.focused && info.labels.includes(new URL(base).host + ' says') && info.labels.includes(message)
    const entered = await ask(page, 'prompt("Name", "Default")', 'Enter', 'café 🌍')
    checks.enter = entered.info.text === 'Default' && entered.info.selection === 7 && entered.answer === 'café 🌍'
    checks.empty = (await ask(page, 'prompt()', 'OK')).answer === ''
    checks.cancel = (await ask(page, 'prompt("Cancel", "abc")', 'Cancel')).answer === null
    checks.escape = (await ask(page, 'prompt("Escape")', 'Escape')).answer === null
    checks.convert = (await ask(page, 'prompt({toString:()=>"Test"}, null)', 'OK')).answer === 'null'
    checks.symbol = await run('(()=>{try{prompt(Symbol())}catch(e){return e instanceof TypeError}})()')
    checks.notConstructor = await run('(()=>{try{Reflect.construct(Object,[],prompt)}catch(e){return e instanceof TypeError}})()')
    const frame = (path) => page.mainFrame.framesInSubtree.find((f) => f.url.endsWith(path))
    const sameOrigin = frame('/frame')
    checks.firstScript = await sameOrigin.executeJavaScript('firstPrompt === prompt')
    let sender
    page.ipc.once('web-prompt', event => { sender = event.senderFrame })
    checks.sameOrigin = (await ask(sameOrigin, 'prompt("Frame")', 'OK', 'ok')).answer === 'ok'
    checks.frameOwner = sender === sameOrigin
    checks.allowed = (await ask(frame('/allowed'), 'prompt("Allowed")', 'OK', 'ok')).answer === 'ok'
    for (const path of ['/sandbox', '/nested', '/other']) {
      const answer = frame(path).executeJavaScript('prompt("Blocked")')
      checks[path] = await Promise.race([answer, wait(500).then(() => false)]) === null && !sheet()
      if (respond()) respond('Cancel')
    }
    globalThis.__answer = 0
    const says = new URL(base).host + ' says'
    const last = () => globalThis.__prompts.at(-1)
    checks.alert = await run('typeof alert("Sample") === "undefined"') && last().message === says && last().detail === 'Sample' && last().sheet && last().buttons.join() === 'OK'
    checks.confirm = await run('confirm("Yes")') && last().message === says && last().detail === 'Yes' && last().buttons.join() === 'OK,Cancel'
    globalThis.__answer = 1
    checks.decline = await run('confirm("No") === false')
    checks.frameAlert = await sameOrigin.executeJavaScript('alert("Frame"), true') && last().message === says && last().detail === 'Frame'
    // A page cannot push the buttons off the screen or hold up the main process with its text.
    await run('alert("Line\\n".repeat(400))')
    checks.longAlert = last().detail?.split('\n').length === 20 && last().detail.endsWith('…')
    const tall = await ask(page, 'prompt("Line\\n".repeat(400), "x".repeat(3e6))', 'OK')
    checks.longPrompt = tall.info.height < 700 && tall.answer.length === 10240 && tall.info.text.length === 10240
    const box = dialog.showMessageBox
    try {
      const boxes = []
      let stop = false
      dialog.showMessageBox = async (...args) => {
        boxes.push(args.at(-1))
        return { response: 0, checkboxChecked: stop }
      }
      if (dialog.showMessageBox === box) throw Error('Could not isolate page dialogs')
      const other = frame('/other')
      const crossed = await Promise.race([other.executeJavaScript('alert("Cross-origin"), true'), wait(1500)])
      checks.crossOriginAlert = crossed === true && boxes.length === 1 && boxes[0].message === `An embedded page at localhost:${server.address().port} says`
      boxes.length = 0
      const reload = async start => {
        const loaded = new Promise(resolve => page.once('did-finish-load', resolve))
        await start()
        await loaded
      }
      await reload(() => invoke('tab.reload', { tabId }))
      await run('alert(1), alert(2), true')
      checks.offerStop = boxes.length === 2 && !boxes[0].checkboxLabel && boxes[1].checkboxLabel === `Don’t allow ${new URL(base).host} to prompt you again`
      stop = true
      checks.stopAnswer = await run('confirm(3)') === true && boxes.length === 3
      checks.stopped = await run('typeof alert(4) === "undefined" && confirm(5) === false && prompt(6) === null') && boxes.length === 3 && !sheet()
      await reload(() => run('setTimeout(() => location.reload()), true'))
      checks.stoppedReload = await run('confirm(7) === false') && boxes.length === 3
      stop = false
      await reload(() => invoke('tab.reload', { tabId }))
      checks.userReload = await run('confirm(8) === true') && boxes.length === 4 && !boxes[3].checkboxLabel
      // Leaving the page closes its dialog and never answers for the next document.
      let signal
      let release
      dialog.showMessageBox = (...args) => new Promise(resolve => {
        signal = args.at(-1).signal
        release = () => resolve({ response: 0, checkboxChecked: true })
        signal.addEventListener('abort', release)
      })
      run('alert("Open")').catch(() => undefined)
      for (let i = 0; i < 40 && !signal; i++) await wait(50)
      const next = page.loadURL(base)
      await Promise.race([next, wait(3000)])
      checks.leaveCloses = !!signal?.aborted
      release()
      await next
      dialog.showMessageBox = box
      if (dialog.showMessageBox !== box) throw Error('Could not restore page dialogs')
      checks.afterLeave = await run('alert("Next"), true') && last().detail === 'Next'
    } finally {
      dialog.showMessageBox = box
    }
    await require('./wait-for-startup.cjs')('reloaded dialog frames', () => !page.isLoading() && page.mainFrame.frames.length === 4)
    checks.htmlDialog = await run('(()=>{const d=document.querySelector("dialog");d.showModal();d.close("ok");return !d.open && d.returnValue==="ok"})()')
    const pending = run('prompt("Switch tabs")')
    for (let i = 0; i < 40 && !sheet(); i++) await wait(50)
    const appeared = !!sheet()
    const other = await invoke('tab.new', { url: 'about:blank' })
    const dismissed = await Promise.race([pending, wait(1600).then(() => false)])
    checks.backgroundAlert = await run('alert("From another tab"), true') && last().message === says && last().sheet
    checks.dismiss = appeared && dismissed === null && !sheet()
    if (sheet()) respond('Cancel')
    await invoke('tab.activate', { tabId })
    await invoke('tab.close', { tabId: other })
    await wait(400)
    await invoke('peek.open', { url: base + '/preview' })
    await wait(500)
    const previewId = Object.values((await state()).windows)[0].peekTabId
    const preview = webContents.fromId((await state()).tabs[previewId].webContentsId)
    const covered = run('prompt("Behind preview")')
    checks.covered = await Promise.race([covered, wait(550).then(() => false)]) === null && !sheet()
    if (sheet()) respond('Cancel')
    checks.preview = (await ask(preview, 'prompt("Visible preview")', 'OK', 'yes')).answer === 'yes'
    await invoke('overlay.close')
    await wait(400)
    const click = (x, y) => {
      for (const type of ['mouseDown', 'mouseUp']) page.sendInputEvent({ type, x, y, button: 'left', clickCount: 1 })
    }
    const rect = await run('document.querySelector("button").getBoundingClientRect().toJSON()')
    click(Math.round(rect.x + 10), Math.round(rect.y + 10))
    await wait(800)
    const child = webContents.getAllWebContents().find((wc) => wc.getURL() === base + '/login')
    checks.popup = !!child && !!BrowserWindow.fromWebContents(child) && await child.executeJavaScript('innerWidth===440 && innerHeight===380 && !!opener && !window.require && !window.openarc')
    checks.childPrompt = (await ask(child, 'prompt("Popup")', 'OK', 'child')).answer === 'child'
    await run('child.close()')
    await wait(350)
    checks.closed = await run('child.closed')
    const guard = () => run('window.onbeforeunload=e=>{e.preventDefault();e.returnValue=true};true')
    await guard()
    const original = (await state()).tabs[tabId].spaceId
    await run('document.body.appendChild(document.createElement("input")).value = "Unsent draft"')
    const away = await invoke('space.new', { name: 'Other Space' })
    await wait(380)
    const before = globalThis.__prompts.length
    let prevented = false
    page.once('will-prevent-unload', () => { prevented = true })
    await run('location.href = "/background"; true')
    for (let i = 0; i < 40 && !prevented; i++) await wait(50)
    const background = await state()
    checks.backgroundLeave = prevented && globalThis.__prompts.length === before && Object.values(background.windows)[0].activeSpaceId === away &&
      !background.tabs[tabId].loading && background.tabs[tabId].url === base + '/' && page.getURL() === base + '/'
    await invoke('tab.close', { tabId })
    checks.backgroundClose = !!(await state()).tabs[tabId] && globalThis.__prompts.length === before + 1 && globalThis.__prompts.at(-1).message === 'Close this tab?'
    await invoke('space.activate', { spaceId: original })
    await wait(380)
    checks.backgroundDraft = await run('document.querySelector("input")?.value === "Unsent draft"')
    const leave = () => invoke('tab.navigate', { tabId, input: base + '/next' })
    await leave()
    await wait(400)
    checks.stay = page.getURL() === base + '/' && (await state()).tabs[tabId].url === page.getURL() && globalThis.__prompts.at(-1).message === 'Leave site?'
    await invoke('tab.close', { tabId })
    checks.cancelClose = !!(await state()).tabs[tabId] && globalThis.__prompts.at(-1).message === 'Close this tab?'
    globalThis.__answer = 0
    await leave()
    await wait(600)
    checks.leave = page.getURL() === base + '/next'
    click(220, 145)
    await guard()
    await invoke('tab.close', { tabId })
    checks.close = !(await state()).tabs[tabId] && globalThis.__prompts.at(-1).message === 'Close this tab?'
    // A dialog must not outlive the page that opened it.
    const closing = async (wc, shut) => {
      let signal
      let release
      dialog.showMessageBox = (...args) => new Promise(resolve => {
        signal = args.at(-1).signal
        release = () => resolve({ response: 0, checkboxChecked: false })
        signal.addEventListener('abort', release)
      })
      try {
        wc.executeJavaScript('alert("Open")').catch(() => undefined)
        for (let i = 0; i < 40 && !signal; i++) await wait(50)
        if (!signal) throw Error('No dialog to close')
        await shut()
        for (let i = 0; i < 80 && !wc.isDestroyed(); i++) await wait(50)
        await wait(50)
        return wc.isDestroyed() && signal.aborted
      } finally {
        dialog.showMessageBox = box
        release?.()
      }
    }
    const openerId = await invoke('tab.new', { url: base + '/' })
    const opener = webContents.fromId((await state()).tabs[openerId].webContentsId)
    await require('./wait-for-startup.cjs')('dialog page', () => opener.getURL() === base + '/' && !opener.isLoading())
    const at = await opener.executeJavaScript('document.querySelector("button").getBoundingClientRect().toJSON()')
    for (const type of ['mouseDown', 'mouseUp']) opener.sendInputEvent({ type, x: Math.round(at.x + 10), y: Math.round(at.y + 10), button: 'left', clickCount: 1 })
    let popup
    for (let i = 0; i < 60 && !popup; i++) {
      await wait(50)
      popup = webContents.getAllWebContents().find(wc => wc.getURL() === base + '/login' && !wc.isLoading())
    }
    checks.popupCloseDialog = await closing(popup, () => BrowserWindow.fromWebContents(popup).close())
    await invoke('peek.open', { url: base + '/peek' })
    const peekId = Object.values((await state()).windows)[0].peekTabId
    const peek = webContents.fromId((await state()).tabs[peekId].webContentsId)
    for (let i = 0; i < 60 && (peek.isLoading() || peek.getURL() !== base + '/peek'); i++) await wait(50)
    checks.peekCloseDialog = await closing(peek, () => invoke('peek.close'))
    await wait(400)
    checks.tabCloseDialog = await closing(opener, () => invoke('tab.close', { tabId: openerId }))
    const { cleanup, native, until, view } = await require('./fullscreen-window.cjs')(req, 'background')
    try {
      const split = async path => {
        const id = await invoke('tab.new', { url: base + path })
        const wc = await until(async () => {
          const page = webContents.fromId((await state()).tabs[id]?.webContentsId ?? -1)
          return page && view(page) && page.getURL() === base + path && !page.isLoading() && page
        }, 'loaded split pane')
        return { id, wc }
      }
      const sibling = await split('/sibling')
      const owner = await split('/owner')
      const transition = js => Promise.race([owner.wc.executeJavaScript(js, true), wait(6000).then(() => { throw Error('Stuck fullscreen transition') })])
      const challenge = 'fetch("/challenge").then(r => r.status)'
      await invoke('split.add', { tabId: sibling.id, withTabId: owner.id, direction: 'row' })
      await until(() => view(sibling.wc) && view(owner.wc), 'both split panes')
      await invoke('tab.focusPane', { tabId: owner.id })
      await transition('document.documentElement.requestFullscreen()')
      await until(() => native() && !view(sibling.wc), 'sibling hidden by fullscreen')
      const blocked = async (js, expected) => {
        const pending = sibling.wc.executeJavaScript(js)
        const result = await Promise.race([pending, wait(1500).then(() => false)])
        if (!sheet()) {
          if (result === false) throw Error('Hidden split request stalled')
          return result === expected
        }
        respond('Cancel')
        await until(() => !sheet(), 'unexpected sheet dismissed')
        return false
      }
      checks.hiddenSplitPrompt = await blocked('prompt("Hidden pane")', null)
      checks.hiddenSplitLogin = await blocked(challenge, 401)
      await transition('document.exitFullscreen()')
      await until(() => !native() && view(sibling.wc), 'split restored')
      checks.visibleSplitPrompt = (await ask(sibling.wc, 'prompt("Visible pane")', 'OK', 'yes')).answer === 'yes'
      const login = await ask(sibling.wc, challenge, 'Cancel')
      checks.visibleSplitLogin = !!login.info.secure && login.answer === 401
    } finally {
      cleanup()
    }
    return { size: [info.width, info.height], checks, failed: Object.keys(checks).filter((key) => !checks[key]) }
  } finally {
    globalThis.__answer = 1
    if (respond()) respond('Cancel')
    server.close()
  }
}
