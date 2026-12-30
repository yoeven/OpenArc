// From the repo root. Real import, history, store and IPC code with synthetic browser files. plutil is the only macOS command it runs.
const assert = require('node:assert/strict')
const { EventEmitter } = require('node:events')
const fs = require('node:fs')
const { join, dirname } = require('node:path')
const { DatabaseSync } = require('node:sqlite')
const { execFileSync } = require('node:child_process')
const ts = require('typescript')

const root = fs.mkdtempSync(join(require('node:os').tmpdir(), 'oa-import-'))
const support = join(root, 'home/Library/Application Support')
const arc = join(support, 'Arc')
const arcMod = join(support, 'ArcMod')
const user = join(arc, 'User Data')
const live = []
const switches = new Set()
const app = Object.assign(new EventEmitter(), { getPath: name => join(root, name), getVersion: () => 'fixture', commandLine: { hasSwitch: flag => switches.has(flag) } })
const output = join(root, 'export.json')
let saved = 0
let cancelled = false
let senderTab
let defaultsReads = 0
let sidebarReads = 0
let safariDenied
let chromeDenied
const panels = []
const warnings = []
let openPanel
const opened = []
const dialog = { showOpenDialog: async (_parent, options) => {
  panels.push(options)
  return openPanel(options)
}, showMessageBox: async (_parent, options) => {
  warnings.push(options)
  return { response: 0 }
}, showSaveDialog: async () => {
  saved++
  return { filePath: output, canceled: cancelled }
} }
const theme = { colors: ['#6E6AE8'], intensity: 0.6, grain: 0, mode: 'system' }
const modules = {
  electron: { app, dialog, nativeTheme: {}, shell: { openExternal: async url => { opened.push(url) } } },
  '@shared/theme': { DEFAULT_THEME: theme, ARC_DEFAULT_THEME: { ...theme, arc: 'default' } },
  '@shared/commands': { COMMANDS_BY_ID: { 'tab.new': { accelerator: 'CmdOrCtrl+T' } } },
  './profiles': { profileSession: () => {} },
  './chromiumCrypto': { countChromiumCookies: () => 0, countChromiumPasswords: () => 0 },
  './storageImport': { hasChromiumSiteStorage: () => false },
  './tabs': { tabs: { tabForWebContents: () => senderTab, pruneDetachedState() {}, liveTabIds: () => [] } },
  './windows': { windows: { all: () => [] } },
  './perf': { timed: (_, fn) => fn() },
  './menu': { rebuildMenu() {} },
  'node:fs': { ...fs, readFileSync(file, ...args) {
    if (file === join(arc, 'StorableSidebar.json')) sidebarReads++
    return fs.readFileSync(file, ...args)
  }, readdirSync(file, options) {
    if (chromeDenied && file === join(root, 'home/Library/Application Support/Google/Chrome')) throw Object.assign(new Error('Denied ' + file), { code: chromeDenied })
    return fs.readdirSync(file, options)
  }, lstatSync(file, options) {
    if (safariDenied && file === join(root, 'home/Library/Safari/History.db')) throw Object.assign(new Error('Denied ' + file), { code: safariDenied })
    return fs.lstatSync(file, options)
  } },
  'node:child_process': { execFileSync(command, args, options) {
    if (command === 'defaults') {
      defaultsReads++
      if (args[2] !== 'autoArchiveTimeThreshold') return ''
      return args[1] === 'company.thebrowser.Browser.mod' ? 'thirtyDays' : 'sevenDays'
    }
    assert.equal(command, 'plutil')
    assert.equal(args.at(-1), '-')
    return execFileSync(command, args, { ...options, stdio: ['pipe', 'pipe', 'ignore'] })
  } }
}

function load(name, extra = '', mocks = {}) {
  const source = fs.readFileSync('src/main/' + name + '.ts', 'utf8') + '\n' + extra
  const js = ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS } }).outputText
  const exp = {}
  new Function('exports', 'require', 'setTimeout', 'setImmediate', '__dirname', js)(
    exp, id => mocks[id] ?? modules[id] ?? (id.startsWith('node:') ? require(id) : {}), () => 1, () => {}, root
  )
  return (modules['./' + name] = exp)
}
modules['@shared/urls'] = load('../shared/urls')
load('chromiumSession')

// Run the startup path through loading the store, stopping before browser sessions are created.
async function restart() {
  let ready
  const app = Object.assign(new EventEmitter(), {
    setName() {}, enableSandbox() {}, requestSingleInstanceLock: () => true,
    commandLine: { hasSwitch: flag => flag === 'user-data-dir', appendSwitch() {}, getSwitchValue: () => '' },
    whenReady: () => ({ then(start) { ready = start } })
  })
  const stop = Error('Reached session setup')
  load('clientCertificates', '', { electron: { app } })
  load('index', '', {
    electron: { app, protocol: { registerSchemesAsPrivileged() {} }, components: { whenReady: async () => {} } },
    './perf': { mark() {} },
    './uiSecurity': { refuseRemoteDebugging() {} },
    './gpuRecovery': { watchGpuRecovery() {} },
    './browserSettings': { hardwareAccelerationAtLaunch: () => true, cookieBlockingAtLaunch: () => false },
    './tabs': { tabs: { waitForWidevine(ready) { assert.ok(ready instanceof Promise) } } },
    './profiles': { cleanUserAgent() { throw stop } }
  })
  assert.equal(app.listenerCount('select-client-certificate'), 1)
  await assert.rejects(Promise.resolve().then(ready), error => error === stop)
}

function json(file, data) {
  fs.mkdirSync(dirname(file), { recursive: true })
  fs.writeFileSync(file, JSON.stringify(data))
}
function history(dir, site, wal = false) {
  fs.mkdirSync(dir, { recursive: true })
  const db = new DatabaseSync(join(dir, 'History'))
  db.exec('CREATE TABLE urls (url TEXT, title TEXT, last_visit_time INTEGER, visit_count INTEGER, hidden INTEGER)')
  if (wal) db.exec('PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 0')
  const insert = db.prepare('INSERT INTO urls VALUES (?, ?, ?, 2, ?)')
  insert.run('https://' + site + '.test/', site, 13333333333000000n, 0)
  insert.run('https://hidden.test/', 'hidden', 13333333333000000n, 1)
  if (wal) live.push(db)
  else db.close()
}

async function run() {
  fs.mkdirSync(app.getPath('temp'))
  modules['@shared/sidebar'] = load('../shared/sidebar')
  load('tabHistory')
  const { store, newTab } = load('store')
  const { profileHistory, dropProfileHistory } = load('history')
  const { importFromBrowser, availableSources, previewBrowserImport, requestImportAccess } = load('importers')
  Object.assign(modules['./tabs'].tabs, { get: id => store.state.tabs[id], documentIds: id => [id], view() {}, prepareArchive() {} })
  load('commands')
  const { handlers } = load('ipc', 'export { handlers }')
  store.load()
  const state = () => store.state
  const tabs = () => Object.values(state().tabs)
  const folders = () => Object.values(state().folders)
  const starter = state().spaces[0].id
  const sender = { session: { isPersistent: () => true }, isDestroyed: () => false, mainFrame: { url: 'openarc://settings/#advanced' } }
  const win = { kind: 'main', win: { isDestroyed: () => false }, isShowing: id => id === 'settings', pageId: id => id, activeTabId() {}, state: { activeSpaceId: starter, profileId: 'default' }, activateSpace(id) {
    this.state.activeSpaceId = id
    this.state.profileId = state().spaces.find(sp => sp.id === id).profileId
    state().lastSession.activeSpaceId = id
  } }
  const ctx = { sender, win }
  const read = (source, what, c = ctx) => handlers['app.import']({ source, what }, c)
  const visits = id => profileHistory(id).listHistory({})
  assert.deepEqual(availableSources(), [])
  const preset = load('../shared/theme').THEME_PRESETS[7]
  for (const [selected, onboarded] of [[preset, false], [preset, true], [theme, false]]) {
    store.update(s => {
      s.spaces[0].theme = { ...selected }
      s.settings.onboarded = onboarded
    })
    store.persistNow(true)
    await restart()
    assert.equal(sidebarReads, 0, 'Local and legacy themes must not trigger an Arc sidebar read')
    assert.deepEqual(state().spaces[0].theme, selected)
  }

  json(join(user, 'Local State'), { profile: { info_cache: {
    Default: { name: 'Default' }, 'Profile 1': { name: 'Work' }, 'Profile 2': { name: 'Work' },
    'Profile 3': { name: 'Default' }, 'Profile 4': { name: '__ARC_SYSTEM_PROFILE' }
  } } })
  history(join(user, 'Default'), 'personal', true)
  for (let n = 1; n <= 4; n++) history(join(user, 'Profile ' + n), 'profile' + n)
  json(join(user, 'Default/Preferences'), { search: { suggest_enabled: false } })
  json(join(arc, 'StorableWindows.json'), { windows: [{ expandedItems: ['folder'], focusedSpaceID: 'work', spacesWithCollapsedPinnedSections: ['home'] }] })
  json(join(arc, 'StorableKeyBindings.json'), { userOverrides: ['newTab', { shortcut: { key: 't', modifiers: ['command', 'option'] } }] })
  assert.deepEqual(availableSources(), ['arc'])
  for (const privateCtx of [{ win: { kind: 'incognito' }, sender }, { win, sender: { session: { isPersistent: () => false } } }]) {
    assert.match((await read('arc', ['history'], privateCtx)).error, /regular window/)
    assert.equal(await handlers['app.exportData'](undefined, privateCtx), false)
  }
  assert.equal(saved, 0)
  assert.equal(state().profiles.length, 1)
  const settings = await importFromBrowser('arc', ['settings'], starter)
  assert.ifError(settings.error)
  assert.equal(settings.patch.archiveAfter, '7d')
  assert.equal(settings.patch.searchSuggestions, false)
  assert.equal(settings.patch.shortcuts['tab.new'], 'CmdOrCtrl+Alt+T')
  const initial = await read('arc', ['history'])
  assert.ifError(initial.error)
  assert.equal(initial.history, 4)
  assert.equal(visits('default')[0].url, 'https://personal.test/')
  assert.equal(visits('default')[0].visitedAt, 13333333333000 - 11644473600000)
  assert.equal(new Set(state().profiles.map(p => p.name)).size, 4)
  assert.equal(state().profiles.length, 4)
  const profile = n => state().profiles.find(p => p.arcDirectory === 'Profile ' + n)
  for (let n = 1; n <= 3; n++) assert.deepEqual(visits(profile(n).id).map(row => row.url), ['https://profile' + n + '.test/'])
  const workId = profile(1).id
  const update = handlers['settings.update']
  try {
    handlers['settings.update'] = patch => Object.assign(state().settings, patch)
    state().settings.archiveAfter = 'never'
    profile(1).archiveAfter = '24h'
    assert.ifError((await read('arc', ['settings'])).error)
    assert.equal(state().profiles[0].archiveAfter, '7d')
    assert.equal(state().settings.archiveAfter, 'never')
    assert.equal(profile(1).archiveAfter, '24h')
    assert.equal(profile(2).archiveAfter, undefined)
  } finally {
    handlers['settings.update'] = update
  }
  profile(1).name = 'Renamed profile'

  const custom = dir => ({ custom: { _0: { directoryBasename: dir } } })
  const spaces = [
    { id: 'home', title: 'Home', containerIDs: ['pinned', 'empty'] },
    { id: 'work', title: 'Work', profile: custom('Profile 1'), containerIDs: ['pinned', 'pins', 'unpinned', 'today'] },
    { id: 'system', title: 'System', profile: custom('Profile 4') },
    { id: 'invalid', title: 'Invalid', profile: custom('../Default') }
  ]
  const item = id => ({ id, title: 'Alias ' + id, data: { tab: { savedURL: 'https://site.test/' + id, savedTitle: 'Title ' + id } } })
  const items = [
    { id: 'pins', childrenIds: ['folder', 'pin', 'skip'] }, { id: 'folder', childrenIds: ['folder', 'pins', 'inside'], data: { list: {} }, title: 'Documents' },
    { id: 'skip', data: { tab: { savedURL: 'javascript:void(0)' } } }, item('pin'), item('inside'),
    { id: 'today', childrenIds: ['a', 'group', 'b'] }, { id: 'group', childrenIds: ['group', 'c', 'd'] },
    item('a'), item('b'), item('c'), item('d'), { id: 'top', childrenIds: ['favorite'] }, item('favorite')
  ]
  const pairs = rows => rows.flatMap(r => [r.id, r])
  const writeSidebar = (dir, rows, entries = [], topAppsContainerIDs = []) => json(join(dir, 'StorableSidebar.json'), {
    sidebar: { containers: [{ spaces: pairs(rows), items: pairs(entries), topAppsContainerIDs }] }
  })
  const sidebar = () => writeSidebar(arc, spaces, items, [custom('Profile 1'), 'top'])
  sidebar()
  state().lastSession.activeTabBySpace[starter] = null
  const beforeSidebar = structuredClone(state())
  const otherWindow = { ...win, state: { ...win.state } }
  modules['./windows'].windows.all = () => [win, otherWindow]
  const result = await read('arc', ['bookmarks'])
  assert.ifError(result.error)
  assert.equal(sidebarReads, 1)
  assert.deepEqual([result.spaces, result.bookmarks, result.tabs], [2, 3, 4])
  assert.equal(state().spaces.length, 2)
  assert.equal(state().spaces[0].pinnedOpen, false)
  const work = state().spaces.find(s => s.arcSpaceId === 'work')
  assert.equal(work.theme.arc, 'default')
  assert.equal(win.state.activeSpaceId, work.id)
  assert.equal(otherWindow.state.activeSpaceId, work.id)
  assert.equal(otherWindow.state.profileId, workId)
  assert.equal(work.profileId, workId)
  assert.equal(folders().length, 1)
  assert.equal(folders()[0].open, true)
  const imported = id => tabs().find(tab => tab.arcItemId === id)
  assert.equal(imported('favorite').spaceId, null)
  assert.equal(imported('favorite').customTitle, 'Alias favorite')
  assert.equal(imported('inside').folderId, folders()[0].id)
  assert.deepEqual(tabs().filter(t => t.location === 'today').sort((a, b) => a.order - b.order).map(t => t.arcItemId), ['a', 'c', 'd', 'b'])
  assert.ok(tabs().every(tab => tab.profileId === workId))

  // Setup removes Personal, but the imported sidebar should still be a single undoable edit.
  state().settings.onboarded = true
  const sidebarState = store.serialize()
  assert.ok(state().canUndo, 'Removing the starter Space discarded the import')
  const filed = state().archive.length
  await handlers['tab.undo'](undefined, ctx)
  assert.equal(tabs().length, 0)
  assert.equal(folders().length, 0)
  assert.equal(state().archive.length, filed, 'Undo filed imported tabs that were never opened')
  assert.equal(state().spaces.length, 2)
  assert.equal(state().lastSession.activeSpaceId, work.id)
  assert.ok(!Object.hasOwn(state().lastSession.activeTabBySpace, starter))
  assert.equal(visits(workId).length, 1)
  assert.ok(!state().canUndo && state().canRedo)
  await handlers['tab.redo'](undefined, ctx)
  assert.equal(store.serialize(), sidebarState)

  imported('inside').customTitle = 'Local rename'
  folders()[0].name = 'Local folder'
  work.name = 'Local Space'
  work.theme = { ...theme }
  store.persistNow()
  const restored = load('store').store
  restored.load()
  store.state = restored.state
  assert.deepEqual(state().spaces.find(s => s.id === work.id).theme, theme)
  items.push(item('new'))
  items[1].childrenIds.push('new')
  sidebar()
  fs.writeFileSync(join(user, 'Profile 1/Favicons'), 'unreadable icon cache')
  const repeat = await read('arc', ['bookmarks', 'history'])
  assert.ifError(repeat.error)
  assert.deepEqual([repeat.spaces, repeat.bookmarks, repeat.tabs], [0, 1, 0])
  assert.equal(profile(1).id, workId)
  assert.equal(profile(1).name, 'Renamed profile')
  assert.equal(state().spaces.find(s => s.id === work.id).name, 'Local Space')
  assert.equal(imported('inside').customTitle, 'Local rename')
  assert.equal(folders()[0].name, 'Local folder')
  assert.equal(imported('new').folderId, imported('inside').folderId)
  assert.equal(tabs().length, 8)

  const file = join(user, 'Profile 1/Favicons')
  fs.rmSync(file)
  const icons = new DatabaseSync(file)
  icons.exec(`CREATE TABLE icon_mapping (page_url TEXT, icon_id INTEGER);
    CREATE TABLE favicon_bitmaps (icon_id INTEGER, width INTEGER, image_data BLOB);
    INSERT INTO icon_mapping VALUES ('https://site.test/icon', 1), ('https://site.test/another', 2);
    INSERT INTO favicon_bitmaps VALUES (1, 16, x'616263'), (2, 32, x'646566')`)
  icons.close()
  items.push(item('icon'), item('fallback'))
  items[1].childrenIds.push('icon', 'fallback')
  sidebar()
  assert.equal((await read('arc', ['bookmarks'])).bookmarks, 2)
  assert.equal(imported('icon').favicon, 'data:image/png;base64,YWJj')
  assert.equal(imported('fallback').favicon, 'data:image/png;base64,ZGVm')
  const stockSidebar = structuredClone(state())

  const chrome = join(support, 'Google/Chrome/Default')
  history(chrome, 'chrome', true)
  const bookmark = { type: 'url', name: 'Site', url: 'https://site.test/' }
  const bookmarks = children => json(join(chrome, 'Bookmarks'), { roots: { other: { type: 'folder', children } } })
  bookmarks([{ ...bookmark, url: 'file:///tmp/site' }])
  assert.equal((await read('chrome', ['bookmarks'])).bookmarks, 0)
  assert.equal(folders().length, 1)
  bookmarks([{ type: 'folder', name: 'Links', children: [bookmark] }])
  const basic = await read('chrome', ['bookmarks', 'history'])
  assert.ifError(basic.error)
  assert.deepEqual([basic.bookmarks, basic.history], [1, 1])
  const link = tabs().find(t => t.url === bookmark.url)
  assert.equal(link.customTitle, bookmark.name)
  assert.equal(link.profileId, workId)
  assert.equal(link.spaceId, work.id)
  assert.equal(state().folders[link.folderId].name, 'Links')
  assert.equal(visits(workId).length, 2)
  assert.equal(visits('default').length, 1)
  assert.ok((await importFromBrowser('chrome', ['bookmarks', 'history'], 'deleted')).error)
  senderTab = { spaceId: work.id, profileId: 'default' }
  assert.ok((await read('chrome', ['history'])).error)
  senderTab = undefined
  assert.equal(visits('default').length, 1)
  const profilesFor = (source, context = ctx) => handlers['app.importProfiles']({ source }, context)
  const migrate = (source, sourceProfile) => handlers['app.import']({ source, sourceProfile, what: ['bookmarks', 'history'] }, ctx)
  assert.deepEqual(await profilesFor('chrome'), [{ id: 'Default', name: 'Default' }])
  assert.deepEqual(await profilesFor('chrome', { ...ctx, win: { kind: 'incognito' } }), [])
  assert.deepEqual(await profilesFor('chrome', { ...ctx, sender: { session: { isPersistent: () => false } } }), [])
  assert.deepEqual(await profilesFor('../chrome'), [])
  const chromeRoot = dirname(chrome)
  const entries = {
    Default: { name: 'Personal', user_name: 'private@example.test' },
    'Profile 2': { name: 'Work', gaia_name: 'Account display name' },
    'Profile 10': { name: 'Work' },
    'Profile 3': { name: 'Temporary', is_ephemeral: true },
    'Profile 4': { name: 'Hidden', is_omitted: true },
    'Guest Profile': {}, 'System Profile': {}
  }
  for (const id of [...Object.keys(entries).slice(1), 'Profile 6']) history(join(chromeRoot, id), id.replace(/ /g, ''))
  fs.symlinkSync(chrome, join(chromeRoot, 'Profile 7'))
  fs.mkdirSync(join(chromeRoot, 'Profile 8'))
  fs.symlinkSync(join(chrome, 'History'), join(chromeRoot, 'Profile 8/History'))
  entries['Profile 7'] = {}
  entries['Profile 8'] = {}
  const metadata = () => json(join(chromeRoot, 'Local State'), { profile: { info_cache: entries } })
  metadata()
  json(join(chromeRoot, 'Profile 2/Bookmarks'), { roots: { bar: { type: 'folder', children: [{ ...bookmark, name: 'Team', url: 'https://team.test/' }] } } })
  assert.deepEqual(await profilesFor('chrome'), [
    { id: 'Default', name: 'Personal' }, { id: 'Profile 2', name: 'Work (Profile 2)' }, { id: 'Profile 10', name: 'Work (Profile 10)' }
  ])
  const before = store.serialize()
  for (const id of [undefined, null, '', '../Default', chrome, 'Profile 2/../Default', 'Profile 6', 'Profile 7', 'Profile 8', 'Guest Profile']) {
    assert.ok((await migrate('chrome', id)).error)
  }
  assert.ok((await migrate('arc', 'Default')).error)
  assert.equal(store.serialize(), before)
  const selected = await migrate('chrome', 'Profile 2')
  assert.deepEqual([selected.history, selected.bookmarks], [1, 1])
  assert.equal(visits(workId).length, 3)
  assert.ok(visits(workId).some(row => row.title === 'Profile2'))
  assert.ok(!visits(workId).some(row => row.title === 'Profile10'))
  assert.equal(visits('default').length, 1)
  const team = tabs().find(t => t.url === 'https://team.test/')
  assert.deepEqual([team.location, team.folderId, team.spaceId], ['pinned', null, work.id], 'Bookmarks are pinned tabs, not a folder')
  assert.ok(!folders().some(folder => folder.name.startsWith('Imported from')))

  // Chrome keeps bookmarks saved to a signed-in account in a second file with the same root folder IDs.
  const teamDir = join(chromeRoot, 'Profile 2')
  const bar = children => ({ roots: { bookmark_bar: { type: 'folder', guid: 'bar', name: 'Bookmarks bar', children } } })
  const page = name => ({ type: 'url', name, url: 'https://' + name + '.test/' })
  json(join(teamDir, 'Bookmarks'), bar([page('local')]))
  json(join(teamDir, 'AccountBookmarks'), bar([page('account')]))
  assert.equal(previewBrowserImport('chrome', 'Profile 2').bookmarks, 2)
  assert.equal((await migrate('chrome', 'Profile 2')).bookmarks, 2)
  assert.ok(['local', 'account'].every(name => tabs().find(t => t.url === page(name).url).folderId === null))
  // A damaged entry must not hide the rest of the file.
  json(join(teamDir, 'Bookmarks'), bar([null, page('intact'), 7, { type: 'folder', name: 'Damaged', children: [null, page('nested')] }]))
  assert.equal(previewBrowserImport('chrome', 'Profile 2').bookmarks, 3)
  const damaged = await migrate('chrome', 'Profile 2')
  assert.ifError(damaged.error)
  assert.ok(['intact', 'nested'].every(name => tabs().some(t => t.url === page(name).url)))
  fs.rmSync(join(teamDir, 'Bookmarks'))
  fs.renameSync(join(teamDir, 'History'), join(teamDir, 'Unused'))
  assert.ok((await profilesFor('chrome')).some(row => row.id === 'Profile 2'), 'A profile can have account bookmarks only')
  fs.renameSync(join(teamDir, 'Unused'), join(teamDir, 'History'))

  // One damaged file must not stop the others, and the message must not show a parser error.
  json(join(teamDir, 'AccountBookmarks'), bar([page('later')]))
  fs.writeFileSync(join(teamDir, 'Bookmarks'), 'not json')
  const partly = await migrate('chrome', 'Profile 2')
  assert.equal(partly.bookmarks, 1)
  assert.equal(partly.error, 'Could not read Chrome bookmarks. Close Chrome and try again.')
  const historyBytes = fs.readFileSync(join(teamDir, 'History'))
  fs.writeFileSync(join(teamDir, 'History'), 'not a database')
  assert.equal((await migrate('chrome', 'Profile 2')).error, 'Could not read Chrome bookmarks and history. Close Chrome and try again.')
  fs.writeFileSync(join(teamDir, 'History'), historyBytes)
  fs.rmSync(join(teamDir, 'AccountBookmarks'))
  dropProfileHistory(workId)
  const historyOnly = await migrate('chrome', 'Profile 2')
  assert.equal(historyOnly.history, 1, 'Damaged bookmarks must not skip history')
  assert.match(historyOnly.error, /bookmarks\. Close Chrome/)
  // Open tabs land in Today without loading, titled from history when the session has no title yet.
  const session = require('./session-file.cjs')
  const known = visits(workId).find(row => row.title === 'Profile2').url
  const openTabs = [
    { tabs: [{ pages: [['https://pinned.test/', 'Pinned']], pinned: true }, { pages: [['https://back.test/', 'Back'], ['https://open.test/', 'Open']] }, { pages: [['https://open.test/', 'Open']] }] },
    { tabs: [{ pages: [[known, '']] }, { pages: [['chrome://settings/', 'Settings']] }] }
  ]
  session.write(teamDir, session.windows(openTabs))
  const migrateTabs = (what = ['tabs']) => handlers['app.import']({ source: 'chrome', sourceProfile: 'Profile 2', what }, ctx)
  assert.deepEqual((({ tabs, tabsLocked }) => ({ tabs, tabsLocked }))(previewBrowserImport('chrome', 'Profile 2')), { tabs: 4, tabsLocked: false })
  const own = newTab({ url: 'https://own.test/', profileId: workId, spaceId: work.id, order: 40 })
  state().tabs[own.id] = own
  assert.equal((await migrateTabs(['history'])).tabs, undefined)
  const opened4 = await migrateTabs()
  assert.ifError(opened4.error)
  assert.deepEqual([opened4.tabs, opened4.bookmarks], [4, 0])
  const today = () => tabs().filter(t => t.spaceId === work.id && t.location === 'today' && t.order >= 40).sort((a, b) => a.order - b.order)
  assert.deepEqual(today().map(t => [t.url, t.title, t.live, t.profileId]).slice(1), [['https://open.test/', 'Open', false, workId], ['https://open.test/', 'Open', false, workId], [known, 'Profile2', false, workId]])
  assert.equal(today()[0], own, 'Tabs already in Today stay first')
  const pinned = tabs().find(t => t.url === 'https://pinned.test/')
  assert.deepEqual([pinned.location, pinned.spaceId, pinned.folderId, pinned.savedUrl], ['pinned', work.id, null, pinned.url])
  assert.equal((await migrateTabs()).tabs, 0, 'A repeat import adds only what is missing')
  delete state().tabs[today()[1].id]
  assert.equal((await migrateTabs()).tabs, 1)
  store.undo()
  assert.equal(today().length, 3, 'One Undo takes back the whole import')
  fs.writeFileSync(join(teamDir, 'Sessions', fs.readdirSync(join(teamDir, 'Sessions'))[0]), 'not a session')
  assert.equal((await migrateTabs(['tabs', 'history'])).error, 'Could not read Chrome open tabs. Close Chrome and try again.')
  fs.rmSync(join(teamDir, 'Sessions'), { recursive: true })
  assert.deepEqual([(await migrateTabs()).tabs, (await migrateTabs()).error], [0, undefined])

  // The preview answers for the profile this import would write to.
  const signIns = async sourceProfile => (await handlers['app.importPreview']({ source: 'chrome', sourceProfile }, ctx)).signInsImported
  state().profiles[0].importedSignIns = ['chrome:Profile 2']
  assert.equal(await signIns('Profile 2'), false)
  profile(1).importedSignIns = ['chrome:Profile 2']
  assert.deepEqual([await signIns('Profile 2'), await signIns('Profile 10')], [true, false])
  delete entries['Profile 2']
  metadata()
  assert.ok((await migrate('chrome', 'Profile 2')).error)
  for (const [source, dir] of [['edge', 'Microsoft Edge'], ['brave', 'BraveSoftware/Brave-Browser']]) {
    history(join(support, dir, 'Default'), source)
    assert.ok(availableSources().includes(source))
    assert.equal((await read(source, ['history'])).history, 1)
    assert.ok(visits(workId).some(row => row.title === source))
    fs.rmSync(join(support, dir, 'Default'), { recursive: true })
    history(join(support, dir, 'Profile 1'), source + 'one')
    assert.ok(availableSources().includes(source))
    assert.deepEqual(await profilesFor(source), [{ id: 'Profile 1', name: 'Profile 1' }])
    assert.ok((await migrate(source)).error)
    assert.equal((await migrate(source, 'Profile 1')).history, 1)
  }

  // macOS 27 blocks the folder itself, so listing profiles fails until the user allows it.
  const parent = { isDestroyed: () => false }
  const protectedRoot = join(root, 'home/Library/Application Support/Google/Chrome')
  fs.mkdirSync(protectedRoot, { recursive: true })
  assert.deepEqual(await requestImportAccess('chrome', parent), { granted: true })
  assert.equal(panels.length, 0, 'Readable folders need no panel')
  for (const code of ['EPERM', 'EACCES']) {
    chromeDenied = code
    assert.ok(availableSources().includes('chrome'))
    openPanel = () => ({ canceled: true, filePaths: [] })
    assert.match((await requestImportAccess('chrome', parent)).error, /permission/)
    openPanel = () => ({ canceled: false, filePaths: [root] })
    assert.match((await requestImportAccess('chrome', parent)).error, /isn’t Chrome/)
    openPanel = () => ({ canceled: false, filePaths: [protectedRoot] })
    const before = warnings.length
    const still = await requestImportAccess('chrome', parent)
    assert.equal(still.granted, false)
    assert.match(still.error, /Privacy & Security/)
    assert.ok(!still.error.includes(root))
    assert.equal(warnings.length, before + 1)
    assert.match(opened.at(-1), /Privacy_FilesAndFolders$/)
    openPanel = options => {
      assert.equal(options.defaultPath, protectedRoot)
      chromeDenied = undefined
      return { canceled: false, filePaths: [protectedRoot] }
    }
    assert.deepEqual(await requestImportAccess('chrome', parent), { granted: true })
  }

  const safari = join(root, 'home/Library/Safari')
  assert.match((await read('safari', ['bookmarks', 'history'])).error, /No matching Safari/)
  const leaf = { WebBookmarkType: 'WebBookmarkTypeLeaf', URLString: 'https://apple.test/' }
  const list = { WebBookmarkType: 'WebBookmarkTypeList', Children: [leaf] }
  json(join(safari, 'Bookmarks.plist'), { ...list, Children: [leaf, { ...list, Title: 'com.apple.ReadingList' }] })
  assert.match((await read('safari', ['history'])).error, /No matching Safari/)
  for (safariDenied of ['EPERM', 'EACCES']) {
    const denied = await read('safari', ['bookmarks', 'history'])
    assert.match(denied.error, /Full Disk Access/)
    assert.ok(!denied.error.includes(root))
    assert.equal(denied.bookmarks, 0)
    assert.deepEqual(previewBrowserImport('safari'), { found: false, error: denied.error })
  }
  assert.equal((await read('safari', ['bookmarks'])).bookmarks, 1)
  safariDenied = undefined
  assert.equal(tabs().filter(t => t.url === leaf.URLString).length, 1)
  json(join(safari, 'History.db'), { invalid: true })
  const bad = await read('safari', ['history'])
  assert.equal(bad.error, 'Could not read Safari history. Close Safari and try again.')

  // Reading List dates and iCloud sync data cannot be converted to JSON directly.
  const safariPage = (name, more = '') => `<dict><key>WebBookmarkType</key><string>WebBookmarkTypeLeaf</string><key>WebBookmarkUUID</key><string>${name}</string>
    <key>URLString</key><string>https://${name}.test/?a=1&amp;b=2</string><key>URIDictionary</key><dict><key>title</key><string>${name} &lt;date&gt; é</string></dict>${more}</dict>`
  const plist = `<?xml version="1.0" encoding="UTF-8"?><plist version="1.0"><dict><key>WebBookmarkType</key><string>WebBookmarkTypeList</string><key>Sync</key><dict><key>ServerData</key><data>AAEC</data></dict>
    <key>Children</key><array>${safariPage('dated', '<key>DateAdded</key><date>2024-01-02T03:04:05Z</date>')}${safariPage('plain')}</array></dict></plist>`
  fs.writeFileSync(join(safari, 'Bookmarks.plist'), execFileSync('plutil', ['-convert', 'binary1', '-o', '-', '-'], { input: plist }))
  const dated = await read('safari', ['bookmarks', 'history'])
  assert.equal(dated.bookmarks, 2)
  assert.equal(dated.error, bad.error)
  assert.equal(tabs().find(t => t.url === 'https://dated.test/?a=1&b=2').customTitle, 'dated <date> é')
  assert.equal((await read('safari', ['bookmarks'])).bookmarks, 0)
  assert.deepEqual(fs.readdirSync(app.getPath('temp')), [])
  assert.ok(fs.existsSync(join(chrome, 'History-wal')))

  const hidden = newTab({ url: 'https://private.test/', profileId: workId, windowScope: 12 })
  state().tabs[hidden.id] = hidden
  senderTab = { id: 'settings' }
  cancelled = true
  assert.equal(await handlers['app.exportData'](undefined, ctx), false)
  assert.ok(!fs.existsSync(output))
  cancelled = false
  assert.equal(await handlers['app.exportData'](undefined, ctx), true)
  senderTab = undefined
  const exported = JSON.parse(fs.readFileSync(output, 'utf8'))
  assert.equal(exported.state.tabs[hidden.id], undefined)
  assert.equal(exported.history.find(h => h.url === 'https://chrome.test/').profileId, workId)
  assert.equal(new Set(exported.history.map(h => h.profileId)).size, 4)
  assert.equal(fs.statSync(output).mode & 0o077, 0)

  // A name match cannot take a later exact match, or choose between two local Spaces with the same name.
  const local = { id: 'reading', name: 'Reading List', icon: '🌱', profileId: 'default', theme: { ...preset }, pinnedOpen: false }
  state().spaces.push({ ...local }, { ...local, id: 'one', name: 'Projects' }, { ...local, id: 'two', name: 'Projects' })
  const homeId = state().spaces.find(sp => sp.arcSpaceId === 'home').id
  writeSidebar(arc, [
    { id: 'another-home', title: 'Home' },
    { id: 'home', title: 'Changed at source', containerIDs: ['unpinned', 'probe'] },
    { id: 'source-reading', title: 'Reading List' },
    { id: 'source-projects', title: 'Projects' }
  ], [{ id: 'probe', childrenIds: ['exact'] }, item('exact')])
  const stockMerge = await read('arc', ['bookmarks'])
  assert.ifError(stockMerge.error)
  assert.equal(stockMerge.spaces, 2)
  assert.equal(stockMerge.mergedSpaces, 2)
  assert.equal(imported('exact').spaceId, homeId)
  assert.equal(state().spaces.filter(sp => sp.name === 'Projects').length, 3)
  assert.equal(state().spaces.filter(sp => sp.name === 'Reading List').length, 1)
  sidebar()

  // Only Profile 1 has a Space in common. Both browsers use the same names and directories for unrelated profiles too.
  store.state = structuredClone(stockSidebar)
  store.clearUndo()
  const modUser = join(arcMod, 'User Data')
  json(join(modUser, 'Local State'), { profile: { info_cache: { 'Profile 1': { name: 'Work' }, 'Profile 2': { name: 'Work' } } } })
  json(join(modUser, 'Default/Preferences'), { search: { suggest_enabled: true } })
  history(join(modUser, 'Profile 1'), 'modwork')
  history(join(modUser, 'Profile 2'), 'modother')
  assert.ok(availableSources().includes('arcmod'))
  const modSettings = await importFromBrowser('arcmod', ['settings'], work.id)
  assert.ifError(modSettings.error)
  assert.equal(modSettings.patch.archiveAfter, '30d')
  assert.equal(modSettings.patch.searchSuggestions, true)
  assert.equal(modSettings.shortcuts, 0)
  assert.ok((await migrate('arcmod', 'Default')).error)
  assert.match((await read('arcmod', ['bookmarks'], { win: { kind: 'incognito' }, sender })).error, /regular window/)

  const moved = { ...local, id: 'moved', name: 'Moved', profileId: workId }
  const draft = { ...local, id: 'draft', name: 'Writing', draft: true }
  state().spaces.push(local, moved, draft)
  const spaceById = id => state().spaces.find(sp => sp.id === id)
  const folder = state().folders[imported('inside').folderId]
  // Older folder duplicates carried the same import ID. New children still belong to the original.
  state().folders.copy = { ...folder, id: 'copy', name: 'Local copy' }
  imported('a').spaceId = moved.id
  Object.assign(imported('favorite'), { location: 'pinned', spaceId: work.id })
  state().folders.books = { id: 'books', spaceId: local.id, name: 'Books', parentId: null, order: 0, open: true }
  const pin = newTab({
    profileId: 'default', spaceId: local.id, folderId: 'books', location: 'pinned', order: 7,
    url: 'https://site.test/chapter', savedUrl: 'https://site.test/book', customTitle: 'Local title'
  })
  state().tabs[pin.id] = pin
  const modSpaces = [
    { id: 'mod-home', title: 'Home' },
    { id: 'mod-reading', title: '  reading LIST  ', containerIDs: ['pinned', 'shelf', 'unpinned', 'later'] },
    { id: 'mod-writing', title: 'Writing' },
    spaces[1],
    { id: 'mod-other', title: 'Reading List', profile: custom('Profile 2') }
  ]
  const modItems = structuredClone(items)
  modItems[1].childrenIds.push('mod-new')
  modItems.push(
    item('mod-new'), { id: 'shelf', childrenIds: ['books-list'] },
    { id: 'books-list', title: 'Books', data: { list: {} }, childrenIds: ['book', 'next'] }, item('book'), item('next'),
    { id: 'later', childrenIds: ['first', 'second'] }, item('first'), { ...item('first'), id: 'second' }
  )
  writeSidebar(arcMod, modSpaces, modItems, [custom('Profile 1'), 'top', custom('Profile 2'), 'top'])
  const byPath = path => tabs().filter(t => t.url === 'https://site.test/' + path)
  const previousTabs = Object.keys(state().tabs)
  const previousFolders = Object.keys(state().folders)
  const priorChecks = store.checkpoints
  const merged = await read('arcmod', ['bookmarks', 'history'])
  assert.ifError(merged.error)
  assert.deepEqual([merged.spaces, merged.mergedSpaces, merged.bookmarks, merged.tabs, merged.history], [2, 3, 3, 2, 2])
  assert.equal(store.checkpoints, priorChecks + 1)
  assert.equal(win.state.activeSpaceId, work.id)
  assert.equal(state().profiles.length, 5)
  assert.equal(profile(1).id, workId)
  assert.equal(profile(1).name, 'Renamed profile')
  assert.equal(spaceById(work.id).name, 'Local Space')
  assert.equal(spaceById(homeId).arcSpaceId, 'home')
  assert.ok(state().spaces.some(sp => sp.name === 'Writing' && !sp.draft && sp.id !== draft.id))
  assert.equal(spaceById(draft.id).draft, true)
  const other = state().spaces.find(sp => sp.name === 'Reading List' && sp.id !== local.id)
  assert.ok(other && !beforeSidebar.profiles.some(p => p.id === other.profileId))
  assert.deepEqual(visits(other.profileId).map(row => row.title), ['modother'])
  assert.ok(visits(workId).some(row => row.title === 'modwork'))
  assert.deepEqual(visits(profile(2).id).map(row => row.title), ['profile2'])
  assert.equal(byPath('mod-new')[0].folderId, folder.id)
  assert.equal(byPath('next')[0].folderId, 'books')
  assert.ok(byPath('next')[0].order > pin.order)
  assert.equal(state().folders.books.open, true)
  assert.equal(byPath('book').length, 0)
  assert.equal(state().tabs[pin.id].customTitle, 'Local title')
  assert.equal(state().tabs[pin.id].url, 'https://site.test/chapter')
  assert.deepEqual(byPath('first').map(t => t.spaceId), [local.id, local.id])
  assert.deepEqual(byPath('a').map(t => t.spaceId), [moved.id])
  assert.deepEqual(byPath('favorite').map(t => [t.profileId, t.location]), [[workId, 'pinned'], [other.profileId, 'favorite']])
  const reading = spaceById(local.id)
  assert.deepEqual([reading.name, reading.icon, reading.pinnedOpen, reading.theme], ['Reading List', '🌱', false, preset])
  const mergedState = store.serialize()
  await handlers['tab.undo'](undefined, ctx)
  assert.deepEqual(Object.keys(state().tabs), previousTabs)
  assert.deepEqual(Object.keys(state().folders), previousFolders)
  assert.ok(state().spaces.some(sp => sp.id === other.id))
  assert.ok(!state().canUndo && state().canRedo)
  await handlers['tab.redo'](undefined, ctx)
  assert.equal(store.serialize(), mergedState)

  // Both original and replacement Space IDs must still work after local renames and a restart.
  spaceById(homeId).name = 'Renamed Home'
  spaceById(local.id).name = 'Renamed Reading'
  state().folders.books.name = 'Renamed Books'
  // Saved state is cached once per main process.
  const reloadArchive = () => {
    store.persistNow(true)
    const reloaded = load('store').store
    reloaded.load()
    store.state = reloaded.state
  }
  reloadArchive()
  const afterRename = store.serialize()
  for (const [source, count] of [['arc', 2], ['arcmod', 5], ['arcmod', 5]]) {
    const again = await read(source, ['bookmarks'])
    assert.ifError(again.error)
    assert.deepEqual([again.spaces, again.mergedSpaces, again.bookmarks, again.tabs], [0, count, 0, 0])
    assert.equal(store.checkpoints, priorChecks + 1)
    assert.equal(store.serialize(), afterRename)
  }

  const archivedAt = (Date.now() - 60_000) / 1000 - 978_307_200
  const archived = (space, id) => ({ archivedAt, source: { space: { _0: space } }, sidebarItem: item(id), reason: { manual: {} } })
  json(join(arcMod, 'StorableArchiveItems.json'), { version: 1, items: [
    'item-1', archived('work', 'session'), 'item-2', archived('mod-other', 'session'),
    'item-3', { ...archived('mod-home', 'old'), reason: 'auto', archivedAt: archivedAt - 20 },
    'item-4', archived('missing', 'unknown'), 'item-5', { ...archived('work', 'session'), archivedAt: archivedAt - 2 },
    'item-6', { ...archived('mod-home', 'expired'), archivedAt: archivedAt - 99 * 86400 },
    'item-7', { ...archived('work', 'internal'), sidebarItem: { data: { tab: { savedURL: 'file:///private/example' } } } }
  ] })
  const enabled = { from_webstore: true, location: 1, disable_reasons: [] }
  const extId = 'a'.repeat(32)
  json(join(modUser, 'Profile 1/Preferences'), { extensions: { settings: {
    [extId]: enabled, ['b'.repeat(32)]: { ...enabled, location: 4 },
    ['c'.repeat(32)]: enabled, ['d'.repeat(32)]: { ...enabled, state: 0 }, malformed: enabled
  } } })
  json(join(modUser, 'Profile 1/Secure Preferences'), { extensions: { settings: { ['c'.repeat(32)]: { ...enabled, disable_reasons: [8] } } } })
  json(join(modUser, 'Profile 2/Secure Preferences'), { extensions: { settings: { [extId]: enabled } } })
  const review = previewBrowserImport('arcmod')
  assert.equal(review.archivedTabs, 4)
  assert.equal(review.extensions, 3)
  assert.equal(previewBrowserImport('arc').archivedTabs, 0)
  const reviewed = []
  Object.assign(modules['./profiles'], {
    profileSession: id => id, extensionsLoadingFor: async () => {},
    extensionManagerFor: profile => ({
      async importStore(id, sheet, disabled) {
        reviewed.push([profile, id, disabled])
        return profile === workId ? 'added' : 'skipped'
      }
    })
  })
  senderTab = { id: 'settings', spaceId: work.id, profileId: workId }
  const both = await read('arcmod', ['archive', 'extensions'])
  senderTab = undefined
  assert.deepEqual(reviewed, [[workId, extId, false], [workId, 'd'.repeat(32), true], [other.profileId, extId, false]])
  assert.deepEqual([both.extensions, both.extensionsSkipped, both.extensionsFailed], [2, 1, 0])
  assert.deepEqual([both.archivedTabs, both.archiveSkipped], [4, 3])
  assert.equal(state().archive.filter(a => a.profileId === workId && a.spaceId === work.id && a.title === 'Alias session').length, 2)
  assert.equal(state().archive.filter(a => a.profileId === other.profileId && a.spaceId === other.id).length, 1)
  assert.ok(state().archive.some(a => a.spaceId === homeId && a.profileId === 'default' && a.reason === 'auto'))
  reloadArchive()
  assert.equal((await read('arcmod', ['archive'])).archivedTabs, 0)
  assert.equal(reviewed.length, 3)

  // Archive and sidebar imports can be days apart. Auto-archive may give the
  // same page in two Spaces a single timestamp within the same profile.
  store.state = structuredClone(stockSidebar)
  store.clearUndo()
  const later = { ...spaces[1], id: 'later', title: 'Later' }
  writeSidebar(arcMod, [spaces[1], later])
  json(join(arcMod, 'StorableArchiveItems.json'), { items: [archived('work', 'batch'), archived('later', 'batch')] })
  assert.equal((await read('arcmod', ['archive'])).archivedTabs, 2)
  const batch = () => state().archive.filter(a => a.title === 'Alias batch')
  assert.equal(batch().filter(a => a.spaceId === null).length, 1)
  reloadArchive()
  assert.equal((await read('arcmod', ['archive'])).archivedTabs, 0)
  await read('arcmod', ['bookmarks'])
  const laterSpace = state().spaces.find(sp => sp.arcSpaceId === 'later')
  assert.equal(laterSpace.profileId, workId)
  assert.deepEqual(new Set(batch().map(a => a.spaceId)), new Set([work.id, laterSpace.id]))
  assert.equal((await read('arcmod', ['archive'])).archivedTabs, 0)

  // A renamed source can still share a Space. A different profile named like the local one must not take it first.
  const shared = spaces[1]
  const namesake = { id: 'namesake', title: 'Separate', profile: custom('Profile 2') }
  json(join(modUser, 'Local State'), { profile: { info_cache: { 'Profile 2': { name: 'Renamed profile' }, 'Profile 1': { name: 'Changed at source' } } } })
  json(join(arcMod, 'StorableArchiveItems.json'), { items: [archived('namesake', 'separate'), archived('work', 'shared')] })
  for (const sidebar of [false, true]) {
    store.state = structuredClone(stockSidebar)
    store.clearUndo()
    writeSidebar(arcMod, sidebar ? [shared, namesake] : [namesake, shared])
    const mapping = previewBrowserImport('arcmod').profileMatches.slice(1)
    assert.deepEqual(mapping, [
      { sourceName: 'Renamed profile', targetName: 'Renamed profile (2)', isNew: true },
      { sourceName: 'Changed at source', targetName: 'Renamed profile', isNew: false }
    ])
    const selected = sidebar ? ['bookmarks', 'archive'] : ['archive']
    const imported = await read('arcmod', selected)
    assert.ifError(imported.error)
    assert.equal(imported.archivedTabs, 2)
    const fresh = state().profiles.find(p => p.arcModDirectory === 'Profile 2')
    assert.equal(fresh.name, mapping[0].targetName)
    assert.notEqual(fresh.id, workId)
    assert.equal(profile(1).arcModDirectory, 'Profile 1')
    assert.equal(state().archive.find(a => a.title === 'Alias shared').profileId, workId)
    assert.equal(state().archive.find(a => a.title === 'Alias separate').profileId, fresh.id)
  }

  // An empty imported Personal must survive starter cleanup in both setup windows.
  store.state = structuredClone(beforeSidebar)
  store.clearUndo()
  for (const w of [win, otherWindow]) w.activateSpace(starter)
  writeSidebar(arcMod, [{ id: 'personal', title: 'Personal' }])
  const personal = await read('arcmod', ['bookmarks'])
  assert.ifError(personal.error)
  assert.equal(personal.spaces + personal.mergedSpaces, 1)
  assert.equal(state().spaces.length, 1)
  for (const w of [win, otherWindow]) assert.equal(w.state.activeSpaceId, state().spaces[0].id)

  // A previous edit could restore a row into the removed starter. Keep normal Space deletion safeguards.
  store.state = beforeSidebar
  store.clearUndo()
  win.activateSpace(starter)
  const removed = newTab({ url: 'https://old.test/', profileId: 'default', spaceId: starter })
  state().tabs[removed.id] = removed
  store.action(() => { delete state().tabs[removed.id] })
  assert.ok(state().canUndo)
  assert.ifError((await read('arc', ['bookmarks'])).error)
  assert.ok(!state().spaces.some(sp => sp.id === starter))
  assert.ok(!state().canUndo && !state().canRedo)

  switches.add('oa-isolated-test')
  switches.add('user-data-dir')
  const priorReads = defaultsReads
  assert.ok(priorReads)
  const isolated = load('importers')
  assert.deepEqual(isolated.availableSources(), [])
  assert.deepEqual(isolated.importProfiles('chrome'), [])
  assert.match((await isolated.importFromBrowser('safari', ['bookmarks'], work.id)).error, /No matching Safari/)
  const isolatedArc = await isolated.importFromBrowser('arc', ['settings'], work.id)
  assert.equal(isolatedArc.settings, 0)
  assert.equal((await isolated.importFromBrowser('arcmod', ['settings'], work.id)).settings, 0)
  assert.equal(defaultsReads, priorReads)
  history(join(app.getPath('userData'), 'home/Library/Application Support/Google/Chrome/Default'), 'isolated')
  assert.deepEqual(isolated.importProfiles('chrome'), [{ id: 'Default', name: 'Default' }])

  const extra = Array.from({ length: 15 }, (_, i) => 'batch-' + i)
  const wal = id => join(app.getPath('userData'), 'Profiles', id, 'history.sqlite-wal')
  for (const id of extra) profileHistory(id).listHistory({})
  assert.equal(app.listenerCount('will-quit'), 1)
  assert.equal(app.getMaxListeners(), 10)
  assert.ok(extra.every(id => fs.existsSync(wal(id))))
  dropProfileHistory(extra[0])
  assert.ok(!fs.existsSync(wal(extra[0])))
  app.emit('will-quit')
  assert.ok(extra.every(id => !fs.existsSync(wal(id))))
  console.log('Passed synthetic import, Arc and ArcMod merges, onboarding undo/redo, repeat, profile isolation, WAL, private guards and export checks')
}

run().finally(() => {
  for (const db of live) db.close()
  app.emit('will-quit')
  fs.rmSync(root, { recursive: true, force: true })
})
