// Manifest V2 behaviour, as Chrome had it until it dropped Manifest V2 (Chrome 139) and as the extensions still written for it expect.
t('background page: a real page with the API', async () => {
  ok(typeof window === 'object' && typeof document === 'object' && typeof localStorage === 'object', 'a page, not a worker')
  eq(location.pathname, '/_generated_background_page.html')
  eq(chrome.runtime.getManifest().manifest_version, 2)
  eq(chrome.extension.getBackgroundPage() === window, true, 'extension.getBackgroundPage is this page')
  eq((await c('runtime.getBackgroundPage')) === window, true, 'runtime.getBackgroundPage is this page')
  eq(chrome.i18n.getMessage('name'), 'OpenArc MV2 conformance')
  eq(chrome.runtime.getManifest().name, 'OpenArc MV2 conformance')
  eq(chrome.extension.getURL('a/b.png'), `chrome-extension://${chrome.runtime.id}/a/b.png`)
  eq(chrome.extension.inIncognitoContext, false)
  eq(eval('6 * 7'), 42, "the manifest's content_security_policy allows eval")
})
t('runtime.onInstalled fired in the background page', async () => {
  await until(() => installed.length, 3000, 'onInstalled')
  ok(['install', 'update'].includes(installed[0].reason), installed[0].reason)
  return installed[0]
})
t('Manifest V2 API surface', async () => {
  const functions = [
    'browserAction.setTitle', 'browserAction.getTitle', 'browserAction.setIcon', 'browserAction.setPopup', 'browserAction.getPopup', 'browserAction.setBadgeText', 'browserAction.getBadgeText',
    'browserAction.setBadgeBackgroundColor', 'browserAction.getBadgeBackgroundColor', 'browserAction.enable', 'browserAction.disable',
    'tabs.executeScript', 'tabs.insertCSS', 'tabs.removeCSS', 'tabs.getSelected', 'tabs.getAllInWindow', 'tabs.sendRequest', 'tabs.sendMessage', 'tabs.connect', 'tabs.captureVisibleTab', 'tabs.detectLanguage',
    'tabs.create', 'tabs.update', 'tabs.remove', 'tabs.query', 'tabs.get', 'tabs.getCurrent', 'tabs.reload', 'tabs.duplicate', 'tabs.move', 'tabs.highlight', 'tabs.getZoom', 'tabs.setZoom',
    'extension.getURL', 'extension.getViews', 'extension.getBackgroundPage', 'extension.sendMessage', 'extension.sendRequest', 'extension.connect', 'extension.isAllowedIncognitoAccess', 'extension.isAllowedFileSchemeAccess',
    'runtime.getBackgroundPage', 'runtime.sendMessage', 'runtime.connect', 'runtime.openOptionsPage', 'runtime.setUninstallURL', 'runtime.reload', 'runtime.getPlatformInfo', 'runtime.getManifest', 'runtime.getURL',
    'webRequest.handlerBehaviorChanged', 'storage.local.get', 'storage.sync.get', 'contextMenus.create', 'contextMenus.update', 'contextMenus.remove', 'contextMenus.removeAll', 'cookies.getAll', 'cookies.set',
    'notifications.create', 'alarms.create', 'history.search', 'bookmarks.getTree', 'management.getSelf', 'idle.queryState', 'downloads.search', 'webNavigation.getAllFrames', 'windows.getAll', 'windows.create',
    'i18n.getMessage', 'i18n.getUILanguage', 'commands.getAll', 'permissions.contains', 'permissions.request'
  ]
  const events = [
    'browserAction.onClicked', 'extension.onMessage', 'extension.onRequest', 'extension.onConnect', 'extension.onMessageExternal', 'extension.onRequestExternal', 'extension.onConnectExternal',
    'tabs.onSelectionChanged', 'tabs.onActiveChanged', 'tabs.onHighlightChanged', 'tabs.onUpdated', 'tabs.onCreated', 'tabs.onRemoved', 'tabs.onActivated', 'tabs.onReplaced',
    'runtime.onMessage', 'runtime.onConnect', 'runtime.onInstalled', 'runtime.onStartup', 'runtime.onSuspend', 'runtime.onMessageExternal',
    'webRequest.onBeforeRequest', 'webRequest.onBeforeSendHeaders', 'webRequest.onHeadersReceived', 'webRequest.onAuthRequired', 'webRequest.onCompleted', 'webRequest.onErrorOccurred',
    'storage.onChanged', 'contextMenus.onClicked', 'commands.onCommand', 'alarms.onAlarm', 'webNavigation.onCommitted', 'windows.onFocusChanged', 'cookies.onChanged', 'notifications.onClicked'
  ]
  const at = (path) => path.split('.').reduce((o, k) => (o == null ? undefined : o[k]), chrome)
  const missing = [...functions.filter((f) => typeof at(f) !== 'function'), ...events.filter((e) => typeof (at(e) && at(e).addListener) !== 'function')]
  eq(missing, [], 'missing')
  eq([typeof chrome.action, typeof chrome.pageAction, typeof chrome.scripting, typeof chrome.declarativeNetRequest], ['undefined', 'undefined', 'undefined', 'undefined'], 'Manifest V3 names an extension like this one does not get')
})
t('callbacks and runtime.lastError', async () => {
  const r = await new Promise((resolve) => chrome.tabs.get(99999999, (tab) => resolve({ tab, error: chrome.runtime.lastError && chrome.runtime.lastError.message })))
  eq(r.tab, undefined)
  ok(/No tab with id: 99999999/.test(r.error), r.error)
  eq(chrome.runtime.lastError, undefined, 'cleared once the callback has run')
  let unhandled = null
  const note = (e) => (unhandled = String(e.reason && e.reason.message))
  window.addEventListener('unhandledrejection', note)
  // No callback and nobody waiting: nothing may be thrown at the page.
  chrome.tabs.get(99999999)
  chrome.tabs.remove(99999999)
  await sleep(300)
  window.removeEventListener('unhandledrejection', note)
  eq(unhandled, null, 'a failed call without a callback')
})
t('tabs.executeScript and insertCSS', async () => {
  const tab = await openTab('/')
  eq(await c('tabs.executeScript', tab.id, { code: 'document.title' }), ['conf root'])
  eq((await c('tabs.executeScript', tab.id, { code: 'location.pathname', allFrames: true })).sort(), ['/', '/frame'])
  eq(await c('tabs.executeScript', tab.id, { code: 'typeof window.pageVar' }), ['undefined'], 'the isolated world')
  await c('tabs.executeScript', tab.id, { file: 'inject.js' })
  eq(await c('tabs.executeScript', tab.id, { code: '[window.__fromFile, document.documentElement.dataset.oaFile]' }), [[1, 'function']])
  eq(await c('tabs.executeScript', tab.id, { code: '[typeof chrome.extension.getURL, chrome.extension.inIncognitoContext, typeof chrome.extension.sendMessage, typeof chrome.runtime.sendMessage]' }), [['function', false, 'function', 'function']])
  eq(typeof (await c('tabs.executeScript', tab.id, { code: 'document.readyState', runAt: 'document_start' }))[0], 'string')
  await c('tabs.insertCSS', tab.id, { code: 'html { --oa-inserted: 7 }' })
  eq(await c('tabs.executeScript', tab.id, { code: 'getComputedStyle(document.documentElement).getPropertyValue("--oa-inserted").trim()' }), ['7'])
  await c('tabs.insertCSS', tab.id, { file: 'content.css', allFrames: true })
  await c('tabs.insertCSS', tab.id, { code: 'html { --oa-framed: 9 }', allFrames: true })
  const framed = { code: 'getComputedStyle(document.documentElement).getPropertyValue("--oa-framed").trim()', allFrames: true }
  eq(await c('tabs.executeScript', tab.id, framed), ['9', '9'], 'in every frame')
  await c('tabs.removeCSS', tab.id, { code: 'html { --oa-framed: 9 }', allFrames: true })
  eq(await c('tabs.executeScript', tab.id, framed), ['', ''], 'tabs.removeCSS')
  await rejects(() => c('tabs.insertCSS', tab.id, { file: 'nope.css' }), /Failed to load file/)
  await rejects(() => c('tabs.insertCSS', tab.id, {}), /No source code or file specified/)
  await rejects(() => c('tabs.insertCSS', 99999999, { code: 'a{}' }), /No tab with id/)
  eq(await c('tabs.executeScript', tab.id, { code: 'typeof chrome.loadTimes' }), ['function'])
  await rejects(() => c('tabs.executeScript', tab.id, { file: 'nope.js' }), /load file|nope\.js/)
  await rejects(() => c('tabs.executeScript', 99999999, { code: '1' }), /No tab with id/)
  const front = await openTab('/plain', { active: true })
  eq(await c('tabs.executeScript', { code: 'location.pathname' }), ['/plain'], 'no tab id: the active tab')
  eq((await c('tabs.getSelected', null)).id, front.id, 'tabs.getSelected')
  ok((await c('tabs.getAllInWindow', null)).some((x) => x.id === front.id), 'tabs.getAllInWindow')
})
t('content script: chrome.extension as old scripts use it', async () => {
  const tab = await openTab('/plain')
  const api = await content(tab.id, 'api')
  eq(api.first, { extension: 'object', getURL: 'function' }, 'there on the first line of the script')
  eq([api.getURL, api.incognito, api.tabs], [chrome.extension.getURL('war.txt'), false, 'undefined'])
  const lacks = ['getURL', 'inIncognitoContext', 'sendMessage', 'onMessage', 'connect', 'onConnect', 'sendRequest', 'onRequest'].filter((k) => !api.keys.includes(k))
  eq(lacks, [], 'chrome.extension lacks')
  eq((await content(tab.id, 'extensionSendMessage', { value: 1 })).echoed, 1)
  eq((await content(tab.id, 'extensionConnect', { value: 3 })).echoed, 3)
  const m = await content(tab.id, 'runtimeSendMessage', { value: 4 })
  eq([m.echoed, m.from.tab, m.from.frameId, m.from.url, m.from.id], [4, tab.id, 0, BASE + '/plain', chrome.runtime.id])
  eq(await c('tabs.sendMessage', tab.id, { to: 'content-old', value: 5 }), { heard: 5 }, 'chrome.extension.onMessage in the content script')
  eq(await content(tab.id, 'storage', { value: 6 }), { fromContent: 6 })
  const css = await content(tab.id, 'css')
  eq(css[0], '1', 'the content stylesheet')
  ok(css[1].includes(`chrome-extension://${chrome.runtime.id}/icon.png`), `__MSG_@@extension_id__ in a content stylesheet: ${css[1]}`)
  return api.namespaces
})
t('sendRequest / onRequest, the names from before sendMessage', async () => {
  const tab = await openTab('/plain')
  eq(await content(tab.id, 'extensionSendRequest', { value: 2 }), { requested: 2, tab: tab.id })
  const port = chrome.tabs.connect(tab.id, { name: 'from-background' })
  const answer = new Promise((resolve) => port.onMessage.addListener(resolve))
  port.postMessage('hi')
  eq(await within(answer, 3000, 'port to the content script'), { fromContent: 'hi', name: 'from-background' })
  port.disconnect()
  eq(await c('tabs.sendRequest', tab.id, { to: 'content-request', value: 8 }), { requestHeard: 8 })
})
t('extension pages: getBackgroundPage and getViews', async () => {
  const tab = await openPage('tab')
  eq(await page('background'), { same: true, type: 'object', callsWork: 'echo:x' })
  eq(await page('backgroundAsync'), true)
  eq(await page('views'), { all: ['background', 'tab'], tabs: ['tab'], popups: 0 })
  eq(chrome.extension.getViews().map((w) => w.__kind || 'background').sort(), ['background', 'tab'], 'from the background page')
  const views = chrome.extension.getViews({ type: 'tab' })
  eq([views.length, views[0] && views[0].location.search], [1, '?tab'])
  eq(chrome.extension.getViews({ tabId: tab.id }).length, 1, 'by tab id')
  eq((await page('getCurrent')).id, tab.id)
  eq(await page('evalWorks'), 42)
  await closeOpened()
  await until(() => chrome.extension.getViews({ type: 'tab' }).length === 0, 3000, 'the view goes with its tab')
})
t('browserAction', async () => {
  const tab = await openTab('/plain', { active: false })
  eq(await c('browserAction.getTitle', {}), 'MV2 conformance')
  eq(await c('browserAction.getPopup', {}), chrome.runtime.getURL('page.html?popup'))
  chrome.browserAction.setBadgeText({ text: '3' })
  eq(await c('browserAction.getBadgeText', {}), '3')
  chrome.browserAction.setBadgeBackgroundColor({ color: '#00f' })
  eq(await c('browserAction.getBadgeBackgroundColor', {}), [0, 0, 255, 255])
  chrome.browserAction.setBadgeBackgroundColor({ color: [1, 2, 3, 4], tabId: tab.id })
  eq(await c('browserAction.getBadgeBackgroundColor', { tabId: tab.id }), [1, 2, 3, 4])
  chrome.browserAction.setTitle({ title: 'for tab', tabId: tab.id })
  eq([await c('browserAction.getTitle', { tabId: tab.id }), await c('browserAction.getTitle', {})], ['for tab', 'MV2 conformance'])
  await c('browserAction.setIcon', { path: 'icon.png' })
  const canvas = document.createElement('canvas')
  canvas.width = canvas.height = 16
  await c('browserAction.setIcon', { imageData: canvas.getContext('2d').getImageData(0, 0, 16, 16), tabId: tab.id })
  await rejects(() => c('browserAction.setIcon', { path: 'missing.png' }), /missing\.png|icon/i)
  chrome.browserAction.setPopup({ popup: '', tabId: tab.id })
  eq(await c('browserAction.getPopup', { tabId: tab.id }), '')
  chrome.browserAction.disable(tab.id)
  chrome.browserAction.enable(tab.id)
  chrome.browserAction.setBadgeText({ text: '' })
  ok(chrome.browserAction.onClicked.hasListener(() => {}) === false, 'onClicked')
})
t('blocking webRequest: cancel, redirect, request and response headers', async () => {
  const filter = { urls: [BASE + '/*'] }
  const seen = []
  const before = (d) => {
    seen.push(d.type)
    if (d.url.endsWith('/blocked-dyn.js')) return { cancel: true }
    if (d.url.endsWith('/redir-src.js')) return { redirectUrl: BASE + '/redir-dst.js' }
    if (d.type === 'main_frame' && d.url.endsWith('?to-extension')) return { redirectUrl: chrome.runtime.getURL('page.html?blocked') }
  }
  const send = (d) => ({ requestHeaders: [...d.requestHeaders.filter((h) => h.name.toLowerCase() !== 'x-conf-remove'), { name: 'X-Conf-Added', value: 'mv2' }] })
  const received = (d) => ({ responseHeaders: [...d.responseHeaders, { name: 'X-Conf-Late', value: 'mv2' }] })
  chrome.webRequest.onBeforeRequest.addListener(before, filter, ['blocking'])
  chrome.webRequest.onBeforeSendHeaders.addListener(send, filter, ['blocking', 'requestHeaders'])
  chrome.webRequest.onHeadersReceived.addListener(received, filter, ['blocking', 'responseHeaders'])
  try {
    await sleep(200)
    eq(await fetch(BASE + '/blocked-dyn.js').then(() => 'loaded', () => 'blocked'), 'blocked')
    ok((await (await fetch(BASE + '/redir-src.js')).text()).includes('/redir-dst.js'), 'redirected')
    const r = await fetch(BASE + '/headers', { headers: { 'X-Conf-Remove': '1', 'X-Conf-Keep': '1' } })
    const sent = await r.json()
    eq([sent['x-conf-added'], sent['x-conf-remove'], sent['x-conf-keep'], r.headers.get('x-conf-late')], ['mv2', undefined, '1', 'mv2'])
    const tab = await c('tabs.create', { url: BASE + '/plain?to-extension', active: false })
    opened.add(tab.id)
    await until(async () => (await c('tabs.get', tab.id)).url === chrome.runtime.getURL('page.html?blocked'), 5000, "the tab at the extension's own page")
    ok(seen.includes('main_frame') && seen.includes('xmlhttprequest'), `types seen: ${[...new Set(seen)]}`)
  } finally {
    chrome.webRequest.onBeforeRequest.removeListener(before)
    chrome.webRequest.onBeforeSendHeaders.removeListener(send)
    chrome.webRequest.onHeadersReceived.removeListener(received)
  }
  eq(chrome.webRequest.onBeforeRequest.hasListener(before), false)
  eq(await fetch(BASE + '/blocked-dyn.js').then(() => 'loaded', () => 'blocked'), 'loaded', 'no longer blocked once the listener is gone')
})
t('web_accessible_resources as a list', async () => {
  const tab = await openTab('/plain')
  eq(await content(tab.id, 'war', { path: 'war.txt' }), 'web accessible')
  eq(await content(tab.id, 'war', { path: 'open/a.txt' }), 'open file', 'a wildcard entry')
  eq(await content(tab.id, 'war', { path: 'private.txt' }), 'blocked', 'a file that is not listed')
  eq((await (await fetch(chrome.runtime.getURL('private.txt'))).text()).trim(), 'private', 'the extension itself reads any of its files')
})
t('storage, alarms, contextMenus, cookies, windows with callbacks', async () => {
  const changed = once(chrome.storage.onChanged, (changes, area) => area === 'local' && changes.mv2, 3000, 'storage.onChanged')
  await c('storage.local.set', { mv2: 1 })
  eq((await changed)[0].mv2.newValue, 1)
  eq(await c('storage.local.get', 'mv2'), { mv2: 1 })
  await c('storage.sync.set', { mv2sync: { a: 1 } })
  eq(await c('storage.sync.get', 'mv2sync'), { mv2sync: { a: 1 } })
  await c('storage.local.remove', 'mv2')
  await c('storage.sync.clear')
  chrome.alarms.create('mv2', { delayInMinutes: 5 })
  eq((await c('alarms.get', 'mv2')).name, 'mv2')
  eq(await c('alarms.clearAll'), true)
  await c('contextMenus.removeAll')
  const id = chrome.contextMenus.create({ title: 'mv2 item', contexts: ['page'], onclick: () => {} })
  ok(typeof id === 'number' || typeof id === 'string', 'a generated id')
  await c('contextMenus.update', id, { title: 'mv2 item 2' })
  await c('contextMenus.remove', id)
  await c('cookies.set', { url: BASE, name: 'mv2', value: '1' })
  eq((await c('cookies.get', { url: BASE, name: 'mv2' })).value, '1')
  await c('cookies.remove', { url: BASE, name: 'mv2' })
  const wins = await c('windows.getAll', { populate: true })
  ok(wins.length >= 1 && Array.isArray(wins[0].tabs), 'windows.getAll')
  eq((await c('management.getSelf')).id, chrome.runtime.id)
  eq((await c('commands.getAll')).map((x) => x.name).sort(), ['_execute_browser_action', 'mv2-command'])
})
t('tab and navigation events reach the background page', async () => {
  const statuses = []
  const listener = (id, change) => { if (change.status) statuses.push(change.status) }
  chrome.tabs.onUpdated.addListener(listener)
  const completed = once(chrome.webNavigation.onCompleted, (d) => d.url === BASE + '/plain?events' && d.frameId === 0, 6000, 'webNavigation.onCompleted')
  const created = once(chrome.tabs.onCreated, () => true, 3000, 'tabs.onCreated')
  const tab = await openTab('/plain?events')
  eq((await created)[0].id, tab.id)
  eq((await completed)[0].tabId, tab.id)
  chrome.tabs.onUpdated.removeListener(listener)
  ok(statuses.includes('loading') && statuses.includes('complete'), `statuses ${statuses}`)
  const removed = once(chrome.tabs.onRemoved, (id) => id === tab.id, 3000, 'tabs.onRemoved')
  await c('tabs.remove', tab.id)
  opened.delete(tab.id)
  await removed
})
