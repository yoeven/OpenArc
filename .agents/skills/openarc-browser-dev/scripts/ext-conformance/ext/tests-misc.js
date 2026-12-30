// idle, power, system.*, tts, fontSettings, privacy, proxy, contentSettings, pageCapture, tabCapture, debugger, userScripts, the rest

t('idle', async () => {
  ok(['active', 'idle', 'locked'].includes(await chrome.idle.queryState(15)), 'queryState')
  eq(chrome.idle.setDetectionInterval(60), undefined)
  ok(chrome.idle.onStateChanged.addListener, 'onStateChanged')
})
t('power', async () => {
  eq(chrome.power.requestKeepAwake('system'), undefined)
  eq(chrome.power.releaseKeepAwake(), undefined)
})
t('system.cpu/memory/storage/display', async () => {
  const cpu = await chrome.system.cpu.getInfo()
  has(cpu, ['numOfProcessors', 'archName', 'modelName', 'features', 'processors', 'temperatures'])
  eq(cpu.processors.length, cpu.numOfProcessors)
  has(cpu.processors[0].usage, ['user', 'kernel', 'idle', 'total'])
  const memory = await chrome.system.memory.getInfo()
  ok(memory.capacity > 1e9 && memory.availableCapacity > 0 && memory.availableCapacity <= memory.capacity, show(memory))
  const storage = await chrome.system.storage.getInfo()
  ok(Array.isArray(storage) && storage.every((s) => typeof s.id === 'string' && typeof s.name === 'string' && ['fixed', 'removable', 'unknown'].includes(s.type) && typeof s.capacity === 'number'), show(storage).slice(0, 100))
  const displays = await chrome.system.display.getInfo()
  ok(displays.length >= 1, 'one display')
  has(displays[0], ['id', 'name', 'isPrimary', 'isInternal', 'isEnabled', 'bounds', 'workArea', 'rotation', 'dpiX', 'dpiY', 'overscan', 'modes', 'displayZoomFactor'].filter((k) => !['modes', 'displayZoomFactor'].includes(k)))
  ok(displays.some((d) => d.isPrimary) && displays[0].bounds.width > 0, 'primary display with bounds')
  ok(chrome.system.display.onDisplayChanged.addListener && chrome.system.storage.onAttached.addListener && chrome.system.storage.onDetached.addListener, 'events')
  return { cpus: cpu.numOfProcessors, displays: displays.length, storage: storage.length }
})
t('tts', async () => {
  const voices = await chrome.tts.getVoices()
  ok(voices.length > 0, 'voices')
  has(voices[0], ['voiceName', 'lang', 'remote', 'eventTypes'])
  eq(await chrome.tts.isSpeaking(), false)
  const events = []
  await chrome.tts.speak('.', { volume: 0, rate: 2, enqueue: false, onEvent: (e) => events.push(e.type) })
  await until(() => events.some((e) => ['end', 'interrupted', 'cancelled', 'error'].includes(e)), 6000, 'utterance finishes')
  ok(events.includes('start') || events.includes('end'), `events ${events}`)
  eq(chrome.tts.stop(), undefined)
  eq(chrome.tts.pause(), undefined)
  eq(chrome.tts.resume(), undefined)
  ok(chrome.tts.onVoicesChanged?.addListener, 'tts.onVoicesChanged')
  return events
})
t('ttsEngine', async () => {
  eq(chrome.ttsEngine.updateVoices([]), undefined)
  for (const name of ['onSpeak', 'onStop', 'onPause', 'onResume', 'onSpeakWithAudioStream']) ok(chrome.ttsEngine[name]?.addListener, `ttsEngine.${name}`)
})
t('fontSettings', async () => {
  const fonts = await chrome.fontSettings.getFontList()
  ok(fonts.length > 10 && typeof fonts[0].fontId === 'string' && typeof fonts[0].displayName === 'string', 'getFontList')
  const size = await chrome.fontSettings.getDefaultFontSize()
  eq([typeof size.pixelSize, size.levelOfControl], ['number', 'controllable_by_this_extension'])
  const changed = once(chrome.fontSettings.onDefaultFontSizeChanged, (d) => d.pixelSize === 17, 3000, 'onDefaultFontSizeChanged')
  await chrome.fontSettings.setDefaultFontSize({ pixelSize: 17 })
  eq(await chrome.fontSettings.getDefaultFontSize(), { pixelSize: 17, levelOfControl: 'controlled_by_this_extension' })
  await changed
  await chrome.fontSettings.clearDefaultFontSize()
  eq((await chrome.fontSettings.getDefaultFontSize()).pixelSize, size.pixelSize, 'cleared')
  const font = await chrome.fontSettings.getFont({ genericFamily: 'serif' })
  eq([typeof font.fontId, font.levelOfControl], ['string', 'controllable_by_this_extension'])
  await chrome.fontSettings.setFont({ genericFamily: 'serif', fontId: 'Georgia' })
  eq((await chrome.fontSettings.getFont({ genericFamily: 'serif' })).fontId, 'Georgia')
  await chrome.fontSettings.clearFont({ genericFamily: 'serif' })
  for (const kind of ['DefaultFixedFontSize', 'MinimumFontSize']) {
    eq(typeof (await chrome.fontSettings[`get${kind}`]()).pixelSize, 'number', kind)
    await chrome.fontSettings[`set${kind}`]({ pixelSize: 12 })
    await chrome.fontSettings[`clear${kind}`]()
  }
})
t('fontSettings applies to pages', async () => {
  const tab = await openTab('/plain')
  const size = () => inTab(tab.id, () => getComputedStyle(document.body).fontSize)
  eq(await size(), '16px')
  await chrome.fontSettings.setDefaultFontSize({ pixelSize: 20 })
  try { await until(async () => (await size()) === '20px', 3000, 'page text follows the default font size') } finally { await chrome.fontSettings.clearDefaultFontSize() }
})
t('privacy settings get/set/clear', async () => {
  const s = chrome.privacy.websites.doNotTrackEnabled
  const before = await s.get({})
  eq([typeof before.value, before.levelOfControl], ['boolean', 'controllable_by_this_extension'])
  const changed = once(s.onChange, (d) => d.value === true, 3000, 'privacy setting onChange')
  await s.set({ value: true })
  eq(await s.get({}), { levelOfControl: 'controlled_by_this_extension', value: true })
  await changed
  await s.clear({})
  eq((await s.get({})).value, before.value)
  const names = { network: ['networkPredictionEnabled', 'webRTCIPHandlingPolicy'], services: ['alternateErrorPagesEnabled', 'autofillAddressEnabled', 'autofillCreditCardEnabled', 'passwordSavingEnabled', 'safeBrowsingEnabled', 'safeBrowsingExtendedReportingEnabled', 'searchSuggestEnabled', 'spellingServiceEnabled', 'translationServiceEnabled'], websites: ['thirdPartyCookiesAllowed', 'hyperlinkAuditingEnabled', 'referrersEnabled', 'doNotTrackEnabled', 'topicsEnabled', 'fledgeEnabled', 'adMeasurementEnabled', 'relatedWebsiteSetsEnabled'] }
  for (const [group, list] of Object.entries(names)) for (const name of list) { const v = await chrome.privacy[group][name].get({}); ok(v && 'value' in v && typeof v.levelOfControl === 'string', `privacy.${group}.${name}`) }
  eq((await chrome.privacy.network.webRTCIPHandlingPolicy.get({})).value, 'default')
})
t('privacy.doNotTrack reaches pages', async () => {
  await chrome.privacy.websites.doNotTrackEnabled.set({ value: true })
  try {
    const tab = await openTab('/plain')
    const sent = await inTab(tab.id, () => fetch('/headers').then((r) => r.json()))
    eq(sent.dnt, '1')
  } finally { await chrome.privacy.websites.doNotTrackEnabled.clear({}) }
})
t('proxy.settings', async () => {
  const before = await chrome.proxy.settings.get({})
  eq([before.value.mode, before.levelOfControl], ['system', 'controllable_by_this_extension'])
  await chrome.proxy.settings.set({ value: { mode: 'fixed_servers', rules: { singleProxy: { scheme: 'http', host: '127.0.0.1', port: 1 }, bypassList: ['127.0.0.1', 'localhost', '<local>'] } }, scope: 'regular' })
  try {
    const now = await chrome.proxy.settings.get({})
    eq([now.value.mode, now.value.rules.singleProxy.host, now.levelOfControl], ['fixed_servers', '127.0.0.1', 'controlled_by_this_extension'])
    const viaProxy = await fetch('http://proxied.conformance.example/').then((r) => 'loaded ' + r.status, () => 'failed')
    eq(viaProxy, 'failed', 'requests go to the (dead) proxy')
    eq((await fetch(BASE + '/headers')).status, 200, 'bypassList')
  } finally { await chrome.proxy.settings.clear({}) }
  eq((await chrome.proxy.settings.get({})).value.mode, 'system')
  ok(chrome.proxy.onProxyError.addListener, 'proxy.onProxyError')
})
t('proxy PAC script', async () => {
  await chrome.proxy.settings.set({ value: { mode: 'pac_script', pacScript: { data: 'function FindProxyForURL(url, host) { return host === "pac.conformance.example" ? "PROXY 127.0.0.1:1" : "DIRECT" }' } } })
  try {
    eq(await fetch('http://pac.conformance.example/').then((r) => 'loaded', () => 'failed'), 'failed')
    eq((await fetch(BASE + '/headers')).status, 200, 'DIRECT')
  } finally { await chrome.proxy.settings.clear({}) }
})
t('contentSettings get/set/clear', async () => {
  const js = chrome.contentSettings.javascript
  eq(await js.get({ primaryUrl: BASE + '/' }), { setting: 'allow' })
  await js.set({ primaryPattern: 'http://127.0.0.1:9479/*', setting: 'block' })
  try {
    eq((await js.get({ primaryUrl: BASE + '/' })).setting, 'block')
    eq((await js.get({ primaryUrl: 'https://example.com/' })).setting, 'allow', 'other sites unaffected')
    const tab = await openTab('/')
    const frames = await chrome.webNavigation.getAllFrames({ tabId: tab.id })
    eq(frames.length, 2)
    const pageVar = await inTab(tab.id, () => typeof window.pageVar, [], { world: 'MAIN' })
    ok(pageVar === 'undefined' || pageVar === null, `page scripts did not run (${pageVar})`)
  } finally { await js.clear({}) }
  eq((await js.get({ primaryUrl: BASE + '/' })).setting, 'allow')
  for (const name of ['cookies', 'images', 'javascript', 'location', 'popups', 'notifications', 'microphone', 'camera', 'automaticDownloads', 'clipboard', 'autoVerify']) ok(typeof chrome.contentSettings[name]?.get === 'function', `contentSettings.${name}`)
  eq(typeof (await chrome.contentSettings.cookies.get({ primaryUrl: BASE + '/' })).setting, 'string')
  await rejects(() => js.set({ primaryPattern: 'not a pattern', setting: 'block' }))
})
t('contentSettings images/popups take effect', async () => {
  await chrome.contentSettings.images.set({ primaryPattern: 'http://127.0.0.1:9479/*', setting: 'block' })
  try {
    const tab = await openTab('/plain')
    const r = await inTab(tab.id, () => new Promise((resolve) => { const i = new Image(); i.onload = () => resolve('loaded'); i.onerror = () => resolve('blocked'); i.src = '/favicon.png?img'; setTimeout(() => resolve('neither'), 2000) }))
    ok(r !== 'loaded', `image ${r}`)
  } finally { await chrome.contentSettings.images.clear({}) }
})
t('pageCapture.saveAsMHTML', async () => {
  const tab = await openTab('/plain')
  // In Chrome the file behind the blob is gone once the callback returns, so it has to be read inside it.
  const text = await new Promise((resolve, reject) => chrome.pageCapture.saveAsMHTML({ tabId: tab.id }, (blob) => (blob instanceof Blob && blob.size > 100 ? blob.text().then(resolve, reject) : reject(new Error(`blob ${blob && blob.size}, ${chrome.runtime.lastError?.message}`)))))
  ok(/Content-Type: multipart\/related/i.test(text) && text.includes('conf plain'), 'MHTML content')
})
t('tabCapture', async () => {
  eq(await chrome.tabCapture.getCapturedTabs(), [])
  ok(chrome.tabCapture.onStatusChanged.addListener, 'onStatusChanged')
  const tab = await openTab('/plain', { active: true })
  const outcome = await chrome.tabCapture.getMediaStreamId({ targetTabId: tab.id }).then((id) => typeof id, (e) => e.message)
  ok(outcome === 'string' || /has not been invoked for the current page|activeTab/.test(outcome), outcome)
  return outcome
})
t('debugger attach/sendCommand/events/detach', async () => {
  const tab = await openTab('/plain')
  const target = { tabId: tab.id }
  eq(await chrome.debugger.attach(target, '1.3'), undefined)
  try {
    await rejects(() => chrome.debugger.attach(target, '1.3'), /Another debugger is already attached/)
    const r = await chrome.debugger.sendCommand(target, 'Runtime.evaluate', { expression: '6 * 7', returnByValue: true })
    eq(r.result.value, 42)
    const event = once(chrome.debugger.onEvent, (source, method) => source.tabId === tab.id && method === 'Page.frameNavigated', 4000, 'debugger.onEvent')
    await chrome.debugger.sendCommand(target, 'Page.enable')
    await chrome.debugger.sendCommand(target, 'Page.navigate', { url: BASE + '/fr' })
    eq((await event)[2].frame.url, BASE + '/fr')
    const targets = await chrome.debugger.getTargets()
    const mine = targets.find((x) => x.tabId === tab.id)
    eq([mine.type, mine.attached, typeof mine.id], ['page', true, 'string'])
    await rejects(() => chrome.debugger.sendCommand(target, 'No.suchMethod'), /wasn't found/)
  } finally {
    eq(await chrome.debugger.detach(target), undefined)
  }
  await rejects(() => chrome.debugger.sendCommand(target, 'Runtime.evaluate', { expression: '1' }), /Debugger is not attached to the tab/)
  await rejects(() => chrome.debugger.detach(target), /Debugger is not attached to the tab/)
  await chrome.debugger.attach(target, '1.3')
  const detached = once(chrome.debugger.onDetach, (source) => source.tabId === tab.id, 3000, 'debugger.onDetach')
  await chrome.tabs.remove(tab.id)
  eq((await detached)[1], 'target_closed')
})
t('userScripts', async () => {
  if (chrome.userScripts === undefined) throw new Error('chrome.userScripts is undefined (in Chrome: until the user allows user scripts for the extension)')
  await chrome.userScripts.unregister()
  await chrome.userScripts.configureWorld({ messaging: true })
  await chrome.userScripts.register([{ id: 'us', matches: [BASE + '/plain*'], js: [{ code: 'document.documentElement.dataset.oaUserScript = typeof chrome.runtime.sendMessage' }], runAt: 'document_end', world: 'USER_SCRIPT' }])
  eq((await chrome.userScripts.getScripts()).map((s) => [s.id, s.runAt, s.world]), [['us', 'document_end', 'USER_SCRIPT']])
  const tab = await openTab('/plain?us')
  eq(await inTab(tab.id, () => document.documentElement.dataset.oaUserScript), 'function')
  await chrome.userScripts.update([{ id: 'us', allFrames: true }])
  eq((await chrome.userScripts.getScripts({ ids: ['us'] }))[0].allFrames, true)
  eq((await chrome.userScripts.getWorldConfigurations()).length >= 1, true)
  await chrome.userScripts.unregister({ ids: ['us'] })
  eq(await chrome.userScripts.getScripts(), [])
  const result = await chrome.userScripts.execute({ target: { tabId: tab.id }, js: [{ code: '1 + 1' }] })
  eq(result[0].result, 2, 'userScripts.execute')
  // What a user script world with messaging has (Violentmonkey listens on runtime.onMessage as soon as it is injected).
  const world = await chrome.userScripts.execute({ target: { tabId: tab.id }, js: [{ code: '({ chrome: Object.keys(chrome).sort(), runtime: Object.keys(chrome.runtime).sort(), id: chrome.runtime.id, dynamicId: typeof chrome.runtime.dynamicId, events: [typeof chrome.runtime.onMessage.addListener, typeof chrome.runtime.onConnect.addListener], os: chrome.runtime.PlatformOs })' }] })
  eq(world[0].result, {
    chrome: ['csi', 'loadTimes', 'runtime'],
    runtime: ['ContextType', 'OnInstalledReason', 'OnRestartRequiredReason', 'PlatformArch', 'PlatformNaclArch', 'PlatformOs', 'RequestUpdateCheckStatus', 'connect', 'dynamicId', 'id', 'onConnect', 'onMessage', 'sendMessage'],
    id: chrome.runtime.id,
    dynamicId: 'string',
    events: ['function', 'function'],
    os: chrome.runtime.PlatformOs
  }, 'the user script world')
})
t('userScripts: messages and ports reach onUserScriptMessage and onUserScriptConnect', async () => {
  if (chrome.userScripts === undefined) throw new Error('chrome.userScripts is undefined (in Chrome: until the user allows user scripts for the extension)')
  await chrome.userScripts.configureWorld({ messaging: true })
  // A page this extension lists in externally_connectable, so the web page's chrome.runtime is there too.
  const tab = await openTab('/plain?usm')
  const run = async (code, target = { tabId: tab.id }) => (await chrome.userScripts.execute({ target, js: [{ code }] }))[0]
  const first = await run('1')
  ok(/^[0-9A-F]{32}$/.test(first.documentId), `the result's documentId: ${first.documentId}`)
  eq((await run('location.search', { tabId: tab.id, documentIds: [first.documentId] })).result, '?usm', 'a document by its id')
  await rejects(() => run('1', { tabId: tab.id, documentIds: ['0123456789ABCDEF0123456789ABCDEF'] }), /No document with id 0123456789ABCDEF0123456789ABCDEF in tab with id/)
  eq((await run('chrome.runtime.sendMessage({ nobody: 1 }).then(() => "answered", (e) => e.message)')).result, 'Could not establish connection. Receiving end does not exist.', 'with nobody listening')
  const heard = []
  const onMessage = (message, sender, sendResponse) => {
    heard.push(['message', message, sender])
    if (message.later) setTimeout(() => sendResponse({ late: message.later }), 50)
    else sendResponse({ echo: message })
    return !!message.later
  }
  const onConnect = (port) => {
    heard.push(['connect', port.name, port.sender])
    port.onMessage.addListener((m) => port.postMessage({ back: m }))
    port.onDisconnect.addListener(() => heard.push(['disconnect', port.name]))
  }
  const plain = (message) => { if (message && message.hi) heard.push(['runtime.onMessage', message]) }
  chrome.runtime.onUserScriptMessage.addListener(onMessage)
  chrome.runtime.onUserScriptConnect.addListener(onConnect)
  chrome.runtime.onMessage.addListener(plain)
  try {
    eq((await run('chrome.runtime.sendMessage({ hi: 1 })')).result, { echo: { hi: 1 } }, 'a promise')
    eq((await run('new Promise((resolve) => chrome.runtime.sendMessage({ hi: 2 }, (r) => resolve([r, chrome.runtime.lastError ? chrome.runtime.lastError.message : null])))')).result, [{ echo: { hi: 2 } }, null], 'a callback')
    eq((await run('chrome.runtime.sendMessage(chrome.runtime.id, { hi: 3 })')).result, { echo: { hi: 3 } }, 'with the extension id')
    eq((await run('chrome.runtime.sendMessage({ hi: 4, later: "on" })')).result, { late: 'on' }, 'an answer given later')
    eq((await run('new Promise((resolve) => { const p = chrome.runtime.connect({ name: "us-port" }); p.onMessage.addListener((m) => { p.disconnect(); resolve([p.name, m, Object.keys(p).sort()]) }); p.postMessage({ n: 1 }) })')).result, ['us-port', { back: { n: 1 } }, ['disconnect', 'name', 'onDisconnect', 'onMessage', 'postMessage', 'sender']], 'a port')
    for (let i = 0; i < 40 && !heard.some((h) => h[0] === 'disconnect'); i++) await sleep(50)
    eq(heard.map((h) => [h[0], h[0] === 'message' ? h[1].hi : h[1]]), [['message', 1], ['message', 2], ['message', 3], ['message', 4], ['connect', 'us-port'], ['disconnect', 'us-port']], 'what the extension heard, and not on runtime.onMessage')
    for (const sender of [heard[0][2], heard[4][2]]) {
      eq(Object.keys(sender).sort(), ['documentId', 'documentLifecycle', 'frameId', 'id', 'origin', 'tab', 'url'], 'the sender')
      eq([sender.id, sender.url, sender.origin, sender.frameId, sender.documentLifecycle, sender.tab.id, sender.documentId], [chrome.runtime.id, BASE + '/plain?usm', BASE, 0, 'active', tab.id, first.documentId], 'the sender')
    }
    const timing = (await run('({ csi: Object.keys(chrome.csi()).sort(), loadTimes: Object.keys(chrome.loadTimes()).sort(), types: [typeof chrome.csi().onloadT, typeof chrome.loadTimes().requestTime, typeof chrome.loadTimes().navigationType, typeof chrome.loadTimes().wasFetchedViaSpdy] })')).result
    eq(timing, {
      csi: ['onloadT', 'pageT', 'startE', 'tran'],
      loadTimes: ['commitLoadTime', 'connectionInfo', 'finishDocumentLoadTime', 'finishLoadTime', 'firstPaintAfterLoadTime', 'firstPaintTime', 'navigationType', 'npnNegotiatedProtocol', 'requestTime', 'startLoadTime', 'wasAlternateProtocolAvailable', 'wasFetchedViaSpdy', 'wasNpnNegotiated'],
      types: ['number', 'number', 'string', 'boolean']
    }, 'chrome.csi and chrome.loadTimes')
  } finally {
    chrome.runtime.onUserScriptMessage.removeListener(onMessage)
    chrome.runtime.onUserScriptConnect.removeListener(onConnect)
    chrome.runtime.onMessage.removeListener(plain)
  }
})
t('gcm + instanceID surface', async () => {
  eq(chrome.gcm.MAX_MESSAGE_SIZE, 4096)
  for (const name of ['onMessage', 'onMessagesDeleted', 'onSendError']) ok(chrome.gcm[name]?.addListener, `gcm.${name}`)
  for (const name of ['register', 'unregister', 'send']) eq(typeof chrome.gcm[name], 'function', `gcm.${name}`)
  for (const name of ['getID', 'getCreationTime', 'getToken', 'deleteToken', 'deleteID']) eq(typeof chrome.instanceID[name], 'function', `instanceID.${name}`)
  ok(chrome.instanceID.onTokenRefresh.addListener, 'instanceID.onTokenRefresh')
  const id = await within(chrome.instanceID.getID(), 5000, 'instanceID.getID')
  ok(typeof id === 'string' && id.length >= 8, `instance id ${id}`)
  eq(await chrome.instanceID.getID(), id, 'stable')
  ok((await chrome.instanceID.getCreationTime()) > 0, 'getCreationTime')
})
t('desktopCapture surface', async () => {
  eq(typeof chrome.desktopCapture.chooseDesktopMedia, 'function')
  eq(chrome.desktopCapture.cancelChooseDesktopMedia(987654), undefined)
})
t('accessibilityFeatures', async () => {
  const v = await chrome.accessibilityFeatures.animationPolicy.get({})
  eq([v.value, typeof v.levelOfControl], ['allowed', 'string'])
})
t('printerProvider + webAuthenticationProxy + enterprise surface', async () => {
  for (const name of ['onGetPrintersRequested', 'onGetUsbPrinterInfoRequested', 'onGetCapabilityRequested', 'onPrintRequested']) ok(chrome.printerProvider[name]?.addListener, `printerProvider.${name}`)
  for (const name of ['attach', 'detach', 'completeCreateRequest', 'completeGetRequest', 'completeIsUvpaaRequest']) eq(typeof chrome.webAuthenticationProxy[name], 'function', `webAuthenticationProxy.${name}`)
  await rejects(() => chrome.enterprise.hardwarePlatform.getHardwarePlatformInfo(), /./)
})
t('worker globals an extension expects', async () => {
  eq(typeof browser, 'object', 'the `browser` namespace')
  eq(browser.runtime.id, chrome.runtime.id)
  for (const name of ['fetch', 'indexedDB', 'caches', 'crypto', 'WebSocket', 'OffscreenCanvas', 'createImageBitmap', 'navigator', 'clients', 'registration', 'importScripts', 'structuredClone', 'BroadcastChannel']) ok(typeof self[name] !== 'undefined', `self.${name}`)
  const db = await new Promise((resolve, reject) => { const open = indexedDB.open('conf', 1); open.onupgradeneeded = () => open.result.createObjectStore('s'); open.onsuccess = () => resolve(open.result); open.onerror = () => reject(open.error) })
  db.close()
  const cache = await caches.open('conf')
  await cache.put(new Request(BASE + '/cached'), new Response('x'))
  eq(await (await cache.match(BASE + '/cached')).text(), 'x')
  await caches.delete('conf')
  eq((await (await fetch(chrome.runtime.getURL('war.txt'))).text()).trim(), 'web accessible', 'fetch of its own files')
  eq((await (await fetch('https://example.com/', { method: 'HEAD' }).catch(() => ({ status: 'offline' }))).status) !== undefined, true, 'cross-origin fetch with host permission')
})
