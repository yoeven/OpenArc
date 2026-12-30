// Isolated audio routing. WAV samples are all zero, output forcibly muted, audible events synthetic.
module.exports = async (req, dir) => {
  const { app, webContents } = req('electron')
  if (app.isPackaged || !app.commandLine.hasSwitch('user-data-dir') || !process.env.OA_TEST_WINDOW) throw Error('Isolate the process')
  const shell = webContents.getAllWebContents().find(wc => wc.getURL().includes('view=shell'))
  const read = expr => shell.executeJavaScript(expr)
  const act = (...args) => read('window.openarc.invoke(...' + JSON.stringify(args) + ')')
  const state = () => act('state.get')
  const initial = await state()
  if (Object.keys(initial.tabs).length || !shell.isAudioMuted()) throw Error('Use a fresh background instance')
  await act('settings.update', { autoPip: false })
  const wait = ms => new Promise(resolve => setTimeout(resolve, ms))
  const until = async (fn, name, attempts = 110) => {
    for (let i = 0; i < attempts; i++) {
      const match = await fn()
      if (match) return match
      await wait(40)
    }
    throw Error('Timed out: ' + name)
  }
  const wav = Buffer.alloc(44 + 16_000 * 30)
  wav.write('RIFF')
  wav.writeUInt32LE(wav.length - 8, 4)
  wav.write('WAVEfmt ', 8)
  wav.writeUInt32LE(16, 16)
  wav.writeUInt16LE(1, 20)
  wav.writeUInt16LE(1, 22)
  wav.writeUInt32LE(8000, 24)
  wav.writeUInt32LE(16000, 28)
  wav.writeUInt16LE(2, 32)
  wav.writeUInt16LE(16, 34)
  wav.write('data', 36)
  wav.writeUInt32LE(wav.length - 44, 40)
  const server = req('node:http').createServer((q, r) => {
    if (q.url === '/silent.wav') return r.writeHead(200, { 'Content-Type': 'audio/wav', 'Content-Length': wav.length }).end(wav)
    const frame = '<iframe allow="autoplay" src="/track"></iframe>'
    const track = '<audio loop preload="auto" src="/silent.wav"></audio><script>window.steps=0;navigator.mediaSession.metadata=new MediaMetadata({title:"Synthetic Radio",artist:"Station"});navigator.mediaSession.setActionHandler("nexttrack",()=>window.steps++)</script>'
    r.writeHead(200, { 'Content-Type': 'text/html' }).end('<!DOCTYPE html><title>' + q.url + '</title>' + (q.url === '/embed' ? frame : q.url === '/track' ? track : ''))
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const base = 'http://127.0.0.1:' + server.address().port
  const samples = {}
  const checks = {}
  const muted = []
  const tab = async id => (await state()).tabs[id]
  const add = async path => {
    const id = await act('tab.new', { url: base + path })
    const wc = await until(async () => webContents.fromId((await tab(id))?.webContentsId ?? -1), 'tab')
    if (!wc.isAudioMuted()) throw Error('Audio was not muted')
    const set = wc.setAudioMuted.bind(wc)
    wc.setAudioMuted = value => { muted.push(value); set(true) }
    // A fresh profile can spend five seconds waiting for default extensions before navigation starts.
    await until(() => wc.getURL() === base + path && wc.getTitle() === path && !wc.isLoading(), path, 300)
    wc.setBackgroundThrottling(false)
    return { wc, id }
  }
  const audio = 'document.querySelector("audio")'
  const play = async frame => {
    await until(() => frame.executeJavaScript(audio + '?.readyState>=2'), 'loaded audio')
    await frame.executeJavaScript(audio + '.play().then(()=>true)', true)
    await wait(500)
  }
  const command = (tabId, command) => act('tab.media', { tabId, command })
  const card = 'document.querySelector(\'button[title="Dismiss"]\')'
  const hasPlayer = () => read('!!' + card)
  const button = title => read('!!document.querySelector(' + JSON.stringify('button[title="' + title + '"]') + ')')
  const click = title => read('document.querySelector(' + JSON.stringify('button[title="' + title + '"]') + ')?.click()')
  const audible = (wc, value) => wc.emit('audio-state-changed', { audible: value })
  const blocker = async id => (await act('browser.tabMemory')).tabs.find(t => t.tabId === id)?.sleepBlocker
  const clickDismiss = async () => {
    await read(card + '?.click()')
    await wait(650)
  }
  try {
    const a = await add('/track')
    const track = a.wc.mainFrame
    checks.noAutoplay = await track.executeJavaScript(audio + '.play().then(()=>false, e=>e.name==="NotAllowedError")', false)
    await play(track)
    samples.active = (await tab(a.id)).media
    checks.initialMetadata = samples.active?.title === 'Synthetic Radio' && samples.active?.playing
    checks.activePlayerHidden = !await hasPlayer()
    const other = await add('/other')
    await wait(480)
    checks.backgroundPlayer = await hasPlayer()
    if (dir) req('node:fs').writeFileSync(dir + '/player.png', await require('./capture-view.cjs')(shell))
    checks.backgroundPlayback = await track.executeJavaScript(audio + '.currentTime>0.4 && !' + audio + '.paused')
    checks.silentPlaybackKept = await blocker(a.id) === 'audio'
    checks.mediaButtons = await button('Next track') && await button('Pause') && !await button('Previous track')
    await click('Next track')
    await wait(260)
    checks.registeredNext = (await track.executeJavaScript('window.steps')) === 1
    await click('Pause')
    await wait(650)
    checks.paused = await track.executeJavaScript(audio + '.paused')
    checks.silentPauseReleased = await blocker(a.id) === null
    checks.canResume = await hasPlayer() && await button('Play')
    await click('Play')
    await wait(550)
    checks.resumed = !await track.executeJavaScript(audio + '.paused')
    audible(a.wc, true)
    await wait(320)
    checks.speaker = (await tab(a.id)).audible && await button('Mute this tab')
    checks.audioSleep = await blocker(a.id) === 'audio'
    await click('Mute this tab')
    await wait(230)
    checks.muted = (await tab(a.id)).muted && await button('Unmute this tab') && muted.at(-1) === true
    await click('Unmute this tab')
    await wait(230)
    checks.unmuted = !(await tab(a.id)).muted && muted.at(-1) === false
    audible(a.wc, false)
    await wait(320)
    checks.recentSleep = await blocker(a.id) === 'audio'
    await act('browser.unloadTab', {})
    checks.recentSurvivesBulk = !!(await tab(a.id)).live
    await clickDismiss()
    checks.dismissPauses = await track.executeJavaScript(audio + '.paused')
    checks.dismissNoMute = !(await tab(a.id)).muted
    checks.dismissHides = !await hasPlayer()
    if (!(await tab(a.id)).muted) await act('tab.mute', { tabId: a.id })
    await play(track)
    await clickDismiss()
    checks.dismissKeepsMuted = (await tab(a.id)).muted
    samples.muteChanges = [...muted]
    await command(a.id, 'pause')
    await act('tab.activate', { tabId: a.id })
    await play(track)
    await act('tab.navigate', { tabId: a.id, input: base + '/after' })
    await until(() => a.wc.getTitle() === '/after', 'navigate')
    await wait(480)
    samples.after = (await tab(a.id)).media
    checks.noStaleMedia = !samples.after
    const embed = await add('/embed')
    const child = await until(() => embed.wc.mainFrame.frames[0], 'child')
    await play(child)
    samples.child = (await tab(embed.id)).media
    checks.embeddedMetadata = samples.child?.title === 'Synthetic Radio'
    await act('tab.activate', { tabId: other.id })
    await wait(370)
    checks.embeddedPlayer = await hasPlayer()
    await child.executeJavaScript('navigator.mediaSession.setActionHandler("nexttrack",null)')
    await command(embed.id, 'next')
    await wait(340)
    checks.unregister = !await button('Next track') && (await child.executeJavaScript('window.steps')) === 0
    await command(embed.id, 'pause')
    await wait(480)
    checks.embeddedPause = await child.executeJavaScript(audio + '.paused')
    await command(embed.id, 'toggle')
    await wait(480)
    checks.embeddedResume = !await child.executeJavaScript(audio + '.paused')
    await clickDismiss()
    checks.embeddedDismiss = await child.executeJavaScript(audio + '.paused') && !await hasPlayer()
    await act('tab.activate', { tabId: embed.id })
    await play(child)
    await act('split.add', { tabId: embed.id, withTabId: other.id, direction: 'row' })
    await wait(500)
    await embed.wc.executeJavaScript(`(async () => {
      const muted = document.createElement('audio')
      muted.src='/silent.wav'
      muted.muted=true
      document.body.append(muted)
      await muted.play()
      return true
    })()`, true)
    await wait(430)
    checks.mutedTeaser = (await tab(embed.id)).media?.title === 'Synthetic Radio'
    checks.splitNoDuplicatePlayer = !await hasPlayer() && (await tab(embed.id)).media?.playing
    await act('command.run', { id: 'window.new' })
    await wait(650)
    checks.secondWindow = Object.keys((await state()).windows).length === 2 && !await child.executeJavaScript(audio + '.paused')
    const { shell: privateShell } = await require('./open-test-window.cjs')(req, 'incognito', () => act('command.run', { id: 'window.incognito' }))
    await until(() => privateShell.executeJavaScript('!!document.querySelector("[data-sidebar]")'), 'private sidebar')
    checks.privateIsolation = !await privateShell.executeJavaScript('document.body.innerText.includes("Synthetic Radio") || !!' + card)
    audible(embed.wc, true)
    await privateShell.executeJavaScript('window.openarc.invoke("command.run",{id:"tabs.muteAll"})')
    checks.privateMuteScope = !(await tab(embed.id)).muted
    await act('command.run', { id: 'tabs.muteAll' })
    checks.normalMuteAll = !!(await tab(embed.id)).muted
    audible(embed.wc, false)
    checks.silent = embed.wc.isAudioMuted() && a.wc.isAudioMuted()
    return { checks, samples, failed: Object.keys(checks).filter(k => !checks[k]) }
  } finally {
    server.close()
  }
}
