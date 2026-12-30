// Paused synthetic transfers keep the real download handlers alive without files or Electron.
const assert = require('node:assert/strict')
const { EventEmitter } = require('node:events')
const { Session } = require('node:inspector/promises')
const { readFileSync } = require('node:fs')
const ts = require('typescript')

let next = 0
const live = new Map()
const notices = []
const writes = []
const windows = {
  forContents: page => live.get(page.windowId),
  pageOwner: id => live.get(id),
  byId: id => live.get(id),
  anyMain: profile => [...live.values()].find(w => w.kind === 'main' && (!profile || w.state.profileId === profile))
}
const tabs = {
  tabForWebContents: page => page.windowId ? { id: page.windowId } : undefined,
  privateSession: id => live.get(id)?.session,
  privatePopupOwner: page => page.popupId,
  downloadOpener: page => page.opener,
  finishDownloadTab() {}
}
const store = {
  state: { settings: { downloadPath: '/fixture', askWhereToSave: true } },
  downloadsFor: () => [],
  setDownload(row, owner) {
    if (owner !== undefined && !live.has(owner)) return
    writes.push([Number(row.id), owner, row.profileId, row.state])
  }
}
const mocks = {
  './windows': { windows },
  './tabs': { tabs },
  './downloadSecurity': { downloadQuarantine: async () => true },
  './store': { uid: () => String(++next), store },
  'node:path': require('node:path'),
  electron: { app: {} }
}
const source = readFileSync('src/main/profiles.ts', 'utf8') + '\nexport { setupDownloads, activePrivateUi, privateGroups, scopedPermissions }'
const code = ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS } }).outputText
const api = {}
const runtime = { platform: 'linux' }
Function('exports', 'require', 'process', code)(api, id => mocks[id] ?? {}, runtime)
api.downloadClaims.add(() => ({ ask: true }))
const shared = new EventEmitter()
const regularSession = new EventEmitter()
const group = { profileId: 'work', pages: shared, members: new Set([200, 201]), cookieExceptions: [] }
api.privateGroups.set(group.profileId, group)
api.scopedPermissions.set(shared, { entries: {}, group })
for (const id of group.members) api.activePrivateUi.set(id, { group })
const retirePrivate = api.setupDownloads(shared, undefined, true)
const retireRegular = api.setupDownloads(regularSession, 'work')

function open(id, kind = 'main', profileId = 'work') {
  const win = {
    id, kind, session: kind === 'incognito' ? shared : regularSession, state: { profileId },
    win: Object.assign(new EventEmitter(), { isDestroyed: () => !live.has(id) }),
    shell: { webContents: {} }, toastIfSidebarHidden: message => notices.push([id, message])
  }
  live.set(id, win)
  return win
}

function attempt(session, source, blocked = false, choosing = false) {
  const item = Object.assign(new EventEmitter(), {
    cancel() { this.emit('done', {}, 'cancelled') },
    setSaveDialogOptions(options) { this.options = options }, getFilename: () => 'test.txt', getMimeType: () => 'text/plain', getURL: () => 'https://example.test/',
    getInitiatorOrigin: () => '',
    getStartTime: () => 1, getReceivedBytes: () => 1, getTotalBytes: () => 10, getSavePath: () => choosing ? '' : '/fixture/test.txt', isPaused: () => true
  })
  let cancelled = false
  const count = writes.length
  session.emit('will-download', { preventDefault() { cancelled = true } }, item, source)
  assert.equal(cancelled, blocked)
  assert.equal(item.listenerCount('done'), blocked ? 0 : 1)
  assert.equal(writes.length, count + (blocked || choosing ? 0 : 1))
  return item
}

function transfer(privateWindow, kind = 'page') {
  const win = open(next + 1, privateWindow ? 'incognito' : 'main')
  const page = { windowId: win.id, session: win.session, isDestroyed: () => false }
  const source = kind === 'page' ? page : {
    session: win.session, isDestroyed: () => false,
    ...(kind === 'popup' ? { popupId: win.id } : { opener: page })
  }
  const item = attempt(win.session, source)
  assert.equal(api.downloadItem(String(win.id)), item)
  assert.equal(item.options.window, api.downloadClaims.size ? undefined : win.win)
  assert.deepEqual(writes.at(-1), [win.id, privateWindow ? win.id : undefined, privateWindow ? undefined : 'work', 'paused'])
  assert.deepEqual(notices.pop(), [win.id, 'Downloading test.txt'])
  return { id: win.id, window: new WeakRef(win), shell: new WeakRef(win.shell.webContents), page: new WeakRef(page), source: new WeakRef(source) }
}

function finish(id) {
  api.downloadItem(String(id)).emit('done', {}, 'completed')
  assert.equal(api.downloadItem(String(id)), undefined)
}

async function run() {
  open(100, 'main', 'other')
  open(101, 'incognito')
  const transfers = Array.from({ length: 6 }, () => [transfer(false), transfer(true), transfer(true, 'popup'), transfer(true, 'child')]).flat()
  for (const { id } of transfers) live.delete(id)
  const gc = new Session()
  gc.connect()
  try {
    for (let i = 0; i < 3; i++) {
      await new Promise(resolve => setImmediate(resolve))
      await gc.post('HeapProfiler.collectGarbage')
    }
    for (const key of ['window', 'shell', 'page', 'source']) {
      assert.equal(transfers.filter(t => t[key].deref()).length, 0, 'Paused transfers retained closed ' + key + ' objects')
    }
  } finally {
    gc.disconnect()
  }
  for (const { id } of transfers) finish(id)
  assert.deepEqual(notices, [], 'No matching regular window and no surviving private owner')
  open(102)
  const switched = transfer(false)
  live.get(switched.id).state.profileId = 'other'
  finish(switched.id)
  const regular = transfer(false)
  const incognito = transfer(true)
  finish(regular.id)
  finish(incognito.id)
  const closed = transfer(true)
  live.delete(closed.id)
  finish(closed.id)
  assert.deepEqual(notices, [102, regular.id, incognito.id].map(id => [id, 'Downloaded test.txt']))
  notices.length = 0
  api.downloadClaims.clear()
  const popup = transfer(true, 'popup')
  const child = transfer(true, 'child')
  live.delete(popup.id)
  const before = writes.length
  finish(popup.id)
  assert.equal(writes.length, before)
  api.downloadItem(String(child.id)).emit('updated', {}, 'progressing')
  assert.equal(live.get(child.id).win.listenerCount('closed'), 0)
  assert.equal(api.downloadItem(String(child.id)).options.window, undefined)
  finish(child.id)
  assert.deepEqual(writes.slice(before), [[child.id, child.id, undefined, 'paused'], [child.id, child.id, undefined, 'completed']])
  assert.deepEqual(notices.splice(0), [[child.id, 'Downloaded test.txt']])
  const unknown = { session: shared, isDestroyed: () => false }
  for (const source of [
    null, unknown, { ...unknown, popupId: popup.id }, { ...unknown, windowId: 102 },
    { ...unknown, windowId: child.id, isDestroyed: () => true },
    { ...unknown, windowId: child.id, session: regularSession },
    { ...unknown, opener: { ...unknown, windowId: child.id, session: regularSession } }
  ]) attempt(shared, source, true)
  live.get(child.id).session = new EventEmitter()
  attempt(shared, { ...unknown, popupId: child.id }, true)
  assert.deepEqual(notices, [])
  const paused = transfer(true)
  const running = transfer(true)
  const persistent = transfer(false)
  api.downloadItem(String(running.id)).isPaused = () => false
  live.delete(paused.id)
  live.delete(running.id)
  assert.equal(api.privateDownloadsOnQuit(), 2, 'Counted each sibling separately or included a regular item')
  api.privateGroups.set('other', { downloads: new Set([{}]) })
  assert.equal(api.privateDownloadsOnQuit(), 3, 'Missed another private group')
  api.privateGroups.delete('other')
  assert.equal(api.privateDownloadsOnClose(200), 0, 'Prompted with surviving private sibling')
  assert.equal(api.leavePrivateGroup(200), undefined)
  assert.equal(api.privateDownloadsOnClose(200), 0, 'Prompted for an already retired owner')
  assert.equal(api.privateDownloadsOnClose(201), 2, 'Last window must account for both active and paused private items')
  assert.equal(api.privateDownloadsOnClose(persistent.id), 0, 'Prompted for a regular window')
  assert.equal(api.leavePrivateGroup(201), shared)
  retirePrivate()
  retireRegular()
  assert.equal(api.downloadItem(String(paused.id)), undefined, 'Retained orphaned paused item')
  assert.equal(api.downloadItem(String(running.id)), undefined, 'Retained orphaned active item')
  assert.equal(group.downloads.size, 0, 'Retained completed item')
  assert.equal(api.privateDownloadsOnQuit(), 0)
  assert.ok(api.downloadItem(String(persistent.id)), 'Cancelled regular download')
  finish(persistent.id)
  notices.length = 0
  writes.length = 0
  api.downloadClaims.add(() => ({ ask: true }))
  const choose = () => attempt(regularSession, { windowId: 102, session: regularSession, isDestroyed: () => false }, false, true)
  const dismissed = choose()
  dismissed.emit('updated', {}, 'progressing')
  dismissed.cancel()
  assert.deepEqual(writes, [])
  assert.deepEqual(notices, [])
  const saved = choose()
  saved.getSavePath = () => '/fixture/renamed.txt'
  saved.emit('updated', {}, 'progressing')
  saved.emit('updated', {}, 'progressing')
  saved.cancel()
  assert.deepEqual(notices.splice(0), [[102, 'Downloading renamed.txt']])
  assert.equal(writes.at(-1)[3], 'cancelled')
  // Exercise the asynchronous macOS completion path without a prior row.
  runtime.platform = 'darwin'
  const tiny = choose()
  tiny.getSavePath = () => '/fixture/tiny.txt'
  tiny.emit('done', {}, 'completed')
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(writes.at(-1)[3], 'completed')
  assert.deepEqual(notices, [[102, 'Downloaded tiny.txt']])
  console.log('Paused transfers released their sources. Shared private downloads stayed with their page or popup owner and rejected stale sources.')
}

run().catch(error => {
  console.error(error)
  process.exitCode = 1
})
