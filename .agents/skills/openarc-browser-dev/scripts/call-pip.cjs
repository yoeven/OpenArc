// One isolated instance per run. Use a fresh output directory for the captured frames.
module.exports = async (req, dir) => {
  const { app, webContents, ipcMain, BaseWindow } = req('electron')
  if (app.isPackaged || !app.commandLine.hasSwitch('user-data-dir') || !process.env.OA_TEST_WINDOW) throw Error('Isolated instance only')
  const shell = webContents.getAllWebContents().find((w) => w.getURL().includes('view=shell'))
  const inv = (...args) => shell.executeJavaScript('window.openarc.invoke(...' + JSON.stringify(args) + ')')
  const wait = (ms) => new Promise((r) => setTimeout(r, ms))
  const until = async (label, read) => {
    let timer
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(() => reject(Error('Timed out waiting for ' + label)), 10000)
    })
    try {
      while (!(await Promise.race([timeout, read()]))) await wait(40)
    } finally {
      clearTimeout(timer)
    }
  }
  const win = BaseWindow.getAllWindows().find((w) => w.contentView.children.some((c) => c.webContents === shell))
  // Only the test's hide/show transitions should take the opener out of view.
  globalThis.__testWindowVisibility(win)
  const server = req('http').createServer((request, response) => {
    response.writeHead(200, { 'Content-Type': 'text/html' })
    response.end(`<!doctype html><title>Test call</title><video muted autoplay playsinline></video>
<script>
const canvas=document.createElement('canvas')
canvas.width=300;canvas.height=300
const ctx=canvas.getContext('2d')
let n=0
function draw(){
 ++n
 ctx.fillStyle='#19335a'
 ctx.fillRect(0,0,300,300)
 ctx.fillStyle='#89fbb9'
 ctx.fillRect(20+n%120,30,90,90)
 ctx.font='bold 34px sans-serif'
 ctx.fillText('Frame '+n,25,220)
 requestAnimationFrame(draw)
}
draw()
const video=document.querySelector('video')
video.srcObject=canvas.captureStream(24)
video.style='width:100%;height:100%;display:block'
window.metrics=()=>[n,document.visibilityState,video.readyState,video.currentTime,video.paused,window.error||null]
navigator.mediaSession.setActionHandler('enterpictureinpicture',async ()=>{
 try{
 const child=await documentPictureInPicture.requestWindow({width:300,height:356})
 child.document.body.style='margin:0;background:#19335a'
 child.document.body.append(video)
 child.addEventListener('pagehide',()=>document.body.append(video))
 }catch(e){window.error=e.message}
})
window.ready=true
</script>`)
  })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  const result = {}
  try {
    await inv('settings.update', { onboarded: true, autoPip: true, warnBeforeQuit: false })
    const url = 'http://127.0.0.1:' + server.address().port + '/'
    const id = await inv('tab.new', { url })
    const page = webContents.fromId((await inv('state.get')).tabs[id].webContentsId)
    await until('local call document', () => page.getURL() === url && page.getTitle() === 'Test call' && !page.isLoadingMainFrame())
    await until('call stream and media session handler', () => page.mainFrame.executeJavaScript('window.ready && document.querySelector("video")?.srcObject?.active'))
    const panelPage = () => webContents.getAllWebContents().find(w => w.getURL().startsWith('blob:http:'))
    const opened = async label => {
      await until('call panel after ' + label, () => {
        const child = panelPage()
        return child && child.getURL().startsWith('blob:' + url) && !child.isLoadingMainFrame() && BaseWindow.getAllWindows().some(w => w.isVisible() && w.contentView.children.some(v => v.webContents === child)) &&
          child.mainFrame.executeJavaScript('document.querySelector("video")?.videoWidth === 300')
      })
      // Capture after the native entry animation.
      await wait(500)
    }
    // Simulate the capture report without asking for a real microphone or camera.
    const active = () =>
      ipcMain.emit('tab-live-state', { sender: page, senderFrame: page.mainFrame }, { capturing: true, camera: true, microphone: true, sharing: false, device: false, pip: false, formEdited: false })
    const sample = async (name) => {
      const child = panelPage()
      const info = await page.mainFrame.executeJavaScript('window.metrics()')
      if (child) {
        const shot = await child.capturePage()
        req('fs').writeFileSync(dir + '/' + name + '.png', shot.toPNG())
      }
      result[name] = [
        info,
        !!child,
        BaseWindow.getAllWindows()
          .filter((w) => w !== win)
          .map((w) => [w.isVisible(), w.isVisibleOnAllWorkspaces()]),
        child && (await child.mainFrame.executeJavaScript('[document.visibilityState,document.querySelector("video")?.videoWidth]'))
      ]
    }
    await sample('start')
    active()
    await inv('tab.new', { url: 'openarc://history' })
    await opened('switching tabs')
    await sample('switch')
    await wait(900)
    await sample('second')
    await inv('tab.activate', { tabId: id })
    await until('call panel closure on tab return', () => !panelPage())
    await wait(700)
    await sample('return')
    win.hide()
    await opened('hiding the window')
    await sample('hidden')
    win.showInactive()
    await until('call panel closure on window return', () => !panelPage())
    await wait(600)
    await sample('restored')
    const visible = (name) => result[name][1] && result[name][2].some(([visible, all]) => visible && all) && result[name][3]?.[1] === 300
    const checks = { start: !result.start[1], returned: !result.return[1], switch: visible('switch'), moving: visible('second') && result.second[0][3] > result.switch[0][3], hidden: visible('hidden'), restored: !result.restored[1] }
    return { checks, failed: Object.keys(checks).filter((k) => !checks[k]), result }
  } finally {
    server.close()
  }
}
