// Mock the Meet origin only inside the disposable profile. No meeting or devices are used.
module.exports = async (req, dir) => {
  const assert = req('node:assert/strict')
  const { app, webContents, BaseWindow } = req('electron')
  if (app.isPackaged || !app.commandLine.hasSwitch('user-data-dir') || !process.env.OA_TEST_WINDOW) throw Error('Isolated instance only')
  const shell = webContents.getAllWebContents().find((w) => w.getURL().includes('view=shell'))
  const win = BaseWindow.getAllWindows().find((w) => w.contentView.children.some((c) => c.webContents === shell))
  const visibility = globalThis.__testWindowVisibility(win)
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
  const html = `<!doctype html><title>Test call</title>
<body style="background:#202124">
<main></main><script>
let count=0
function feed(name,color){
 const wrap=document.createElement('div')
 wrap.dataset.participantId=name
 if(name==='You')wrap.dataset.isSelf='true'
 wrap.setAttribute('aria-label',name)
 const c=document.createElement('canvas')
 c.width=320;c.height=180
 const ctx=c.getContext('2d')
 const draw=()=>{
 ctx.fillStyle=color;ctx.fillRect(0,0,320,180)
 ctx.fillStyle='white';ctx.font='bold 25px system-ui';ctx.fillText(name,24,75)
 ctx.fillRect(25,105,++count%265,6)
 requestAnimationFrame(draw)
 }
 draw()
 const v=document.createElement('video')
 v.srcObject=c.captureStream(24)
 v.muted=true; v.autoplay=true;v.playsInline=true
 v.style.width="100%";wrap.style.width="49%";wrap.style.display="inline-block";wrap.append(v);document.querySelector("main").append(wrap)
}
feed('You','#155172')
feed('Guest','#6d3459')
for(const title of ['Turn off microphone','Turn off camera','Leave call']){
 const b=document.createElement('button')
 b.setAttribute('aria-label',title)
 b.textContent=title
 b.onclick=()=>{window.pressed=title;b.setAttribute('aria-label',b.getAttribute('aria-label')===title?'Turn on microphone':title)}
 document.querySelector("main").append(b)
}
</script>`
  const url = 'https://meet.google.com/abc-defg-hij'
  ses.protocol.handle('https', (r) =>
    r.url === url || r.url === 'https://video.example.test/'
      ? new Response(html, {
          headers: {
            'Content-Type': 'text/html',
            'Content-Security-Policy': "require-trusted-types-for 'script'; style-src 'self'; frame-ancestors 'none'",
            'Cross-Origin-Opener-Policy': 'same-origin'
          }
        })
      : new Response('', { status: 404 })
  )
  try {
    const id = await inv('tab.new', { url })
    const wc = await page(id)
    const feeds = contents => contents.executeJavaScript('document.querySelectorAll("video").length === 2 && [...document.querySelectorAll("video")].every(v => v.videoWidth > 0)')
    await until('two Meet feeds', () => wc.getURL() === url && !wc.isLoadingMainFrame() && feeds(wc))
    const result = { source: await wc.executeJavaScript('[document.title,document.querySelectorAll("video").length,typeof documentPictureInPicture]') }
    const child = () => webContents.getAllWebContents().find((w) => w.getURL().startsWith('blob:https://'))
    const panel = () => BaseWindow.getAllWindows().find((w) => w.contentView.children.some((c) => c.webContents?.getURL().includes('view=pip')))
    const attached = (w, contents) => w?.contentView.children.some((c) => c.webContents === contents)
    const switchTo = (tabId) => inv('tab.activate', { tabId })
    const visible = contents => !!contents && panel()?.isVisible() && attached(panel(), contents)
    const live = () => visible(wc) && !child()
    const restored = () => !panel() && attached(win, wc)
    const measure = async (contents, name) => {
      await until(name + ' video frames', () => visible(contents) && feeds(contents))
      // Measure input latency after the 430 ms slide, without changing its 250 ms budget.
      await wait(500)
      assert.ok(panel()?.isVisible() && panel().isVisibleOnAllWorkspaces() && attached(panel(), contents), name)
      const frames = await contents.executeJavaScript('[...document.querySelectorAll("video")].map(v=>[v.videoWidth,v.currentTime])')
      assert.equal(frames.length, 2)
      const times = []
      for (let i = 0; i < 6; i++) {
        const point = await contents.executeJavaScript(`(()=>{
          const b=document.querySelector('button'),r=b.getBoundingClientRect(),label=b.getAttribute('aria-label')
          window.timeToUpdate=new Promise(resolve=>{
            b.addEventListener('mousedown',()=>{
              const t=performance.now()
              const frame=()=>{
                if(b.getAttribute('aria-label')!==label||performance.now()-t>1600)resolve(performance.now()-t)
                else requestAnimationFrame(frame)
              }
              requestAnimationFrame(frame)
            },{once:true})
            setTimeout(()=>resolve(-1),2000)
          })
          return {x:Math.round(r.x+r.width/2),y:Math.round(r.y+r.height/2)}
        })()`)
        for (const type of ['mouseDown', 'mouseUp']) contents.sendInputEvent({ type, ...point, button: 'left', clickCount: 1 })
        times.push(await contents.executeJavaScript('window.timeToUpdate'))
        await wait(85 + i * 26)
      }
      assert.ok(
        times.every((t) => t >= 0 && t < 250),
        JSON.stringify(times)
      )
      const later = await contents.executeJavaScript('[...document.querySelectorAll("video")].map(v=>v.currentTime)')
      assert.ok(frames.every(([width, t], i) => width === 320 && later[i] > t))
      req('fs').writeFileSync(dir + '/' + name + '.png', (await contents.capturePage()).toPNG())
      return times.map(Math.round)
    }
    const install = async (content) =>
      content.executeJavaScript(`(()=>{
      documentPictureInPicture.addEventListener('enter',e=>{window.typed=e instanceof DocumentPictureInPictureEvent&&e.window===documentPictureInPicture.window})
      navigator.mediaSession.setActionHandler('enterpictureinpicture',async details=>{
        window.received=details
        if (details.enterPictureInPictureReason!=='contentoccluded') return
        try{
          await new Promise(resolve=>setTimeout(resolve,400))
          const w=await documentPictureInPicture.requestWindow({width:380,height:420,disallowReturnToOpener:location.hostname!=='meet.google.com',preferInitialWindowPlacement:true})
          const body=w.document.body
          const mount=w.document.createElement('div')
          mount.style.height='100vh'
          const control=w.document.createElement('button')
          control.hidden=true
          control.textContent='Still loading'
          mount.append(control)
          body.append(mount)
          await new Promise(resolve=>setTimeout(resolve,1050))
          mount.remove()
          body.style.background='#053d34'
          const label=w.document.createElement('h2')
          label.textContent='Site-owned meeting'
          label.style.color='white'
          body.append(label)
          const main=document.querySelector('main')
          body.append(main)
          w.addEventListener('pagehide',()=>document.body.append(main))
        }catch(e){window.failure=e.message}
      })
      return true
    })()`)
    await switchTo(blank)
    await until('live Meet fallback', live)
    assert.ok(!child())
    result.live = await measure(wc, 'live')
    await switchTo(id)
    await until('return from live fallback', restored)
    assert.ok(!panel() && attached(win, wc))
    await install(wc)
    await switchTo(blank)
    await wait(1000)
    assert.ok(!panel()?.isVisible(), 'The site is still filling its own document')
    await until('site-owned Meet document', () => visible(child()))
    result.site = await wc.executeJavaScript('[window.received,window.typed,window.failure]')
    assert.equal(result.site[1], true, JSON.stringify(result.site))
    assert.equal(await child().executeJavaScript('document.body.innerText.includes("Site-owned meeting")'), true)
    assert.deepEqual(panel().getContentSize(), [380, 420])
    result.custom = await measure(child(), 'custom')
    await switchTo(id)
    await wait(500)
    assert.ok(panel()?.isVisible(), 'Arc keeps the site window open after a click, including in a non-activating panel')
    await wc.executeJavaScript('documentPictureInPicture.window.close()')
    await until('site document closed and controls restored', () => !panel() && !child() && wc.executeJavaScript('!!document.querySelector("main")'))
    assert.ok(!panel())
    assert.equal(await wc.executeJavaScript('!!document.querySelector("main")'), true)
    await wc.executeJavaScript(
      `navigator.mediaSession.setActionHandler('enterpictureinpicture',async()=>{
        const p=await documentPictureInPicture.requestWindow({width:300,height:528})
        const style=p.document.createElement('style')
        style.textContent='body { margin: 0 }'
        p.document.body.append(style)
      });true`
    )
    await switchTo(blank)
    await until('empty site document', () => child())
    await until('empty site recovery', live, 6000)
    assert.ok(attached(panel(), wc) && !child(), 'Empty site document should recover to the live page')
    const controls = panel().contentView.children.find((c) => c.webContents?.getURL().includes('view=pip')).webContents
    await until('panel close control', () => controls.executeJavaScript('[...document.querySelectorAll("button")].some(b=>b.textContent==="Close")'))
    // The window is destroyed by this click, before an IPC reply can arrive.
    void controls.executeJavaScript('[...document.querySelectorAll("button")].find(b=>b.textContent==="Close").click()').catch(() => {})
    await until('closed popup', () => !panel())
    assert.ok(!panel() && !wc.isDestroyed(), 'Closing the popup must keep the call alive')
    await switchTo(id)
    await until('returned after dismissal', restored)
    await wc.executeJavaScript("navigator.mediaSession.setActionHandler('enterpictureinpicture',null);true")
    const listeners = wc.listenerCount('render-process-gone')
    await switchTo(blank)
    await until('live panel before simulated controls crash', live)
    const broken = panel().contentView.children.find(c => c.webContents?.getURL().includes('view=pip')).webContents
    broken.emit('render-process-gone', {}, { reason: 'crashed' })
    await until('dismissal after controls crash', () => !panel() && broken.isDestroyed())
    assert.equal(wc.listenerCount('render-process-gone'), listeners, 'Borrowed page retained a panel listener')
    assert.ok(!wc.isDestroyed() && wc.getBackgroundThrottling())
    await switchTo(id)
    await until('borrowed page restored after controls crash', restored)
    assert.ok(await feeds(wc))
    visibility.covered = true
    await until('live panel when covered', live)
    visibility.covered = false
    await until('restored after uncovering', restored)
    win.emit('blur')
    await until('live panel on blur', live)
    assert.ok(attached(panel(), wc))
    win.emit('focus')
    await until('restored after focus', restored)
    assert.ok(!panel() && attached(win, wc))
    const sibling = await page(blank)
    const selection = async () => {
      const state = (await inv('state.get')).windows[win.id]
      return [state.focusedTabId, state.activeTabBySpace[state.activeSpaceId]]
    }
    await inv('split.add', { tabId: id, withTabId: blank })
    await until('both split panes', () => attached(win, wc) && attached(win, sibling))
    await inv('tab.focusPane', { tabId: blank })
    assert.deepEqual(await selection(), [blank, blank])
    win.emit('blur')
    await until('borrowed split pane', live)
    assert.ok(!attached(win, wc) && attached(win, sibling))
    wc.emit('focus')
    assert.deepEqual(await selection(), [blank, blank], 'Panel focus changed the main window selection')
    win.emit('focus')
    await until('call returned to its split', restored)
    assert.deepEqual(await selection(), [blank, blank])
    wc.emit('focus')
    assert.deepEqual(await selection(), [id, id], 'Restored pane no longer accepted focus')
    await inv('split.expand', { tabId: id })
    await until('expanded call', () => restored() && !attached(win, sibling))
    await switchTo(blank)
    await wait(75)
    await switchTo(id)
    await wait(600)
    assert.ok(!panel())
    await switchTo(blank)
    await until('live panel after quick return', live)
    assert.ok(attached(panel(), wc))
    await wc.executeJavaScript(`{
      window.leave = document.querySelector('button[aria-label="Leave call"]')
      const replacement = document.createElement('footer')
      document.body.append(replacement)
      replacement.append(leave)
    }`)
    await wait(650)
    assert.ok(live(), 'Moving Leave into another toolbar ended the call')
    await wc.executeJavaScript('leave.remove()')
    await until('live panel after call ends', () => !panel())
    assert.ok(!panel() && !wc.isDestroyed())
    await switchTo(id)
    await until('restored after call ends', restored)
    await switchTo(blank)
    await wait(950)
    assert.ok(!panel(), 'No pop-out on pre-join')
    await wc.executeJavaScript('document.querySelector("main").append(leave)')
    await until('toolbar mounted after leaving tab', live)
    await wc.executeJavaScript('leave.setAttribute("aria-label", "Rejoin")')
    await until('reused Leave button ends call', () => !panel())
    await switchTo(id)
    await until('restored after rejoin button appeared', restored)
    await wc.executeJavaScript(`{
      window.shortcuts = 0
      document.addEventListener('keydown', event => {
        if (event.shiftKey && event.code === 'KeyM') shortcuts++
      })
    }`)
    await switchTo(blank)
    await wait(300)
    await switchTo(id)
    await until('cancelled pending join', restored)
    await wc.executeJavaScript('leave.setAttribute("aria-label", "Leave call")')
    await wait(550)
    assert.equal(await wc.executeJavaScript('shortcuts'), 0, 'Returning to the call must cancel the late toolbar watch')
    assert.ok(restored())
    await switchTo(blank)
    await until('rejoined call in same tab', live)
    await wc.executeJavaScript('leave.hidden = true')
    await until('hidden Leave button ends call', () => !panel())
    await switchTo(id)
    await until('restored rejoined call', restored)
    const other = await inv('tab.new', { url: 'https://video.example.test/' })
    const otherPage = await page(other)
    await until('other host playing video', async () => (await inv('state.get')).tabs[other].media?.playing && feeds(otherPage))
    await install(otherPage)
    await switchTo(blank)
    await until('other host document panel', () => visible(child()))
    result.other = await otherPage.executeJavaScript('[window.received,window.typed,window.failure]')
    assert.equal(result.other[1], true, JSON.stringify(result.other))
    assert.ok(panel()?.isVisible())
    const chrome = panel().contentView.children.find((c) => c.webContents?.getURL().includes('view=pip')).webContents
    assert.equal(await chrome.executeJavaScript('[...document.querySelectorAll("button")].filter(b=>b.title==="Back to Tab"||b.textContent==="Back to Tab").length'), 0)
    assert.ok(chrome.getURL().includes('noReturn=1'))
    const otherGuest = child()
    wc.emit('render-process-gone', {}, { reason: 'crashed' })
    await until('simulated crash in another tab', async () => (await inv('state.get')).tabs[id].crashed)
    assert.ok(visible(otherGuest) && !chrome.isDestroyed() && await feeds(otherGuest), 'An unrelated crash interrupted a live call')
    await switchTo(other)
    await wait(350)
    assert.equal((await inv('state.get')).settings.callPipPlacement, undefined)
    return { ...result, checks: { meetFallback: true, delayedToolbar: true, rejoinedCall: true, simulatedOcclusion: true, focusReturn: true, simulatedSplitPanelFocus: true, simulatedControlsCrash: true, unrelatedCrashIsolation: true }, failed: [] }
  } finally {
    ses.protocol.unhandle('https')
  }
}
