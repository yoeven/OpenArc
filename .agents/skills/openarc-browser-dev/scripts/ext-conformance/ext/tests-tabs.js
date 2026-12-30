// tabs, windows, scripting, content scripts, tabGroups

const TAB_KEYS = ['id', 'index', 'windowId', 'active', 'highlighted', 'pinned', 'incognito', 'status', 'url', 'title', 'groupId', 'discarded', 'autoDiscardable', 'mutedInfo', 'audible', 'selected', 'width', 'height', 'lastAccessed', 'frozen']

t('tabs.create returns a full Tab', async () => {
  const tab = await chrome.tabs.create({ url: BASE + '/plain', active: false })
  opened.add(tab.id)
  has(tab, TAB_KEYS.filter((k) => !['url', 'title', 'width', 'height'].includes(k)), 'created tab')
  eq([tab.active, tab.pinned, tab.incognito, tab.groupId, tab.discarded], [false, false, false, -1, false])
  ok(tab.pendingUrl === BASE + '/plain' || tab.url === BASE + '/plain', `pendingUrl/url ${tab.pendingUrl} ${tab.url}`)
  const loaded = await until(async () => { const now = await chrome.tabs.get(tab.id); return now.status === 'complete' ? now : null })
  has(loaded, TAB_KEYS, 'loaded tab')
  eq([loaded.url, loaded.title], [BASE + '/plain', 'conf plain'])
  ok(loaded.favIconUrl === BASE + '/favicon.png', `favIconUrl ${loaded.favIconUrl}`)
})
t('tabs.create defaults (active, new tab page)', async () => {
  const before = await chrome.tabs.query({ active: true, lastFocusedWindow: true })
  const tab = await chrome.tabs.create({})
  opened.add(tab.id)
  eq(tab.active, true, 'active by default')
  const now = await until(async () => { const x = await chrome.tabs.get(tab.id); return x.status === 'complete' ? x : null })
  ok(/^chrome:\/\/newtab\/?$/.test(now.url) || /newtab|new-tab/.test(now.url), `default url ${now.url}`)
  if (before[0]) await chrome.tabs.update(before[0].id, { active: true })
})
t('tabs.create with index, pinned, openerTabId, windowId', async () => {
  const first = await openTab('/plain?a')
  const tab = await chrome.tabs.create({ url: BASE + '/plain?b', index: 0, pinned: true, openerTabId: first.id, windowId: first.windowId, active: false })
  opened.add(tab.id)
  eq([tab.index, tab.pinned, tab.openerTabId, tab.windowId], [0, true, first.id, first.windowId])
})
t('tabs.create relative url resolves to the extension', async () => {
  const tab = await chrome.tabs.create({ url: 'page.html?rel', active: false })
  opened.add(tab.id)
  const now = await until(async () => { const x = await chrome.tabs.get(tab.id); return x.status === 'complete' ? x : null })
  eq(now.url, chrome.runtime.getURL('page.html?rel'))
})
t('tabs.get / getCurrent', async () => {
  const tab = await openPage()
  eq((await chrome.tabs.get(tab.id)).id, tab.id)
  eq(await chrome.tabs.getCurrent(), undefined, 'getCurrent in a worker')
  eq((await page('getCurrent')).id, tab.id, 'getCurrent in a tab page')
})
t('tabs.query filters', async () => {
  const a = await openTab('/plain?q=1', { active: false })
  const b = await openTab('/fr', { active: true })
  const ids = (list) => list.map((x) => x.id)
  ok(ids(await chrome.tabs.query({})).includes(a.id), 'query all')
  eq(ids(await chrome.tabs.query({ url: BASE + '/plain*' })), [a.id], 'url pattern')
  eq(ids(await chrome.tabs.query({ url: [BASE + '/fr', 'https://nomatch.example/*'] })), [b.id], 'url array')
  eq(ids(await chrome.tabs.query({ title: 'conf fr' })), [b.id], 'title')
  eq(ids(await chrome.tabs.query({ title: 'conf pl*' })), [a.id], 'title pattern')
  eq(ids(await chrome.tabs.query({ active: true, windowId: b.windowId })), [b.id], 'active in window')
  ok(ids(await chrome.tabs.query({ active: false, windowId: a.windowId })).includes(a.id), 'inactive')
  eq(ids(await chrome.tabs.query({ index: b.index, windowId: b.windowId })), [b.id], 'index')
  ok(ids(await chrome.tabs.query({ status: 'complete' })).includes(a.id), 'status')
  ok(ids(await chrome.tabs.query({ pinned: false })).includes(a.id) && !ids(await chrome.tabs.query({ pinned: true })).includes(a.id), 'pinned')
  ok(ids(await chrome.tabs.query({ windowType: 'normal' })).includes(a.id), 'windowType')
  ok(ids(await chrome.tabs.query({ muted: false, audible: false, discarded: false, highlighted: false, groupId: -1 })).includes(a.id), 'muted/audible/discarded/highlighted/groupId')
  ok(ids(await chrome.tabs.query({ windowId: chrome.windows.WINDOW_ID_CURRENT })).includes(a.id), 'WINDOW_ID_CURRENT')
  eq(ids(await chrome.tabs.query({ active: true, currentWindow: true })), [b.id], 'active + currentWindow')
  eq(ids(await chrome.tabs.query({ active: true, lastFocusedWindow: true })), [b.id], 'active + lastFocusedWindow')
  const indexes = (await chrome.tabs.query({ windowId: a.windowId })).map((x) => x.index)
  eq(indexes, indexes.map((_, i) => i), 'indexes are 0..n-1 in order')
})
t('tabs.update url + onUpdated sequence', async () => {
  const tab = await openTab('/plain')
  const seen = await record({ updated: chrome.tabs.onUpdated }, async () => {
    const r = await chrome.tabs.update(tab.id, { url: BASE + '/fr' })
    eq(r.id, tab.id)
    await until(async () => (await chrome.tabs.get(tab.id)).title === 'conf fr')
  })
  const mine = seen.filter((e) => e.args[0] === tab.id)
  const info = mine.map((e) => e.args[1])
  ok(info.some((i) => i.status === 'loading'), 'status: loading')
  ok(info.some((i) => i.url === BASE + '/fr'), 'url change')
  ok(info.some((i) => i.title === 'conf fr'), 'title change')
  ok(info.some((i) => i.status === 'complete'), 'status: complete')
  ok(mine.every((e) => e.args[2] && e.args[2].id === tab.id), 'third argument is the Tab')
  ok(info.findIndex((i) => i.status === 'loading') < info.findIndex((i) => i.status === 'complete'), 'loading before complete')
})
t('tabs.onUpdated: every commit is { status: loading, url } and then { status: complete }', async () => {
  const seen = []
  const listener = (id, info, tab) => seen.push([id, info, tab.status, tab.url])
  chrome.tabs.onUpdated.addListener(listener)
  try {
    // /push changes its address with pushState after 300 ms and its fragment after 600 ms.
    const tab = await chrome.tabs.create({ url: BASE + '/push', active: false })
    opened.add(tab.id)
    eq([tab.status, tab.url, tab.pendingUrl], ['loading', '', BASE + '/push'], 'the new tab')
    await until(() => seen.some((e) => e[0] === tab.id && e[1].url === BASE + '/push?state=1#frag'), 5000, 'the fragment change')
    await until(() => seen.filter((e) => e[0] === tab.id && e[1].status === 'complete').length >= 3, 3000, 'three completes')
    const mine = seen.filter((e) => e[0] === tab.id && (e[1].status || e[1].url))
    eq(mine.map((e) => [e[1], e[2]]), [
      [{ status: 'loading', url: BASE + '/push' }, 'loading'],
      [{ status: 'complete' }, 'complete'],
      [{ status: 'loading', url: BASE + '/push?state=1' }, 'loading'],
      [{ status: 'complete' }, 'complete'],
      [{ status: 'loading', url: BASE + '/push?state=1#frag' }, 'loading'],
      [{ status: 'complete' }, 'complete']
    ])
    // A navigation in a tab that is already loaded says nothing until it commits; a reload commits the same address.
    const at = seen.length
    await chrome.tabs.update(tab.id, { url: BASE + '/fr' })
    await until(() => seen.slice(at).some((e) => e[0] === tab.id && e[1].status === 'complete'), 5000, 'the navigation completes')
    await chrome.tabs.reload(tab.id)
    await until(() => seen.slice(at).filter((e) => e[0] === tab.id && e[1].status === 'complete').length >= 2, 5000, 'the reload completes')
    eq(seen.slice(at).filter((e) => e[0] === tab.id && e[1].status).map((e) => [e[1], e[2], e[3]]), [
      [{ status: 'loading', url: BASE + '/fr' }, 'loading', BASE + '/fr'],
      [{ status: 'complete' }, 'complete', BASE + '/fr'],
      [{ status: 'loading' }, 'loading', BASE + '/fr'],
      [{ status: 'complete' }, 'complete', BASE + '/fr']
    ], 'navigate, then reload')
    // A page without a title is named by its address without the scheme, and that is not a title change.
    const bare = await openTab('/headers', { active: false })
    await sleep(300)
    eq(bare.title, BASE.replace('http://', '') + '/headers', 'the title of a page without one')
    eq(seen.filter((e) => e[0] === bare.id && 'title' in e[1]), [], 'no title change for it')
  } finally {
    chrome.tabs.onUpdated.removeListener(listener)
  }
})
t('tabs.update active + onActivated + onHighlighted', async () => {
  const a = await openTab('/plain?1', { active: true })
  const b = await openTab('/plain?2', { active: false })
  const activated = once(chrome.tabs.onActivated, (info) => info.tabId === b.id, 3000, 'tabs.onActivated')
  const highlighted = once(chrome.tabs.onHighlighted, (info) => info.tabIds.includes(b.id), 3000, 'tabs.onHighlighted')
  const r = await chrome.tabs.update(b.id, { active: true })
  eq(r.active, true)
  const [info] = await activated
  eq(info, { tabId: b.id, windowId: b.windowId })
  await highlighted
  eq((await chrome.tabs.get(a.id)).active, false)
})
t('tabs.update pinned/muted/autoDiscardable', async () => {
  const tab = await openTab('/plain', { active: false })
  const pinned = once(chrome.tabs.onUpdated, (id, info) => id === tab.id && info.pinned === true, 3000, 'onUpdated {pinned}')
  eq((await chrome.tabs.update(tab.id, { pinned: true })).pinned, true)
  await pinned
  eq((await chrome.tabs.update(tab.id, { pinned: false })).pinned, false)
  const muted = once(chrome.tabs.onUpdated, (id, info) => id === tab.id && info.mutedInfo?.muted === true, 3000, 'onUpdated {mutedInfo}')
  const r = await chrome.tabs.update(tab.id, { muted: true })
  eq([r.mutedInfo.muted, r.mutedInfo.reason, r.mutedInfo.extensionId], [true, 'extension', chrome.runtime.id])
  await muted
  await chrome.tabs.update(tab.id, { muted: false })
  eq((await chrome.tabs.update(tab.id, { autoDiscardable: false })).autoDiscardable, false)
})
t('tabs.update without id targets the selected tab', async () => {
  const tab = await openTab('/plain', { active: true })
  const r = await chrome.tabs.update({ url: BASE + '/fr' })
  eq(r.id, tab.id)
})
t('tabs.reload', async () => {
  const tab = await openTab('/plain')
  const again = once(chrome.tabs.onUpdated, (id, info) => id === tab.id && info.status === 'complete', 5000, 'reload → complete')
  eq(await chrome.tabs.reload(tab.id, { bypassCache: true }), undefined)
  await again
})
t('tabs.goBack/goForward', async () => {
  const tab = await openTab('/plain?one')
  await chrome.tabs.update(tab.id, { url: BASE + '/plain?two' })
  await until(async () => { const x = await chrome.tabs.get(tab.id); return x.url.endsWith('two') && x.status === 'complete' })
  // Chrome skips history entries the user never interacted with, so with no input it refuses here; both outcomes are Chrome's.
  const back = await chrome.tabs.goBack(tab.id).then(() => 'went', (e) => e.message)
  if (back !== 'went') {
    eq(back, 'Cannot find a next page in history.')
    return 'refused: no user interaction on the earlier entry'
  }
  await until(async () => { const x = await chrome.tabs.get(tab.id); return x.url.endsWith('one') && x.status === 'complete' }, 4000, 'goBack')
  await chrome.tabs.goForward(tab.id)
  await until(async () => { const x = await chrome.tabs.get(tab.id); return x.url.endsWith('two') && x.status === 'complete' }, 4000, 'goForward')
  await rejects(() => chrome.tabs.goForward(tab.id), /Cannot find a next page in history/)
})
t('tabs.remove + onRemoved', async () => {
  const a = await openTab('/plain?r1', { active: false })
  const b = await openTab('/plain?r2', { active: false })
  const removed = once(chrome.tabs.onRemoved, (id) => id === a.id, 3000, 'tabs.onRemoved')
  eq(await chrome.tabs.remove(a.id), undefined)
  const [, info] = await removed
  eq(info, { isWindowClosing: false, windowId: a.windowId })
  await rejects(() => chrome.tabs.get(a.id), /No tab with id/)
  await chrome.tabs.remove([b.id])
  await rejects(() => chrome.tabs.get(b.id), /No tab with id/)
  await rejects(() => chrome.tabs.remove(99999999), /No tab with id/)
})
t('tabs.onCreated', async () => {
  const created = once(chrome.tabs.onCreated, () => true, 3000, 'tabs.onCreated')
  const tab = await chrome.tabs.create({ url: BASE + '/plain', active: false })
  opened.add(tab.id)
  const [seen] = await created
  eq(seen.id, tab.id)
  has(seen, ['index', 'windowId', 'active', 'pinned', 'status'])
})
t('tabs.duplicate', async () => {
  const tab = await openTab('/plain?dup', { active: false })
  const copy = await chrome.tabs.duplicate(tab.id)
  opened.add(copy.id)
  ok(copy.id !== tab.id && copy.windowId === tab.windowId, show([copy.id, copy.windowId]))
  eq(copy.index, tab.index + 1, 'placed right after the original')
  await until(async () => (await chrome.tabs.get(copy.id)).url === BASE + '/plain?dup', 5000, 'copy loads the same url')
})
t('tabs.move + onMoved', async () => {
  const made = [await openTab('/plain?m1', { active: false }), await openTab('/plain?m2', { active: false }), await openTab('/plain?m3', { active: false })].map((x) => x.id)
  // Where a new tab lands is the browser's choice (Chrome: the end of the strip; OpenArc, as Arc: the top of Today), so the three are taken in strip order.
  const strip = async () => (await chrome.tabs.query({ windowId: (await chrome.tabs.get(made[0])).windowId })).filter((x) => made.includes(x.id))
  const [a, b, c] = await strip()
  const moved = once(chrome.tabs.onMoved, (id) => id === c.id, 3000, 'tabs.onMoved')
  const r = await chrome.tabs.move(c.id, { index: a.index })
  eq([r.id, r.index], [c.id, a.index])
  const [, info] = await moved
  eq(info, { windowId: c.windowId, fromIndex: c.index, toIndex: a.index })
  eq((await strip()).map((x) => x.id), [c.id, a.id, b.id])
  const end = await chrome.tabs.move([c.id], { index: -1 })
  eq(end.index, (await chrome.tabs.query({ windowId: a.windowId })).length - 1, 'index -1 moves to the end (one id in an array still answers with one Tab)')
  const first = (await strip())[0].index
  const both = await chrome.tabs.move([b.id, a.id], { index: first })
  eq(both.map((x) => [x.id, x.index]), [[b.id, first], [a.id, first + 1]], 'several ids answer with an array, placed in order')
})
t('tabs.highlight', async () => {
  const a = await chrome.tabs.get((await openTab('/plain?h1', { active: true })).id)
  const made = await openTab('/plain?h2', { active: false })
  const [x, b] = [await chrome.tabs.get(a.id), await chrome.tabs.get(made.id)]
  const win = await chrome.tabs.highlight({ windowId: x.windowId, tabs: [x.index, b.index] })
  eq(win.id, x.windowId)
  eq((await chrome.tabs.query({ highlighted: true, windowId: x.windowId })).map((y) => y.id).sort(), [x.id, b.id].sort())
  await chrome.tabs.highlight({ windowId: x.windowId, tabs: x.index })
  await rejects(() => chrome.tabs.highlight({ windowId: x.windowId, tabs: 9999 }), /No tab at index: 9999/)
})
t('tabs.setZoom/getZoom/onZoomChange', async () => {
  const tab = await openTab('/plain', { active: true })
  eq(await chrome.tabs.getZoom(tab.id), 1)
  const changed = once(chrome.tabs.onZoomChange, (info) => info.tabId === tab.id && Math.abs(info.newZoomFactor - 1.5) < 0.01, 3000, 'tabs.onZoomChange')
  await chrome.tabs.setZoom(tab.id, 1.5)
  ok(Math.abs((await chrome.tabs.getZoom(tab.id)) - 1.5) < 0.01, 'zoom is 1.5')
  const [info] = await changed
  has(info, ['oldZoomFactor', 'newZoomFactor', 'zoomSettings'])
  await chrome.tabs.setZoom(tab.id, 0)
  ok(Math.abs((await chrome.tabs.getZoom(tab.id)) - 1) < 0.01, 'setZoom(0) resets to the default')
  const settings = await chrome.tabs.getZoomSettings(tab.id)
  eq([settings.mode, settings.scope], ['automatic', 'per-origin'])
  await chrome.tabs.setZoomSettings(tab.id, { mode: 'automatic', scope: 'per-tab' })
  eq((await chrome.tabs.getZoomSettings(tab.id)).scope, 'per-tab')
})
t('tabs.detectLanguage', async () => {
  const tab = await openTab('/fr', { active: true })
  await sleep(600)
  const lang = await within(chrome.tabs.detectLanguage(tab.id), 6000, 'detectLanguage')
  eq(lang, 'fr')
})
t('tabs.captureVisibleTab', async () => {
  const tab = await openTab('/plain', { active: true })
  await sleep(300)
  const jpeg = await chrome.tabs.captureVisibleTab()
  ok(jpeg.startsWith('data:image/jpeg;base64,') && jpeg.length > 500, jpeg.slice(0, 40))
  const png = await chrome.tabs.captureVisibleTab(tab.windowId, { format: 'png' })
  ok(png.startsWith('data:image/png;base64,'), png.slice(0, 40))
  const bitmap = await createImageBitmap(await (await fetch(png)).blob())
  ok(bitmap.width > 50 && bitmap.height > 50, `image ${bitmap.width}x${bitmap.height}`)
})
t('tabs.discard', async () => {
  const keep = await openTab('/plain?keep', { active: true })
  const tab = await openTab('/plain?discard', { active: false })
  const r = await chrome.tabs.discard(tab.id)
  ok(r && r.discarded === true, `discarded tab ${show(r && { id: r.id, discarded: r.discarded })}`)
  opened.add(r.id)
  eq((await chrome.tabs.get(r.id)).url, BASE + '/plain?discard', 'url kept')
  eq((await chrome.tabs.query({ discarded: true })).map((x) => x.id), [r.id])
  await chrome.tabs.update(r.id, { active: true })
  await until(async () => { const x = await chrome.tabs.get(r.id); return !x.discarded && x.status === 'complete' }, 5000, 'reloads when activated')
  void keep
})
t('tabs.sendMessage to a content script', async () => {
  const tab = await openTab('/')
  const r = await chrome.tabs.sendMessage(tab.id, { to: 'content', cmd: 'ping', value: 3 }, { frameId: 0 })
  eq([r.ok, r.v.pong, r.v.top, r.v.senderId, r.v.senderTab], [true, 3, true, chrome.runtime.id, null])
  const viaCallback = await new Promise((resolve) => chrome.tabs.sendMessage(tab.id, { to: 'content', cmd: 'ping', value: 4 }, { frameId: 0 }, resolve))
  eq(viaCallback.v.pong, 4, 'callback form')
})
t('tabs.sendMessage frameId / documentId targeting', async () => {
  const tab = await openTab('/')
  const frames = await chrome.webNavigation.getAllFrames({ tabId: tab.id })
  const child = frames.find((f) => f.frameId !== 0)
  ok(child, 'page has a child frame')
  const r = await chrome.tabs.sendMessage(tab.id, { to: 'content', cmd: 'ping' }, { frameId: child.frameId })
  eq([r.v.top, r.v.href], [false, BASE + '/frame'])
  const d = await chrome.tabs.sendMessage(tab.id, { to: 'content', cmd: 'ping' }, { documentId: child.documentId })
  eq(d.v.href, BASE + '/frame', 'documentId')
})
t('tabs.sendMessage with no listener rejects', async () => {
  const noScripts = await openTab('http://localhost:9479/plain') // the manifest's content scripts match 127.0.0.1 only
  await rejects(() => chrome.tabs.sendMessage(noScripts.id, { to: 'content', cmd: 'ping' }), /Receiving end does not exist/)
})
t('tabs.connect to a content script', async () => {
  const tab = await openTab('/plain')
  const port = chrome.tabs.connect(tab.id, { name: 'to-content', frameId: 0 })
  const reply = new Promise((resolve, reject) => { port.onMessage.addListener(resolve); port.onDisconnect.addListener(() => reject(new Error('disconnected: ' + chrome.runtime.lastError?.message))) })
  port.postMessage({ hi: 1 })
  eq(await within(reply, 3000, 'port reply'), { fromContent: { hi: 1 }, top: true, name: 'to-content' })
  port.disconnect()
})
t('tabs constants and events', async () => {
  eq([chrome.tabs.TAB_ID_NONE, chrome.tabs.MAX_CAPTURE_VISIBLE_TAB_CALLS_PER_SECOND, chrome.tabs.TAB_INDEX_NONE], [-1, 2, -1])
  for (const name of ['onCreated', 'onUpdated', 'onMoved', 'onActivated', 'onHighlighted', 'onDetached', 'onAttached', 'onRemoved', 'onReplaced', 'onZoomChange']) ok(chrome.tabs[name]?.addListener, `tabs.${name}`)
})
t('tabs.onUpdated filter-free extra properties (audible, favIconUrl)', async () => {
  const fav = once(chrome.tabs.onUpdated, (_id, info) => !!info.favIconUrl, 5000, 'onUpdated {favIconUrl}')
  await openTab('/plain?fav')
  const [, info] = await fav
  eq(info.favIconUrl, BASE + '/favicon.png')
})

// --- content scripts ---
t('content_scripts: injected at document_start, all_frames, css', async () => {
  self.oaHello.length = 0
  const tab = await openTab('/')
  await until(() => self.oaHello.filter((h) => h.from.tab?.id === tab.id).length >= 2, 4000, 'hello from top and child frame')
  const mine = self.oaHello.filter((h) => h.from.tab?.id === tab.id)
  const top = mine.find((h) => h.msg.top)
  const child = mine.find((h) => !h.msg.top)
  eq(top.msg.readyState, 'loading', 'document_start runs while loading')
  eq([top.from.frameId, top.from.url, top.from.origin], [0, BASE + '/', BASE])
  ok(child.from.frameId > 0 && child.from.url === BASE + '/frame', `child sender ${show(child.from)}`)
  ok(typeof top.from.documentId === 'string', 'sender.documentId')
  const css = await chrome.tabs.sendMessage(tab.id, { to: 'content', cmd: 'css' }, { frameId: 0 })
  eq(css.v, '1', 'manifest css applied')
})
t('content_scripts: isolated world, limited API', async () => {
  const tab = await openTab('/')
  const world = await chrome.tabs.sendMessage(tab.id, { to: 'content', cmd: 'mainWorld' }, { frameId: 0 })
  eq(world.v, 'undefined', 'page variables are not visible')
  const api = (await chrome.tabs.sendMessage(tab.id, { to: 'content', cmd: 'api' }, { frameId: 0 })).v
  eq([api.id, api.manifest, api.message, api.tabs, api.getURL], [chrome.runtime.id, 'OpenArc conformance', 'OpenArc conformance', 'undefined', chrome.runtime.getURL('war.txt')])
  for (const ns of ['runtime', 'storage', 'i18n', 'extension', 'dom']) ok(api.namespaces.includes(ns), `content script lacks chrome.${ns}`)
  return api.namespaces
})
t('content_scripts: world MAIN', async () => {
  const tab = await openTab('/plain')
  eq(await inTab(tab.id, () => window.__oaMainWorld, [], { world: 'MAIN' }), 'page-world')
})
t('content script → worker messaging and ports', async () => {
  const tab = await openTab('/plain')
  const echo = await chrome.tabs.sendMessage(tab.id, { to: 'content', cmd: 'echo', value: 'c' })
  eq([echo.v.echoed, echo.v.from.tab.id, echo.v.from.frameId, echo.v.from.url], ['c', tab.id, 0, BASE + '/plain'])
  const port = await chrome.tabs.sendMessage(tab.id, { to: 'content', cmd: 'port', value: 9 })
  eq([port.v.echoed, port.v.from.tab], [9, tab.id])
})
t('web_accessible_resources + extension frame in a page', async () => {
  const tab = await openTab('/plain')
  eq((await chrome.tabs.sendMessage(tab.id, { to: 'content', cmd: 'war' })).v.trim(), 'web accessible')
  const frame = (await within(chrome.tabs.sendMessage(tab.id, { to: 'content', cmd: 'frame' }), 6000, 'extension frame')).v
  eq([frame.tabs, frame.storage, frame.echo, frame.event], ['function', 'object', 'frame', 'fired'])
  return frame
})
t('non-accessible resource is blocked for pages', async () => {
  const tab = await openTab('/plain')
  const r = await inTab(tab.id, (url) => fetch(url).then((x) => 'loaded ' + x.status, (e) => 'blocked'), [chrome.runtime.getURL('page.js')], { world: 'MAIN' })
  eq(r, 'blocked')
})
t('dom.openOrClosedShadowRoot', async () => {
  const tab = await openTab('/shadow')
  eq((await chrome.tabs.sendMessage(tab.id, { to: 'content', cmd: 'shadow' })).v, '<b>in</b>')
})

// --- scripting ---
t('scripting.executeScript func + args + result shape', async () => {
  const tab = await openTab('/')
  const r = await chrome.scripting.executeScript({ target: { tabId: tab.id }, func: (a, b) => ({ sum: a + b, title: document.title, world: typeof window.pageVar }), args: [2, 3] })
  eq(r.length, 1)
  eq(r[0].result, { sum: 5, title: 'conf root', world: 'undefined' })
  eq(r[0].frameId, 0)
  ok(typeof r[0].documentId === 'string', 'documentId in the result')
})
t('scripting.executeScript async function result', async () => {
  const tab = await openTab('/plain')
  eq(await inTab(tab.id, async () => { await new Promise((r) => setTimeout(r, 50)); return 'later' }), 'later')
})
t('scripting.executeScript allFrames / frameIds / documentIds', async () => {
  const tab = await openTab('/')
  const all = await chrome.scripting.executeScript({ target: { tabId: tab.id, allFrames: true }, func: () => location.pathname })
  eq(all.map((x) => x.result).sort(), ['/', '/frame'])
  eq(all[0].frameId, 0, 'top frame first')
  const child = all.find((x) => x.frameId !== 0)
  const one = await chrome.scripting.executeScript({ target: { tabId: tab.id, frameIds: [child.frameId] }, func: () => location.pathname })
  eq(one.map((x) => x.result), ['/frame'])
  const byDoc = await chrome.scripting.executeScript({ target: { tabId: tab.id, documentIds: [child.documentId] }, func: () => location.pathname })
  eq(byDoc.map((x) => x.result), ['/frame'])
})
t('scripting.executeScript world MAIN', async () => {
  const tab = await openTab('/')
  eq(await inTab(tab.id, () => window.pageVar, [], { world: 'MAIN' }), 42)
})
t('scripting.executeScript files', async () => {
  const tab = await openTab('/plain')
  const r = await chrome.scripting.executeScript({ target: { tabId: tab.id }, files: ['content-main.js'] })
  eq(r[0].result, 'extension-world', 'value of the last statement')
})
t('scripting.executeScript error surfaces', async () => {
  const tab = await openTab('/plain')
  const r = await chrome.scripting.executeScript({ target: { tabId: tab.id }, func: () => { throw new Error('boom') } }).then((x) => x, (e) => ({ rejected: e.message }))
  ok(r.rejected ? /boom/.test(r.rejected) : r[0].result == null, show(r))
  await rejects(() => chrome.scripting.executeScript({ target: { tabId: 99999999 }, func: () => 1 }), /No tab with id/)
  await rejects(() => chrome.scripting.executeScript({ target: { tabId: tab.id }, files: ['nope.js'] }), /Could not load file/)
})
t('scripting.executeScript refuses chrome:// pages', async () => {
  const tab = await openTab('chrome://version/')
  await rejects(() => chrome.scripting.executeScript({ target: { tabId: tab.id }, func: () => 1 }), /Cannot access/)
})
t('scripting.insertCSS/removeCSS', async () => {
  const tab = await openTab('/plain')
  const color = () => inTab(tab.id, () => getComputedStyle(document.body).backgroundColor)
  await chrome.scripting.insertCSS({ target: { tabId: tab.id }, css: 'body { background-color: rgb(1, 2, 3) !important }' })
  eq(await color(), 'rgb(1, 2, 3)')
  await chrome.scripting.removeCSS({ target: { tabId: tab.id }, css: 'body { background-color: rgb(1, 2, 3) !important }' })
  ok((await color()) !== 'rgb(1, 2, 3)', 'removed')
  await chrome.scripting.insertCSS({ target: { tabId: tab.id }, files: ['content.css'], origin: 'USER' })
})
t('scripting.registerContentScripts lifecycle', async () => {
  await chrome.scripting.unregisterContentScripts()
  await chrome.scripting.registerContentScripts([{ id: 'dyn', js: ['content-main.js'], matches: [BASE + '/plain*'], runAt: 'document_start', world: 'MAIN', persistAcrossSessions: false }])
  const list = await chrome.scripting.getRegisteredContentScripts()
  eq(list.map((s) => [s.id, s.runAt, s.world, s.allFrames, s.persistAcrossSessions]), [['dyn', 'document_start', 'MAIN', false, false]])
  await rejects(() => chrome.scripting.registerContentScripts([{ id: 'dyn', js: ['content-main.js'], matches: ['<all_urls>'] }]), /Duplicate script ID/)
  await chrome.scripting.updateContentScripts([{ id: 'dyn', allFrames: true }])
  eq((await chrome.scripting.getRegisteredContentScripts({ ids: ['dyn'] }))[0].allFrames, true)
  await chrome.scripting.unregisterContentScripts({ ids: ['dyn'] })
  eq(await chrome.scripting.getRegisteredContentScripts(), [])
})
t('scripting.registerContentScripts injects', async () => {
  await chrome.scripting.unregisterContentScripts()
  await chrome.scripting.registerContentScripts([{ id: 'marker', js: ['dynamic.js'], matches: [BASE + '/fr*'], runAt: 'document_end' }])
  const tab = await openTab('/fr')
  eq(await inTab(tab.id, () => document.documentElement.dataset.oaDynamic), 'yes')
  await chrome.scripting.unregisterContentScripts()
})

// --- windows ---
const WINDOW_KEYS = ['id', 'focused', 'top', 'left', 'width', 'height', 'incognito', 'type', 'state', 'alwaysOnTop']
t('windows.getAll/getCurrent/getLastFocused/get', async () => {
  const all = await chrome.windows.getAll()
  ok(all.length >= 1, 'one window')
  has(all[0], WINDOW_KEYS)
  eq(all[0].tabs, undefined, 'no tabs unless populate')
  const populated = await chrome.windows.getAll({ populate: true, windowTypes: ['normal'] })
  ok(populated[0].tabs.length >= 1 && typeof populated[0].tabs[0].id === 'number', 'populate')
  const current = await chrome.windows.getCurrent({ populate: true })
  ok(current.tabs.length >= 1, 'getCurrent populate')
  eq((await chrome.windows.get(current.id)).id, current.id)
  eq((await chrome.windows.get(chrome.windows.WINDOW_ID_CURRENT)).id, current.id, 'WINDOW_ID_CURRENT')
  has(await chrome.windows.getLastFocused(), WINDOW_KEYS)
  await rejects(() => chrome.windows.get(99999999), /No window with id: 99999999/)
  eq([chrome.windows.WINDOW_ID_NONE, chrome.windows.WINDOW_ID_CURRENT], [-1, -2])
})
t('windows.create popup + update bounds + remove, with events', async () => {
  const created = once(chrome.windows.onCreated, () => true, 5000, 'windows.onCreated')
  const win = await chrome.windows.create({ url: BASE + '/plain?win', type: 'popup', focused: false, width: 420, height: 360, left: 80, top: 80 })
  try {
    eq([win.type, win.width, win.height, win.left, win.top], ['popup', 420, 360, 80, 80])
    ok(win.tabs?.length === 1, 'window comes with its tab')
    eq((await created)[0].id, win.id)
    ok((await chrome.windows.getAll({ windowTypes: ['popup'] })).some((w) => w.id === win.id), 'listed under windowTypes popup')
    eq((await chrome.tabs.query({ windowId: win.id })).length, 1)
    eq((await chrome.tabs.query({ windowType: 'popup' })).map((x) => x.windowId), [win.id], 'tabs.query windowType popup')
    const bounds = once(chrome.windows.onBoundsChanged, (w) => w.id === win.id, 4000, 'windows.onBoundsChanged')
    const moved = await chrome.windows.update(win.id, { width: 500, height: 400, left: 120, top: 100 })
    eq([moved.width, moved.height, moved.left, moved.top], [500, 400, 120, 100])
    await bounds
  } finally {
    const removed = once(chrome.windows.onRemoved, (id) => id === win.id, 4000, 'windows.onRemoved')
    const tabGone = once(chrome.tabs.onRemoved, (_id, info) => info.windowId === win.id, 4000, 'tabs.onRemoved for the window')
    await chrome.windows.remove(win.id)
    await removed
    eq((await tabGone)[1].isWindowClosing, true)
  }
  await rejects(() => chrome.windows.get(win.id), /No window with id/)
})
t('windows.create normal with several urls, tabs.move between windows', async () => {
  const home = await openTab('/plain?home', { active: false })
  const win = await chrome.windows.create({ url: [BASE + '/plain?w1', BASE + '/plain?w2'], focused: false })
  try {
    eq([win.type, win.tabs.length], ['normal', 2])
    const detached = once(chrome.tabs.onDetached, (id) => id === home.id, 4000, 'tabs.onDetached')
    const attached = once(chrome.tabs.onAttached, (id) => id === home.id, 4000, 'tabs.onAttached')
    const moved = await chrome.tabs.move(home.id, { windowId: win.id, index: -1 })
    eq(moved.windowId, win.id)
    eq((await detached)[1].oldWindowId, home.windowId)
    eq((await attached)[1].newWindowId, win.id)
    eq((await chrome.tabs.query({ windowId: win.id })).length, 3)
  } finally {
    await chrome.windows.remove(win.id)
    opened.delete(home.id)
  }
})
t('windows.create with tabId moves the tab', async () => {
  const tab = await openTab('/plain?adopt', { active: false })
  const win = await chrome.windows.create({ tabId: tab.id, focused: false })
  try {
    eq(win.tabs.map((x) => x.id), [tab.id])
    eq((await chrome.tabs.get(tab.id)).windowId, win.id)
  } finally {
    await chrome.windows.remove(win.id)
    opened.delete(tab.id)
  }
  // A visible Today tab can otherwise be mistaken for a second selection of the same sidebar row.
  const live = await openTab('/plain?transfer', { active: true })
  await inTab(live.id, () => { document.body.dataset.draft = 'kept' })
  const destination = await chrome.windows.create({ tabId: live.id, focused: false })
  try {
    eq(destination.tabs.map(t => t.id), [live.id])
    eq(await inTab(live.id, () => document.body.dataset.draft), 'kept')
    // Leave a background tab so Chrome keeps the window open after the move.
    await chrome.tabs.create({ windowId: destination.id, active: false, url: BASE + '/plain?stay' })
    const moved = await chrome.tabs.move(live.id, { windowId: live.windowId, index: -1 })
    eq([moved.id, moved.windowId], [live.id, live.windowId])
    eq(await inTab(live.id, () => document.body.dataset.draft), 'kept')
  } finally {
    await chrome.windows.remove(destination.id)
  }
})
t('windows.update state + events exist', async () => {
  const win = await chrome.windows.getCurrent()
  eq((await chrome.windows.update(win.id, {})).id, win.id)
  for (const name of ['onCreated', 'onRemoved', 'onFocusChanged', 'onBoundsChanged']) ok(chrome.windows[name]?.addListener, `windows.${name}`)
  await rejects(() => chrome.windows.update(win.id, { state: 'minimized', width: 300 }), /Invalid value for state/)
})
t('windows.getCurrent in a page is its own window', async () => {
  const tab = await openPage()
  eq((await page('windowsCurrent')).id, tab.windowId)
})

// --- tabGroups ---
t('tabs.group/ungroup + tabGroups', async () => {
  const a = await openTab('/plain?g1', { active: false })
  const b = await openTab('/plain?g2', { active: false })
  eq(chrome.tabGroups.TAB_GROUP_ID_NONE, -1)
  await rejects(() => chrome.tabGroups.get(99999999), /No group with id/)
  const created = once(chrome.tabGroups.onCreated, () => true, 3000, 'tabGroups.onCreated')
  created.catch(() => {})
  let groupId
  try {
    groupId = await chrome.tabs.group({ tabIds: [a.id, b.id] })
  } catch (e) {
    // A browser whose windows have no tab groups (Arc, OpenArc: Spaces and folders instead) answers with Chromium's error for such a window, and reports none.
    eq(e.message, 'Grouping is not supported by tabs in this window.')
    eq([(await chrome.tabs.get(a.id)).groupId, await chrome.tabGroups.query({})], [-1, []])
    eq(await chrome.tabs.ungroup([a.id, b.id]), undefined)
    return 'no tab groups in this browser: tabs.group rejects, tabGroups.query is empty'
  }
  ok(typeof groupId === 'number' && groupId >= 0, `group id ${groupId}`)
  eq((await created)[0].id, groupId)
  eq((await chrome.tabs.get(a.id)).groupId, groupId)
  const group = await chrome.tabGroups.get(groupId)
  has(group, ['id', 'collapsed', 'color', 'windowId', 'title'])
  const updated = once(chrome.tabGroups.onUpdated, (g) => g.id === groupId && g.title === 'Conf', 3000, 'tabGroups.onUpdated')
  const next = await chrome.tabGroups.update(groupId, { title: 'Conf', color: 'red', collapsed: false })
  eq([next.title, next.color], ['Conf', 'red'])
  await updated
  eq((await chrome.tabGroups.query({ title: 'Conf' })).map((g) => g.id), [groupId])
  eq((await chrome.tabs.query({ groupId })).map((x) => x.id).sort(), [a.id, b.id].sort())
  const moved = await chrome.tabGroups.move(groupId, { index: 0 })
  eq(moved.id, groupId)
  const removed = once(chrome.tabGroups.onRemoved, (g) => g.id === groupId, 3000, 'tabGroups.onRemoved')
  await chrome.tabs.ungroup([a.id, b.id])
  eq((await chrome.tabs.get(a.id)).groupId, -1)
  await removed
})
