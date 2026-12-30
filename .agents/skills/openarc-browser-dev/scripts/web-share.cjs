// Local origins only. Intercept ShareMenu in a disposable process before making any share request.
module.exports = async req => {
  const { app, webContents, ShareMenu } = req('electron')
  if (app.isPackaged || !process.env.OA_TEST_WINDOW || !app.commandLine.hasSwitch('user-data-dir')) throw Error('Use an isolated development instance')
  const shell = webContents.getAllWebContents().find(w => w.getURL().includes('view=shell'))
  const invoke = (...args) => shell.executeJavaScript('window.openarc.invoke(...' + JSON.stringify(args) + ')')
  const state = () => invoke('state.get')
  if (Object.keys((await state()).tabs).length) throw Error('Start with a fresh profile')
  let calls = 0
  const original = ShareMenu.prototype.popup
  const stub = options => {
    calls++
    setTimeout(() => options.callback(), 75)
  }
  let allowed = false
  const server = req('node:http').createServer((request, res) => {
    if (request.url === '/forbidden' || (request.url === '/toggle' && !allowed)) res.setHeader('Permissions-Policy', 'camera=(self), web-share=()')
    if (request.url === '/self') res.setHeader('Permissions-Policy', 'web-share=(self)')
    if (request.url === '/foreign') res.setHeader('Permissions-Policy', 'web-share=("https://elsewhere.invalid")')
    if (request.url === '/redirect') return res.writeHead(302, { Location: '/forbidden' }).end()
    if (request.url === '/blocked-redirect') return res.writeHead(302, { Location: '/self', 'Permissions-Policy': 'web-share=()' }).end()
    if (request.url === '/cancel') return res.writeHead(204, { 'Permissions-Policy': 'web-share=()' }).end()
    res.writeHead(200, { 'Content-Type': 'text/html', 'Cache-Control': 'no-store' })
    res.end(`<!doctype html><title>Local sharing</title><base href="/article/">
      <button id="send" style="margin:50px;width:120px;height:42px">Share</button>
      <script>
        const send = async data => {
          let result
          try { result = navigator.share(data) } catch (e) { return 'sync ' + e.name }
          try {
            await result
            return 'ok'
          } catch (e) { return e.name }
        }
        document.querySelector('#send').onclick = async () => {
          window.answers = await Promise.all([send({url:'chapter'}),send({text:'duplicate'})])
          window.after = await send({text:'already used'})
        }
      </script>`)
  })
  let page
  const checks = {}
  const waits = ms => new Promise(resolve => setTimeout(resolve, ms))
  const until = async (read, label) => {
    for (let i = 0; i < 150; i++) {
      const value = await read()
      if (value) return value
      await waits(35)
    }
    throw Error('Timed out waiting for ' + label)
  }
  try {
    ShareMenu.prototype.popup = stub
    if (ShareMenu.prototype.popup !== stub) throw Error('Cannot intercept native share')
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
    const origin = 'http://127.0.0.1:' + server.address().port
    const id = await invoke('tab.new', { url: origin + '/' })
    page = await until(async () => webContents.fromId((await state()).tabs[id]?.webContentsId ?? -1), 'tab')
    const run = (js, gesture = false) => page.executeJavaScript(js, gesture)
    const ready = () => until(() => page.getURL().startsWith(origin) && !page.isLoadingMainFrame() && run('typeof send === "function"'), 'page')
    const visit = async path => {
      await page.loadURL(origin + path)
      await ready()
    }
    const canShare = () => run('navigator.canShare({text:"hello"})')
    await ready()
    checks.withoutGesture = await run('send({text:"hello"})') === 'NotAllowedError'
    checks.valid = await run('["", "./chapter", "https://example.test"].every(url => navigator.canShare({url}))')
    checks.empty = await run('navigator.canShare({title:""}) && !navigator.canShare({}) && !navigator.canShare({unknown:true})')
    checks.invalid = await run('["http://[", "data:,a", "file:///x", "mailto:example@example.test"].every(url => !navigator.canShare({url,text:"test"}))')
    checks.files = await run('!navigator.canShare({files:[new File(["sample"],"example.txt")]})')
    checks.invalidPromise = await run('send({url:"http://["})', true) === 'TypeError'
    checks.invalidConsumesGesture = await run('send({text:"try again"})') === 'NotAllowedError'
    await visit('/self')
    checks.oversize = await run('send({title:"a".repeat(16385)})', true) === 'NotAllowedError'
    checks.noNativeForInvalid = calls === 0
    page.debugger.attach('1.3')
    await require('./capture-view.cjs')(page)
    const click = async () => {
      await run('window.answers = window.after = null')
      for (const type of ['mousePressed', 'mouseReleased']) await page.debugger.sendCommand('Input.dispatchMouseEvent', { type, x: 84, y: 74, button: 'left', clickCount: 1 })
      return until(() => run('window.after && [...window.answers, window.after].join()'), 'share responses')
    }
    checks.onePerGesture = await click() === 'ok,InvalidStateError,NotAllowedError' && calls === 1
    checks.secondGesture = await click() === 'ok,InvalidStateError,NotAllowedError' && calls === 2
    const delivered = calls
    await visit('/forbidden')
    checks.policyBlock = !(await canShare()) && await run('send({text:"forbidden"})', true) === 'NotAllowedError' && calls === delivered
    await run('history.pushState({}, "", "/changed")')
    checks.sameDocument = !(await canShare())
    await visit('/foreign')
    checks.otherOrigin = !(await canShare())
    await visit('/blocked-redirect')
    checks.finalAllowed = await canShare()
    await page.loadURL(origin + '/cancel').catch(() => {})
    checks.cancelled = await canShare()
    await visit('/redirect')
    checks.finalBlocked = !(await canShare())
    await visit('/toggle#hash')
    checks.hash = !(await canShare())
    allowed = true
    let reloaded = false
    page.once('did-finish-load', () => { reloaded = true })
    page.reloadIgnoringCache()
    await until(() => reloaded, 'reload')
    checks.refresh = await canShare()
    return { checks, calls, failed: Object.keys(checks).filter(k => !checks[k]) }
  } finally {
    ShareMenu.prototype.popup = original
    if (page && !page.isDestroyed() && page.debugger.isAttached()) page.debugger.detach()
    server.close()
    server.closeAllConnections()
  }
}
