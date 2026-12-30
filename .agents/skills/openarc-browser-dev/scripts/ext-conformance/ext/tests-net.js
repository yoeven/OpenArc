// webNavigation, webRequest, declarativeNetRequest, cookies, downloads

const DEAD = 'http://127.0.0.1:9478' // nothing listens here
const ALL = [{ urls: ['<all_urls>'] }]
const NAV = ['onBeforeNavigate', 'onCommitted', 'onDOMContentLoaded', 'onCompleted', 'onErrorOccurred', 'onCreatedNavigationTarget', 'onReferenceFragmentUpdated', 'onTabReplaced', 'onHistoryStateUpdated']
const navEvents = (names = NAV) => Object.fromEntries(names.map((n) => [n, chrome.webNavigation[n]]))

t('webNavigation event order for a page with a frame', async () => {
  let tab
  const seen = await record(navEvents(), async () => { tab = await openTab('/') ; await sleep(300) })
  const mine = seen.filter((e) => e.args[0].tabId === tab.id)
  const top = mine.filter((e) => e.args[0].frameId === 0).map((e) => e.name)
  eq(top, ['onBeforeNavigate', 'onCommitted', 'onDOMContentLoaded', 'onCompleted'], 'top frame')
  const child = mine.filter((e) => e.args[0].frameId !== 0)
  eq(child.map((e) => e.name), ['onBeforeNavigate', 'onCommitted', 'onDOMContentLoaded', 'onCompleted'], 'child frame')
  eq(child[0].args[0].parentFrameId, 0)
  const committed = mine.find((e) => e.name === 'onCommitted' && e.args[0].frameId === 0).args[0]
  has(committed, ['tabId', 'url', 'frameId', 'parentFrameId', 'timeStamp', 'transitionType', 'transitionQualifiers', 'documentId', 'documentLifecycle', 'frameType', 'processId'])
  eq([committed.url, committed.frameType, committed.documentLifecycle, committed.parentFrameId], [BASE + '/', 'outermost_frame', 'active', -1])
  ok(mine.findIndex((e) => e.name === 'onCompleted' && e.args[0].frameId !== 0) < mine.findIndex((e) => e.name === 'onCompleted' && e.args[0].frameId === 0), 'child completes before top')
})
t('webNavigation.getFrame/getAllFrames', async () => {
  const tab = await openTab('/')
  const frames = await chrome.webNavigation.getAllFrames({ tabId: tab.id })
  eq(frames.map((f) => f.url).sort(), [BASE + '/', BASE + '/frame'])
  const top = frames.find((f) => f.frameId === 0)
  has(top, ['frameId', 'parentFrameId', 'url', 'errorOccurred', 'documentId', 'documentLifecycle', 'frameType', 'processId'])
  const child = frames.find((f) => f.frameId !== 0)
  eq([child.parentFrameId, child.frameType, child.parentDocumentId], [0, 'sub_frame', top.documentId])
  const one = await chrome.webNavigation.getFrame({ tabId: tab.id, frameId: child.frameId })
  eq([one.url, one.parentFrameId], [BASE + '/frame', 0])
  eq((await chrome.webNavigation.getFrame({ documentId: child.documentId })).url, BASE + '/frame', 'by documentId')
  eq(await chrome.webNavigation.getFrame({ tabId: tab.id, frameId: 987654 }), null, 'unknown frame is null')
  eq(await chrome.webNavigation.getAllFrames({ tabId: 99999999 }), null, 'unknown tab is null')
})
t('webNavigation history/fragment/redirect/error', async () => {
  const history = once(chrome.webNavigation.onHistoryStateUpdated, (d) => d.url.includes('/push?state=1'), 5000, 'onHistoryStateUpdated')
  const fragment = once(chrome.webNavigation.onReferenceFragmentUpdated, (d) => d.url.endsWith('#frag'), 5000, 'onReferenceFragmentUpdated')
  await openTab('/push')
  has((await history)[0], ['tabId', 'frameId', 'transitionType', 'transitionQualifiers'])
  await fragment
  const committed = once(chrome.webNavigation.onCommitted, (d) => d.url.includes('from=redirect'), 5000, 'onCommitted after redirect')
  await openTab('/redirect')
  ok((await committed)[0].transitionQualifiers.includes('server_redirect'), 'server_redirect qualifier')
  const error = once(chrome.webNavigation.onErrorOccurred, (d) => d.url.startsWith(DEAD), 6000, 'onErrorOccurred')
  const bad = await chrome.tabs.create({ url: DEAD + '/', active: false })
  opened.add(bad.id)
  eq((await error)[0].error, 'net::ERR_CONNECTION_REFUSED')
})
t('webNavigation.onCreatedNavigationTarget', async () => {
  // The link is clicked by a script, not a person: the site is allowed pop-ups first, as a user would have to.
  await chrome.contentSettings.popups.set({ primaryPattern: 'http://127.0.0.1:9479/*', setting: 'allow' })
  try {
    const tab = await openTab('/opener')
    const target = once(chrome.webNavigation.onCreatedNavigationTarget, (d) => d.sourceTabId === tab.id, 5000, 'onCreatedNavigationTarget')
    await inTab(tab.id, () => document.getElementById('a').click(), [], { world: 'MAIN' })
    const [d] = await target
    opened.add(d.tabId)
    eq([d.sourceFrameId, d.url], [0, BASE + '/plain?opened=1'])
    eq((await chrome.tabs.get(d.tabId)).openerTabId, tab.id, 'openerTabId of the new tab')
  } finally {
    await chrome.contentSettings.popups.clear({})
  }
})
t('webNavigation URL filters', async () => {
  const hits = []
  const listener = (d) => hits.push(d.url)
  chrome.webNavigation.onCompleted.addListener(listener, { url: [{ pathEquals: '/fr' }, { hostSuffix: 'nomatch.example' }] })
  await openTab('/plain?filtered')
  await openTab('/fr')
  await sleep(300)
  chrome.webNavigation.onCompleted.removeListener(listener)
  eq(hits, [BASE + '/fr'])
})

// --- webRequest ---
const REQ = ['onBeforeRequest', 'onBeforeSendHeaders', 'onSendHeaders', 'onHeadersReceived', 'onBeforeRedirect', 'onResponseStarted', 'onCompleted', 'onErrorOccurred']
t('webRequest lifecycle for a main frame', async () => {
  const seen = []
  const listeners = REQ.map((name) => { const l = (d) => { seen.push({ name, d }) }; chrome.webRequest[name].addListener(l, { urls: [BASE + '/plain?wr*'] }, name === 'onBeforeRequest' ? ['requestBody'] : name === 'onBeforeSendHeaders' || name === 'onSendHeaders' ? ['requestHeaders'] : name === 'onErrorOccurred' ? undefined : ['responseHeaders']); return [name, l] })
  const tab = await openTab('/plain?wr=1')
  await sleep(300)
  for (const [name, l] of listeners) chrome.webRequest[name].removeListener(l)
  eq(seen.map((e) => e.name), ['onBeforeRequest', 'onBeforeSendHeaders', 'onSendHeaders', 'onHeadersReceived', 'onResponseStarted', 'onCompleted'])
  const first = seen[0].d
  has(first, ['requestId', 'url', 'method', 'frameId', 'parentFrameId', 'tabId', 'type', 'timeStamp', 'documentLifecycle', 'frameType', 'initiator'].filter((k) => k !== 'initiator'))
  eq([first.method, first.type, first.frameId, first.parentFrameId, first.tabId], ['GET', 'main_frame', 0, -1, tab.id])
  ok(seen.every((e) => e.d.requestId === first.requestId), 'one requestId throughout')
  const sent = seen.find((e) => e.name === 'onSendHeaders').d
  ok(Array.isArray(sent.requestHeaders) && sent.requestHeaders.some((h) => h.name.toLowerCase() === 'user-agent'), 'requestHeaders')
  const done = seen.find((e) => e.name === 'onCompleted').d
  eq([done.statusCode, done.fromCache, done.ip], [200, false, '127.0.0.1'])
  ok(/^HTTP\/1.1 200/.test(done.statusLine) && done.responseHeaders.some((h) => h.name.toLowerCase() === 'content-type'), 'statusLine + responseHeaders')
})
t('webRequest filters by type and tab; sub-resources carry initiator', async () => {
  const tab = await openTab('/plain')
  const seen = []
  const l = (d) => { seen.push(d) }
  chrome.webRequest.onBeforeRequest.addListener(l, { urls: ['<all_urls>'], types: ['xmlhttprequest'], tabId: tab.id })
  await inTab(tab.id, () => fetch('/headers').then((r) => r.json()))
  await inTab(tab.id, () => new Promise((r) => { const s = document.createElement('script'); s.src = '/ok.js'; s.onload = r; document.head.appendChild(s) }))
  await sleep(200)
  chrome.webRequest.onBeforeRequest.removeListener(l)
  eq(seen.map((d) => [d.url, d.type, d.initiator, d.tabId]), [[BASE + '/headers', 'xmlhttprequest', BASE, tab.id]])
})
t('webRequest redirect + error events', async () => {
  const redirect = once(chrome.webRequest.onBeforeRedirect, (d) => d.url === BASE + '/redirect', 5000, 'onBeforeRedirect', ALL)
  await openTab('/redirect')
  const [d] = await redirect
  eq([d.redirectUrl, d.statusCode], [BASE + '/plain?from=redirect', 302])
  const error = once(chrome.webRequest.onErrorOccurred, (x) => x.url.startsWith(DEAD), 6000, 'onErrorOccurred', ALL)
  const bad = await chrome.tabs.create({ url: DEAD + '/wr', active: false })
  opened.add(bad.id)
  eq((await error)[0].error, 'net::ERR_CONNECTION_REFUSED')
})
t('webRequest requestBody', async () => {
  const tab = await openTab('/plain')
  const body = once(chrome.webRequest.onBeforeRequest, (d) => d.method === 'POST' && d.url.endsWith('/headers?post'), 4000, 'onBeforeRequest POST', [{ urls: ['<all_urls>'] }, ['requestBody']])
  await inTab(tab.id, () => fetch('/headers?post', { method: 'POST', body: new URLSearchParams({ a: '1', b: 'two' }) }).then((r) => r.status))
  const [d] = await body
  eq(d.requestBody.formData, { a: ['1'], b: ['two'] })
})
t('webRequest requests from the worker itself', async () => {
  const mine = once(chrome.webRequest.onCompleted, (d) => d.url === BASE + '/headers?sw', 4000, 'onCompleted for a worker fetch', ALL)
  await fetch(BASE + '/headers?sw')
  const [d] = await mine
  eq([d.tabId, d.type, d.initiator], [-1, 'xmlhttprequest', `chrome-extension://${chrome.runtime.id}`])
})
t('webRequest: no webRequestBlocking in MV3; handlerBehaviorChanged', async () => {
  ok(!(await chrome.permissions.getAll()).permissions.includes('webRequestBlocking'), 'webRequestBlocking is not granted to an MV3 extension')
  eq(await chrome.webRequest.handlerBehaviorChanged(), undefined)
  eq(chrome.webRequest.MAX_HANDLER_BEHAVIOR_CHANGED_CALLS_PER_10_MINUTES, 20)
})
t('webRequest.onAuthRequired exists (asyncBlocking allowed)', async () => {
  const l = (_d, cb) => cb({})
  chrome.webRequest.onAuthRequired.addListener(l, { urls: [BASE + '/never'] }, ['asyncBlocking'])
  ok(chrome.webRequest.onAuthRequired.hasListener(l))
  chrome.webRequest.onAuthRequired.removeListener(l)
  ok(chrome.webRequest.onActionIgnored?.addListener, 'onActionIgnored')
})

// --- declarativeNetRequest ---
const loads = (tabId, path) => inTab(tabId, (p) => fetch(p).then((r) => r.url + ' ' + r.status, () => 'blocked'), [path])
const clearRules = async () => {
  await chrome.declarativeNetRequest.updateDynamicRules({ removeRuleIds: (await chrome.declarativeNetRequest.getDynamicRules()).map((r) => r.id) })
  await chrome.declarativeNetRequest.updateSessionRules({ removeRuleIds: (await chrome.declarativeNetRequest.getSessionRules()).map((r) => r.id) })
}
t('declarativeNetRequest static ruleset blocks', async () => {
  eq(await chrome.declarativeNetRequest.getEnabledRulesets(), ['static1'])
  const tab = await openTab('/plain')
  eq(await loads(tab.id, '/blocked-static.js'), 'blocked')
  eq(await loads(tab.id, '/ok.js'), BASE + '/ok.js 200')
  await chrome.declarativeNetRequest.updateEnabledRulesets({ disableRulesetIds: ['static1'] })
  eq(await chrome.declarativeNetRequest.getEnabledRulesets(), [])
  eq(await loads(tab.id, '/blocked-static.js'), BASE + '/blocked-static.js 200', 'ruleset disabled')
  await chrome.declarativeNetRequest.updateEnabledRulesets({ enableRulesetIds: ['static1'] })
  ok((await chrome.declarativeNetRequest.getAvailableStaticRuleCount()) > 1000, 'getAvailableStaticRuleCount')
  eq(await chrome.declarativeNetRequest.getDisabledRuleIds({ rulesetId: 'static1' }), [])
  await chrome.declarativeNetRequest.updateStaticRules({ rulesetId: 'static1', disableRuleIds: [1] })
  eq(await chrome.declarativeNetRequest.getDisabledRuleIds({ rulesetId: 'static1' }), [1])
  await chrome.declarativeNetRequest.updateStaticRules({ rulesetId: 'static1', enableRuleIds: [1] })
})
t('declarativeNetRequest dynamic block / redirect / modifyHeaders / allow', async () => {
  await clearRules()
  await chrome.declarativeNetRequest.updateDynamicRules({
    addRules: [
      { id: 10, priority: 1, action: { type: 'block' }, condition: { urlFilter: '|http://127.0.0.1*/blocked-dyn.js', resourceTypes: ['xmlhttprequest', 'script'] } },
      { id: 11, priority: 1, action: { type: 'redirect', redirect: { transform: { path: '/redir-dst.js' } } }, condition: { urlFilter: '/redir-src.js', resourceTypes: ['xmlhttprequest'] } },
      { id: 12, priority: 1, action: { type: 'modifyHeaders', requestHeaders: [{ header: 'x-conf-added', operation: 'set', value: 'yes' }, { header: 'accept-language', operation: 'remove' }], responseHeaders: [{ header: 'x-conf-response', operation: 'set', value: 'rewritten' }] }, condition: { urlFilter: '/headers', resourceTypes: ['xmlhttprequest'] } },
      { id: 13, priority: 5, action: { type: 'allow' }, condition: { urlFilter: '/blocked-dyn.js?allowed', resourceTypes: ['xmlhttprequest'] } }
    ]
  })
  eq((await chrome.declarativeNetRequest.getDynamicRules()).map((r) => r.id).sort(), [10, 11, 12, 13])
  eq((await chrome.declarativeNetRequest.getDynamicRules({ ruleIds: [11] })).map((r) => r.action.type), ['redirect'])
  const tab = await openTab('/plain')
  eq(await loads(tab.id, '/blocked-dyn.js'), 'blocked', 'block')
  eq(await loads(tab.id, '/blocked-dyn.js?allowed'), BASE + '/blocked-dyn.js?allowed 200', 'allow outranks block')
  eq(await loads(tab.id, '/redir-src.js'), BASE + '/redir-dst.js 200', 'redirect')
  const headers = await inTab(tab.id, () => fetch('/headers').then(async (r) => ({ sent: await r.json(), got: r.headers.get('x-conf-response') })))
  eq([headers.sent['x-conf-added'], headers.sent['accept-language'], headers.got], ['yes', undefined, 'rewritten'], 'modifyHeaders')
  await clearRules()
  eq(await loads(tab.id, '/blocked-dyn.js'), BASE + '/blocked-dyn.js 200', 'rules removed')
  await rejects(() => chrome.declarativeNetRequest.updateDynamicRules({ addRules: [{ id: 1, action: { type: 'block' }, condition: { regexFilter: '(' } }] }))
})
t('declarativeNetRequest session rules + tabIds + initiatorDomains', async () => {
  await clearRules()
  const tab = await openTab('/plain')
  const other = await openTab('/plain?other')
  await chrome.declarativeNetRequest.updateSessionRules({ addRules: [{ id: 20, action: { type: 'block' }, condition: { urlFilter: '/ok.js', tabIds: [tab.id], initiatorDomains: ['127.0.0.1'], resourceTypes: ['xmlhttprequest'] } }] })
  eq((await chrome.declarativeNetRequest.getSessionRules()).map((r) => r.id), [20])
  eq(await loads(tab.id, '/ok.js'), 'blocked')
  eq(await loads(other.id, '/ok.js'), BASE + '/ok.js 200', 'other tab unaffected')
  await clearRules()
})
t('declarativeNetRequest main_frame redirect to an extension page + upgradeScheme/regexSubstitution', async () => {
  await clearRules()
  await chrome.declarativeNetRequest.updateDynamicRules({
    addRules: [
      { id: 30, action: { type: 'redirect', redirect: { extensionPath: '/page.html?redirected' } }, condition: { urlFilter: '/plain?to-extension', resourceTypes: ['main_frame'] } },
      { id: 31, action: { type: 'redirect', redirect: { regexSubstitution: BASE + '/fr?from=\\1' } }, condition: { regexFilter: '^http://127\\.0\\.0\\.1:9479/plain\\?re=(\\w+)$', resourceTypes: ['main_frame'] } }
    ]
  })
  const a = await chrome.tabs.create({ url: BASE + '/plain?to-extension', active: false })
  opened.add(a.id)
  await until(async () => (await chrome.tabs.get(a.id)).url === chrome.runtime.getURL('page.html?redirected'), 5000, 'redirect to extension page')
  const b = await chrome.tabs.create({ url: BASE + '/plain?re=abc', active: false })
  opened.add(b.id)
  await until(async () => (await chrome.tabs.get(b.id)).url === BASE + '/fr?from=abc', 5000, 'regexSubstitution')
  await clearRules()
})
t('declarativeNetRequest helpers', async () => {
  eq(await chrome.declarativeNetRequest.isRegexSupported({ regex: '^https?://x\\.' }), { isSupported: true })
  eq((await chrome.declarativeNetRequest.isRegexSupported({ regex: '(?=a)' })).isSupported, false)
  const outcome = await chrome.declarativeNetRequest.testMatchOutcome({ url: BASE + '/blocked-static.js', type: 'script' })
  eq(outcome.matchedRules.map((r) => [r.ruleId, r.rulesetId]), [[1, 'static1']])
  await chrome.declarativeNetRequest.setExtensionActionOptions({ displayActionCountAsBadgeText: false })
  const matched = await chrome.declarativeNetRequest.getMatchedRules({})
  ok(Array.isArray(matched.rulesMatchedInfo), 'getMatchedRules')
  const c = chrome.declarativeNetRequest
  eq([c.DYNAMIC_RULESET_ID, c.SESSION_RULESET_ID, c.MAX_NUMBER_OF_DYNAMIC_RULES, c.MAX_NUMBER_OF_SESSION_RULES, c.GUARANTEED_MINIMUM_STATIC_RULES, c.MAX_NUMBER_OF_REGEX_RULES, c.MAX_NUMBER_OF_STATIC_RULESETS, c.MAX_NUMBER_OF_ENABLED_STATIC_RULESETS, c.GETMATCHEDRULES_QUOTA_INTERVAL, c.MAX_GETMATCHEDRULES_CALLS_PER_INTERVAL], ['_dynamic', '_session', 30000, 5000, 30000, 1000, 100, 50, 10, 20])
})
t('declarativeNetRequest.onRuleMatchedDebug', async () => {
  const tab = await openTab('/plain')
  const matched = once(chrome.declarativeNetRequest.onRuleMatchedDebug, (info) => info.request.url.endsWith('/blocked-static.js'), 4000, 'onRuleMatchedDebug')
  await loads(tab.id, '/blocked-static.js')
  const [info] = await matched
  eq([info.rule.ruleId, info.rule.rulesetId, info.request.tabId], [1, 'static1', tab.id])
})

// --- cookies ---
t('cookies set/get/getAll/remove + onChanged', async () => {
  const url = BASE + '/'
  const changed = once(chrome.cookies.onChanged, (c) => c.cookie.name === 'conf' && !c.removed, 3000, 'cookies.onChanged')
  const set = await chrome.cookies.set({ url, name: 'conf', value: 'v1', expirationDate: Date.now() / 1000 + 3600, sameSite: 'lax', path: '/' })
  has(set, ['name', 'value', 'domain', 'hostOnly', 'path', 'secure', 'httpOnly', 'sameSite', 'session', 'storeId', 'expirationDate'])
  eq([set.name, set.value, set.domain, set.hostOnly, set.path, set.secure, set.httpOnly, set.sameSite, set.session], ['conf', 'v1', '127.0.0.1', true, '/', false, false, 'lax', false])
  const [change] = await changed
  eq([change.cause, change.removed], ['explicit', false])
  eq((await chrome.cookies.get({ url, name: 'conf' })).value, 'v1')
  eq(await chrome.cookies.get({ url, name: 'absent' }), null, 'missing cookie is null')
  await chrome.cookies.set({ url, name: 'sess', value: 's' })
  eq((await chrome.cookies.get({ url, name: 'sess' })).session, true, 'no expirationDate → session cookie')
  eq((await chrome.cookies.getAll({ url })).map((c) => c.name).sort().filter((n) => n !== 'server_cookie'), ['conf', 'sess'])
  eq((await chrome.cookies.getAll({ domain: '127.0.0.1', name: 'conf' })).length, 1, 'by domain + name')
  eq((await chrome.cookies.getAll({ session: true, url })).map((c) => c.name).filter((n) => n === 'sess'), ['sess'], 'session filter')
  const overwrite = once(chrome.cookies.onChanged, (c) => c.cookie.name === 'conf' && c.cause === 'overwrite', 3000, 'onChanged overwrite')
  await chrome.cookies.set({ url, name: 'conf', value: 'v2' })
  await overwrite
  const removedEvent = once(chrome.cookies.onChanged, (c) => c.cookie.name === 'conf' && c.removed && c.cause === 'explicit', 3000, 'onChanged removed')
  eq(await chrome.cookies.remove({ url, name: 'conf' }), { name: 'conf', storeId: set.storeId, url })
  await removedEvent
  await chrome.cookies.remove({ url, name: 'sess' })
  eq(await chrome.cookies.get({ url, name: 'conf' }), null)
})
t('cookies set by a page are visible; getAllCookieStores; partitionKey', async () => {
  const tab = await openTab('/setcookie')
  eq((await chrome.cookies.get({ url: BASE + '/', name: 'server_cookie' })).value, '1')
  const stores = await chrome.cookies.getAllCookieStores()
  ok(stores.length >= 1 && stores[0].id === '0' && stores[0].tabIds.includes(tab.id), show(stores))
  eq((await chrome.cookies.getAll({ storeId: '0', name: 'server_cookie' })).length, 1)
  const key = await chrome.cookies.getPartitionKey({ tabId: tab.id, frameId: 0 })
  has(key, ['partitionKey'])
  await chrome.cookies.remove({ url: BASE + '/', name: 'server_cookie' })
  await rejects(() => chrome.cookies.set({ url: 'not a url', name: 'x' }), /Invalid url/)
})

// --- downloads ---
t('downloads.download + events + search + erase', async () => {
  const created = once(chrome.downloads.onCreated, (item) => item.url === BASE + '/download', 4000, 'downloads.onCreated')
  const naming = once(chrome.downloads.onDeterminingFilename, (item, suggest) => { if (item.url !== BASE + '/download') return false; suggest({ filename: 'conf-renamed.txt', conflictAction: 'overwrite' }); return true }, 4000, 'downloads.onDeterminingFilename')
  const id = await chrome.downloads.download({ url: BASE + '/download', saveAs: false })
  ok(typeof id === 'number', `id ${id}`)
  const [item] = await created
  has(item, ['id', 'url', 'finalUrl', 'filename', 'incognito', 'danger', 'mime', 'startTime', 'state', 'paused', 'canResume', 'bytesReceived', 'totalBytes', 'fileSize', 'exists'])
  eq((await naming)[0].filename, 'conf-download.txt', 'suggested name from Content-Disposition')
  await until(async () => (await chrome.downloads.search({ id }))[0]?.state === 'complete', 6000, 'download completes')
  const [done] = await chrome.downloads.search({ id })
  ok(done.filename.endsWith('/conf-renamed.txt'), `filename ${done.filename}`)
  eq([done.bytesReceived, done.totalBytes, done.exists, done.byExtensionId], [21, 21, true, chrome.runtime.id])
  eq((await chrome.downloads.search({ filenameRegex: 'conf-renamed', state: 'complete' })).map((d) => d.id), [id], 'search by filenameRegex + state')
  eq((await chrome.downloads.search({ query: ['conf-renamed'], orderBy: ['-startTime'], limit: 1 })).map((d) => d.id), [id], 'search by query')
  const icon = await chrome.downloads.getFileIcon(id)
  ok(typeof icon === 'string' && icon.startsWith('data:image/'), 'getFileIcon')
  const fileGone = once(chrome.downloads.onChanged, (delta) => delta.id === id && delta.exists?.current === false, 4000, 'onChanged {exists}')
  await chrome.downloads.removeFile(id)
  await chrome.downloads.search({ id })
  await fileGone.catch(() => {})
  const erased = once(chrome.downloads.onErased, (x) => x === id, 3000, 'downloads.onErased')
  eq(await chrome.downloads.erase({ id }), [id])
  await erased
  eq(await chrome.downloads.search({ id }), [])
})
t('downloads.onChanged states, pause/resume/cancel', async () => {
  const id = await chrome.downloads.download({ url: BASE + '/slow-download', conflictAction: 'overwrite' })
  await until(async () => (await chrome.downloads.search({ id }))[0]?.filename, 4000, 'filename assigned')
  const paused = once(chrome.downloads.onChanged, (d) => d.id === id && d.paused?.current === true, 3000, 'onChanged {paused}')
  await chrome.downloads.pause(id)
  await paused
  eq((await chrome.downloads.search({ id }))[0].paused, true)
  await chrome.downloads.resume(id)
  eq((await chrome.downloads.search({ id }))[0].paused, false)
  const interrupted = once(chrome.downloads.onChanged, (d) => d.id === id && d.state?.current === 'interrupted', 3000, 'onChanged {state: interrupted}')
  await chrome.downloads.cancel(id)
  const [delta] = await interrupted
  eq(delta.error?.current, 'USER_CANCELED')
  await chrome.downloads.erase({ id })
})
t('downloads errors + ui options', async () => {
  await rejects(() => chrome.downloads.download({ url: 'not a url' }), /Invalid URL/)
  await rejects(() => chrome.downloads.download({ url: BASE + '/download', filename: '../escape.txt' }), /Invalid filename/)
  await rejects(() => chrome.downloads.pause(99999999))
  eq(await chrome.downloads.setUiOptions({ enabled: true }), undefined)
  for (const name of ['onCreated', 'onErased', 'onChanged', 'onDeterminingFilename']) ok(chrome.downloads[name]?.addListener, `downloads.${name}`)
})
