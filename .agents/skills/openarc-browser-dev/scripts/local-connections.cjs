// Serve a synthetic HTTPS origin through CDP. The only network listener is our own loopback server.
module.exports = async (req) => {
  const { app, webContents } = req('electron')
  if (app.isPackaged || !process.env.OA_TEST_WINDOW || !app.commandLine.hasSwitch('user-data-dir')) throw Error('Isolated Electron only')
  const view = name => webContents.getAllWebContents().find(w => w.getURL().includes('view=' + name))
  const invoke = (...args) => view('shell').executeJavaScript('window.openarc.invoke(...' + JSON.stringify(args) + ')')
  const wait = ms => new Promise(resolve => setTimeout(resolve, ms))
  const until = async (fn, name) => {
    for (let i = 0; i < 80; i++) {
      const result = await fn()
      if (result) return result
      await wait(60)
    }
    throw Error('Timed out waiting for ' + name)
  }
  const checks = {}
  let hits = 0
  const server = req('node:http').createServer((q, r) => {
    if (q.url === '/check') hits++
    r.writeHead(200, { 'Content-Type': 'text/html', 'Access-Control-Allow-Origin': '*', 'Cache-Control': 'no-store' })
    r.end('local')
  })
  await new Promise(done => server.listen(0, '127.0.0.1', done))
  const url = 'http://127.0.0.1:' + server.address().port
  const origin = 'https://access.invalid'
  let page
  try {
    const id = await invoke('tab.new', { url })
    page = await until(async () => webContents.fromId((await invoke('state.get')).tabs[id].webContentsId), 'tab')
    await until(() => page.getURL().startsWith(url) && !page.isLoading(), 'local page')
    const run = expr => page.executeJavaScript(expr, true)
    const ui = expr => view('overlay').executeJavaScript(expr)
    await ui('window.openarc.on("overlay", value => { window.currentPrompt = value?.permission?.requestId ?? null }); true')
    const choose = async text => {
      await until(() => ui('!!window.currentPrompt && document.querySelectorAll("button").length > 0'), 'active permission')
      await until(() => ui(`(() => {
        const b = [...document.querySelectorAll('button')].find(b => b.innerText.trim() === ${JSON.stringify(text)})
        b?.click()
        return !!b
      })()`), text)
      await wait(300)
    }
    const fetchLocal = (count = 1) => run(`(() => {
      window.answers = []
      for (let i = 0; i < ${count}; i++) {
        fetch("${url}/check").then(r => r.text()).then(t => answers.push(t), () => answers.push("blocked"))
      }
    })()`)
    const result = count => until(() => run('answers.length === ' + count + ' && answers.join()'), 'fetch response')
    const prompt = () => until(() => ui('!!window.currentPrompt && document.body.innerText.includes("Connect to apps running on this device")'), 'loopback prompt')
    const set = (permission, setting) => invoke('browser.setPermission', { origin, permission, setting })
    await fetchLocal()
    checks.sameOrigin = await result(1) === 'local' && hits === 1
    page.debugger.attach()
    page.debugger.on('message', (_, method, params) => {
      if (method !== 'Fetch.requestPaused') return
      void page.debugger.sendCommand('Fetch.fulfillRequest', {
        requestId: params.requestId, responseCode: 200, responseHeaders: [{ name: 'Content-Type', value: 'text/html' }],
        body: Buffer.from('<title>Local connection test</title>').toString('base64')
      })
    })
    await page.debugger.sendCommand('Fetch.enable', { patterns: [{ urlPattern: origin + '/*' }] })
    await page.loadURL(origin + '/')
    await set('local-network', 'allow')
    await fetchLocal(2)
    await prompt()
    checks.noEarlyConnection = hits === 1
    const stale = await ui('window.currentPrompt')
    await choose('Block')
    checks.coalescedBlock = await result(2) === 'blocked,blocked' && hits === 1
    await fetchLocal()
    checks.rememberedBlock = await result(1) === 'blocked' && hits === 1
    await set('loopback-network', 'ask')
    await fetchLocal()
    await prompt()
    checks.singlePrompt = await ui('document.body.innerText.split("Connect to apps").length === 2')
    await ui('window.openarc.invoke("permission.respond", {requestId:' + JSON.stringify(stale) + ',allow:true,remember:true})')
    checks.staleResponseIgnored = hits === 1 && await ui('!!window.currentPrompt')
    await choose('Allow')
    checks.allow = await result(1) === 'local' && hits === 2
    await fetchLocal()
    checks.rememberedAllow = await result(1) === 'local' && hits === 3
    await set('loopback-network', 'block')
    await fetchLocal()
    checks.revoke = await result(1) === 'blocked' && hits === 3
    await set('loopback-network', 'ask')
    await fetchLocal(2)
    await prompt()
    const revoked = await ui('window.currentPrompt')
    await set('loopback-network', 'block')
    checks.revokedPending = await until(() => ui('window.currentPrompt === null'), 'dismissal on block') &&
      await result(2) === 'blocked,blocked' && hits === 3
    await set('loopback-network', 'ask')
    await ui('window.openarc.invoke("permission.respond", {requestId:' + JSON.stringify(revoked) + ',allow:true,remember:true})')
    await fetchLocal()
    await prompt()
    checks.revokedAnswerIgnored = await ui('window.currentPrompt') !== revoked && hits === 3
    await page.loadURL(url + '/next')
    checks.navigation = await until(() => ui('window.currentPrompt === null'), 'dismissal') && hits === 3
    return { checks, hits, failed: Object.keys(checks).filter(k => !checks[k]) }
  } finally {
    if (page && !page.isDestroyed() && page.debugger.isAttached()) page.debugger.detach()
    server.close()
    server.closeAllConnections()
  }
}
