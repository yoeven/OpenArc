// action, contextMenus, commands, notifications, omnibox, sidePanel, offscreen, declarativeContent

t('action title/popup/badge: global and per tab', async () => {
  const tab = await openTab('/plain', { active: false })
  eq(await chrome.action.getTitle({}), 'Conformance', 'default title from the manifest')
  eq(await chrome.action.getPopup({}), chrome.runtime.getURL('page.html?popup'), 'default popup as a full URL')
  await chrome.action.setTitle({ title: 'For tab', tabId: tab.id })
  eq([await chrome.action.getTitle({ tabId: tab.id }), await chrome.action.getTitle({})], ['For tab', 'Conformance'])
  await chrome.action.setBadgeText({ text: '7' })
  await chrome.action.setBadgeText({ text: 'tab', tabId: tab.id })
  eq([await chrome.action.getBadgeText({}), await chrome.action.getBadgeText({ tabId: tab.id })], ['7', 'tab'])
  await chrome.action.setBadgeText({ tabId: tab.id })
  eq(await chrome.action.getBadgeText({ tabId: tab.id }), '7', 'omitted text clears the tab value')
  await chrome.action.setBadgeText({ text: '' })
  await chrome.action.setBadgeBackgroundColor({ color: '#ff0000' })
  eq(await chrome.action.getBadgeBackgroundColor({}), [255, 0, 0, 255])
  await chrome.action.setBadgeBackgroundColor({ color: [1, 2, 3, 4], tabId: tab.id })
  eq(await chrome.action.getBadgeBackgroundColor({ tabId: tab.id }), [1, 2, 3, 4])
  await chrome.action.setBadgeTextColor({ color: 'rgb(0, 255, 0)' })
  eq(await chrome.action.getBadgeTextColor({}), [0, 255, 0, 255])
  await chrome.action.setPopup({ popup: 'page.html?other', tabId: tab.id })
  eq(await chrome.action.getPopup({ tabId: tab.id }), chrome.runtime.getURL('page.html?other'))
  await chrome.action.setPopup({ popup: '', tabId: tab.id })
  eq(await chrome.action.getPopup({ tabId: tab.id }), '', 'empty popup means onClicked fires')
  await chrome.action.setPopup({ popup: 'page.html?popup' })
})
t('action enable/disable/isEnabled', async () => {
  const tab = await openTab('/plain', { active: false })
  eq(await chrome.action.isEnabled(), true)
  await chrome.action.disable(tab.id)
  eq([await chrome.action.isEnabled(tab.id), await chrome.action.isEnabled()], [false, true])
  await chrome.action.enable(tab.id)
  await chrome.action.disable()
  eq(await chrome.action.isEnabled(), false)
  await chrome.action.enable()
  eq(await chrome.action.isEnabled(tab.id), true)
})
t('action.setIcon imageData / path / errors', async () => {
  const canvas = new OffscreenCanvas(16, 16)
  const ctx = canvas.getContext('2d')
  ctx.fillStyle = 'red'
  ctx.fillRect(0, 0, 16, 16)
  eq(await chrome.action.setIcon({ imageData: ctx.getImageData(0, 0, 16, 16) }), undefined)
  await chrome.action.setIcon({ imageData: { 16: ctx.getImageData(0, 0, 16, 16) } })
  await chrome.action.setIcon({ path: 'icon.png' })
  await chrome.action.setIcon({ path: { 16: 'icon.png', 32: '/icon.png' } })
  await rejects(() => chrome.action.setIcon({ path: 'missing.png' }), /Failed to (set icon|fetch)/)
})
t('action.getUserSettings + onClicked/onUserSettingsChanged exist', async () => {
  const s = await chrome.action.getUserSettings()
  eq(typeof s.isOnToolbar, 'boolean')
  ok(chrome.action.onClicked.addListener && chrome.action.onUserSettingsChanged?.addListener, 'events')
})
t('action.openPopup shows the popup with the extension API', async () => {
  const tab = await openTab('/plain', { active: true })
  await chrome.action.setPopup({ popup: 'page.html?popup' })
  await chrome.action.openPopup({ windowId: tab.windowId })
  await until(() => chrome.runtime.sendMessage({ to: 'page', cmd: 'ping' }).then((r) => r && r.ok, () => false), 5000, 'popup page answers')
  const [w, h, search] = await page('size')
  eq(search, '?popup')
  ok(w >= 240 && w < 320 && h >= 100, `popup sized to its content: ${w}x${h}`)
  const contexts = await chrome.runtime.getContexts({ contextTypes: ['POPUP'] })
  eq(contexts.length, 1, 'getContexts lists the popup')
  eq(await page('getCurrent'), undefined, 'tabs.getCurrent in a popup is undefined')
  eq((await page('windowsCurrent')).id, tab.windowId, 'windows.getCurrent in a popup is the browser window')
})

// --- contextMenus ---
t('contextMenus create/update/remove/removeAll', async () => {
  await chrome.contextMenus.removeAll()
  const id = await new Promise((resolve, reject) => { const made = chrome.contextMenus.create({ id: 'root', title: 'Conf %s', contexts: ['selection', 'link', 'page'] }, () => (chrome.runtime.lastError ? reject(new Error(chrome.runtime.lastError.message)) : resolve(made))) })
  eq(id, 'root')
  await new Promise((resolve) => chrome.contextMenus.create({ id: 'child', parentId: 'root', title: 'Child', type: 'checkbox', checked: true, contexts: ['all'], documentUrlPatterns: [BASE + '/*'] }, resolve))
  await new Promise((resolve) => chrome.contextMenus.create({ id: 'sep', parentId: 'root', type: 'separator' }, resolve))
  await new Promise((resolve) => chrome.contextMenus.create({ id: 'radio', parentId: 'root', type: 'radio', title: 'R', enabled: false, visible: true }, resolve))
  const duplicate = await new Promise((resolve) => chrome.contextMenus.create({ id: 'root', title: 'again' }, () => resolve(chrome.runtime.lastError?.message)))
  ok(/duplicate id root/.test(duplicate), `duplicate id: ${duplicate}`)
  eq(await chrome.contextMenus.update('child', { title: 'Renamed', checked: false }), undefined)
  await rejects(() => chrome.contextMenus.update('absent', { title: 'x' }), /Cannot find menu item with id absent/)
  eq(await chrome.contextMenus.remove('child'), undefined)
  await rejects(() => chrome.contextMenus.remove('child'), /Cannot find menu item with id child/)
  eq(await chrome.contextMenus.removeAll(), undefined)
  await new Promise((resolve) => chrome.contextMenus.create({ id: 'root', title: 'after removeAll' }, resolve))
  eq(chrome.runtime.lastError, undefined)
  const generated = chrome.contextMenus.create({ title: 'no id needs one in a worker' }, () => void chrome.runtime.lastError)
  await chrome.contextMenus.removeAll()
  eq(chrome.contextMenus.ACTION_MENU_TOP_LEVEL_LIMIT, 6)
  return { generated }
})

// --- commands ---
t('commands.getAll', async () => {
  const all = await chrome.commands.getAll()
  eq(all.map((c) => c.name).sort(), ['_execute_action', 'conf-command'])
  const mine = all.find((c) => c.name === 'conf-command')
  eq([mine.description, typeof mine.shortcut], ['Conformance command', 'string'])
  ok(chrome.commands.onCommand.addListener, 'onCommand')
  return all
})

// --- notifications ---
t('notifications create/update/getAll/clear', async () => {
  eq(await chrome.notifications.getPermissionLevel(), 'granted')
  const id = await chrome.notifications.create('conf-note', { type: 'basic', iconUrl: 'icon.png', title: 'Conformance', message: 'hello', silent: true, buttons: [{ title: 'One' }], priority: 0 })
  eq(id, 'conf-note')
  eq(Object.keys(await chrome.notifications.getAll()), ['conf-note'])
  eq(await chrome.notifications.update('conf-note', { message: 'changed' }), true)
  eq(await chrome.notifications.update('absent', { message: 'x' }), false)
  eq(await chrome.notifications.clear('conf-note'), true)
  eq(await chrome.notifications.clear('conf-note'), false)
  const generated = await chrome.notifications.create({ type: 'list', iconUrl: chrome.runtime.getURL('icon.png'), title: 'List', message: 'm', items: [{ title: 'a', message: 'b' }], silent: true })
  ok(typeof generated === 'string' && generated.length > 8, 'generated id')
  await chrome.notifications.clear(generated)
  for (const name of ['onClosed', 'onClicked', 'onButtonClicked', 'onPermissionLevelChanged', 'onShowSettings']) ok(chrome.notifications[name]?.addListener, `notifications.${name}`)
})
// notifications.clear() does not fire onClosed in Chrome 152 on macOS (checked windowed and headless); only the user or the system closing one does.

// --- omnibox ---
t('omnibox', async () => {
  eq(await chrome.omnibox.setDefaultSuggestion({ description: 'Search conformance for <match>%s</match>' }), undefined)
  for (const name of ['onInputStarted', 'onInputChanged', 'onInputEntered', 'onInputCancelled', 'onDeleteSuggestion']) ok(chrome.omnibox[name]?.addListener, `omnibox.${name}`)
})

// --- sidePanel ---
t('sidePanel options and behavior', async () => {
  const tab = await openTab('/plain', { active: false })
  eq(await chrome.sidePanel.getOptions({}), { enabled: true, path: 'page.html?panel' }, 'defaults from the manifest')
  await chrome.sidePanel.setOptions({ tabId: tab.id, path: 'page.html?panel-tab', enabled: true })
  eq(await chrome.sidePanel.getOptions({ tabId: tab.id }), { enabled: true, path: 'page.html?panel-tab', tabId: tab.id })
  eq((await chrome.sidePanel.getOptions({})).path, 'page.html?panel', 'global unchanged')
  eq(await chrome.sidePanel.getPanelBehavior(), { openPanelOnActionClick: false })
  await chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true })
  eq(await chrome.sidePanel.getPanelBehavior(), { openPanelOnActionClick: true })
  await chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: false })
  await rejects(() => chrome.sidePanel.open({ tabId: tab.id }), /user gesture/)
})

// --- offscreen ---
t('offscreen document', async () => {
  if (await chrome.offscreen.hasDocument()) await chrome.offscreen.closeDocument()
  eq(await chrome.offscreen.hasDocument(), false)
  await chrome.offscreen.createDocument({ url: 'offscreen.html', reasons: ['DOM_PARSER'], justification: 'conformance' })
  eq(await chrome.offscreen.hasDocument(), true)
  await rejects(() => chrome.offscreen.createDocument({ url: 'offscreen.html', reasons: ['DOM_PARSER'], justification: 'again' }), /Only a single offscreen document may be created/)
  const parsed = await until(() => chrome.runtime.sendMessage({ to: 'offscreen', cmd: 'parse', html: '<b>bold</b>' }).catch(() => null), 3000, 'offscreen answers')
  eq(parsed.v, 'bold')
  const contexts = await chrome.runtime.getContexts({ contextTypes: ['OFFSCREEN_DOCUMENT'] })
  eq(contexts.map((c) => c.documentUrl), [chrome.runtime.getURL('offscreen.html')])
  const apis = (await chrome.runtime.sendMessage({ to: 'offscreen', cmd: 'apis' })).v
  ok(apis.includes('runtime') && !apis.includes('tabs'), `offscreen documents only get chrome.runtime: ${apis}`)
  eq(await chrome.offscreen.closeDocument(), undefined)
  eq(await chrome.offscreen.hasDocument(), false)
  await rejects(() => chrome.offscreen.closeDocument(), /No current offscreen document/)
})

// --- declarativeContent ---
t('declarativeContent rules', async () => {
  const dc = chrome.declarativeContent
  await dc.onPageChanged.removeRules()
  const rule = { id: 'r1', conditions: [new dc.PageStateMatcher({ pageUrl: { hostEquals: '127.0.0.1', pathEquals: '/fr' }, css: ['p'] })], actions: [new dc.ShowAction()] }
  await dc.onPageChanged.addRules([rule])
  // The rule functions of a declarative event take callbacks only (Chrome 152: a promise call is an invalid invocation).
  const getRules = (ids) => new Promise((resolve) => (ids ? dc.onPageChanged.getRules(ids, resolve) : dc.onPageChanged.getRules(resolve)))
  const rules = await getRules()
  eq(rules.map((r) => [r.id, r.priority, r.conditions[0].instanceType, r.actions[0].instanceType]), [['r1', 100, 'declarativeContent.PageStateMatcher', 'declarativeContent.ShowAction']])
  eq((await getRules(['r1'])).length, 1)
  await dc.onPageChanged.removeRules(['r1'])
  eq(await getRules(), [])
  for (const name of ['PageStateMatcher', 'ShowAction', 'SetIcon', 'RequestContentScript']) eq(typeof dc[name], 'function', name)
})
