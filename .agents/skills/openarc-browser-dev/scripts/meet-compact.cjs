// Mock the Meet origin only inside the disposable profile. No meeting or devices are used.
module.exports = async (req, dir) => {
  const assert = req('node:assert/strict')
  const { app, webContents, BaseWindow } = req('electron')
  if (app.isPackaged || !app.commandLine.hasSwitch('user-data-dir') || !process.env.OA_TEST_WINDOW) throw Error('Isolated instance only')
  const shell = webContents.getAllWebContents().find((w) => w.getURL().includes('view=shell'))
  const win = BaseWindow.getAllWindows().find((w) => w.contentView.children.some((c) => c.webContents === shell))
  globalThis.__testWindowVisibility(win)
  const inv = (...args) => shell.executeJavaScript('window.openarc.invoke(...' + JSON.stringify(args) + ')')
  const wait = (ms) => new Promise((r) => setTimeout(r, ms))
  const until = async (label, read, limit = 5000) => {
    let timer
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(() => reject(Error('Timed out waiting for ' + label)), limit)
    })
    try {
      while (true) {
        const value = await Promise.race([timeout, read()])
        if (value) return value
        await Promise.race([timeout, wait(40)])
      }
    } finally {
      clearTimeout(timer)
    }
  }
  const page = async (id) => webContents.fromId((await inv('state.get')).tabs[id].webContentsId)
  await inv('settings.update', { onboarded: true, warnBeforeQuit: false, autoPip: true })
  const blank = await inv('tab.new', { url: 'openarc://history' })
  const ses = (await page(blank)).session
  const html = `<!doctype html><title>Compact call test</title>
  <body><header><span>4:43 PM</span> | Meeting details</header><div data-participant-id="guest"><video muted autoplay playsinline></video><span>Test participant</span></div>
  <section id="incoming" hidden><div data-participant-id="remote"><video muted autoplay playsinline></video><span>Joining participant</span></div></section>
  <section id="ready"><main><h2>Your meeting's ready</h2><p><b role="button"><i>person_add</i>Add others</b></p><p>meet.google.com/abc-defg-hij</p><b role="button"><i>content_copy</i>Copy joining info</b></main><b role="button" aria-label="Close">x</b></section>
  <section id="admit" role="dialog"><b role="button">Admit</b></section>
  <aside id="chat"><p>meet.google.com/abc-defg-hij</p><b role="button">Add others</b><textarea></textarea></aside><footer></footer>
  <script>
  const css = new CSSStyleSheet()
  css.replaceSync('body{background:#131314;color:white;margin:0;overflow:hidden;font:15px system-ui}header{display:flex;align-items:center;gap:10px;padding:0 20px;height:64px}footer{position:fixed;left:12px;bottom:16px;display:flex;gap:8px;transform:translateX(0);width:max-content}button{border:0;border-radius:22px;background:#333537;font:600 13px system-ui;color:white;width:54px;height:44px}button:first-child{width:40px;background:#222}button:last-child{background:#dc3628}button:nth-child(5){width:26px}div{position:fixed;top:33%;left:16px;right:16px;overflow:hidden;border-radius:12px;transform:translateZ(0)}video{width:100%}div span{position:absolute;bottom:10px;left:10px}')
  document.adoptedStyleSheets=[css]
  css.insertRule('body:has(#incoming:not([hidden])) > div{top:58px}')
  css.insertRule('#incoming div{top:52%;min-height:80px;background:#405443}')
  css.insertRule('.departed{display:none}')
  css.insertRule('#ready{position:fixed;left:34px;top:16px;width:360px;height:355px;background:#202124;z-index:10}')
  css.insertRule('#ready.later{display:none}')
  css.insertRule('#admit{position:fixed;left:20px;top:300px;width:120px;height:40px;background:#444;z-index:11}')
  css.insertRule('#chat{position:fixed;left:150px;top:300px;width:120px;height:90px;overflow:hidden;background:#555;z-index:11}')
  const c=document.createElement('canvas')
  c.width=320;c.height=180
  const ctx=c.getContext('2d')
  ctx.fillStyle='#295266';ctx.fillRect(0,0,320,180)
  ctx.fillStyle='#e4f5ef';ctx.font='600 22px system-ui';ctx.fillText('Test video',102,95)
  document.querySelector('video').srcObject=c.captureStream(24)
  const incoming=document.querySelector('#incoming')
  const remote=incoming.querySelector('video')
  remote.srcObject=document.querySelector('video').srcObject
  const labels=['Ask Gemini','Turn off microphone','Turn off camera','Present now','More options','Leave call']
  window.presses=[]
  for(const [index,name] of labels.entries()){
    const b=document.createElement('button')
    b.setAttribute('aria-label',name)
    b.textContent=['✦','Mic','Cam','Share','⋮','End'][index]
    b.onclick=()=>presses.push(name)
    document.querySelector('footer').append(b)
  }
  window.keys=0
  document.addEventListener('keydown',async e=>{
    if(!e.shiftKey||e.key!=='M'||e.code!=='KeyM'||e.keyCode!==77)return
    keys++
    if(!window.shortcut)return
    const view=await documentPictureInPicture.requestWindow({width:300,height:528})
    view.document.body.textContent='Meet shortcut response'
  })
  </script>`
  const url = 'https://meet.google.com/abc-defg-hij'
  ses.protocol.handle('https', (r) => new Response(html, { headers: { 'Content-Type': 'text/html; charset=utf-8', 'Content-Security-Policy': "require-trusted-types-for 'script';style-src 'self'" } }))
  try {
    const id = await inv('tab.new', { url })
    const wc = await page(id)
    const panel = () => BaseWindow.getAllWindows().find((w) => w.contentView.children.some((c) => c.webContents?.getURL().includes('view=pip')))
    const activate = (tabId) => inv('tab.activate', { tabId })
    const attached = (w, page) => w?.contentView.children.some(v => v.webContents === page && v.getVisible())
    const compact = () => wc.executeJavaScript('!!document.querySelector("footer button:last-child[data-oa-meet-panel]")')
    const state = () =>
      wc.executeJavaScript(`({
      size:[innerWidth,innerHeight],clock:document.querySelector('header').checkVisibility({visibilityProperty:true}),
      buttons:[...document.querySelectorAll('button')].map(b=>{
        const {left,top,right,bottom,width,height}=b.getBoundingClientRect()
        return {left,top,right,bottom,width,height,hit:document.elementFromPoint(left+width/2,top+height/2)===b}
      }),keys,styles:document.adoptedStyleSheets.length,marked:document.querySelectorAll('[data-oa-meet-panel]').length
    })`)
    const overlays = () => wc.executeJavaScript(`(() => {
      const shown = q => [...document.querySelectorAll(q)].some(n => n.checkVisibility({ visibilityProperty: true }))
      const hit = (x, y) => document.elementFromPoint(x, y)?.closest('section,aside,header,video')
      return { ready: shown('#ready,#ready *'), blocked: hit(150, 200)?.id === 'ready', admit: hit(80, 320)?.id === 'admit', chat: hit(210, 310)?.id === 'chat', clock: shown('header') }
    })()`)
    const shot = async (name) => req('fs').writeFileSync(dir + '/' + name + '.png', (await wc.capturePage()).toPNG())
    await until('Meet toolbar', () => attached(win, wc) && wc.getURL() === url && !wc.isLoadingMainFrame() && wc.executeJavaScript('document.querySelectorAll("footer button").length === 6 && innerWidth > 0'))
    const result = { before: await state(), overlaysBefore: await overlays() }
    await wc.executeJavaScript('window.shareControl = document.querySelector("footer button:nth-child(4)"); shareControl.remove()')
    await activate(blank)
    await until('live compact toolbar', () => panel()?.isVisible() && attached(panel(), wc) && compact())
    await wc.executeJavaScript('document.querySelector("footer button:nth-child(4)").before(shareControl)')
    await until('late presentation control in toolbar', () => wc.executeJavaScript('shareControl.dataset.oaMeetPanel === "action2"'))
    await wait(500) // Let the panel finish sliding in before sending mouse events.
    result.compact = await state()
    await shot('compact')
    result.overlays = await overlays()
    const clean = { ready: false, blocked: false, admit: true, chat: true, clock: false }
    // Meet can mount the card after the call moves, fill in its link last or reveal an existing one.
    result.late = await wc.executeJavaScript(`new Promise(resolve => {
      const card = document.querySelector('#ready')
      card.remove()
      setTimeout(() => {
        const next = card.cloneNode(true)
        delete next.dataset.oaMeetPanel
        const link = next.querySelectorAll('p')[1]
        link.textContent = ''
        document.querySelector('footer').before(next)
        setTimeout(() => { link.textContent = 'meet.google.com/abc-defg-hij'; setTimeout(resolve, 150) }, 150)
      }, 100)
    })`).then(overlays)
    result.revealed = await wc.executeJavaScript(`new Promise(resolve => {
      const next = document.querySelector('#ready').cloneNode(true)
      delete next.dataset.oaMeetPanel
      next.className = 'later'
      document.querySelector('#ready').replaceWith(next)
      setTimeout(() => { next.className = ''; setTimeout(resolve, 150) }, 150)
    })`).then(overlays)
    const { buttons, size } = result.compact
    const solo = () => wc.executeJavaScript('!!document.querySelector("video[data-oa-meet-panel]")')
    assert.equal(await solo(), true)
    await wc.executeJavaScript('remote.hidden = true; incoming.hidden = false')
    await until('existing camera-off tile joins the grid', async () => !(await solo()))
    await wc.executeJavaScript('incoming.className = "departed"')
    await until('solo participant after departure', solo)
    await wc.executeJavaScript('remote.hidden = false; incoming.className = ""')
    await until('both videos in site grid', async () => !(await solo()) && await wc.executeJavaScript(`(() => {
      const first = document.querySelector('video').getBoundingClientRect()
      const second = remote.getBoundingClientRect()
      return remote.videoWidth > 0 && first.height > 0 && first.bottom < second.top && second.bottom < innerHeight - 52
    })()`))
    assert.deepEqual((await state()).buttons, buttons)
    await shot('compact-participants')
    await wc.executeJavaScript('incoming.hidden = true')
    await until('solo view after remote video leaves', solo)
    for (const b of buttons) {
      for (const type of ['mouseDown', 'mouseUp']) wc.sendInputEvent({ type, x: Math.round(b.left + b.width / 2), y: Math.round(b.top + b.height / 2), button: 'left', clickCount: 1 })
    }
    await until('six call controls', () => wc.executeJavaScript('presses.length >= 6'))
    result.clicks = await wc.executeJavaScript('presses')
    await wc.executeJavaScript(`{
      const b=document.querySelector('button:last-child')
      const next=document.createElement('button')
      next.setAttribute('aria-label','Leave call')
      next.textContent='End'
      b.replaceWith(next)
    }`)
    await until('replacement leave control', compact)
    result.replaced = await state()
    await activate(id)
    await until('restored live toolbar', async () => {
      if (panel() || !attached(win, wc)) return false
      const restored = await state()
      return !restored.marked && restored.size.every((n, i) => n === result.before.size[i])
    })
    result.restored = await state()
    result.overlaysRestored = await overlays()
    await wc.executeJavaScript('window.shortcut=true')
    await activate(blank)
    const site = await until('rendered Meet shortcut document', async () => {
      const child = webContents.getAllWebContents().find(w => w.getURL().startsWith('blob:https://meet.google.com/'))
      return child && panel()?.isVisible() && attached(panel(), child) && await child.executeJavaScript('!!document.body?.textContent') && child
    })
    result.shortcut = await site.executeJavaScript('[document.body.textContent,document.querySelectorAll("[data-oa-meet-panel]").length]')
    await activate(id)
    await until('Meet shortcut panel closed', () => !panel() && site.isDestroyed() && attached(win, wc))
    await wait(1100)
    result.closed = !panel()
    req('fs').writeFileSync(dir + '/measure.json', JSON.stringify(result))
    assert.equal(result.shortcut?.[0], 'Meet shortcut response')
    assert.equal(result.shortcut?.[1], 0)
    assert.ok(result.closed)
    assert.deepEqual(result.overlaysBefore, { ready: true, blocked: true, admit: true, chat: true, clock: true })
    assert.deepEqual(result.overlays, clean, 'meeting ready card over the call')
    assert.deepEqual(result.late, clean, 'card mounted after the call moved')
    assert.deepEqual(result.revealed, clean, 'card revealed after the call moved')
    assert.deepEqual(result.overlaysRestored, result.overlaysBefore)
    assert.equal(result.restored.marked, 0)
    assert.equal(result.restored.styles, result.before.styles)
    assert.equal(result.compact.clock, false)
    assert.equal(result.restored.clock, true)
    assert.deepEqual(result.restored.buttons, result.before.buttons)
    assert.equal(result.compact.keys, 1)
    assert.deepEqual(size, [292, 461])
    assert.equal(buttons[5].right, 283)
    assert.deepEqual(result.replaced.buttons, buttons)
    assert.deepEqual(result.clicks, ['Ask Gemini', 'Turn off microphone', 'Turn off camera', 'Present now', 'More options', 'Leave call'])
    assert.ok(buttons.every((b) => b.left >= 0 && b.right <= size[0] && b.top >= 0 && b.bottom <= size[1] && b.hit))
    return { checks: { compactControls: true, participantVisibility: true, meetingReadyCard: true }, failed: [], size, leave: buttons[5], clicks: result.clicks, shortcut: result.shortcut, closed: result.closed }
  } finally {
    ses.protocol.unhandle('https')
  }
}
