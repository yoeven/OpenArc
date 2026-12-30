// Run from the repository root. Use actual store, tab, archive and SQLite code with no Electron windows or timers.
const ts = require('typescript'),
  fs = require('fs')
const assert = require('node:assert/strict'),
  path = require('node:path')
const dir = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'oa-state-'))
const app = Object.assign(new (require('node:events').EventEmitter)(), { getPath: () => dir, getVersion: () => '', commandLine: { hasSwitch: () => true } })
const modules = {
  electron: { app },
  './uiSecurity': { isUiDocument: () => true },
  './perf': { timed: (_, f) => f() },
  './pip': { pip: { resetTab() {}, isActive: () => false } },

  './windows': { windows: { forTab: () => null, focused: () => null, all: () => [] } }
}
function load(name, extra = '', timer = name === 'history' ? setTimeout : () => 1) {
  const fileName = name.endsWith('.tsx') ? name : name + '.ts'
  const source = fs.readFileSync('src/main/' + fileName, 'utf8') + '\n' + extra
  const js = ts.transpileModule(source, { fileName, compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX } }).outputText
  const exp = {}
  new Function('exports', 'require', 'setTimeout', 'setImmediate', '__dirname', js)(
    exp,
    (id) => modules[id] ?? (id.startsWith('node:') ? require(id) : {}),
    timer,
    () => {},
    path.join(dir, 'main')
  )
  return (modules['./' + name] = exp)
}
modules['@shared/urls'] = load('../shared/urls')

async function run() {
  modules['@shared/sidebar'] = load('../shared/sidebar')
  load('tabHistory')
  const { store, newTab } = load('store')
  load('startupRecovery')
  const { tabs } = load('tabs')
  load('folderTree')
  const { handlers: h } = load('ipc', 'export {handlers}'),
    { autoArchive } = load('archive', 'export {autoArchive}')
  const s = store.state,
    sp = s.spaces[0],
    main = { win: { kind: 'main', pageId: id => id, activeTabId: () => null, toast() {} } }
  function add(fields = {}) {
    const t = newTab({ url: 'https://example.test', profileId: sp.profileId, spaceId: sp.id, ...fields })
    s.tabs[t.id] = t
    return t
  }

  store.load()
  for (let i = 0; i < 1000; i++) add({ title: 'Example Title ' + i, url: 'https://example.com/path/' + i })
  const [selected, untouched] = Object.values(s.tabs)
  s.windows[1] = { kind: 'main', activeSpaceId: sp.id, activeTabBySpace: {}, mru: [] }
  {
    modules.zustand = { create: () => ({}) }
    const renderer = load('../renderer/src/lib/store', 'export { applyPatch }')
    modules['../lib/store'] = renderer
    const { backgroundMediaTab } = load('../renderer/src/shell/MiniPlayer.tsx', 'export { backgroundMediaTab }')
    const win = { ...s.windows[1], id: 1 }
    let reads = 0
    const probe = {
      ...untouched, id: 'probe', live: true,
      get media() {
        reads++
        return null
      }
    }
    let state = { ...s, tabs: { ...s.tabs, probe } }
    const media = () => backgroundMediaTab(state, win)
    const patch = (id, fields) => {
      const tabs = { [id]: fields && { ...state.tabs[id], ...fields } }
      state = renderer.applyPatch(state, { entries: { tabs }, set: {} })
    }
    assert.equal(media(), null)
    assert.ok(reads, 'initial media scan did not visit the probe')
    patch(selected.id, { live: true, media: { resume: true }, lastActiveAt: 30 })
    assert.equal(media().id, selected.id)
    patch(untouched.id, { live: true, media: { playing: true }, lastActiveAt: 10 })
    assert.equal(media().id, untouched.id)
    reads = 0
    for (let i = 0; i < 20; i++) {
      patch(untouched.id, { title: 'Now playing ' + i })
      assert.equal(media(), state.tabs[untouched.id])
    }
    assert.equal(reads, 0, 'mini player rescanned unrelated tabs for title changes')
    patch(selected.id, { audible: true })
    assert.equal(media().id, selected.id)
    win.activeTabBySpace = { [sp.id]: selected.id }
    assert.equal(media().id, untouched.id)
    patch(selected.id, { splitId: 'pair' })
    state.splits = { pair: { tabIds: [selected.id, untouched.id] } }
    assert.equal(media(), null)
    win.activeTabBySpace = {}
    patch(selected.id, { media: null })
    assert.equal(media().id, untouched.id)
    patch(untouched.id, { windowScope: 2 })
    assert.equal(media(), null)
    assert.equal(backgroundMediaTab(state, { ...win, kind: 'incognito', id: 2 }).id, untouched.id)
    patch(untouched.id, null)
    assert.equal(backgroundMediaTab(state, { ...win, kind: 'incognito', id: 2 }), null)
  }
  store.update(() => {})
  store.flush()
  const sent = []
  const hud = Object.assign(new (require('node:events').EventEmitter)(), { isLoading: () => false, send: (name, payload) => sent.push([name, payload]) })
  store.addTarget(hud, { hudWindow: 1 })
  store.addTarget(hud)
  const size = (data) => Buffer.byteLength(JSON.stringify(data))
  assert.equal(Object.keys(store.stateFor(hud).tabs).length, 0)
  console.log('State bytes for 1000 tabs, shell and HUD', size(s), size(store.stateFor(hud)))
  const observed = []
  const shell = Object.assign(new (require('node:events').EventEmitter)(), { isLoading: () => false, send: (name, payload) => observed.push([name, payload]) })
  store.addTarget(shell)
  observed.length = 0
  store.update(state => {
    state.settings.siteZoom['example.test'] = 1.5
    state.profiles[0].siteZoom = { 'other.test': 1.75 }
  })
  store.flush()
  assert.equal(observed[0][0], 'statePatch')
  for (const fields of [observed[0][1].set, store.stateFor(hud), store.stateFor(shell)]) {
    assert.deepEqual(fields.settings.siteZoom, {})
    assert.equal('siteZoom' in fields.profiles[0], false)
  }
  assert.equal(store.state.settings.siteZoom['example.test'], 1.5)
  assert.equal(store.state.profiles[0].siteZoom['other.test'], 1.75)
  const remoteIcon = 'https://icons.test/favicon.ico'
  const localIcon = 'data:image/png;base64,YQ=='
  store.patchTab(selected.id, { favicon: remoteIcon })
  store.patchTab(untouched.id, { favicon: localIcon })
  store.flush()
  assert.equal(store.stateFor(shell).tabs[selected.id].favicon, remoteIcon)
  store.deferDormantIcons = true
  // The Command Bar searches this list in the main process, so its rows keep their icons and never show a requested address.
  {
    const { url } = store.state.tabs[untouched.id]
    store.patchTab(untouched.id, { uncommitted: true })
    const found = store.tabsForSearch(shell)
    assert.equal(found[selected.id].favicon, remoteIcon)
    assert.equal(found[selected.id].url, store.state.tabs[selected.id].url)
    assert.deepEqual([found[untouched.id].url, found[untouched.id].favicon], ['about:blank', localIcon])
    assert.equal(store.state.tabs[untouched.id].url, url)
    store.patchTab(untouched.id, { uncommitted: undefined })
    assert.equal(store.tabsForSearch(shell), store.state.tabs, 'No copy without such a tab')
    store.flush()
  }
  assert.equal(store.stateFor(shell).tabs[selected.id].favicon, null)
  assert.equal(store.stateFor(shell).tabs[untouched.id].favicon, localIcon)
  assert.equal(store.state.tabs[selected.id].favicon, remoteIcon)
  const changeIconState = fields => {
    store.patchTab(selected.id, fields)
    store.flush()
    return observed.at(-1)[1].entries.tabs[selected.id].favicon
  }
  assert.equal(changeIconState({ title: 'Still dormant' }), null)
  assert.equal(changeIconState({ webContentsId: 123 }), remoteIcon)
  assert.equal(changeIconState({ webContentsId: undefined }), null)
  store.deferDormantIcons = false
  store.patchTab(selected.id, { favicon: null })
  store.patchTab(untouched.id, { favicon: null })
  store.flush()
  {
    // A private tab and its window often update together. No other renderer should clone its tab map for that.
    const capture = (owner, opts) => {
      const log = []
      const wc = Object.assign(new (require('node:events').EventEmitter)(), { owner, isLoading: () => true, send: (_, patch) => log.push(patch) })
      store.addTarget(wc, opts)
      return { wc, log }
    }
    const mainShell = capture(undefined, { pages: new Map() })
    const first = capture(2)
    const second = capture(3)
    const resolveOwner = store.privateWindowFor
    store.privateWindowFor = wc => wc.owner
    s.windows[2] = { id: 2, kind: 'incognito' }
    s.windows[3] = { id: 3, kind: 'incognito' }
    const privateTab = add({ windowScope: 2 })
    store.update(() => {})
    store.flush()
    assert.deepEqual(store.stateFor(second.wc).tabs, {})
    for (const log of [observed, mainShell.log, first.log, second.log]) log.length = 0
    store.patchTab(privateTab.id, { title: 'Private' })
    store.updateWindow(2, w => w.focusedTabId = privateTab.id, false)
    store.flush()
    assert.equal(observed.length + mainShell.log.length + second.log.length, 0, 'unrelated views received an empty patch')
    assert.deepEqual(first.log[0].entries, { tabs: { [privateTab.id]: privateTab }, windows: { 2: s.windows[2] } })
    store.patchTab(privateTab.id, { title: 'Renamed' })
    store.updateWindow(1, w => w.sidebarCollapsed = true, false)
    store.flush()
    assert.deepEqual(mainShell.log[0].entries, { windows: { 1: s.windows[1] } })
    assert.deepEqual(observed[0][1], mainShell.log[0])
    assert.deepEqual(first.log[1].entries, { tabs: { [privateTab.id]: privateTab } })
    assert.equal(second.log.length, 0)
    store.update(() => { delete s.tabs[privateTab.id] })
    store.flush()
    assert.equal(first.log[2].entries.tabs[privateTab.id], null)
    store.update(state => state.canUndo = true)
    store.flush()
    assert.deepEqual(mainShell.log.at(-1), { entries: {}, set: { canUndo: true } })
    assert.equal(first.log.length, 3)
    store.update(state => {
      state.canUndo = false
      state.isDefaultBrowser = true
    })
    store.flush()
    assert.deepEqual(first.log[3], { entries: {}, set: { isDefaultBrowser: true } })
    assert.deepEqual(mainShell.log.at(-1).set, { canUndo: false, isDefaultBrowser: true })
    for (const { wc } of [mainShell, first, second]) wc.emit('destroyed')
    store.privateWindowFor = resolveOwner
    store.update(() => {
      s.isDefaultBrowser = false
      delete s.windows[1].sidebarCollapsed
      delete s.windows[2]
      delete s.windows[3]
    })
    store.flush()
  }
  shell.emit('destroyed')
  sent.length = 0
  let patch
  const unsubscribe = store.onChange((next) => (patch = next))
  Object.defineProperty(untouched, 'toJSON', { configurable: true, value: () => assert.fail('tab switch scanned unrelated tab') })
  store.updateWindow(1, (w) => (w.activeTabBySpace[sp.id] = selected.id), true)
  store.patchTab(selected.id, { lastActiveAt: 42 })
  store.flush()
  assert.equal(patch.entries.windows[1].activeTabBySpace[sp.id], selected.id)
  assert.equal(patch.set.lastSession.activeTabBySpace[sp.id], selected.id)
  assert.deepEqual(Object.keys(patch.entries.tabs), [selected.id])
  assert.deepEqual(sent, [['statePatch', { set: {}, entries: { windows: { 1: s.windows[1] } } }]])
  hud.emit('destroyed')
  delete untouched.toJSON
  store.updateWindow(1, (w) => (w.focusedTabId = selected.id), false)
  store.update((state) => delete state.windows[1])
  store.flush()
  assert.equal(patch.entries.windows[1], null)
  unsubscribe()
  const start = performance.now()
  h['tab.clearToday']({ spaceId: sp.id }, main)
  console.log('Clear 1000 tabs in ms:', (performance.now() - start).toFixed(1))
  assert.equal(store.checkpoints, 1)
  assert.equal(Object.keys(s.tabs).length, 0)
  store.undo()
  assert.equal(Object.keys(s.tabs).length, 1000)
  assert.equal(s.archive.length, 0)
  store.redo()
  assert.equal(Object.keys(s.tabs).length, 0)
  const forgotten = s.archive[0]
  const retained = s.archive[1]
  assert.equal(tabs.recentlyClosed(sp.profileId)[0].tab.id, forgotten.reopen.id)
  store.removeArchived((a) => a.id === forgotten.id)
  assert.equal(tabs.recentlyClosed(sp.profileId)[0].tab.id, retained.reopen.id)
  assert.equal(store.canUndoIn('another-profile'), false)
  store.undo()
  assert.equal(Object.keys(s.tabs).length, 999)
  assert.equal(s.tabs[forgotten.reopen.id], undefined)
  store.redo()
  assert.equal(s.archive.length, 999)
  s.archive[0].archivedAt = 0
  s.settings.archiveAfter = 'never'
  const stale = () => add({ lastActiveAt: 1 })
  const form = stale(),
    sharing = stale(),
    expired = stale(),
    pip = stale(),
    pane = stale()
  tabs.liveStates.set(form.id, { formEdited: true })
  tabs.liveStates.set(sharing.id, { sharing: true })
  modules['./pip'].pip.isActive = (id) => id === pip.id
  autoArchive()
  assert.ok(s.tabs[expired.id])
  assert.ok(s.archive.every((a) => a.archivedAt > 0))
  assert.ok(!tabs.recentlyClosed(sp.profileId).some((e) => e.archiveId === retained.id))
  const latest = tabs.recentlyClosed(sp.profileId)[0]
  const checkpoints = store.checkpoints
  s.settings.archiveAfter = 'unrecognized'
  autoArchive()
  assert.ok(s.tabs[expired.id])
  s.settings.archiveAfter = '12h'
  modules['./windows'].windows.all = () => [{ pageId: id => id, releaseDocument() {}, shownTabIds: () => [pane.id], activeTabId: () => null, focusedTabId: () => null, beforeTabRemoved() {} }]
  autoArchive()
  assert.equal(s.tabs[expired.id], undefined)
  assert.equal(store.checkpoints, checkpoints)
  assert.equal(tabs.recentlyClosed(sp.profileId)[0].tab.id, latest.tab.id)
  const legacyEntry = { id: 'legacy', reason: 'closed', archivedAt: Date.now(), profileId: sp.profileId, spaceId: 'missing', url: 'https://example.test/legacy', title: 'Legacy', favicon: null }
  s.archive.unshift(legacyEntry)
  assert.equal(tabs.reopenClosed(sp.profileId).spaceId, sp.id)
  assert.equal(s.tabs.legacy.url, legacyEntry.url)
  assert.ok(!s.archive.includes(legacyEntry))
  for (const t of [form, sharing, pip, pane]) assert.ok(s.tabs[t.id])
  const work = { ...sp, id: 'work-space', profileId: 'work' }
  const second = { ...sp, id: 'other-space' }
  s.profiles.push({ id: 'work', name: 'Work', partition: 'persist:profile-work' })
  s.spaces.push(work, second)
  {
    const sender = { session: { isPersistent: () => true } }
    const setTime = (profileId, archiveAfter, context = { ...main, sender }) => h['profile.setArchiveAfter']({ profileId, archiveAfter }, context)
    const ago = hours => Date.now() - hours * 3_600_000
    const personal = add({ lastActiveAt: ago(13) })
    const secondSpace = add({ spaceId: second.id, lastActiveAt: ago(13) })
    const workTab = fields => add({ profileId: work.profileId, spaceId: work.id, lastActiveAt: ago(25), ...fields })
    const oldWork = workTab()
    const newWork = workTab({ lastActiveAt: ago(13) })
    const privateTab = workTab({ windowScope: 42 })
    const recording = workTab()
    tabs.liveStates.set(recording.id, { capturing: true })
    const protectedWork = [workTab({ location: 'pinned' }), workTab({ location: 'favorite', spaceId: null }), privateTab, recording]
    s.settings.archiveAfter = 'never'
    setTime('work', '24h')
    setTime('work', '7d', { win: { kind: 'incognito' }, sender })
    setTime('work', 'never', { ...main, sender: { session: { isPersistent: () => false } } })
    setTime('work', '1s')
    setTime('missing', '12h')
    assert.equal(s.profiles[1].archiveAfter, '24h')
    assert.equal(s.profiles[0].archiveAfter, undefined)
    assert.equal(s.settings.archiveAfter, 'never')
    autoArchive()
    assert.equal(s.tabs[oldWork.id], undefined)
    assert.ok(s.archive.some(a => a.reason === 'auto' && a.profileId === 'work' && a.spaceId === work.id))
    for (const t of [personal, secondSpace, newWork, ...protectedWork]) assert.ok(s.tabs[t.id], t.id)
    setTime(sp.profileId, '12h')
    setTime('work', 'never')
    autoArchive()
    for (const t of [personal, secondSpace]) assert.equal(s.tabs[t.id], undefined)
    assert.ok(s.tabs[newWork.id])
    s.settings.archiveAfter = '12h'
    autoArchive()
    assert.ok(s.tabs[newWork.id])
    delete s.tabs[privateTab.id]
  }
  const original = { url: 'https://example.test/start', title: 'Start', favicon: null }
  const moved = add({ ...original, location: 'pinned', savedUrl: original.url, savedTitle: original.title })
  const destination = () => {
    const { url, title, favicon } = s.tabs[moved.id]
    return { url, title, favicon }
  }
  h['tab.moveToSpace']({ tabId: moved.id, spaceId: work.id }, main)
  const later = { url: 'https://work.test/private', title: 'Private', favicon: 'https://work.test/icon' }
  store.patchTab(moved.id, later)
  h['tab.replacePin']({ tabId: moved.id }, main)
  store.undo()
  assert.equal(moved.profileId, sp.profileId)
  assert.deepEqual(destination(), original)
  assert.equal(moved.savedUrl, original.url)
  assert.equal(moved.savedTitle, original.title)
  store.patchTab(moved.id, { url: 'https://personal.test/account', title: 'Account' })
  store.redo()
  assert.equal(moved.profileId, work.profileId)
  assert.deepEqual(destination(), original)
  store.undo()
  h['tab.moveToSpace']({ tabId: moved.id, spaceId: second.id }, main)
  store.patchTab(moved.id, later)
  store.undo()
  assert.equal(moved.spaceId, sp.id)
  assert.deepEqual(destination(), later)
  // A local document disappears when its shared row crosses profiles. Save the chosen page before that happens.
  for (const route of ['menu', 'drag', 'folder']) {
    const row = add(original)
    const visible = { url: 'https://example.test/second', title: 'Second window', favicon: 'https://example.test/icon' }
    const page = add({ ...visible, sharedTabId: row.id, windowScope: 2, spaceId: null })
    const owner = { win: { ...main.win, pageId: id => id === row.id ? page.id : id } }
    const details = () => ({ url: row.url, title: row.title, favicon: row.favicon })
    if (route === 'menu') {
      h['tab.moveToSpace']({ tabId: row.id, spaceId: work.id }, owner)
    } else if (route === 'drag') {
      h['tab.favorite']({ tabId: row.id }, owner)
      h['tab.move']({ tabId: row.id, location: 'pinned', spaceId: work.id, index: 0 }, owner)
    } else {
      const folderId = h['folder.new']({ spaceId: sp.id, tabIds: [row.id] }, owner)
      h['folder.move']({ folderId, parentId: null, spaceId: work.id, index: 0 }, owner)
    }
    delete s.tabs[page.id]
    assert.equal(row.profileId, work.profileId)
    assert.deepEqual(details(), visible, route)
    store.patchTab(row.id, later)
    store.undo()
    assert.equal(row.profileId, sp.profileId)
    assert.deepEqual(details(), original)
    store.redo()
    assert.deepEqual(details(), visible)
    assert.equal(s.tabs[page.id], undefined)
  }
  const { askWhereToSaveOnce, takeSaveRequest } = load('profiles', 'export {takeSaveRequest}')
  const page = { mainFrame: { origin: 'https://example.test' } },
    redirected = { getInitiatorOrigin: () => page.mainFrame.origin, hasUserGesture: () => false, getURLChain: () => ['https://example.test/from', 'https://example.test/to'] }
  askWhereToSaveOnce(page, 'https://example.test/from#ref', 2)
  assert.equal(takeSaveRequest({}, redirected), undefined)
  assert.equal(takeSaveRequest(page, redirected), 2)
  assert.equal(takeSaveRequest(page, redirected), undefined)
  load('searchAddress')
  fs.mkdirSync(path.join(dir, 'main'))
  fs.mkdirSync(path.join(dir, 'shared'))
  for (const module of ['historySearch', 'searchAddress', '../shared/urls']) {
    const source = fs.readFileSync('src/main/' + module + '.ts', 'utf8')
    fs.writeFileSync(path.join(dir, 'main', module + '.js'), ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS } }).outputText)
  }
  let reads = 0
  class CountingWorker extends require('node:worker_threads').Worker {
    postMessage(...args) {
      reads++
      return super.postMessage(...args)
    }
  }
  modules['node:worker_threads'] = { Worker: CountingWorker }
  const { profileHistory, dropProfileHistory, onHistoryInvalidated } = load('history')
  const legacy = profileHistory('default')
  legacy.importVisits(Array.from({ length: 250 }, (_, i) => ({ url: 'https://example.test/' + i, title: 'Old', visitedAt: 123, visitCount: 1 })))
  legacy.close()
  assert.ok(fs.existsSync(path.join(dir, 'history.sqlite')))
  const first = legacy.listHistory({ limit: 200 })
  const tail = first.at(-1)
  const rest = legacy.listHistory({ before: tail.visitedAt, beforeId: tail.id })
  assert.equal(new Set([...first, ...rest].map((r) => r.id)).size, 250)
  const literal = 'https://example.test/item_1%20!'
  legacy.recordVisit(literal, '100% off!', null)
  for (const query of ['_', '%', '!', 'item_1%20!', '100% off!']) {
    assert.deepEqual(legacy.listHistory({ query }).map((r) => r.url), [literal])
    assert.deepEqual(legacy.historyBetween({ text: query, since: 0, until: Date.now(), limit: 10 }).map((r) => r.url), [literal])
  }
  const other = profileHistory('work')
  assert.equal(other.listHistory({}).length, 0)
  other.importVisits([{ url: 'https://example.test/work', title: 'Work', visitedAt: 1000, visitCount: 1 }])
  assert.equal(legacy.listHistory({ query: 'work' }).length, 0)
  const tokyo = new URL('https://example.test/東京').href
  legacy.recordVisit(tokyo, 'ÉCOLE — РОССИЯ', null)
  legacy.close()
  for (const query of ['école', 'e\u0301cole', 'россия', '東京', '%E6%9D%B1']) {
    assert.deepEqual((await legacy.searchHistory(query)).map((r) => r.url), [tokyo], query)
    assert.deepEqual(await other.searchHistory(query), [])
  }
  const pending = legacy.searchHistory('東京')
  legacy.deleteHistory({ url: tokyo })
  assert.deepEqual(await pending, [])
  assert.deepEqual(await legacy.searchHistory('東京'), [])
  const encoded = 'https://example.test/a+b%2Fc?q=C%2B%2B+guide%20%26%20notes#part+one'
  legacy.recordVisit(encoded, 'Reference', null)
  for (const term of ['c++ guide', 'C++', 'guide & notes', 'C%2B%2B', 'a+b/c', 'part+one']) {
    assert.deepEqual((await legacy.searchHistory(term)).map(r => r.url), [encoded], term)
    assert.deepEqual(await other.searchHistory(term), [])
  }
  for (const term of ['a b/c', 'part one', 'C   guide']) assert.deepEqual(await legacy.searchHistory(term), [], term)
  legacy.deleteHistory({ url: encoded })
  const malformed = 'https://example.test/odd%?q=C%2B%2B+guide&next=%252Fsegment'
  legacy.recordVisit(malformed, 'Reference', null)
  assert.deepEqual((await legacy.searchHistory('c++ guide')).map(r => r.url), [malformed])
  assert.deepEqual(await legacy.searchHistory('next=/segment'), [])
  legacy.deleteHistory({ url: malformed })
  const damagedAddress = 'https://example.test/%FF%E6%9D%B1%E4%BA%AC%20%26%20notes'
  legacy.recordVisit(damagedAddress, 'Reference', null)
  for (const term of ['東京', '& notes', '%FF']) {
    assert.deepEqual((await legacy.searchHistory(term)).map(r => r.url), [damagedAddress], term)
  }
  legacy.deleteHistory({ url: damagedAddress })
  const idn = new URL('https://www.bücher.test:8443/資料?q=old+report').href
  legacy.recordVisit(idn, 'Index', null)
  for (const term of ['büch', 'BU\u0308CHER.test', 'https://bücher.test:8443/資料', 'bücher.test:8443/資料?q=old report']) {
    assert.deepEqual((await legacy.searchHistory(term)).map(r => r.url), [idn], term)
    assert.deepEqual(await other.searchHistory(term), [])
  }
  const titleHit = 'https://example.test/xn--bcher-kva.test'
  legacy.recordVisit(titleHit, 'Other host', null)
  assert.deepEqual((await legacy.searchHistory('bücher.test')).map(r => r.url), [idn])
  legacy.deleteHistory({ url: titleHit })
  legacy.importVisits([{ url: titleHit, title: 'Bücher.test directory', visitCount: 500, visitedAt: Date.now() }])
  assert.equal((await legacy.searchHistory('bücher.test')).length, 2)
  assert.equal((await legacy.searchHistory('bücher.test', 1))[0]?.url, idn)
  legacy.deleteHistory({ url: idn })
  legacy.deleteHistory({ url: titleHit })
  assert.deepEqual((await legacy.searchHistory('item_1%20!')).map((r) => r.url), [literal])
  const site = 'https://www.youtube.com/watch?v=1'
  legacy.importVisits([
    { url: site, title: 'A video', visitedAt: 100, visitCount: 1 },
    ...Array.from({ length: 8 }, (_, i) => ({ url: 'https://example.test/articles/' + i, title: 'For you', visitedAt: 200 + i, visitCount: 500 })),
    { url: 'https://example.test/?next=https://youtube.com', title: 'Redirect', visitedAt: 300, visitCount: 500 }
  ])
  legacy.close()
  for (const term of ['you', 'YOU', 'www.you', 'https://you']) {
    assert.equal((await legacy.searchHistory(term, 8))[0].url, site, term)
  }
  assert.deepEqual(await legacy.searchHistory('you%'), [])
  assert.deepEqual(await legacy.searchHistory('y_u'), [])
  assert.equal((await legacy.searchHistory('for you')).length, 8)
  const localPage = 'http://localhost:3000/project'
  legacy.importVisits([
    { url: 'http://localhost', title: 'Root', visitedAt: 100, visitCount: 1 },
    { url: localPage, title: 'Local project', visitedAt: 100, visitCount: 1 },
    ...Array.from({ length: 9 }, (_, i) => ({ url: 'http://localhost:30001/' + i, title: 'Other port', visitedAt: 200 + i, visitCount: 50 }))
  ])
  for (const limit of [5, 8]) {
    assert.equal((await legacy.searchHistory('localhost', limit))[0].url, 'http://localhost')
    assert.equal((await legacy.searchHistory('LOCALHOST:3000', limit))[0].url, localPage)
    assert.equal((await legacy.searchHistory('localhost:300', limit))[0].url, 'http://localhost:30001/8')
  }
  assert.deepEqual(await other.searchHistory('localhost:3000'), [])
  {
    modules['./urls'] = modules['@shared/urls']
    modules['@shared/recentTabs'] = load('../shared/recentTabs')
    modules['@shared/searchResults'] = load('../shared/searchResults')
    const { bestHostMatch } = modules['@shared/searchResults']
    const www = { url: 'https://www.example.test/path' }
    const otherHost = { url: 'https://example.test/www.example' }
    assert.equal(bestHostMatch([otherHost, www], 'www.ex'), www)
    assert.equal(bestHostMatch([otherHost, www], 'ex'), otherHost)
    assert.equal(bestHostMatch([www, otherHost], 'ex'), www)
    assert.equal(bestHostMatch([{ url: 'https://www.example.test@other.test/' }], 'www.ex'), undefined)
    const query = load('ipc', 'export { handlers }').handlers['search.query']
    const sender = {}
    const archived = { id: 'idn', profileId: 'default', url: idn, title: 'Index' }
    s.archive.unshift(archived)
    const byName = await query({ text: 'bücher.test' }, { sender, win: { shell: { webContents: sender }, kind: 'main', state: { id: 1, kind: 'main', profileId: 'default' } } })
    assert.ok(byName.some(row => row.kind === 'archive' && row.url === idn))
    assert.equal(s.archive.shift(), archived)
    s.archive.unshift({ ...archived, url: encoded })
    const guide = await query({ text: 'C++ guide' }, { sender, win: { shell: { webContents: sender }, kind: 'main', state: { id: 1, kind: 'main', profileId: 'default' } } })
    assert.ok(guide.some(row => row.kind === 'archive' && row.url === encoded))
    s.archive.shift()
    const results = (limit, profileId = 'default', kind = 'main', focusedId = null) => query({ text: 'localhost:3000', limit }, { sender, win: { shell: { webContents: sender }, kind, state: { id: 1, kind, profileId }, focusedTabId: () => focusedId } })
    const longer = Array.from({ length: 9 }, (_, i) => add({ url: 'http://localhost:30001/' + i }))
    const hidden = add({ url: localPage, windowScope: 2 })
    for (const limit of [5, 15]) {
      const rows = await results(limit)
      assert.deepEqual(rows.slice(0, 3).map(r => r.kind), ['url', 'search', 'history'])
      assert.equal(rows[2].url, localPage)
      assert.deepEqual((await results(limit, 'work')).map(r => r.kind), ['url', 'search'])
      assert.deepEqual((await results(limit, 'default', 'incognito')).map(r => r.kind), ['url', 'search'])
    }
    const current = add({ url: localPage, windowScope: 1 })
    const sibling = add({ url: localPage, windowScope: 1 })
    for (const limit of [5, 15]) {
      const rows = await results(limit, 'default', 'incognito', current.id)
      assert.deepEqual(rows.filter(r => r.kind === 'tab').map(r => r.tabId), [sibling.id])
    }
    for (const tab of [...longer, hidden, current, sibling]) delete s.tabs[tab.id]
  }
  const byPath = 'https://example.test/old%20report'
  const byQuery = 'https://example.test/results?q=old+report'
  const github = 'https://github.com/search?q=%s'
  const maps = 'https://www.google.com/maps/search/%s'
  const visits = [
    byPath, byQuery, 'https://example.test/old+report', 'https://example.test/#old+report',
    'https://github.com/search?q=cafe%CC%81+au+lait', 'https://github.com/search?type=issues&q=caf%C3%A9+au+lait',
    'https://github.com/search/settings?q=unrelated', 'https://github.com/SEARCH?q=unrelated',
    'https://www.google.com/maps/search/west+park/@1,2', 'https://google.com/maps/search/east%20park?from=other'
  ]
  legacy.importVisits(visits.map((url, i) => ({ url, title: 'Fixture', visitedAt: 1000 + i, visitCount: 1 })))
  legacy.close()
  assert.deepEqual((await legacy.searchHistory('old report')).map((r) => r.url), [byQuery, byPath])
  assert.deepEqual((await legacy.searchHistory('old%20report')).map((r) => r.url), [byPath])
  assert.equal((await legacy.searchHistory('café au lait')).length, 2)
  const beforeSites = reads
  const initial = legacy.siteSearchTerms(github, '')
  const typing = legacy.siteSearchTerms(github, 'cafe\u0301')
  assert.deepEqual(await initial, ['café au lait'])
  assert.deepEqual(await typing, ['café au lait'])
  assert.deepEqual(await legacy.siteSearchTerms(github, 'CAFÉ AU LAIT'), [])
  assert.equal(reads, beforeSites + 1)
  assert.deepEqual(await other.siteSearchTerms(github, ''), [])
  assert.deepEqual(await other.siteSearchTerms(github, 'café'), [])
  assert.equal(reads, beforeSites + 2)
  assert.deepEqual(await legacy.siteSearchTerms(maps, 'park', 1), ['east park'])
  assert.deepEqual(await legacy.siteSearchTerms(maps, 'west'), ['west park'])
  assert.deepEqual(await legacy.siteSearchTerms(maps, 'park'), ['east park', 'west park'])
  assert.equal(reads, beforeSites + 3)
  const bracketed = 'https://docs.example.test/find?filter%5Bterm%5D=%s&scope=manual'
  const repeated = 'https://docs.example.test/find?tag=manual&tag=%s'
  legacy.importVisits([
    bracketed.replace('%s', 'flex+box'), bracketed.replace('%s', 'other').replace('scope=manual', 'scope=all'),
    repeated.replace('%s', 'layout'), 'https://docs.example.test/find?tag=manual'
  ].map((url, i) => ({ url, title: 'Search template', visitedAt: 2100 + i, visitCount: 1 })))
  assert.deepEqual(await legacy.siteSearchTerms(bracketed, ''), ['flex box'])
  assert.deepEqual(await legacy.siteSearchTerms(repeated, ''), ['layout'])
  const guides = 'https://docs.example.test/guides/%s?tag=js&tag=api#examples'
  legacy.importVisits([
    guides.replace('%s', 'fetch%2Fjson'), guides.replace('%s', 'folder/edit'),
    guides.replace('%s', 'another').replace('#examples', '#comments'),
    guides.replace('%s', 'other').replace('tag=api', 'tag=api&tag=other'),
    guides.replace('%s', 'reordered').replace('tag=js&tag=api', 'tag=api&tag=js&lang=en'),
    bracketed.replace('%s', 'first&filter%5Bterm%5D=second'),
    bracketed.replace('%s', 'ambiguous') + '&scope=all'
  ].map((url, i) => ({ url, title: 'Other routes', visitedAt: 2200 + i, visitCount: 1 })))
  assert.deepEqual(await legacy.siteSearchTerms(guides, ''), ['reordered', 'fetch/json'])
  assert.deepEqual(await legacy.siteSearchTerms(bracketed, ''), ['flex box'])
  const imported = github.replace('%s', 'some+project')
  const recent = github.replace('%s', 'recent+project')
  const refreshed = []
  onHistoryInvalidated(id => refreshed.push(id))
  const beforeImport = other.siteSearchTerms(github, '')
  other.importVisits([])
  assert.deepEqual(refreshed, [])
  other.importVisits([{ url: imported, title: 'Project', visitedAt: 500, visitCount: 1 }])
  assert.deepEqual(await beforeImport, [])
  assert.deepEqual(refreshed, ['work'])
  assert.deepEqual(await other.siteSearchTerms(github, ''), ['some project'])
  other.recordVisit(recent, 'Recent', null)
  assert.deepEqual(await other.siteSearchTerms(github, ''), ['recent project', 'some project'])
  const cached = other.siteSearchTerms(github, 'recent')
  other.deleteHistory({ url: recent })
  assert.deepEqual(await cached, [])
  assert.deepEqual(await other.siteSearchTerms(github, ''), ['some project'])
  const beforeReopen = reads
  other.close()
  const reading = other.siteSearchTerms(github, '')
  assert.equal(reads, beforeReopen + 1)
  other.deleteHistory({ url: imported })
  assert.deepEqual(await reading, [])
  assert.deepEqual(await other.siteSearchTerms(github, ''), [])
  assert.deepEqual(await legacy.siteSearchTerms(github, ''), ['café au lait'])
  assert.deepEqual(await other.searchHistory('old report'), [])
  // The literal is under the limit, but doubling the underscores for LIKE takes it over.
  const paste = '_'.repeat(25_001)
  const longUrl = 'https://example.test/' + paste
  legacy.recordVisit(longUrl, 'Long address', null)
  const [long, oversized, queued] = await Promise.all([legacy.searchHistory(paste), legacy.siteSearchTerms(longUrl + '?q=%s', ''), legacy.searchHistory('old report')])
  assert.deepEqual(oversized, [])
  assert.ok(long[0]?.url === longUrl)
  assert.deepEqual(queued.map((r) => r.url), [byQuery, byPath])
  assert.ok(legacy.listHistory({ query: paste })[0]?.url === longUrl)
  assert.ok(legacy.historyBetween({ text: paste, since: 0, until: Date.now(), limit: 10 })[0]?.url === longUrl)
  const mixed = 'https://example.test/mixed'
  other.recordVisit(mixed, 'Local', null)
  const local = other.historyFor(mixed)
  const importedAt = local.visitedAt + 1000
  other.importVisits([{ url: mixed, title: 'Imported', visitedAt: importedAt, visitCount: 2 }])
  other.deleteHistory({ since: importedAt, until: importedAt })
  assert.deepEqual(other.historyFor(mixed), local)
  assert.equal(other.visitsFor(mixed).length, 1)
  other.importVisits([{ url: mixed, title: 'Imported', visitedAt: importedAt, visitCount: 2 }])
  other.deleteHistory({ since: local.visitedAt, until: local.visitedAt })
  assert.equal(other.historyFor(mixed).visitedAt, importedAt)
  assert.equal(other.historyFor(mixed).visitCount, 1)
  other.deleteHistory({ id: local.id })
  assert.deepEqual(other.visitsFor(mixed), [])
  assert.equal(other.listHistory({ query: 'mixed' }).length, 0)
  assert.equal(other.listHistory({ query: 'work' }).length, 1)
  other.recordVisit(recent, 'Recent', null)
  assert.deepEqual(await other.siteSearchTerms(github, ''), ['recent project'])
  const retiring = other.siteSearchTerms(github, '')
  dropProfileHistory('work')
  assert.deepEqual(await retiring, [])
  assert.deepEqual(await other.siteSearchTerms(github, ''), [])
  // A recent revisit must not erase an imported or legacy summary when the user clears the last hour.
  const timeline = profileHistory('timeline')
  const hourAgo = Date.now() - 3_600_000
  const old = { url: 'https://older.test/', title: 'Older title', visitedAt: hourAgo - 86_400_000, visitCount: 9 }
  const ancient = { ...old, url: 'https://legacy.test/', visitedAt: 123 }
  timeline.importVisits([old, old, ancient])
  timeline.close()
  const originals = timeline.listHistory({})
  const removed = []
  timeline.historyWatchers.removed.add(event => removed.push(event))
  for (const entry of originals) {
    timeline.recordVisit(entry.url, 'Recent title', 'icon')
    timeline.recordVisit(entry.url, 'Another title', null)
    assert.equal(timeline.historyFor(entry.url).visitCount, entry.visitCount + 2)
  }
  timeline.close()
  assert.deepEqual(timeline.originsVisited(old.visitedAt, old.visitedAt), ['https://older.test'])
  timeline.deleteHistory({ since: hourAgo })
  assert.deepEqual(timeline.listHistory({}), originals)
  assert.deepEqual(removed, [])
  assert.deepEqual(timeline.visitsFor(old.url).map(v => v.visitedAt), [old.visitedAt])
  assert.deepEqual((await timeline.searchHistory('Older title')).map(v => v.url), originals.map(v => v.url))
  timeline.recordVisit(old.url, 'Return', null)
  timeline.deleteHistory({ since: old.visitedAt, until: old.visitedAt })
  assert.equal(timeline.historyFor(old.url).visitCount, 1)
  assert.deepEqual(timeline.originsVisited(old.visitedAt, old.visitedAt), [])
  timeline.deleteHistory({ since: hourAgo })
  assert.equal(timeline.historyFor(old.url), null)
  assert.deepEqual(removed, [{ allHistory: false, urls: [old.url] }])
  timeline.recordVisit(ancient.url, 'Return', null)
  timeline.deleteHistory({ id: timeline.historyFor(ancient.url).id })
  timeline.recordVisit(ancient.url, 'New only', null)
  timeline.deleteHistory({ since: hourAgo })
  assert.deepEqual(timeline.listHistory({}), [])
  timeline.importVisits([old])
  timeline.recordVisit(old.url, 'Return', null)
  timeline.deleteHistory({ all: true })
  timeline.close()
  assert.deepEqual(timeline.listHistory({}), [])
  assert.deepEqual(timeline.originsVisited(0), [])
  timeline.close()
  const timelineFile = path.join(dir, 'Profiles', 'timeline', 'history.sqlite')
  const inspectTimeline = new (require('node:sqlite').DatabaseSync)(timelineFile, { readOnly: true })
  assert.equal(inspectTimeline.prepare('SELECT count(*) AS n FROM history_baseline').get().n, 0)
  inspectTimeline.close()
  const file = path.join(dir, 'state.json')
  const customSite = { name: 'Manuals', keyword: '@docs', url: 'https://docs.example.test/find?q=%s' }
  const { cleanSiteSearches, SITE_SEARCHES } = modules['@shared/urls']
  assert.equal(cleanSiteSearches(SITE_SEARCHES).length, SITE_SEARCHES.length)
  for (const url of ['javascript:alert(%s)', 'https://user:pass@docs.example.test/?q=%s', 'https://%s.example.test/', 'https://docs.example.test/?q=%s&q2=%s', 'https://docs.example.test/#q=%s']) {
    assert.equal(cleanSiteSearches([{ ...customSite, url }]), undefined)
  }
  store.update(s => {
    s.settings.siteSearches = [customSite]
    s.spaces[0].name = 'Backup'
  })
  store.persistNow()
  store.update((s) => (s.spaces[0].name = 'Older'))
  const writing = store.persistAsync()
  store.update((s) => (s.spaces[0].name = 'Latest'))
  store.persistNow()
  await writing
  assert.equal(JSON.parse(fs.readFileSync(file)).spaces[0].name, 'Latest')
  const damaged = JSON.parse(fs.readFileSync(file))
  assert.deepEqual(damaged.profiles.map(p => p.archiveAfter), ['12h', 'never'])
  damaged.profiles[0].archiveAfter = 'unknown'
  const recentId = Object.keys(damaged.tabs)[0]
  assert.ok(recentId)
  damaged.lastSession.mru = ['missing', null, recentId, recentId, 'private', 'constructor']
  damaged.tabs.private = { ...damaged.tabs[recentId], id: 'private', windowScope: 55 }
  damaged.lastSession.activeTabBySpace = null
  fs.writeFileSync(file, JSON.stringify(damaged))
  const repaired = load('store').store
  repaired.load()
  assert.equal(repaired.state.spaces[0].name, 'Latest')
  assert.deepEqual(repaired.state.settings.siteSearches, [customSite])
  assert.deepEqual(repaired.state.profiles.map(p => p.archiveAfter), ['never', 'never'])
  assert.deepEqual(repaired.state.lastSession.activeTabBySpace, {})
  assert.deepEqual(repaired.state.lastSession.mru, [recentId])
  assert.deepEqual(JSON.parse(repaired.serialize()).lastSession.mru, [recentId])
  assert.equal(Object.keys(repaired.state.tabs).length, Object.keys(s.tabs).length)
  fs.writeFileSync(file, '{')
  const reboot = load('store').store
  const log = console.error
  const errors = []
  try {
    console.error = (msg) => errors.push(msg)
    reboot.load()
  } finally {
    console.error = log
  }
  assert.deepEqual(errors, ['Failed to load session'])
  assert.equal(reboot.state.spaces[0].name, 'Backup')
  assert.ok(fs.readdirSync(dir).some((name) => name.startsWith('state.json.invalid-')))

  // Undo of an added pane must keep the page the user reached there, until Redo returns it.
  {
    const steps = load('store')
    const st = steps.store.state
    const space = st.spaces[0]
    const row = fields => steps.newTab({ profileId: space.profileId, spaceId: space.id, url: 'about:blank', ...fields })
    const start = row({ url: 'https://example.test/start' })
    const pane = row()
    st.tabs[start.id] = start
    const open = () => steps.store.action(() => steps.store.update(state => {
      state.tabs[pane.id] = pane
      state.splits.pair = { id: 'pair', tabIds: [start.id, pane.id], direction: 'row', sizes: [0.5, 0.5] }
      start.splitId = pane.splitId = 'pair'
    }))
    open()
    steps.store.patchTab(pane.id, { url: 'https://example.test/work', title: 'Work', live: true, webContentsId: 9 })
    assert.deepEqual(steps.store.nextStep().removed, [pane.id])
    const left = { id: 'left', url: pane.url, title: pane.title, favicon: null, spaceId: space.id, profileId: space.profileId, archivedAt: Date.now(), reason: 'manual' }
    steps.store.undo([left])
    assert.equal(st.tabs[pane.id], undefined)
    assert.deepEqual(st.archive, [left])
    steps.store.redo()
    assert.deepEqual([st.tabs[pane.id].url, st.tabs[pane.id].title, st.tabs[pane.id].live, st.splits.pair.tabIds.length], ['https://example.test/work', 'Work', false, 2])
    assert.deepEqual(st.archive, [])
    steps.store.undo([left])
    steps.store.removeArchived(a => a.id === left.id)
    assert.equal(st.canRedo, false, 'Redo kept a page removed from the Archive')
    steps.store.action(() => steps.store.update(state => { start.location = 'pinned' }))
    assert.deepEqual([steps.store.nextStep().removed, steps.store.nextStep().moved], [[], []])
  }

  // Saves reach the disk before the rename, and only labels wait longer.
  {
    const waits = []
    const flushed = new Map()
    const files = require('node:fs/promises')
    modules['node:fs/promises'] = { ...files, writeFile: (name, data, options) => { flushed.set(path.basename(name), options); return files.writeFile(name, data, options) } }
    modules['node:fs'] = { ...fs, writeFileSync: (name, data, options) => {
      assert.ok(!name.endsWith('.bak.tmp') || !fs.existsSync(name), 'Wrote through a link to the current save')
      flushed.set(path.basename(name), options)
      fs.writeFileSync(name, data, options)
    } }
    const saving = load('store', '', (fn, ms) => waits.push(ms))
    delete modules['node:fs/promises']
    delete modules['node:fs']
    const live = saving.store
    live.load()
    const ticking = saving.newTab({ profileId: 'default', spaceId: live.state.spaces[0].id, url: 'https://example.test/clock' })
    live.state.tabs[ticking.id] = ticking
    for (let i = 0; i < 20; i++) live.patchTab(ticking.id, { title: String(i) })
    assert.deepEqual(waits, [30_000])
    live.patchTab(ticking.id, { url: 'https://example.test/next', title: 'Next' })
    live.patchTab(ticking.id, { title: 'Again' })
    assert.deepEqual(waits, [30_000, 600])
    await live.persistAsync()
    live.update(state => { state.spaces[0].name = 'Saved' })
    live.persistNow()
    assert.deepEqual([flushed.get('state.json.tmp'), flushed.get('state.json.sync.tmp')], [{ flush: true }, { flush: true }])
    // The backup must stay a separate file. An interrupted save can leave a link to the current one behind.
    fs.linkSync(file, file + '.bak.tmp')
    live.retireBackup()
    live.persistNow()
    assert.deepEqual(flushed.get('state.json.bak.tmp'), { flush: true })
    fs.writeFileSync(file, '{')
    assert.equal(JSON.parse(fs.readFileSync(file + '.bak')).spaces[0].name, 'Saved')
  }

  // A clear must also reach the recovery copy, including past a save that started before it.
  {
    const both = () => ['', '.bak'].map(suffix => /cleared\.test/.test(fs.readFileSync(file + suffix, 'utf8')))
    const sender = {}
    const routes = {
      'archive.delete': [{ all: true }, () => s.archive.unshift({ ...left(), url: 'https://cleared.test/page' })],
      'download.clear': [undefined, () => s.downloads.unshift({ id: 'gone', state: 'completed', url: 'https://cleared.test/file', startedAt: 1 })]
    }
    function left() {
      return { id: 'cleared', title: '', favicon: null, spaceId: sp.id, profileId: 'default', archivedAt: Date.now(), reason: 'manual' }
    }
    for (const [route, [payload, fill]] of Object.entries(routes)) {
      for (const saving of [false, true]) {
        store.update(fill)
        store.persistNow()
        store.update(state => { state.spaces[0].name += '.' })
        store.persistNow()
        assert.deepEqual(both(), [true, true])
        store.update(state => { state.spaces[0].name += '.' })
        const writing = saving && store.persistAsync()
        await h[route](payload, { ...main, sender })
        await writing
        await store.persistAsync()
        assert.deepEqual(both(), [false, false], route + ' left a record behind' + (saving ? ' during a save' : ''))
      }
    }
  }

  // An unfinished New Space is not a place to land.
  {
    const spaces = s.spaces
    modules['./windows'].windows.all = () => []
    s.spaces = [sp, { ...sp, id: 'draft', name: '', draft: true, returnTo: sp.id }]
    h['space.delete']({ spaceId: sp.id }, main)
    assert.ok(s.spaces.includes(sp), 'Deleted the only finished Space')
    h['space.delete']({ spaceId: 'draft' }, main)
    assert.deepEqual(s.spaces, [sp])
    s.spaces = spaces
  }

  // Damaged history heals, a full disk never reaches navigation, and clearing leaves nothing readable.
  {
    const { DatabaseSync } = require('node:sqlite')
    const connections = []
    modules['node:sqlite'] = { DatabaseSync: class extends DatabaseSync { constructor(...args) { super(...args); connections.push(this) } } }
    const { profileHistory: open } = load('history')
    delete modules['node:sqlite']
    const warn = console.warn
    console.warn = () => {}
    const home = id => path.join(dir, 'Profiles', id)
    const names = id => fs.readdirSync(home(id)).filter(name => name.startsWith('history.sqlite')).sort()
    const readable = (id, text) => names(id).filter(name => fs.readFileSync(path.join(home(id), name)).includes(text))
    const page = i => 'https://example.test/kept/' + i
    const rows = Array.from({ length: 3000 }, (_, i) => ({ url: page(i), title: 'Private title ' + i, visitedAt: Date.now() - i, visitCount: 1 }))
    try {
      for (const kind of ['garbage', 'pages', 'search']) {
        const db = path.join(home(kind), 'history.sqlite')
        fs.mkdirSync(home(kind), { recursive: true })
        if (kind === 'garbage') fs.writeFileSync(db, Buffer.alloc(8192, 'https://example.test/kept/'))
        else {
          const whole = open(kind)
          whole.importVisits(rows)
          whole.close()
          const bytes = fs.readFileSync(db)
          // Rows far into the table are only read by a search.
          fs.writeFileSync(db, bytes.fill(0x55, 4096 * (kind === 'search' ? 40 : 3), 4096 * 60))
        }
        const history = open(kind)
        if (kind === 'search') {
          await history.searchHistory('Private')
          for (let i = 0; i < 100 && names(kind).length < 2; i++) await new Promise(resolve => setTimeout(resolve, 20))
          assert.equal(names(kind).filter(name => name.includes('.invalid-')).length, 1, 'Search did not report the damage')
        }
        history.updateVisit(page(1), { title: 'Later' })
        history.recordVisit(page(1), 'Visit', null)
        history.recordVisit(page(1), 'Visit', null)
        assert.equal(history.historyFor(page(1)).visitCount, 2, kind)
        assert.equal(names(kind).filter(name => /^history\.sqlite\.invalid-\d+$/.test(name)).length, 1, kind)
        assert.ok(readable(kind, 'example.test/kept').some(name => name.includes('.invalid-')), kind)
        history.deleteHistory({ all: true })
        assert.deepEqual([history.listHistory({}), readable(kind, 'example.test/kept')], [[], []], kind)
        history.close()
      }
      // Clearing must work even when a second damaged file is not kept.
      fs.writeFileSync(path.join(home('garbage'), 'history.sqlite'), Buffer.alloc(8192, 1))
      open('garbage').recordVisit(page(1), 'Lost', null)
      open('garbage').deleteHistory({ all: true })
      open('garbage').recordVisit(page(1), 'Back', null)
      assert.equal(open('garbage').historyFor(page(1)).title, 'Back')

      const full = open('full')
      full.recordVisit(page(0), 'Before', null)
      const limit = connections.at(-1)
      limit.exec('PRAGMA max_page_count = ' + limit.prepare('PRAGMA page_count').get().page_count)
      for (let i = 1; i < 300; i++) {
        full.recordVisit(page(i) + 'x'.repeat(200), 'During', null)
        full.updateVisit(page(0), { title: 'T'.repeat(5000) })
      }
      assert.ok(full.historyFor(page(0)))
      assert.throws(() => full.importVisits(rows), /full/)
      const last = full.listHistory({ limit: 1 })[0].id
      full.deleteHistory({ all: true })
      full.recordVisit(page(1), 'After', null)
      assert.equal(full.listHistory({}).length, 1)
      assert.ok(full.listHistory({})[0].id > last, 'A reused ID could delete the wrong entry from an old list')

      const secure = open('secure')
      const secret = n => 'https://secret-' + n + '.test/'
      for (const [n, clear] of [
        [1, () => secure.deleteHistory({ url: secret(1) })],
        [2, () => secure.deleteHistory({ id: secure.historyFor(secret(2)).id })],
        [3, () => secure.deleteHistory({ since: Date.now() - 1000 })],
        [4, () => secure.deleteHistory({ all: true })]
      ]) {
        secure.importVisits(rows.map(entry => ({ ...entry, visitedAt: 1000 })))
        secure.recordVisit(secret(n), 'Secret title ' + n, null)
        assert.ok(readable('secure', 'secret-' + n).length)
        await clear()
        assert.deepEqual([...readable('secure', 'secret-' + n), ...readable('secure', 'Secret title ' + n)], [], 'route ' + n)
      }
      // A long range is cleared in steps. Quitting halfway finishes it, and new visits stay.
      for (const quit of [false, true]) {
        secure.importVisits(rows)
        const removed = []
        const told = event => removed.push(event)
        secure.historyWatchers.removed.add(told)
        const clearing = secure.deleteHistory({ since: 0 })
        assert.ok(clearing, 'Clearing 3000 entries blocked until done')
        assert.ok(secure.listHistory({ limit: 1 }).length)
        await new Promise(resolve => setTimeout(resolve, 5))
        secure.recordVisit('https://new.test/', 'New', null)
        if (quit) secure.close()
        else await clearing
        assert.deepEqual(secure.listHistory({}).map(entry => entry.url), ['https://new.test/'])
        assert.deepEqual(removed.map(event => event.urls.length), [3000])
        assert.deepEqual(readable('secure', 'Private title'), [])
        await clearing
        secure.historyWatchers.removed.delete(told)
        secure.deleteHistory({ all: true })
      }
      for (const id of ['garbage', 'pages', 'search', 'full', 'secure']) open(id).close()
    } finally {
      console.warn = warn
    }
  }
  {
    // The card after an update shows until it is closed, and never on a first run.
    const { getVersion } = app
    const file = path.join(dir, 'state.json')
    const launch = version => {
      app.getVersion = () => version
      const { store } = load('store')
      store.load()
      return store
    }
    const opened = (saved, version) => {
      fs.writeFileSync(file, JSON.stringify({ ...JSON.parse(fs.readFileSync(file, 'utf8')), appVersion: undefined, updatedTo: undefined, ...saved }))
      return launch(version).state
    }
    for (const [saved, version, expected] of [
      [{ appVersion: '0.1.10' }, '1.0.0', '1.0.0'], [{ appVersion: '1.9.0' }, '1.10.0', '1.10.0'], [{ appVersion: '1.0.0' }, '1.0.0', null],
      [{ appVersion: '1.0.0', updatedTo: '1.0.0' }, '1.0.0', '1.0.0'], [{ appVersion: '1.0.1', updatedTo: '1.0.1' }, '1.0.0', null], [{}, '1.0.0', null], [{ appVersion: 7 }, '1.0.0', null]
    ]) {
      const state = opened({ ...saved, updateReady: '9.0.0' }, version)
      assert.deepEqual([state.updatedTo, state.updateReady, state.appVersion], [expected, null, version], JSON.stringify(saved))
    }
    app.isPackaged = true
    assert.equal(opened({}, '1.0.0').updatedTo, '1.0.0', 'Coming from a version that saved none')
    app.isPackaged = false
    fs.writeFileSync(file, JSON.stringify({ ...JSON.parse(fs.readFileSync(file, 'utf8')), appVersion: '1.0.0' }))
    const quit = (version, change = () => {}) => {
      const store = launch(version)
      const { updatedTo } = store.state
      change(store.state)
      fs.writeFileSync(file, store.serialize(true))
      return updatedTo
    }
    assert.deepEqual([quit('1.0.0'), quit('1.0.1', s => { s.updateCheckedAt = 5 }), quit('1.0.1', s => { s.updatedTo = null }), quit('1.0.1')], [null, '1.0.1', '1.0.1', null], 'The card stays until it is closed')
    assert.equal(launch('1.0.1').state.updateCheckedAt, 5)
    app.getVersion = getVersion
  }
  console.log('Session recovery, undo, archive and history checks passed')
}
run().finally(() => {
  app.emit('will-quit')
  fs.rmSync(dir, { recursive: true, force: true })
})
