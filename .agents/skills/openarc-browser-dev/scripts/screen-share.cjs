// Disposable development profile only. Invoke the actual display request handler with synthetic sources.
// The return value is observed here. Chromium never receives a stream or starts capture.
module.exports = async (req, dir) => {
  const { app, BaseWindow, webContents, session, desktopCapturer, nativeImage, systemPreferences, shell: systemShell, ipcMain } = req('electron')
  if (app.isPackaged || !app.commandLine.hasSwitch('user-data-dir') || !process.env.OA_TEST_WINDOW) throw Error('must isolate')
  const system = globalThis.__systemAccess
  if (system?.screenRequests !== 0 || !app.commandLine.hasSwitch('oa-isolated-test')) throw Error('Requires mocked native screen access')
  const view = (key) => webContents.getAllWebContents().find((wc) => wc.getURL().includes('view=' + key))
  const shell = view('shell')
  const overlay = view('overlay')
  const owner = BaseWindow.getAllWindows().find(win => win.contentView.children.some(v => v.webContents === shell))
  if (!owner) throw Error('Missing screen sharing test window')
  const attached = page => !owner.isDestroyed() && owner.contentView.children.some(v => v.webContents === page && v.getVisible())
  const invoke = (...args) => shell.executeJavaScript('window.openarc.invoke(...' + JSON.stringify(args) + ')')
  const ui = (js) => overlay.executeJavaScript(js)
  const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
  if (Object.keys((await invoke('state.get')).tabs).length) throw Error('must start blank')
  const checks = {}
  const server = req('node:http').createServer((_q, r) => r.writeHead(200, { 'Content-Type': 'text/html' }).end('<title>Screen sharing fixture</title>'))
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const prototype = Object.getPrototypeOf(session.defaultSession)
  const register = prototype.setDisplayMediaRequestHandler
  const handlers = new WeakMap()
  const original = desktopCapturer.getSources
  const originalStatus = systemPreferences.getMediaAccessStatus
  const openExternal = systemShell.openExternal
  const settingsLinks = []
  const openPane = async url => {
    settingsLinks.push({ url, requests: system.screenRequests })
    if (settingsLinks.length === 1) throw Error('Synthetic System Settings launch failure')
  }
  let access = 'granted'
  let revokeDuringEnumeration
  let failure
  const stalled = []
  const running = new Map()
  let requests = 0
  let enumerations = 0
  const status = kind => {
    if (kind !== 'screen') return originalStatus.call(systemPreferences, kind)
    if (access === 'not-determined' && system.screenRequests) access = 'denied'
    return access
  }
  const enumerate = async types => {
    enumerations++
    if (revokeDuringEnumeration) {
      access = revokeDuringEnumeration
      revokeDuringEnumeration = undefined
      throw Error('Synthetic screen access change')
    }
    if (failure === 'empty') return []
    if (failure === 'rejected') throw Error('Synthetic source enumeration failure')
    const results = ['screen:101:0', 'window:202:0'].filter(id => types.includes(id.split(':')[0])).map(id => ({
      id, name: id.startsWith('window:') ? 'Test window' : 'Test screen',
      thumbnail: nativeImage.createFromBitmap(Buffer.alloc(160 * 90 * 4, 115), { width: 160, height: 90 })
    }))
    if (failure === 'stalled') return new Promise(resolve => {
      stalled.push(() => resolve([{ ...results[0], id: types[0] + ':909:0', name: 'Late ' + types[0] }]))
    })
    return results
  }
  // Electron returns the outstanding native request for equal normalized options, even after our UI cancels.
  const sources = ({ types, thumbnailSize = { width: 150, height: 150 }, fetchWindowIcons = false }) => {
    requests++
    const key = JSON.stringify([types.includes('window'), types.includes('screen'), thumbnailSize, fetchWindowIcons])
    if (!running.has(key)) running.set(key, enumerate(types).finally(() => running.delete(key)))
    return running.get(key)
  }
  const verifyMocks = () => {
    if (systemShell.openExternal !== openPane || desktopCapturer.getSources !== sources || systemPreferences.getMediaAccessStatus !== status || systemPreferences.getMediaAccessStatus('screen') !== access) {
      throw Error('Screen source or permission mock unavailable')
    }
  }
  try {
    prototype.setDisplayMediaRequestHandler = function (handler, ...args) {
      handlers.set(this, handler)
      return register.call(this, handler, ...args)
    }
    desktopCapturer.getSources = sources
    systemPreferences.getMediaAccessStatus = status
    systemShell.openExternal = openPane
    verifyMocks()
    const profileId = await invoke('profile.new', { name: 'Screen sharing' })
    await invoke('space.new', { name: 'Screen sharing', profileId })
    const securityOrigin = 'http://127.0.0.1:' + server.address().port
    const url = securityOrigin + '/'
    const tabId = await invoke('tab.new', { url })
    const button = text => `[...document.querySelectorAll('button')].find(b => b.textContent.trim() === ${JSON.stringify(text)} || b.title === ${JSON.stringify(text)})`
    const toggle = 'document.querySelector("input[type=checkbox]")'
    const share = `[...document.querySelectorAll('button')].find(b => /^Share( with Audio)?$/.test(b.textContent.trim()))`
    const until = async (test, name, attempts = 100) => {
      for (let i = 0; i < attempts; i++) {
        const value = typeof test === 'function' ? await test() : await ui(test)
        if (value) return value
        await wait(40)
      }
      throw Error('Timed out waiting for ' + (typeof name === 'function' ? name() : name))
    }
    // Fresh profiles publish a WebContents ID before extensions and Widevine release the initial navigation.
    let readiness
    const page = await until(async () => {
      const state = await invoke('state.get')
      const id = state.tabs[tabId]?.webContentsId
      const wc = id && webContents.fromId(id)
      readiness = { id, selected: state.windows[owner.id]?.focusedTabId === tabId }
      if (!wc || wc.isDestroyed() || wc.isCrashed()) return
      const frame = wc.mainFrame
      const origin = !frame.isDestroyed() && !frame.detached ? frame.origin : null
      Object.assign(readiness, { attached: attached(wc), url: wc.getURL(), origin, loading: wc.isLoading(), title: wc.getTitle() })
      if (readiness.selected && readiness.attached && readiness.url === url && origin === securityOrigin && !readiness.loading && readiness.title === 'Screen sharing fixture') return wc
    }, () => 'screen sharing page ' + JSON.stringify(readiness), 250)
    const handle = handlers.get(page.session)
    if (!handle) throw Error('Display handler unavailable')
    const click = async text => {
      const target = text === 'audio' ? toggle : button(text)
      await until(target + '?.disabled === false', text)
      verifyMocks()
      await ui(`(() => {
        const control = ${target}
        control.focus()
        control.click()
      })()`)
      await wait(75)
    }
    const shot = async name => {
      if (dir) req('node:fs').writeFileSync(dir + '/' + name + '.png', await require('./capture-view.cjs')(overlay))
    }
    let requestCount = 0
    const start = async (audioRequested, request = { frame: page.mainFrame }) => {
      const number = ++requestCount
      let result
      let calls = 0
      Object.assign(request, { securityOrigin, audioRequested, videoRequested: true, userGesture: true })
      verifyMocks()
      const done = handle(request, value => {
        calls++
        result = value
      })
      await until(async () => {
        const visible = await ui('!!' + button('OpenArc Tab'))
        if (calls) {
          const frame = request.frame
          const origin = frame && !frame.isDestroyed() && !frame.detached ? frame.origin : null
          const outcome = result === null ? 'rejected' : 'answered'
          throw Error('Display request ' + number + ' ' + outcome + ' before tab picker ' + JSON.stringify({ calls, securityOrigin, origin, attached: attached(page) }))
        }
        return visible
      }, 'tab picker for request ' + number)
      return async label => {
        if (label) await click(label)
        await Promise.race([done, wait(3000).then(() => { throw Error('Picker did not settle') })])
        await until('!' + button('OpenArc Tab'), 'picker dismissal')
        if (calls !== 1) throw Error('Expected exactly one response, received ' + calls)
        return result
      }
    }
    const displaySelected = button('Test screen') + `?.getAttribute('aria-pressed') === 'true'`
    const focusedCategory = 'document.activeElement === ' + button('Entire Screen')
    const panelLabelled = `(() => {
      const selected = document.querySelector('.share-dialog [role=tab][aria-selected=true]')
      const panel = document.querySelector('.share-dialog [role=tabpanel]')
      return !!selected?.id && !!panel?.id && selected.getAttribute('aria-controls') === panel.id && panel.getAttribute('aria-labelledby') === selected.id
    })()`
    const announced = pattern => ui(`/${pattern}/i.test(document.querySelector('.share-panel [role=status][aria-live=polite]')?.textContent || '')`)
    const screen = async () => {
      await click('Entire Screen')
      await until(displaySelected, 'automatic display selection')
      await click('Test screen')
    }
    let finish = await start(true)
    checks.noSelection = await ui(share + '?.disabled === true')
    checks.initialTab = enumerations === 0 && await ui(button('OpenArc Tab') + `?.getAttribute('aria-selected') === 'true'`)
    checks.tabPanel = await ui(panelLabelled)
    await screen()
    checks.screenPanel = await ui(panelLabelled)
    checks.optIn = await ui(toggle + '?.checked === false')
    await shot('screen-share')
    const silent = await finish('Share')
    checks.videoOnly = silent?.video?.id === 'screen:101:0' && !Object.hasOwn(silent, 'audio')
    finish = await start(true)
    await screen()
    await click('audio')
    await click('Window')
    await click('Test window')
    checks.windowPanel = await ui(panelLabelled)
    checks.window = await ui('!' + toggle)
    await screen()
    checks.reset = await ui(toggle + '?.checked === false')
    await click('audio')
    const chosen = await finish('Share with Audio')
    checks.audio = chosen?.video?.id === 'screen:101:0' && chosen.audio === 'loopback'
    finish = await start(true)
    await click('Window')
    await click('Test window')
    const windowOnly = await finish('Share')
    checks.windowOnly = windowOnly?.video?.id === 'window:202:0' && !Object.hasOwn(windowOnly, 'audio')
    finish = await start(false)
    await screen()
    checks.noAudioRequest = await ui('!' + toggle)
    checks.cancel = await finish('Cancel') === null
    const stale = { frame: page.mainFrame }
    finish = await start(true, stale)
    await screen()
    await click('audio')
    stale.frame = null
    checks.removedFrame = await finish('Share with Audio') === null
    let rejected = 0
    const invalid = handle({ frame: page.mainFrame, securityOrigin: 'https://other.invalid', videoRequested: true, audioRequested: false, userGesture: true }, value => {
      if (value === null) rejected++
    })
    await Promise.race([invalid, wait(3000).then(() => { throw Error('Mismatched sharing origin was not rejected') })])
    checks.mismatchedOrigin = rejected === 1 && await ui('!' + button('OpenArc Tab'))
    await page.executeJavaScript(`new Promise(resolve => {
      const frame = document.createElement('iframe')
      frame.onload = () => resolve(true)
      frame.src = '/child'
      document.body.appendChild(frame)
    })`)
    const child = page.mainFrame.frames[0]
    if (!child) throw Error('No child frame')
    finish = await start(true, { frame: child })
    await screen()
    await click('audio')
    await page.executeJavaScript("document.querySelector('iframe').src = '/other'")
    checks.childNavigation = await finish() === null
    await ui('window.offShare = window.openarc.on("overlay", state => { window.shareId = state?.permission?.requestId }); true')
    finish = await start(true)
    await screen()
    await click('audio')
    await ui('window.openarc.invoke("screenShare.sources", { requestId: window.shareId, type: "window" })')
    await click('Share with Audio')
    await until('!!' + button('Retry'), 'stale desktop choice')
    checks.staleListKeptOpen = await ui(`${share}?.disabled === true && !${toggle} && ${focusedCategory}`)
    await click('Retry')
    await until(displaySelected, 'replace stale desktop list')
    const replacement = await finish('Share')
    checks.staleListRecovered = replacement?.video?.id === 'screen:101:0' && !Object.hasOwn(replacement, 'audio')
    finish = await start(true)
    const token = () => ui('window.openarc.invoke("screenShare.sources", { requestId: window.shareId, type: "screen", request: false }).then(result => result.sources[0].id)')
    const replay = id => `window.openarc.invoke('screenShare.respond', { requestId: window.shareId, sourceId: ${JSON.stringify(id)}, shareAudio: true })`
    await screen()
    const previous = replay(await token())
    await click('OpenArc Tab')
    checks.hiddenListRejected = await ui(previous) === 'unavailable'
    checks.hiddenListCancel = await finish('Cancel') === null
    finish = await start(true)
    const repeat = replay(await token())
    access = 'denied'
    const repeated = await ui(`Promise.all([${repeat}, ${repeat}])`)
    checks.duplicateRevocation = repeated.join() === 'denied,denied' && await ui('!!' + button('OpenArc Tab'))
    access = 'granted'
    await screen()
    checks.oldSelectionRejected = await ui(repeat) === 'denied'
    const current = await finish('Share')
    checks.freshSelection = current?.video?.id === 'screen:101:0' && !Object.hasOwn(current, 'audio')
    await ui('window.offShare(); delete window.offShare; delete window.shareId; true')
    access = 'not-determined'
    const beforeRequest = enumerations
    finish = await start(true)
    checks.noSystemPromptForTabs = system.screenRequests === 0
    await click('Entire Screen')
    await until('!!' + button('Open System Settings'), 'first system request denied')
    checks.initialRequestDenied = system.screenRequests === 1 && access === 'denied' && enumerations === beforeRequest
    await click('Retry')
    await until('!!' + button('Open System Settings'), 'still denied after first request')
    checks.noPromptLoop = system.screenRequests === 1 && enumerations === beforeRequest && await ui(focusedCategory)
    access = 'granted'
    await click('Retry')
    await until(displaySelected, 'granted after first request')
    checks.initialRequestRecovered = system.screenRequests === 1 && await ui(focusedCategory)
    checks.initialRequestCancel = await finish('Cancel') === null

    // Chromium 152's screen preflight reports denied even before the first system request.
    access = 'denied'
    const beforeSetup = system.screenRequests
    const beforeSetupList = enumerations
    finish = await start(true)
    await click('Entire Screen')
    await until('!!' + button('Open System Settings'), 'unregistered screen access')
    checks.setupExplicit = system.screenRequests === beforeSetup && !settingsLinks.length && enumerations === beforeSetupList
    await click('Open System Settings')
    await until('/Open System Settings manually/.test(document.querySelector(".share-access [role=alert]")?.textContent)', 'manual setup fallback')
    checks.setupRegistrationFirst = settingsLinks.length === 1 && settingsLinks[0].requests === beforeSetup + 1 &&
      settingsLinks[0].url === 'x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture'
    await click('Open System Settings')
    await until('!document.querySelector(".share-access [role=alert]")', 'settings link retried')
    checks.setupRetry = settingsLinks.length === 2 && settingsLinks[1].url === settingsLinks[0].url && enumerations === beforeSetupList &&
      await ui(share + '?.disabled === true')
    const afterSetup = system.screenRequests
    access = 'granted'
    await click('Retry')
    await until(displaySelected, 'screen access enabled in settings')
    const afterSetupChoice = await finish('Share')
    checks.setupShare = afterSetupChoice?.video?.id === 'screen:101:0' && !Object.hasOwn(afterSetupChoice, 'audio') &&
      system.screenRequests === afterSetup && settingsLinks.length === 2
    finish = await start(true)
    await click('Window')
    await click('Test window')
    access = 'denied'
    await click('Share')
    await until('!!' + button('Retry'), 'window access revoked')
    access = 'granted'
    await click('Retry')
    await until('!!' + button('Test window'), 'restored window access')
    checks.windowSelectionReset = await ui(`${button('Test window')}?.getAttribute('aria-pressed') === 'false' && ${share}?.disabled === true && document.activeElement === ${button('Window')}`)
    await click('Test window')
    checks.windowRecovered = (await finish('Share'))?.video?.id === 'window:202:0'
    const accessMessages = { denied: 'allow screen recording', restricted: 'restricted', unknown: 'verify screen recording access' }
    for (const [blocked, message] of Object.entries(accessMessages)) {
      access = 'granted'
      finish = await start(true)
      await screen()
      await click('audio')
      access = blocked
      await click('Share with Audio')
      await until('!!' + button('Retry'), 'revoked after preview')
      checks[blocked + 'PreviewRevoked'] = await ui(`${share}?.disabled === true && !${toggle} && !${button('Test screen')} && ${focusedCategory}`)
      checks[blocked + 'PreviewMessage'] = await announced(message)
      if (blocked === 'denied') {
        access = 'granted'
        await click('Retry')
        await until(displaySelected, 'reconfirm after revoked access')
        checks.previewRetry = await ui(`${toggle}?.checked === false && ${focusedCategory}`)
        const retried = await finish('Share')
        checks.previewReconfirmed = retried?.video?.id === 'screen:101:0' && !Object.hasOwn(retried, 'audio')
      } else checks[blocked + 'PreviewCancel'] = await finish('Cancel') === null

      access = 'granted'
      revokeDuringEnumeration = blocked
      finish = await start(true)
      await click('Entire Screen')
      await until('!!' + button('Retry'), 'revoked during enumeration')
      checks[blocked + 'EnumerationRevoked'] = !revokeDuringEnumeration && await announced(message)
      checks[blocked + 'EnumerationCancel'] = await finish('Cancel') === null
    }
    for (const blocked of ['denied', 'restricted']) {
      access = blocked
      const before = enumerations
      finish = await start(true)
      await click('Entire Screen')
      await until('!!' + button('Retry'), 'permission recovery')
      const settings = button('Open System Settings')
      const restart = button('Restart OpenArc')
      checks[blocked + 'Actions'] = await ui(blocked === 'denied'
        ? `!!${settings} && !!${restart}`
        : `!${settings} && !${restart} && /restricted/i.test(document.body.innerText)`)
      checks[blocked + 'Blocked'] = await ui(`${share}?.disabled === true && !${toggle} && !${button('Test screen')}`)
      checks[blocked + 'NoEnumeration'] = before === enumerations
      await shot('screen-' + blocked)
      if (blocked === 'restricted') {
        checks.restrictedCancel = await finish('Cancel') === null
      } else {
        await click('Retry')
        await until('!!' + button('Open System Settings'), 'permission still denied')
        checks.retryStillBlocked = before === enumerations && await ui(share + '?.disabled === true')
        checks.retryDeniedFocus = await ui(focusedCategory) && await announced('allow screen recording')
        access = 'granted'
        await click('Retry')
        await until(displaySelected, 'restored display access')
        checks.retryGrantedFocus = await ui(focusedCategory) && await announced('source available')
        checks.retryOptIn = await ui(toggle + '?.checked === false')
        const retried = await finish('Share')
        checks.retryGranted = enumerations > before && retried?.video?.id === 'screen:101:0' && !Object.hasOwn(retried, 'audio')
      }
    }
    access = 'granted'
    const registrations = system.screenRequests
    const settings = button('Open System Settings')
    const restart = button('Restart OpenArc')
    access = 'unknown'
    const beforeCheck = enumerations
    const beforeLinks = settingsLinks.length
    finish = await start(true)
    await click('Entire Screen')
    await until('!!' + settings, 'unknown screen recording access')
    checks.unknownRecovery = await ui(`!!${restart} && ${share}?.disabled === true && !${toggle} && ${focusedCategory} && !/Turn on OpenArc|Allow screen recording/i.test(document.body.innerText)`) &&
      await announced(accessMessages.unknown)
    await shot('screen-unknown')
    await click('Open System Settings')
    await click('Retry')
    await until('!!' + settings, 'screen access still unknown')
    checks.unknownNoEnumerationOrRegistration = enumerations === beforeCheck && system.screenRequests === registrations &&
      settingsLinks.length === beforeLinks + 1 && settingsLinks.at(-1).url === settingsLinks[0].url && await ui(share + '?.disabled === true')
    access = 'granted'
    await click('Retry')
    await until(displaySelected, 'recovered screen access check')
    checks.unknownRetry = await ui(`${toggle}?.checked === false && ${focusedCategory}`)
    const recovered = await finish('Share')
    checks.unknownRecovered = recovered?.video?.id === 'screen:101:0' && !Object.hasOwn(recovered, 'audio')
    for (const mode of ['empty', 'rejected', 'stalled']) {
      failure = mode
      finish = await start(true)
      await click('Entire Screen')
      if (mode !== 'stalled') {
        await until('!!' + button('Retry'), 'transient ' + mode)
        checks[mode + 'RetryFirst'] = await ui(`!${settings} && !${restart} && ${share}?.disabled === true && !${toggle}`)
        await click('Retry')
      }
      await until('!!' + settings, 'recovery after ' + mode, mode === 'stalled' ? 400 : 100)
      checks[mode + 'Recovery'] = await ui(`!!${restart} && ${share}?.disabled === true && !${toggle} && ${focusedCategory} && !/Turn on OpenArc/.test(document.body.innerText)`) &&
        await announced('check screen recording access')
      if (mode === 'stalled') await shot('screen-timeout')
      failure = undefined
      const beforeRetry = enumerations
      const sent = requests
      await click('Retry')
      if (mode === 'stalled') {
        await until(() => requests > sent, 'retry request while timed-out list is still outstanding')
        stalled.shift()()
        await until(`!!${button('Late screen')} || ${displaySelected}`, 'retry after timeout')
        checks.retryFreshEnumeration = enumerations === beforeRetry + 1
        checks.lateListIgnored = await ui(`!${button('Late screen')} && ${displaySelected}`)
      } else await until(displaySelected, 'retry after ' + mode)
      const result = await finish('Share')
      checks[mode + 'Recovered'] = result?.video?.id === 'screen:101:0' && !Object.hasOwn(result, 'audio') && system.screenRequests === registrations
    }
    failure = 'stalled'
    const beforeCancel = enumerations
    finish = await start(true)
    await click('Window')
    await until(() => stalled.length === 1, 'pending window list')
    checks.cancelEnumerating = await finish('Cancel') === null
    const beforeReopen = requests
    finish = await start(true)
    await click('Window')
    await until(() => requests > beforeReopen, 'reopened picker loading')
    checks.cancelReopen = await finish('Cancel') === null
    checks.independentWindowLists = enumerations === beforeCancel + 2 && stalled.length === 2
    failure = undefined
    finish = await start(true)
    await click('Window')
    if (checks.independentWindowLists) {
      await until('!!' + button('Retry'), 'busy window lists')
      checks.boundedWindowLists = running.size === 2 && enumerations === beforeCancel + 2 && await ui(share + '?.disabled === true')
      await screen()
      checks.separateScreenList = running.size === 2 && enumerations === beforeCancel + 3
      await click('Window')
      await until('!!' + button('Retry'), 'window lists still busy')
      stalled.shift()()
      await until(() => running.size === 1, 'window list released')
      await click('Retry')
      await until('!!' + button('Test window'), 'fresh window list')
    }
    stalled.shift()()
    await until(() => !running.size, 'cancelled window lists completed')
    await until(`!!${button('Late window')} || !!${button('Test window')}`, 'window list after cancellation')
    checks.oldWindowListIgnored = await ui(`!${button('Late window')} && !!${button('Test window')} && ${share}?.disabled === true`)
    if (checks.oldWindowListIgnored) {
      await click('Test window')
      checks.recoveredWindowChoice = (await finish('Share'))?.video?.id === 'window:202:0'
    } else await finish('Cancel')
    for (const [name, outcome, message] of [
      ['start', 'failed', 'Screen sharing couldn’t start'],
      ['audio', 'audio-unavailable', 'Sharing without system audio']
    ]) {
      const audio = name === 'audio'
      finish = await start(audio)
      await screen()
      if (audio) await click('audio')
      const result = await finish(audio ? 'Share with Audio' : 'Share')
      const linksBefore = settingsLinks.length
      const requestsBefore = system.screenRequests
      if (result?.video?.id !== 'screen:101:0' || result.audio !== (audio ? 'loopback' : undefined)) throw Error('Unexpected desktop choice')
      ipcMain.emit('screen-capture-start', { sender: page, senderFrame: page.mainFrame }, outcome)
      const toast = await until(() => webContents.getAllWebContents().find(wc => wc.getURL().includes('hud=toast') && attached(wc)), message)
      await until(() => toast.executeJavaScript(`document.querySelector('[role=status]')?.textContent.includes(${JSON.stringify(message)}) &&
        document.querySelector('[role=status] button')?.textContent === 'System Settings'`), message)
      await require('./wait-for-toast.cjs')(toast, 100)
      checks[name + 'Notice'] = settingsLinks.length === linksBefore && await toast.executeJavaScript(`(() => {
        const card = document.querySelector('[role=status]')
        const button = card.querySelector('button')
        const rect = button.getBoundingClientRect()
        return card.textContent.includes('share again') &&
          [...card.querySelectorAll('.truncate')].every(el => el.scrollWidth <= el.clientWidth) &&
          button.contains(document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2))
      })()`)
      if (dir) req('node:fs').writeFileSync(dir + '/screen-' + name + '-notice.png', await require('./capture-view.cjs')(toast))
      verifyMocks()
      await toast.executeJavaScript('document.querySelector("[role=status] button").click()')
      await until(() => settingsLinks.length > linksBefore, 'explicit settings handoff')
      checks[name + 'Settings'] = settingsLinks.length === linksBefore + 1 && settingsLinks.at(-1).url === settingsLinks[0].url && system.screenRequests === requestsBefore
    }
    return { checks, failed: Object.keys(checks).filter((k) => !checks[k]) }
  } finally {
    for (const finish of stalled) finish()
    prototype.setDisplayMediaRequestHandler = register
    systemPreferences.getMediaAccessStatus = originalStatus
    desktopCapturer.getSources = original
    systemShell.openExternal = openExternal
    server.close()
  }
}
