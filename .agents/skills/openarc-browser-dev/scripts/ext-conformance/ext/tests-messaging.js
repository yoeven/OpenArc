// runtime, messaging, i18n, storage, extension, alarms, permissions, events

t('runtime.id+getURL+getManifest', async () => {
  ok(/^[a-p]{32}$/.test(chrome.runtime.id), 'id')
  eq(chrome.runtime.getURL('a/b.html'), `chrome-extension://${chrome.runtime.id}/a/b.html`)
  eq(chrome.runtime.getURL('/a.html'), `chrome-extension://${chrome.runtime.id}/a.html`)
  const m = chrome.runtime.getManifest()
  eq([m.manifest_version, m.name], [3, 'OpenArc conformance'], 'manifest (name localized)')
  ok(/^1\.0(\.\d+)?$/.test(m.version), `version ${m.version}`)
  ok(m.permissions.includes('tabs') && m.host_permissions.includes('<all_urls>'), 'permissions as published')
})
t('runtime.getPlatformInfo', async () => {
  const info = await chrome.runtime.getPlatformInfo()
  eq([info.os, typeof info.arch], ['mac', 'string'])
  return info
})
t('runtime.lastError in callback', async () => {
  const seen = await new Promise((resolve) => chrome.tabs.get(99999999, (tab) => resolve({ tab, message: chrome.runtime.lastError?.message })))
  eq(seen.tab, undefined)
  ok(/No tab with id: 99999999/.test(seen.message), `lastError was ${seen.message}`)
  eq(chrome.runtime.lastError, undefined, 'cleared after the callback')
})
t('promise rejects on error', async () => rejects(() => chrome.tabs.get(99999999), /No tab with id: 99999999/))
t('bad arguments throw synchronously', async () => {
  let thrown = null
  try { chrome.tabs.get('not a number') } catch (e) { thrown = e.message }
  ok(thrown && /No matching signature|Error in invocation/.test(thrown), `threw ${thrown}`)
  thrown = null
  try { chrome.storage.local.get(1, 2, 3) } catch (e) { thrown = e.message }
  ok(thrown, 'storage.local.get with bad arguments')
})
t('runtime.sendMessage no receiver rejects', async () => rejects(() => chrome.runtime.sendMessage({ to: 'nobody' }), /Receiving end does not exist/))
t('runtime.sendMessage page→worker', async () => {
  await openPage()
  const r = await page('echo', { value: { a: [1, 'x', null], d: 'ok' } })
  eq(r.echoed, { a: [1, 'x', null], d: 'ok' })
  eq(r.from.id, chrome.runtime.id)
  ok(r.from.url.endsWith('/page.html?tab'), `sender.url ${r.from.url}`)
  eq(r.from.origin, `chrome-extension://${chrome.runtime.id}`, 'sender.origin')
  ok(r.from.tab && typeof r.from.tab.id === 'number', 'sender.tab for a page in a tab')
  eq(r.from.frameId, 0, 'sender.frameId')
  ok(typeof r.from.documentId === 'string', 'sender.documentId')
})
t('runtime.sendMessage async response (return true)', async () => {
  await openPage()
  eq((await page('echoAsync', { value: 7 })).echoed, 7)
})
t('runtime.sendMessage callback form', async () => {
  await openPage()
  const r = await page('echoCallback', { value: 'cb' })
  eq([r.r.echoed, r.lastError], ['cb', null])
})
t('runtime.connect port round trip', async () => {
  await openPage()
  const r = await page('port', { value: { n: 1 } })
  eq([r.echoed, r.name], [{ n: 1 }, 'echo-port'])
  ok(r.from.url.endsWith('page.html?tab') && typeof r.from.tab === 'number', `port.sender ${show(r.from)}`)
})
t('runtime.connect onDisconnect when the other end closes', async () => {
  await openPage()
  eq(await page('portClosed'), 'disconnected')
})
t('runtime.onMessage: worker→page with response', async () => {
  await openPage()
  eq(await page('ping'), 'pong')
})
t('runtime.getContexts', async () => {
  const tab = await openPage()
  const all = await chrome.runtime.getContexts({})
  const types = all.map((c) => c.contextType).sort()
  ok(types.includes('BACKGROUND') && types.includes('TAB'), `contexts ${types}`)
  const mine = all.find((c) => c.contextType === 'TAB')
  has(mine, ['contextId', 'documentId', 'documentUrl', 'frameId', 'tabId', 'windowId', 'incognito', 'documentOrigin'])
  eq(mine.tabId, tab.id)
  eq((await chrome.runtime.getContexts({ contextTypes: ['BACKGROUND'] })).length, 1, 'filter by type')
})
t('runtime.onInstalled fired', async () => {
  const { _installed } = await chrome.storage.local.get('_installed')
  ok(_installed && ['install', 'update'].includes(_installed.reason), `onInstalled details ${show(_installed)}`)
  return _installed
})
t('runtime.setUninstallURL', async () => {
  eq(await chrome.runtime.setUninstallURL(BASE + '/plain?uninstalled'), undefined)
  await rejects(() => chrome.runtime.setUninstallURL('ftp://x/y'))
})
t('runtime.openOptionsPage', async () => {
  // Chrome reuses a blank tab when there is one, so this looks for the page, not for a new tab.
  const before = new Set((await chrome.tabs.query({})).map((x) => x.id))
  eq(await chrome.runtime.openOptionsPage(), undefined)
  const tab = await until(async () => (await chrome.tabs.query({})).find((x) => x.url?.includes('page.html?options')), 4000, 'a tab showing the options page')
  eq(tab.active, true, 'the options tab is selected')
  if (before.has(tab.id)) await chrome.tabs.update(tab.id, { url: 'about:blank' })
  else opened.add(tab.id)
  return tab.url
})
t('runtime.requestUpdateCheck', async () => {
  const r = await chrome.runtime.requestUpdateCheck()
  ok(['throttled', 'no_update', 'update_available'].includes(r.status), show(r))
  return r
})
t('runtime.connectNative unknown host', async () => {
  const port = chrome.runtime.connectNative('com.openarc.does_not_exist')
  const message = await new Promise((resolve) => port.onDisconnect.addListener(() => resolve(chrome.runtime.lastError?.message)))
  ok(/Specified native messaging host not found/.test(message), `lastError ${message}`)
})
t('runtime.sendNativeMessage unknown host', async () => rejects(() => chrome.runtime.sendNativeMessage('com.openarc.does_not_exist', { a: 1 }), /Specified native messaging host not found/))
t('runtime.getBackgroundPage (MV3 worker: none)', async () => {
  await openPage()
  try { await page('getBackgroundPage') } catch (e) { ok(/background page/i.test(e.message), e.message); return e.message }
  throw new Error('should reject: an MV3 extension has no background page')
})
t('runtime.onMessageExternal from a matching web page', async () => {
  const tab = await openTab(`/external?id=${chrome.runtime.id}`)
  const done = await until(async () => { const now = await chrome.tabs.get(tab.id); return now.title.startsWith('external') ? now.title : null }, 4000, 'page got an answer')
  ok(done.includes('"external":{"ext":1}'), done)
  return done
})
t('runtime events exist and can be listened to', async () => {
  for (const name of ['onStartup', 'onInstalled', 'onSuspend', 'onSuspendCanceled', 'onUpdateAvailable', 'onConnect', 'onConnectExternal', 'onMessage', 'onMessageExternal', 'onRestartRequired', 'onUserScriptMessage', 'onUserScriptConnect']) {
    const event = chrome.runtime[name]
    ok(event, `runtime.${name} missing`)
    const f = () => {}
    event.addListener(f)
    ok(event.hasListener(f), `runtime.${name}.hasListener`)
    event.removeListener(f)
    ok(!event.hasListener(f), `runtime.${name}.removeListener`)
  }
})

// --- i18n ---
t('i18n.getMessage', async () => {
  eq(chrome.i18n.getMessage('name'), 'OpenArc conformance')
  eq(chrome.i18n.getMessage('greet', ['3', 'Ada']), 'Hello Ada, you have 3 items', 'placeholders')
  eq(chrome.i18n.getMessage('nope'), '', 'unknown key')
  eq(chrome.i18n.getMessage('@@extension_id'), chrome.runtime.id)
  ok(/^[a-z]{2}/.test(chrome.i18n.getMessage('@@ui_locale')), '@@ui_locale')
  eq(chrome.i18n.getMessage('@@bidi_dir'), 'ltr')
})
t('i18n.getUILanguage+getAcceptLanguages', async () => {
  ok(/^[a-z]{2}(-[A-Z]{2})?/.test(chrome.i18n.getUILanguage()), chrome.i18n.getUILanguage())
  const langs = await chrome.i18n.getAcceptLanguages()
  ok(Array.isArray(langs) && langs.length && langs.every((l) => typeof l === 'string'), show(langs))
  return langs
})
t('i18n.detectLanguage', async () => {
  const r = await chrome.i18n.detectLanguage("Bonjour tout le monde, comment allez-vous aujourd'hui ? Je voudrais un café et un croissant, s'il vous plaît.")
  ok(typeof r.isReliable === 'boolean' && Array.isArray(r.languages), show(r))
  eq(r.languages[0]?.language, 'fr')
})
t('i18n __MSG_ in CSS files', async () => {
  await openPage()
  const [content, extId] = await page('cssMessage')
  eq(content, '"OpenArc conformance"')
  ok(extId.includes(chrome.runtime.id), `@@extension_id in CSS: ${extId}`)
})

// --- storage ---
for (const area of ['local', 'session', 'sync']) {
  t(`storage.${area} set/get/remove/clear`, async () => {
    const s = chrome.storage[area]
    await s.clear()
    await s.set({ a: 1, b: { c: [1, 2] }, s: 'x' })
    eq(await s.get('a'), { a: 1 })
    eq(await s.get(['a', 'zz']), { a: 1 }, 'array of keys')
    eq(await s.get({ a: 0, zz: 9 }), { a: 1, zz: 9 }, 'defaults')
    eq(Object.keys(await s.get(null)).sort(), ['a', 'b', 's'], 'null gets all')
    eq(Object.keys(await s.get()).sort(), ['a', 'b', 's'], 'no argument gets all')
    eq((await s.getKeys()).sort(), ['a', 'b', 's'], 'getKeys')
    // Chrome 152 answers 0 for the session area.
    ok((await s.getBytesInUse(null)) > 0 || area === 'session', 'getBytesInUse')
    eq(typeof (await s.getBytesInUse('a')), 'number', 'getBytesInUse(key)')
    await s.remove('a')
    eq(await s.get('a'), {})
    await s.remove(['b', 's'])
    await s.set({ again: true })
    await s.clear()
    eq(await s.get(null), {})
    const viaCallback = await new Promise((resolve) => s.set({ cb: 1 }, () => s.get('cb', resolve)))
    eq(viaCallback, { cb: 1 }, 'callback form')
    await s.clear()
  })
  t(`storage.${area}.onChanged + storage.onChanged`, async () => {
    const s = chrome.storage[area]
    await s.set({ watched: 1 })
    const global = once(chrome.storage.onChanged, (changes, name) => name === area && changes.watched?.newValue === 2, 3000, 'storage.onChanged')
    const local = once(s.onChanged, (changes) => changes.watched?.newValue === 2, 3000, `storage.${area}.onChanged`)
    await s.set({ watched: 2 })
    const [changes] = await global
    eq(changes.watched, { newValue: 2, oldValue: 1 })
    await local
    const removed = once(chrome.storage.onChanged, (c, name) => name === area && 'watched' in c && !('newValue' in c.watched), 3000, 'onChanged for remove')
    await s.remove('watched')
    await removed
  })
}
t('storage quotas and constants', async () => {
  eq([chrome.storage.sync.QUOTA_BYTES, chrome.storage.sync.QUOTA_BYTES_PER_ITEM, chrome.storage.sync.MAX_ITEMS, chrome.storage.local.QUOTA_BYTES, chrome.storage.session.QUOTA_BYTES], [102400, 8192, 512, 10485760, 10485760])
  await rejects(() => chrome.storage.sync.set({ big: 'x'.repeat(9000) }), /quota exceeded/i)
})
t('storage.managed', async () => {
  const got = await chrome.storage.managed.get(null).catch((e) => e.message)
  ok(typeof got === 'string' ? /Managed storage manifest not found/.test(got) : show(got) === '{}', show(got))
  await rejects(() => chrome.storage.managed.set({ a: 1 }))
  return got
})
t('storage.session visible to pages, setAccessLevel', async () => {
  await chrome.storage.session.set({ shared: 'yes' })
  await openPage()
  eq((await page('sessionGet')).shared, 'yes')
  eq(await chrome.storage.session.setAccessLevel({ accessLevel: 'TRUSTED_AND_UNTRUSTED_CONTEXTS' }), undefined)
  await chrome.storage.session.setAccessLevel({ accessLevel: 'TRUSTED_CONTEXTS' })
  await chrome.storage.session.clear()
})
t('storage from a content script', async () => {
  const tab = await openTab('/plain')
  const r = await chrome.tabs.sendMessage(tab.id, { to: 'content', cmd: 'storage', value: 5 })
  eq(r, { ok: true, v: { fromContent: 5 } })
  eq(await chrome.storage.local.get('fromContent'), { fromContent: 5 })
  await chrome.storage.local.remove('fromContent')
})
t('storage.sync and storage.managed from a content script', async () => {
  const tab = await openTab('/plain')
  const write = (msg, _sender, sendResponse) => {
    if (!msg || !msg.syncWrite) return
    chrome.storage.sync.set(msg.syncWrite).then(() => sendResponse(true))
    return true
  }
  chrome.runtime.onMessage.addListener(write)
  try {
    const r = await chrome.tabs.sendMessage(tab.id, { to: 'content', cmd: 'sync', value: 7 })
    if (!r.ok) throw new Error(r.error)
    const v = r.v
    eq(v.got, { csA: { n: 7 }, csB: 'two' })
    eq(v.withDefault, { csNone: 'fallback' })
    eq(v.viaCallback, [{ csB: 'two' }, true], 'with a callback')
    eq(v.bytes, 8, 'getBytesInUse')
    eq(v.keys, ['csA', 'csB'])
    eq([v.tooBig, v.tooBigCallback], ['Resource::kQuotaBytesPerItem quota exceeded', 'Resource::kQuotaBytesPerItem quota exceeded'], 'over the item quota')
    eq(v.afterRemove, { csA: { n: 7 } })
    eq(v.heard, [
      ['sync', ['csA', 'csB']],
      ['storage', 'sync', ['csA', 'csB']],
      ['sync', ['csB']],
      ['storage', 'sync', ['csB']],
      ['storage', 'local', ['csLocal']],
      ['storage', 'local', ['csLocal']],
      ['sync', ['fromWorker']],
      ['storage', 'sync', ['fromWorker']]
    ], 'changes heard in the content script')
    eq(v.managed, {})
    ok(/read-only/.test(v.managedSet), v.managedSet)
    eq(v.limits, [102400, 8192, 512])
    eq(v.listening, false)
    // The same store as the worker's.
    eq(await chrome.storage.sync.get(['csA', 'fromWorker']), { csA: { n: 7 }, fromWorker: 7 })
    eq((await chrome.tabs.sendMessage(tab.id, { to: 'content', cmd: 'shim' })).v, 'blocked', "OpenArc's own file in the extension is not for pages")
  } finally {
    chrome.runtime.onMessage.removeListener(write)
    await chrome.storage.sync.remove(['csA', 'csB', 'fromWorker'])
  }
})
t('the chrome object: open to additions, members writable, fine inside a Proxy', async () => {
  eq(Object.isExtensible(chrome), true, 'extensible')
  chrome.oaAdded = { register: 1 }
  eq(chrome.oaAdded, { register: 1 }, 'a member an extension adds (a polyfill for a missing API)')
  delete chrome.oaAdded
  eq(Object.getOwnPropertyDescriptor(chrome, 'runtime').writable, true, 'chrome.runtime is writable')
  const wrapped = new Proxy(chrome, { get: (target, key) => (key === 'tabs' ? undefined : Reflect.get(target, key)) })
  eq([typeof wrapped.runtime, typeof wrapped.tabs, typeof wrapped.storage], ['object', 'undefined', 'object'], 'through a Proxy that hides a member')
  eq(typeof browser, 'object', 'the browser namespace')
})

// --- extension ---
t('extension.*', async () => {
  eq(chrome.extension.inIncognitoContext, false)
  eq(await chrome.extension.isAllowedIncognitoAccess(), false)
  eq(typeof (await chrome.extension.isAllowedFileSchemeAccess()), 'boolean')
  await openPage()
  ok((await page('getViews')) >= 1, 'extension.getViews from a page')
})

// --- alarms ---
t('alarms create/get/getAll/clear', async () => {
  await chrome.alarms.clearAll()
  await chrome.alarms.create('later', { delayInMinutes: 30, periodInMinutes: 60 })
  const a = await chrome.alarms.get('later')
  eq([a.name, a.periodInMinutes], ['later', 60])
  ok(Math.abs(a.scheduledTime - (Date.now() + 30 * 60000)) < 5000, 'scheduledTime')
  await chrome.alarms.create({ when: Date.now() + 3600000 })
  eq((await chrome.alarms.getAll()).map((x) => x.name).sort(), ['', 'later'])
  eq(await chrome.alarms.clear('later'), true)
  eq(await chrome.alarms.clear('later'), false, 'clearing a missing alarm')
  eq(await chrome.alarms.clearAll(), true)
  eq(await chrome.alarms.getAll(), [])
})
t('alarms.onAlarm fires', async () => {
  const fired = once(chrome.alarms.onAlarm, (alarm) => alarm.name === 'soon', 6000, 'alarms.onAlarm')
  await chrome.alarms.create('soon', { when: Date.now() + 300 })
  const [alarm] = await fired
  has(alarm, ['name', 'scheduledTime'])
})

// --- permissions ---
t('permissions.getAll+contains', async () => {
  const all = await chrome.permissions.getAll()
  ok(all.permissions.includes('tabs') && all.permissions.includes('storage'), `permissions ${all.permissions}`)
  ok(all.origins.includes('<all_urls>'), `origins ${all.origins}`)
  eq(await chrome.permissions.contains({ permissions: ['tabs'] }), true)
  eq(await chrome.permissions.contains({ origins: ['https://example.com/*'] }), true)
  eq(await chrome.permissions.contains({ permissions: ['tabs'], origins: ['*://*.example.org/*'] }), true)
  await rejects(() => chrome.permissions.contains({ permissions: ['notARealPermission'] }))
})
t('permissions.remove required is refused', async () => rejects(() => chrome.permissions.remove({ permissions: ['tabs'] }), /required permissions/))
t('permissions.request not in manifest is refused', async () => rejects(() => chrome.permissions.request({ permissions: ['printerProvider'] })))
t('permissions events exist', async () => {
  for (const name of ['onAdded', 'onRemoved']) { const f = () => {}; chrome.permissions[name].addListener(f); ok(chrome.permissions[name].hasListener(f)); chrome.permissions[name].removeListener(f) }
  eq(typeof chrome.permissions.addHostAccessRequest, 'function')
})

// --- event object contract ---
t('Event objects: add/remove/has/hasListeners', async () => {
  const event = chrome.tabs.onUpdated
  const f = () => {}
  ok(!event.hasListener(f))
  event.addListener(f)
  event.addListener(f)
  ok(event.hasListener(f) && event.hasListeners())
  event.removeListener(f)
  ok(!event.hasListener(f), 'one removeListener removes a listener added twice')
})
t('a throwing listener does not stop the others', async () => {
  let second = false
  const bad = () => { throw new Error('conformance: listener error (expected)') }
  const good = (changes) => { if (changes.throwProbe) second = true }
  chrome.storage.onChanged.addListener(bad)
  chrome.storage.onChanged.addListener(good)
  await chrome.storage.local.set({ throwProbe: Date.now() })
  await sleep(300)
  chrome.storage.onChanged.removeListener(bad)
  chrome.storage.onChanged.removeListener(good)
  await chrome.storage.local.remove('throwProbe')
  ok(second, 'second listener ran')
})
