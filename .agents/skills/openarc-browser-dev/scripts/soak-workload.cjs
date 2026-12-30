// Loaded once by browser-soak.mjs in a guarded background development process.
const { once } = require('node:events')
const fs = require('node:fs')
const { createServer } = require('node:http')
const { Session } = require('node:inspector')
const { join } = require('node:path')
const { setTimeout: wait } = require('node:timers/promises')
const { inspect, promisify } = require('node:util')
const execute = promisify(require('node:child_process').execFile)
const startup = require('./wait-for-startup.cjs')

function loopback(clip) {
  const document = '<!doctype html><html lang="en"><title>OpenArc loopback</title><link rel="icon" href="data:,"><body><input id="draft"><button id="check" onclick="this.textContent=\'Ready\'">Continue</button>'
  return createServer((request, response) => {
    const path = request.url
    if (path === '/signin') return response.writeHead(302, { Location: '/verify' }).end()
    if (path === '/clip.mp4') {
      const range = /^bytes=(\d+)-(\d*)$/.exec(request.headers.range ?? '')
      const start = Number(range?.[1] ?? 0)
      const end = Math.min(Number(range?.[2] || clip.length - 1), clip.length - 1)
      if (start > end) return response.writeHead(416).end()
      const headers = { 'Content-Type': 'video/mp4', 'Accept-Ranges': 'bytes', 'Content-Length': end - start + 1 }
      if (range) headers['Content-Range'] = 'bytes ' + start + '-' + end + '/' + clip.length
      return response.writeHead(range ? 206 : 200, headers).end(clip.subarray(start, end + 1))
    }
    response.writeHead(200, { 'Content-Type': 'text/html', 'Cache-Control': 'no-store' })
    response.end(document + (path === '/media' ? '<video id="clip" preload="auto" playsinline muted disablepictureinpicture src="/clip.mp4"></video>' : ''))
  })
}

function sampler(app, webContents, powerMonitor, dir, fd) {
  const started = Date.now()
  const clock = performance.now()
  let previous
  return async (cycle, phase, timingMs = {}, media) => {
    const now = performance.now()
    const elapsedMs = Math.round(now - clock)
    if (Math.abs(Date.now() - started - elapsedMs) > 5000) throw Error('System sleep or wall clock change invalidated the measurements')
    const metrics = app.getAppMetrics()
    const sum = read => metrics.reduce((total, metric) => total + read(metric), 0)
    const pids = metrics.map(m => String(m.pid))
    const { stdout } = await execute(join(dir, 'energy'), pids, { timeout: 5000 })
    const energy = new Map()
    let nanojoules = 0
    let matchedEnergyProcesses = 0
    for (const line of stdout.trim().split('\n').filter(Boolean)) {
      const [pid, birth, counter] = line.split(' ')
      const key = pid + '-' + birth
      const value = Number(counter)
      const before = previous?.energy.get(key)
      if (before !== undefined && value >= before && value > 0) {
        nanojoules += value - before
        matchedEnergyProcesses++
      }
      energy.set(key, value)
    }
    const intervalMs = previous ? Math.round(now - previous.now) : null
    const exitedProcesses = previous?.pids.filter(pid => !pids.includes(pid)).length ?? 0
    const row = {
      cycle, phase, elapsedMs, intervalMs, timingMs, media,
      mainPrivateKB: (await process.getProcessMemoryInfo()).private,
      mainHeapKB: Math.round(process.memoryUsage().heapUsed / 1024),
      workingSetKB: sum(m => m.memory.workingSetSize),
      processes: metrics.length, renderers: metrics.filter(m => m.type === 'Tab').length, views: webContents.getAllWebContents().length,
      cpuPercent: previous ? +sum(m => m.cpu.percentCPUUsage).toFixed(3) : null,
      wakeupsPerSecond: previous ? +sum(m => m.cpu.idleWakeupsPerSecond).toFixed(1) : null,
      estimatedMilliwatts: matchedEnergyProcesses && intervalMs ? +(nanojoules / intervalMs / 1000).toFixed(2) : null,
      matchedEnergyProcesses, exitedProcesses, onBattery: powerMonitor.isOnBatteryPower(), thermal: powerMonitor.getCurrentThermalState()
    }
    fs.writeSync(fd, JSON.stringify(row) + '\n')
    previous = { now, energy, pids }
  }
}

module.exports = async (req, dir, options) => {
  const progress = { cycle: 0, phase: 'setup' }
  try {
    return await workload(req, dir, options, progress)
  } catch (error) {
    // An inspector rejection with a non-Error value otherwise reports only "Object".
    const detail = error?.stack || inspect(error, { customInspect: false, depth: 3, maxArrayLength: 8, maxStringLength: 500 })
    throw Error('Cycle ' + progress.cycle + ' during ' + progress.phase + ' — ' + detail.slice(0, 1000))
  }
}

async function workload(req, dir, { smoke, cycles, rendererLoss }, progress) {
  const { app, BaseWindow, net, powerMonitor, webContents } = req('electron')
  const profile = join(dir, 'profile')
  const flags = app.commandLine
  if (app.isPackaged || process.env.OA_TEST_WINDOW !== 'desktop' || flags.getSwitchValue('user-data-dir') !== profile ||
      fs.realpathSync(app.getPath('userData')) !== fs.realpathSync(profile) ||
      !['oa-isolated-test', 'use-mock-keychain', 'disable-background-networking', 'host-resolver-rules'].every(key => flags.hasSwitch(key)) ||
      flags.getSwitchValue('proxy-server') !== 'http://127.0.0.1:1' || net.isOnline()) throw Error('Requires the isolated loopback launcher')
  const all = () => webContents.getAllWebContents()
  const ui = (view, id) => all().find(wc => {
    const url = URL.parse(wc.getURL())
    return url?.host === 'ui' && url.searchParams.get('view') === view && (!id || url.searchParams.get('windowId') === String(id))
  })
  const root = ui('shell')
  const main = BaseWindow.getAllWindows().find(w => w.contentView.children.some(v => v.webContents === root))
  const invoke = (shell, ...args) => shell.executeJavaScript('window.openarc.invoke(...' + JSON.stringify(args) + ')')
  const act = (...args) => invoke(root, ...args)
  const state = () => act('state.get')
  const initial = await state()
  if (!main || initial.windows[main.id]?.kind !== 'main' || Object.keys(initial.windows).length !== 1 ||
      initial.profiles.length !== 1 || initial.spaces.length !== 1 || Object.keys(initial.tabs).length ||
      initial.settings.proxy.server !== 'http://127.0.0.1:1' || initial.settings.proxy.mode !== 'manual') throw Error('Expected an empty disposable profile with the local proxy')
  let interrupted
  const suspend = () => { interrupted = 'System suspended during the workload' }
  let expectedLoss
  const onLoss = (_event, wc, details) => {
    if (wc !== expectedLoss && details.reason !== 'clean-exit') interrupted = 'Unexpected renderer exit ' + details.reason
  }
  const check = () => {
    if (interrupted) throw Error(interrupted)
  }
  const until = async (label, read) => {
    const end = performance.now() + 8000
    do {
      check()
      const value = await read()
      if (value) return value
      await wait(30)
    } while (performance.now() < end)
    throw Error('Timed out waiting for ' + label)
  }
  const server = loopback(fs.readFileSync(join(dir, 'clip.mp4')))
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const origin = 'http://127.0.0.1:' + server.address().port
  const visible = (page, win = main) => win.contentView.children.some(view => view.webContents === page && view.getVisible())
  const ready = async (tab, path = tab.path, shell = root, win = main) => {
    const current = await invoke(shell, 'state.get')
    const entry = current.tabs[tab.id]
    const page = webContents.fromId(entry?.webContentsId ?? -1)
    if (!page || entry.crashed || entry.failure || current.windows[win.id]?.focusedTabId !== tab.id ||
        entry.profileId !== tab.profile || !visible(page, win) || page.isLoadingMainFrame() || page.getURL() !== origin + path ||
        page.getTitle() !== 'OpenArc loopback') return
    return page
  }
  const groups = []
  const setup = async () => {
    for (let i = 0; i < 3; i++) {
      const name = 'Soak ' + i
      const profile = i ? await act('profile.new', { name }) : initial.profiles[0].id
      const spaceId = i ? await act('space.new', { name, profileId: profile }) : initial.spaces[0].id
      const group = { profile, spaceId, tabs: [], marker: 'regular-' + i }
      for (let j = 0; j < 6; j++) {
        const path = j ? '/profile/' + i + '/page/' + j : ['/verify', '/media', '/recovery'][i]
        const id = await act('tab.new', { url: origin + (path === '/verify' ? '/signin' : path) })
        const tab = { id, profile, path }
        const page = await startup('profile ' + i + ' tab ' + j, () => ready(tab))
        if (!j) {
          group.session = page.session
          if (!page.session.isPersistent() || groups.some(g => g.session === page.session) ||
              await page.executeJavaScript('localStorage.getItem("owner")') !== null) throw Error('Profile storage was not isolated')
          await page.executeJavaScript('localStorage.setItem("owner",' + JSON.stringify(group.marker) + ')')
        }
        if (page.session !== group.session) throw Error('Wrong session for a regular tab')
        group.tabs.push(tab)
      }
      groups.push(group)
    }
  }
  const select = async tab => {
    await act('tab.activate', { tabId: tab.id })
    return until('active tab ' + tab.path, () => ready(tab))
  }
  const readPage = async (page, group) => {
    const result = await page.executeJavaScript('check.click(), [check.textContent, localStorage.getItem("owner")]')
    if (result[0] !== 'Ready' || result[1] !== group.marker || page.session !== group.session) throw Error('Unexpected page response or profile')
  }
  const elapsed = t => +(performance.now() - t).toFixed(2)
  const navigation = async cycle => {
    const timing = {}
    for (const [index, group] of groups.entries()) {
      const tab = group.tabs[1 + (cycle - 1) % 5]
      const start = performance.now()
      const page = await select(tab)
      await readPage(page, group)
      timing['select' + index] = elapsed(start)
      const next = tab.path + '/visit/' + cycle
      const nav = performance.now()
      await act('tab.navigate', { tabId: tab.id, input: origin + next })
      await readPage(await until('forward load', () => ready(tab, next)), group)
      await act('tab.back', { tabId: tab.id })
      await readPage(await until('back destination', () => ready(tab)), group)
      timing['navigateAndBack' + index] = elapsed(nav)
    }
    return timing
  }
  const stall = async healthy => {
    const login = await select(groups[0].tabs[0])
    await login.executeJavaScript('draft.value = "unsent test text"')
    const debuggerSession = login.debugger
    let paused = false
    const track = (_event, method) => {
      if (method === 'Debugger.paused') paused = true
      if (method === 'Debugger.resumed') paused = false
    }
    debuggerSession.attach('1.3')
    debuggerSession.on('message', track)
    let suspended
    let switchMs
    try {
      await debuggerSession.sendCommand('Debugger.enable')
      suspended = login.executeJavaScript('debugger\ntrue')
      await until('paused login page', () => paused)
      const start = performance.now()
      await act('space.activate', { spaceId: groups[1].spaceId })
      await readPage(await until('healthy Space while login is paused', () => ready(healthy)), groups[1])
      switchMs = elapsed(start)
      if (!paused || visible(login)) throw Error('Login resumed during switch or covered its neighbor')
    } finally {
      if (paused) await debuggerSession.sendCommand('Debugger.resume')
      debuggerSession.off('message', track)
      if (debuggerSession.isAttached()) debuggerSession.detach()
    }
    if (!await suspended || !await login.executeJavaScript('draft.value === "unsent test text"')) throw Error('Lost the login draft')
    return { switchMs }
  }
  const crash = async (real, healthy) => {
    const victim = groups[2].tabs[0]
    const page = await select(victim)
    const before = await page.executeJavaScript('performance.timeOrigin')
    const pid = page.getOSProcessId()
    const start = performance.now()
    if (real) {
      const owners = all().filter(wc => wc.getOSProcessId() === pid || wc.mainFrame.framesInSubtree.some(frame => frame.osProcessId === pid))
      if (pid <= 1 || pid === process.pid || owners.length !== 1 || owners[0] !== page || page.getURL() !== origin + '/recovery' ||
          page.mainFrame.frames.length || !visible(page) || page.session !== groups[2].session) throw Error('Refusing to crash a shared or unexpected renderer')
      expectedLoss = page
      page.forcefullyCrashRenderer()
    } else {
      // Electron forwards even a synthetic WebContents exit to app's renderer-loss listener.
      expectedLoss = page
      page.emit('render-process-gone', {}, { reason: 'crashed', exitCode: 1 })
    }
    const card = () => root.executeJavaScript('!!document.querySelector("[data-page-failure]")')
    const failure = await until('page failure action', async () => {
      const entry = (await state()).tabs[victim.id]
      return entry.crashed && (!real || page.isCrashed()) && !visible(page) && await card() && entry.failure
    })
    expectedLoss = undefined
    if (!real && (page.isCrashed() || page.getOSProcessId() !== pid)) throw Error('Real renderer loss during simulated crash')
    const cardMs = elapsed(start)
    const switchStart = performance.now()
    await readPage(await select(healthy), groups[2])
    const switchMs = elapsed(switchStart)
    await act('tab.activate', { tabId: victim.id })
    await until('failure card after returning', card)
    const reload = performance.now()
    await act('tab.recover', { tabId: victim.id, failureId: failure.id, action: 'reload' })
    const fresh = await until('fresh recovery document', async () => {
      const wc = await ready(victim)
      return wc && !await card() && await wc.executeJavaScript('performance.timeOrigin') !== before && wc
    })
    if (real && (fresh.getOSProcessId() <= 1 || fresh.getOSProcessId() === pid)) throw Error('Renderer was not replaced')
    await readPage(fresh, groups[2])
    return { cardMs, switchMs, reloadMs: elapsed(reload) }
  }
  const playback = async (cycle, sample) => {
    const page = await select(groups[1].tabs[0])
    const throttled = page.getBackgroundThrottling()
    // A desktop-level window can stay occluded. Limit the decoding exemption to this muted clip.
    page.setBackgroundThrottling(false)
    try {
      progress.phase = 'start local video'
      await until('visible media document', () => visible(page) && page.executeJavaScript('document.visibilityState === "visible"'))
      const rejected = await page.executeJavaScript(`(async () => {
        const video = document.querySelector('video')
        try {
          video.load()
          await video.play()
          return null
        } catch (error) {
          return { name: error.name, message: error.message, code: video?.error?.code, readyState: video?.readyState, visibility: document.visibilityState }
        }
      })()`, true)
      if (rejected) throw Error('Video playback failed ' + JSON.stringify(rejected))
      progress.phase = 'measure local video'
      const mediaState = () => page.executeJavaScript('({ time: clip.currentTime, width: clip.videoWidth, paused: clip.paused, muted: clip.muted, visibility: document.visibilityState, frames: clip.getVideoPlaybackQuality().totalVideoFrames, dropped: clip.getVideoPlaybackQuality().droppedVideoFrames })')
      await until('local media advancing', async () => (await mediaState()).time > 0.1)
      const first = await mediaState()
      await sample(cycle, 'mediaStart')
      await wait(smoke ? 1500 : 6000)
      const start = performance.now()
      const attached = await ready(groups[1].tabs[0])
      const shellMs = elapsed(start)
      const last = await mediaState()
      if (attached !== page || last.width !== 320 || last.paused || !last.muted || last.time <= first.time || last.frames <= first.frames) throw Error('Local video stopped ' + JSON.stringify({ first, last }))
      await sample(cycle, 'media', { shellMs, shellAndPageMs: elapsed(start) }, {
        playedSeconds: +(last.time - first.time).toFixed(3), frames: last.frames - first.frames, dropped: last.dropped - first.dropped, visibility: last.visibility
      })
    } finally {
      if (!page.isDestroyed()) {
        page.setBackgroundThrottling(throttled)
        await page.executeJavaScript('clip.pause()')
      }
    }
  }
  const privateSessions = new WeakSet()
  const closedPages = []
  const privateVisit = async (cycle, group) => {
    const started = performance.now()
    const prior = new Set(BaseWindow.getAllWindows())
    await act('app.newWindow', { incognito: true })
    const win = await until('Incognito window', () => BaseWindow.getAllWindows().find(w => !prior.has(w) && w.isVisible() && ui('shell', w.id)))
    const shell = ui('shell', win.id)
    try {
      await until('Incognito input', () => {
        const overlay = ui('overlay', win.id)
        return overlay && !overlay.isLoadingMainFrame() && overlay.executeJavaScript('document.activeElement?.tagName === "INPUT"')
      })
      await invoke(shell, 'overlay.close')
      const path = '/private/' + cycle
      const id = await invoke(shell, 'tab.new', { url: origin + path })
      const tab = { id, profile: group.profile, path }
      const page = await until('Incognito page', () => ready(tab, path, shell, win))
      const session = page.session
      if (session.isPersistent() || privateSessions.has(session) || session === shell.session ||
          await page.executeJavaScript('localStorage.getItem("owner")') !== null || (await state()).tabs[id]) throw Error('Incognito session isolation failed')
      privateSessions.add(session)
      closedPages.push(new WeakRef(page))
      await page.executeJavaScript('localStorage.setItem("owner", "private")')
      if (!await page.executeJavaScript('localStorage.getItem("owner") === "private"')) throw Error('Private site data unavailable')
      const openMs = elapsed(started)
      const closing = performance.now()
      win.close()
      await until('Incognito teardown', () => win.isDestroyed() && shell.isDestroyed() && page.isDestroyed() && !session.protocol.isProtocolHandled('openarc'))
      return { openMs, closeMs: elapsed(closing) }
    } finally {
      if (!win.isDestroyed()) win.destroy()
    }
  }
  const inspector = new Session()
  const collect = async () => {
    for (let i = 0; i < 2; i++) {
      await wait(80)
      await promisify(inspector.post.bind(inspector))('HeapProfiler.collectGarbage')
    }
  }
  const checkTabs = async () => {
    const current = await state()
    if (Object.keys(current.windows).length !== 1 || Object.keys(current.tabs).length !== 18 || current.profiles.length !== 3) throw Error('Lost a regular tab, profile or window')
    for (const group of groups) {
      if (group.session.extensions.getAllExtensions().length) throw Error('Unexpected extension in a loopback profile')
      for (const tab of group.tabs) {
        const entry = current.tabs[tab.id]
        if (!entry?.live || entry.crashed || entry.failure || entry.profileId !== group.profile || entry.url !== origin + tab.path) throw Error('Unhealthy regular tab ' + tab.path)
      }
    }
  }
  const fd = fs.openSync(join(dir, 'samples.jsonl'), 'wx', 0o600)
  const sample = sampler(app, webContents, powerMonitor, dir, fd)
  inspector.connect()
  app.on('render-process-gone', onLoss)
  powerMonitor.on('suspend', suspend)
  try {
    await setup()
    await checkTabs()
    await collect()
    await sample(0, 'baseline')
    const start = performance.now()
    for (let cycle = 1; cycle <= cycles; cycle++) {
      const deadline = performance.now() + (smoke ? 12000 : 60000)
      const index = 1 + (cycle - 1) % 5
      progress.cycle = cycle
      progress.phase = 'navigation'
      await sample(cycle, 'navigation', await navigation(cycle))
      progress.phase = 'stalled login'
      await sample(cycle, 'stalledLogin', await stall(groups[1].tabs[index]))
      const real = rendererLoss && cycle === 1
      progress.phase = real ? 'renderer loss' : 'simulated crash'
      await sample(cycle, real ? 'rendererLoss' : 'simulatedCrash', await crash(real, groups[2].tabs[index]))
      progress.phase = 'select media tab'
      await playback(cycle, sample)
      progress.phase = 'Incognito'
      const group = groups[(cycle - 1) % groups.length]
      const regular = await select(group.tabs[index])
      await sample(cycle, 'beforePrivate')
      const timings = await privateVisit(cycle, group)
      await readPage(regular, group)
      const history = await act('history.list', {})
      if (!history.some(item => item.url.startsWith(origin + '/profile/')) || history.some(item => item.url.startsWith(origin + '/private/'))) throw Error('Unexpected regular history')
      await sample(cycle, 'incognito', timings)
      progress.phase = 'settled tab checks'
      await wait(Math.max(1000, deadline - performance.now()))
      check()
      await checkTabs()
      await sample(cycle, 'settled')
    }
    progress.phase = 'final collection'
    await collect()
    await sample(cycles, 'postCollection')
    check()
    return {
      cycles, elapsedMs: elapsed(start), profiles: groups.length, regularTabs: 18, closedPrivatePages: closedPages.length,
      retainedPrivatePages: closedPages.filter(ref => ref.deref()).length, actualRendererExits: Number(rendererLoss),
      simulatedCrashes: cycles - Number(rendererLoss), electron: process.versions.electron, chrome: process.versions.chrome,
      checks: { regularStorage: true, navigateAndBack: true, pausedLoginDraft: true, crashRecovery: true, mediaPlayback: true, privateGroups: closedPages.length === cycles, allTabsLive: true }
    }
  } finally {
    powerMonitor.off('suspend', suspend)
    app.off('render-process-gone', onLoss)
    inspector.disconnect()
    fs.closeSync(fd)
    server.close()
    server.closeAllConnections()
  }
}
