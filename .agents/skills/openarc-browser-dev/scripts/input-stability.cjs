// Sample every animation frame while typing over a selected host completion in a disposable instance.
module.exports = async (req, dir) => {
  const { app, webContents } = req('electron')
  if (app.isPackaged || !app.commandLine.hasSwitch('user-data-dir') || !process.env.OA_TEST_WINDOW) throw Error('Requires an isolated development instance')
  const view = (name) => webContents.getAllWebContents().find(w => w.getURL().includes('view=' + name))
  const shell = view('shell')
  const bar = view('overlay')
  const act = (...args) => shell.executeJavaScript('window.openarc.invoke(...' + JSON.stringify(args) + ')')
  const read = (code) => bar.executeJavaScript(code)
  const wait = (ms) => new Promise(resolve => setTimeout(resolve, ms))
  const until = async (check, label) => {
    for (let i = 0; i < 150; i++) {
      if (await check()) return
      await wait(50)
    }
    throw Error('Timed out waiting for ' + label)
  }
  if (Object.keys((await act('state.get')).tabs).length) throw Error('Start with no tabs')
  await act('settings.update', { searchSuggestions: false })
  const id = await act('tab.new', { url: 'about:blank' })
  const ses = webContents.fromId((await act('state.get')).tabs[id].webContentsId).session
  const host = 'localhost:3000'
  ses.protocol.handle('http', request => {
    const title = new URL(request.url).port === '30001' ? 'Other Project' : 'Sample Project'
    return new Response('<title>' + title + '</title><body>Local fixture</body>', { headers: { 'Content-Type': 'text/html' } })
  })
  bar.setBackgroundThrottling(false)
  const checks = {}
  try {
    const project = 'http://' + host + '/examples'
    const exact = await act('tab.new', { url: project })
    await wait(700)
    await act('command.run', { id: 'tab.new' })
    await wait(400)
    await read('document.querySelector("input").focus()')
    await bar.insertText('lo')
    await wait(400)
    // An occluded overlay may wait for a compositor frame before its entrance animation runs.
    await require('./capture-view.cjs')(bar)
    await wait(300)
    const expected = [host, 2, host.length]
    checks.warm = await read(`(() => {
      const el = document.activeElement
      const sample = () => [el.value, el.selectionStart, el.selectionEnd]
      const frames = []
      const edits = []
      const input = (e) => edits.push(e.target.value)
      document.addEventListener('input', input, true)
      let handle
      const frame = () => {
        frames.push([edits.length, ...sample(), el === document.activeElement, el === document.querySelector('input') && el.checkVisibility({opacityProperty:true,visibilityProperty:true})])
        handle = requestAnimationFrame(frame)
      }
      frame()
      window.finishTyping = () => {
        cancelAnimationFrame(handle)
        document.removeEventListener('input', input, true)
        delete window.finishTyping
        return {frames, edits}
      }
      return JSON.stringify(sample()) === JSON.stringify(${JSON.stringify(expected)})
    })()`)
    const letters = 'calhost'
    for (const letter of letters) {
      await bar.insertText(letter)
      await read('new Promise(resolve => requestAnimationFrame(() => resolve(true)))')
      await wait(35)
    }
    await wait(200)
    if (dir) req('node:fs').writeFileSync(dir + '/prefix.png', await require('./capture-view.cjs')(bar))
    const rows = () => read(`[...document.querySelectorAll('[data-cmd-index]')].map(el => el.innerText)`)
    const completing = await rows()
    checks.localRows = completing.length === 2 && completing[0].includes('Switch to Tab') && completing[1] === 'localhost'
    // First delete dismisses the selected suffix, second removes the last typed letter.
    for (let i = 0; i < 2; i++) {
      await read('document.execCommand("delete")')
      await wait(110)
      if (!i) checks.directAfterDismiss = (await rows())[0] === 'localhost'
    }
    for (const letter of 'xyz') await bar.insertText(letter)
    await wait(250)
    const { frames, edits } = await read('window.finishTyping()')
    if (dir) req('node:fs').writeFileSync(dir + '/frames.json', JSON.stringify({ frames, edits }))
    const typing = frames.filter(([step]) => step > 0 && step <= letters.length)
    const flashes = typing.filter(([step, value]) => value !== host)
    checks.coverage = new Set(typing.map(([step]) => step)).size === letters.length
    checks.prefix = edits.slice(0, letters.length).every((v, i) => v === host.slice(0, i + 3))
    checks.continuous = !flashes.length
    checks.selection = typing.every(([step, , start, end]) => start === step + 2 && end === host.length)
    checks.focus = frames.every(([, , , , focus]) => focus)
    checks.sameInput = frames.every(([, , , , , visible]) => visible)
    checks.dismiss = edits[7] === 'localhost' && edits[8] === 'localhos' && frames.filter(([step]) => step === 8 || step === 9).every(([step, value, start, end]) => value === edits[step - 1] && start === value.length && end === start)
    checks.diverge = frames.at(-1)?.[1] === 'localhosxyz'
    // Arc keeps completing through a partial localhost port, then promotes the complete address.
    for (const value of ['localhost:', 'localhost:3', 'localhost:30', 'localhost:300', host]) {
      await read('document.querySelector("input").select()')
      await bar.insertText(value)
      await wait(180)
      checks['port' + value.length] = await read(`(() => {
        const el = document.activeElement
        const row = document.querySelector('[data-cmd-index="0"]').innerText
        return el.value === 'localhost:3000' && el.selectionStart === ${value.length} && el.selectionEnd === el.value.length &&
          document.querySelectorAll('[data-cmd-index]').length === ${value !== host ? 2 : 3} &&
          (row.includes('Switch to Tab') === ${value !== host})
      })()`)
    }
    // Fill both row limits with newer pages on a port that starts with the complete one.
    await act('overlay.close')
    const longer = []
    for (let i = 0; i < 8; i++) longer.push(await act('tab.new', { url: 'http://localhost:30001/page' + i }))
    await until(async () => {
      const { tabs } = await act('state.get')
      return longer.every(id => tabs[id]?.title === 'Other Project' && !tabs[id].loading)
    }, 'longer-port pages')
    for (const limit of [5, 15]) {
      const results = await act('search.query', { text: host, limit })
      checks['exactTab' + limit] = results[0]?.kind === 'url' && results[1]?.kind === 'search' && results[2]?.tabId === exact
    }
    await act('command.run', { id: 'tab.new' })
    await until(() => read('document.activeElement?.matches("input[role=combobox]") && !document.activeElement.value'), 'fresh Command Bar')
    await bar.insertText('localhost:300')
    await until(() => read('document.activeElement.value === "localhost:30001" && document.activeElement.selectionStart === 13'), 'partial port')
    await bar.insertText('0')
    checks.completePortImmediately = await read('document.activeElement.value === "localhost:3000"')
    await until(async () => (await rows())[2]?.includes('Sample Project'), 'exact tab after lookup')
    checks.completePort = (await rows())[0] === host && await read('document.activeElement.value === "localhost:3000"')
    const before = await act('state.get')
    await read('document.activeElement.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }))')
    await until(async () => {
      const after = await act('state.get')
      const id = Object.values(after.windows)[0].focusedTabId
      return !before.tabs[id] && after.tabs[id]?.url === 'http://' + host + '/'
    }, 'new tab at the exact port')
    checks.directNavigation = (await act('state.get')).tabs[exact]?.url === project
    // Commit the suggested port and immediately press Return, before another
    // history read can change the first result. The old tab has a deeper path.
    const prior = await act('state.get')
    await act('command.run', { id: 'tab.new' })
    await until(() => read('document.activeElement?.matches("input[role=combobox]") && !document.activeElement.value'), 'next picker')
    await bar.insertText('localhost:300')
    await until(() => read('document.activeElement.value === "localhost:30001" && document.activeElement.selectionStart === 13'), 'suggested port')
    bar.debugger.attach()
    try {
      for (const [key, windowsVirtualKeyCode] of [['ArrowRight', 39], ['Enter', 13]]) {
        for (const type of ['rawKeyDown', 'keyUp']) await bar.debugger.sendCommand('Input.dispatchKeyEvent', { type, key, code: key, windowsVirtualKeyCode })
      }
    } finally {
      bar.debugger.detach()
    }
    await until(async () => {
      const after = await act('state.get')
      const id = Object.values(after.windows)[0].focusedTabId
      return !prior.tabs[id] && after.tabs[id]?.url === 'http://localhost:30001/' && after.tabs[id].title === 'Other Project'
    }, 'accepted port in a new tab')
    const after = await act('state.get')
    checks.acceptedPort = longer.every(id => after.tabs[id].url === prior.tabs[id].url) && after.tabs[exact].url === project
    return { checks, failed: Object.keys(checks).filter(k => !checks[k]), frames: frames.length, flashes: flashes.length, firstFlash: flashes[0], edits }
  } finally {
    ses.protocol.unhandle('http')
  }
}
