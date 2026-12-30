// No browser launch or Automation permission. The mock main process exercises the
// native request callback. osacompile reads terms from a non-executable fixture.
const assert = require('node:assert/strict')
const { test } = require('node:test')
const { EventEmitter } = require('node:events')
const { execFileSync } = require('node:child_process')
const { mkdtempSync, readFileSync, writeFileSync, mkdirSync, rmSync, copyFileSync, symlinkSync, realpathSync } = require('node:fs')
const { tmpdir } = require('node:os')
const { join } = require('node:path')
const ts = require('typescript')

function fixture() {
  const app = new EventEmitter()
  const calls = []
  let fire, change
  const updates = []
  const native = {
    registerAutomation(run) { fire = run; return true },
    setScriptWindow(id, snapshot) { updates.push([id, JSON.parse(snapshot)]) }
  }
  const tab = (id, windowScope = null) => ({ id, windowScope, profileId: 'profile', spaceId: 's1', title: id, url: 'https://example.test/' + id, order: 0, location: 'today' })
  const state = {
    folders: {},
    splits: {},
    tabs: {
      t: tab('t'), shared: { ...tab('shared', 1), sharedTabId: 't' },
      priv: tab('priv', 2), little: tab('little', 3), internal: { ...tab('internal'), url: 'openarc://settings' },
      secret: { ...tab('secret'), url: 'https://example:example@example.test/' }, peek: tab('peek', 1)
    },
    spaces: [
      { id: 's1', name: 'Default', profileId: 'profile' }, { id: 's2', name: 'Second', profileId: 'profile' },
      { id: 'draft', draft: true, profileId: 'profile' }, { id: 's3', name: 'Other', profileId: 'other' }
    ]
  }
  function make(id, kind) {
    return {
      kind, id, state: { activeSpaceId: 's1', profileId: 'profile' }, win: { id, isDestroyed: () => false, close: () => calls.push(['close-window', id]) },
      focusedTabId: () => kind === 'little' ? 'little' : 'shared', canTargetTab: () => true, pageId: row => row === 't' ? 'shared' : row,
      isSharedPreview: () => false, shownTabIds: () => [], isRenamingTab: () => false, dismissIdleCommandBar: () => {},
      activateSpace: id => calls.push(['focus', id]), activateTab: id => calls.push(['select', id]), reveal: () => {},
      newTab(options) { calls.push(['open', options]); return 'new' }
    }
  }
  const main = make(1, 'main')
  const rows = [main, make(2, 'incognito'), make(3, 'little')]
  const tabs = { get: id => state.tabs[id], requestClose: id => calls.push(['close', id]), navigateUrl: (...args) => calls.push(['navigate', ...args]) }
  for (const action of ['back', 'forward', 'stop', 'reload']) tabs[action] = id => calls.push([action, id])
  const mocks = {
    electron: { app },
    './nativeWindows': { nativeWindows: () => native, nativeWindowId: win => win.id },
    './tabs': { tabs }, './store': { store: { state, action: fn => fn(), onChange(fn) { change = fn; return () => {} } } },
    './windows': { windows: {
      all: () => rows, anyMain: profile => rows.find(w => w.kind === 'main' && (!profile || profile === w.state.profileId)),
      mainForSpace: id => rows.find(w => w.kind === 'main' && w.state.activeSpaceId === id),
      mainShowingTab: id => rows.find(w => w.kind === 'main' && w.showing === id),
      createMain(options) {
        calls.push(['create', options])
        const created = { ...make(4, 'main'), activeTabId: () => 'fresh' }
        rows.push(created)
        return created
      }
    } }
  }
  function load(file) {
    const lib = {}
    const src = readFileSync('src/main/' + file + '.ts', 'utf8')
    const { outputText } = ts.transpileModule(src, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS } })
    new Function('exports', 'require', outputText)(lib, name => mocks[name])
    return lib
  }
  mocks['@shared/sidebar'] = load('../shared/sidebar')
  mocks['@shared/urls'] = load('../shared/urls')
  const lib = load('automation')
  lib.registerAutomation((win, ...args) => calls.push(args))
  return { run: obj => JSON.parse(fire(JSON.stringify(obj)) || 'null'), calls, updates, change, state, app, main, rows, tabs }
}

test('open can restore a regular window without retargeting stale IDs or private windows', () => {
  for (const space of [undefined, 's3']) {
    const { rows, run, calls } = fixture()
    rows.shift()
    const request = { action: 'open', url: 'https://example.test/', space, background: !!space }
    for (const window of ['1', '2', '3', null]) assert.equal(run({ ...request, window }), null)
    for (const space of ['draft', 'missing']) assert.equal(run({ ...request, space }), null)
    assert.equal(run({ ...request, url: 'openarc://settings' }), null)
    assert.deepEqual(calls, [])
    assert.deepEqual(run(request), { window: '4', tab: 'fresh' })
    assert.deepEqual(calls, [['create', { url: request.url, spaceId: space, inactive: !!space, blank: true }]])
  }
})

test('a mixed split follows its Space even for a Favorite, and only complete groups are listed', () => {
  const { main, rows, state, run, calls } = fixture()
  const second = { ...main, id: 4, state: { ...main.state, activeSpaceId: 's2', peekTabId: 'preview' },
    canEditSplit: id => id === 'pair', expandPeek(mode) { this.state.peekTabId = null; calls.push(mode) } }
  main.canEditSplit = () => false
  rows.push(second)
  state.tabs.fav = { ...state.tabs.t, id: 'fav', location: 'favorite', spaceId: null, splitId: 'pair' }
  state.tabs.other = { ...state.tabs.t, id: 'other', spaceId: 's2', splitId: 'pair' }
  state.splits.pair = { id: 'pair', tabIds: ['fav', 'other'], sizes: [0.4, 0.6], direction: 'column' }
  state.splits.hidden = { ...state.splits.pair, id: 'hidden', tabIds: ['t', 'priv'] }
  const windows = run({ action: 'list' })
  assert.deepEqual(windows.find(w => w.id === '4').splits, [state.splits.pair])
  assert.deepEqual(windows.find(w => w.id === '3').splits, [])
  const request = { action: 'unsplit', tab: 'fav' }
  assert.equal(run({ ...request, window: '1' }), null)
  assert.deepEqual(calls, [])
  assert.deepEqual(run(request), { tab: 'fav' })
  assert.deepEqual(calls, ['preserve', ['unsplit', 'fav', '']])
})

test('temporary previews never advertise an active tab outside the scriptable list', () => {
  const { main, run } = fixture()
  main.focusedTabId = () => 'peek'
  assert.equal(run({ action: 'list' })[0].activeTab, '')
})

test('Little OpenArc previews are temporary even when their window scope matches', () => {
  const { rows, run, state, calls } = fixture()
  const little = rows[2]
  little.state.peekTabId = 'littlePeek'
  little.focusedTabId = () => little.state.peekTabId
  state.tabs.littlePeek = { ...state.tabs.little, id: 'littlePeek' }
  const projection = run({ action: 'list' })[1]
  assert.equal(projection.activeTab, '')
  assert.deepEqual(projection.tabs.map(t => t.id), ['little'])
  for (const action of ['close', 'reload', 'select', 'back']) assert.equal(run({ action, window: '3', tab: 'littlePeek' }), null)
  assert.deepEqual(calls, [])
})

test('an explicit automation Space keeps the supplied form query and profile', () => {
  const { main, run, state, calls } = fixture()
  const url = 'https://docs.test/search?q=team+report'
  state.settings = { linkRouting: { routes: [{ mode: 'all', conditions: [{ match: 'contains', value: 'q=team report' }], destination: 'space:s3' }] } }
  main.routeLink = () => assert.fail('An explicitly targeted tab must not be redirected')
  assert.deepEqual(run({ action: 'open', window: '1', space: 's1', url }), { window: '1', tab: 'new' })
  assert.deepEqual(calls, [['open', { spaceId: 's1', url, background: false }]])
})

test('foreground selection preserves pending input while background tabs remain available', () => {
  const { main, calls, run } = fixture()
  main.hasPendingInput = true
  const open = { action: 'open', url: 'https://example.test/', space: 's1' }
  for (const request of [
    { ...open, window: '1' }, { ...open, relativeTo: 't', position: 'after' },
    { action: 'select', tab: 't' }, { action: 'focus', space: 's2' }
  ]) assert.equal(run(request), null)
  assert.deepEqual(calls, [])
  assert.deepEqual(run({ ...open, background: true }), { window: '1', tab: 'new' })
  assert.equal(calls.pop()[1].background, true)
  assert.deepEqual(run(open), { window: '4', tab: 'fresh' })
  assert.deepEqual(calls.pop(), ['create', { blank: true, url: open.url, spaceId: 's1', inactive: false }])
  main.hasPendingInput = false
  assert.deepEqual(run({ ...open, window: '1' }), { window: '1', tab: 'new' })
})

test('removing a shared tab respects edits in every window showing it', () => {
  const { main, rows, state, calls, run } = fixture()
  main.hasPendingInput = true
  main.shownTabIds = () => ['shared']
  rows.push({ ...main, id: 4, state: { activeSpaceId: 's2', profileId: 'profile' }, hasPendingInput: false, pageId: id => id })
  const close = { action: 'close', tab: 't', window: '4' }
  const move = { action: 'move', tab: 't', window: '4', space: 's2' }
  for (const request of [close, move, { action: 'close', tab: 't' }, { action: 'close-window', window: '1' }]) {
    assert.equal(run(request), null, request.action)
  }
  assert.deepEqual(calls, [])
  state.tabs.quiet = { ...state.tabs.t, id: 'quiet' }
  main.shownTabIds = () => ['shared', 'quiet']
  assert.equal(run({ ...close, tab: 'quiet' }), null)
  assert.equal(run({ ...move, tab: 'quiet' }), null)
  main.shownTabIds = () => ['shared']
  assert.deepEqual(run({ ...close, tab: 'quiet' }), { requested: true })
  assert.deepEqual(run({ ...move, tab: 'quiet' }), { tab: 'quiet' })
  Object.assign(state.tabs.t, { location: 'favorite', spaceId: null })
  for (const location of ['pinned', 'unpinned']) {
    const change = { action: 'set-location', location, tab: 't', window: '4' }
    assert.equal(run(change), null)
    assert.deepEqual(run({ ...change, window: '1' }), { tab: 't' })
  }
  main.hasPendingInput = false
  assert.deepEqual(run(move), { tab: 't' })
  assert.deepEqual(run(close), { requested: true })
  assert.deepEqual(run({ action: 'close-window', window: '1' }), { requested: true })
})

test('a background row being renamed in another sidebar cannot disappear under the editor', () => {
  const { main, rows, state, run, calls } = fixture()
  const sibling = { ...main, id: 4, canAddSplit: () => true, addSplit: () => calls.push('split'), canEditSplit: () => true }
  rows.push(sibling)
  main.hasPendingInput = true
  main.isRenamingTab = id => id === 't'
  state.tabs.next = { ...state.tabs.t, id: 'next' }
  const edit = { window: '4', tab: 't' }
  for (const request of [{ action: 'pin' }, { action: 'close' }, { action: 'move', space: 's2' },
    { action: 'set-location', location: 'topApp' }, { action: 'split', withTab: 'next' },
    { action: 'split', tab: 'next', withTab: 't' }]) {
    assert.equal(run({ ...edit, ...request }), null, request.action)
  }
  state.tabs.t.location = 'pinned'
  assert.equal(run({ ...edit, action: 'unpin' }), null)
  state.tabs.t.splitId = 'pair'
  assert.equal(run({ ...edit, action: 'unsplit' }), null)
  assert.deepEqual(calls, [])
  assert.deepEqual(run({ ...edit, action: 'pin', tab: 'next' }), { tab: 'next' })
  main.isRenamingTab = () => false
  assert.deepEqual(run({ ...edit, action: 'unpin' }), { tab: 't' })
})

test('split changes protect both shared rows during another window’s edit, before promoting Peek', () => {
  const { main, rows, calls, run, state } = fixture()
  main.hasPendingInput = true
  main.shownTabIds = () => ['shared']
  const sibling = {
    ...main, id: 4, state: { ...main.state, peekTabId: 'preview' }, hasPendingInput: false,
    pageId: id => id, shownTabIds: () => ['c'], canEditSplit: () => true, canAddSplit: () => true,
    addSplit(opts) { calls.push(opts) }, expandPeek(mode) { calls.push(mode); this.state.peekTabId = null }
  }
  rows.push(sibling)
  for (const id of ['a', 'b', 'c']) state.tabs[id] = { ...state.tabs.t, id }
  const split = { action: 'split', window: '4', tab: 't', withTab: 'a' }
  assert.equal(run(split), null)
  assert.equal(run({ ...split, tab: 'a', withTab: 't' }), null)
  state.splits.pair = { id: 'pair', tabIds: ['t', 'b'] }
  state.tabs.t.splitId = state.tabs.b.splitId = 'pair'
  main.shownTabIds = () => ['shared', 'b']
  const unsplit = { action: 'unsplit', window: '4', tab: 'b' }
  assert.equal(run(unsplit), null)
  assert.deepEqual(calls, [])
  assert.equal(sibling.state.peekTabId, 'preview')
  assert.deepEqual(run({ ...split, tab: 'c' }), { tab: 'c' })
  assert.deepEqual(calls.splice(0), ['preserve', { tabId: 'c', withTabId: 'a' }])
  main.hasPendingInput = false
  assert.deepEqual(run(unsplit), { tab: 'b' })
  assert.deepEqual(run(split), { tab: 't' })
})

test('explicit pane sides follow the current axis and reject conflicting requests before promoting Peek', async () => {
  const { run, calls, main, state } = fixture()
  const { parse, perform, respond } = await import('../../../../scripts/openarc.mjs')
  const split = { action: 'split', tab: 't', withTab: 'internal' }
  main.canAddSplit = () => true
  main.addSplit = opts => calls.push(opts)
  for (const [side, direction, position] of [['left', 'row', 'start'], ['right', 'row', 'end'], ['top', 'column', 'start'], ['bottom', 'column', 'end']]) {
    const request = { ...split, side }
    assert.deepEqual(run(request), { tab: 't' })
    assert.deepEqual(calls.pop(), { tabId: 't', withTabId: 'internal', direction, position })
    assert.deepEqual(parse(['split', 't', 'internal', '--side', side]), request)
    const result = respond({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'openarc', arguments: request } },
      args => perform(args, (_, __, options) => ({ status: 0, stdout: options.input })))
    assert.deepEqual(JSON.parse(result.result.content[0].text), request)
  }
  main.state.peekTabId = 'peek'
  main.expandPeek = () => calls.push('peek')
  state.tabs.t.splitId = 'group'
  state.splits.group = { direction: 'row', tabIds: ['t', 'secret'] }
  assert.equal(run({ ...split, side: 'bottom' }), null)
  for (const side of ['middle', 'constructor', '', null]) {
    assert.equal(run({ ...split, side }), null)
    assert.throws(() => perform({ ...split, side }, assert.fail), /Invalid/)
  }
  assert.equal(run({ action: 'select', tab: 't', side: 'top' }), null)
  assert.throws(() => parse(['split', 't', 'internal', '--side', 'left', '--side', 'top']))
  assert.deepEqual(calls, [])
})

test('only accepted address changes retire the idle picker for the window-local page', () => {
  const { main, state, run, tabs } = fixture()
  const dismissed = []
  main.shownTabIds = () => ['shared']
  main.dismissIdleCommandBar = id => dismissed.push(id)
  const request = { window: '1', tab: 't' }
  for (const action of ['back', 'forward', 'reload', 'stop']) assert.deepEqual(run({ ...request, action }), { tab: 't' })
  assert.deepEqual(dismissed, [])
  state.tabs.shared.canGoBack = state.tabs.shared.canGoForward = true
  for (const action of ['back', 'forward']) assert.deepEqual(run({ ...request, action }), { tab: 't' })
  assert.deepEqual(run({ ...request, action: 'navigate', url: 'https://example.test/next' }), { tab: 't' })
  tabs.back = () => 'blocked'
  assert.equal(run({ ...request, action: 'back' }), null)
  assert.deepEqual(dismissed, ['shared', 'shared', 'shared'])
})

test('a background tab reference updates the address only where that document is displayed', () => {
  const { main, rows, state, run, calls } = fixture()
  const dismissed = []
  const show = (id, page) => ({
    ...main, id, pageId: () => page, shownTabIds: () => [page],
    dismissIdleCommandBar: target => dismissed.push([id, target])
  })
  main.pageId = id => id
  main.dismissIdleCommandBar = () => assert.fail('Unrelated field')
  rows.push(show(4, 't'), show(5, 'shared'))
  state.tabs.t.canGoBack = state.tabs.t.canGoForward = true
  const request = { window: '1', tab: 't' }
  for (const action of ['back', 'forward', 'reload', 'stop']) {
    assert.deepEqual(run({ ...request, action }), { tab: 't' })
    assert.deepEqual(calls.pop(), [action, 't'])
  }
  assert.deepEqual(run({ ...request, action: 'navigate', url: 'https://example.test/next' }), { tab: 't' })
  assert.deepEqual(dismissed, [[4, 't'], [4, 't'], [4, 't']])
})

test('navigation respects pending input on the actual document, including a split pane', () => {
  const { main, rows, state, calls, run } = fixture()
  main.hasPendingInput = true
  main.shownTabIds = () => ['shared', 'pane']
  state.tabs.pane = { ...state.tabs.t, id: 'pane' }
  state.tabs.background = { ...state.tabs.t, id: 'background' }
  const sibling = { ...main, id: 4, hasPendingInput: false, pageId: id => id, shownTabIds: () => ['t'] }
  rows.push(sibling)
  const requests = [{ action: 'navigate', url: 'https://example.test/next' }, ...['back', 'forward', 'reload', 'stop'].map(action => ({ action }))]
  for (const request of requests) {
    for (const tab of ['t', 'pane']) assert.equal(run({ ...request, window: '1', tab }), null, request.action)
    assert.equal(run({ ...request, window: '4', tab: 'pane' }), null)
    assert.deepEqual(calls, [])
    assert.deepEqual(run({ ...request, window: '4', tab: 't' }), { tab: 't' })
    assert.equal(calls.pop()[1], 't')
    assert.deepEqual(run({ ...request, window: '1', tab: 'background' }), { tab: 'background' })
    assert.equal(calls.pop()[1], 'background')
  }
  main.hasPendingInput = false
  for (const request of requests) {
    assert.deepEqual(run({ ...request, window: '1', tab: 't' }), { tab: 't' })
    assert.equal(calls.pop()[1], 'shared')
  }
})

test('returning to an opener respects edits across windows and uses the targeted owner on retry', () => {
  const { main, rows, run, tabs, calls } = fixture()
  const sibling = { ...main, id: 4, pageId: id => id }
  rows.push(sibling)
  main.hasPendingInput = true
  main.shownTabIds = () => ['shared']
  const request = { action: 'back', window: '4', tab: 't' }
  tabs.back = (id, options) => {
    if (!options?.canClose()) return 'blocked'
    calls.push(['close', id, options.owner.id])
  }
  assert.equal(run(request), null)
  main.shownTabIds = () => []
  main.isRenamingTab = id => id === 't'
  assert.equal(run(request), null)
  assert.deepEqual(calls, [])
  main.isRenamingTab = () => false
  assert.deepEqual(run(request), { tab: 't' })
  assert.deepEqual(calls, [['close', 't', 4]])
})

test('an explicit placeholder window cannot navigate the document displayed elsewhere', () => {
  const { main, rows, run, calls } = fixture()
  main.pageId = id => id
  main.isSharedPreview = page => page === 't'
  rows.push({ ...main, id: 4, showing: 't', isSharedPreview: () => false })
  for (const action of ['reload', 'stop', 'back', 'forward']) {
    assert.equal(run({ action, tab: 't', window: '1' }), null)
    assert.deepEqual(calls, [])
    assert.deepEqual(run({ action, tab: 't' }), { tab: 't' })
    assert.deepEqual(calls.pop(), [action, 't'])
  }
})

test('an implicit Space or neighbor targets its current window without disturbing another profile', () => {
  const { rows, run, main, state, calls } = fixture()
  const second = { ...main, id: 4, state: { activeSpaceId: 's3', profileId: 'other' }, activateSpace: id => calls.push(['second', id]) }
  rows.push(second)
  const open = { action: 'open', url: 'https://example.test/', space: 's3' }
  assert.equal(run(open).window, '4')
  assert.equal(run({ ...open, location: 'topApp', background: true }).window, '4')
  assert.equal(run({ ...open, window: '1' }).window, '1')
  assert.equal(run({ ...open, window: 'missing' }), null)
  run({ action: 'focus', space: 's3' })
  assert.deepEqual(calls.pop(), ['second', 's3'])
  run({ action: 'focus', space: 's3', window: '1' })
  assert.deepEqual(calls.pop(), ['focus', 's3'])
  const after = { action: 'open', url: open.url, position: 'after', relativeTo: 'neighbor' }
  state.tabs.neighbor = { ...state.tabs.t, id: 'neighbor', spaceId: 's3', profileId: 'other' }
  assert.equal(run(after).window, '4')
  Object.assign(state.tabs.neighbor, { location: 'favorite', spaceId: null })
  assert.equal(run(after).window, '4')
  assert.equal(run({ ...after, window: '1' }), null)
  rows.pop()
  assert.equal(run(after), null)
  assert.equal(run(open).window, '1')
})

test('implicit tab commands keep the selected document, Space and profile together', () => {
  const { rows, run, main, calls, state } = fixture()
  const second = { ...main, id: 4, showing: 't', pageId: id => id, activateTab: id => calls.push(['second', id]) }
  rows.push(second)
  for (const action of ['back', 'forward', 'reload', 'stop']) {
    run({ action, tab: 't' })
    assert.deepEqual(calls.pop(), [action, 't'])
    run({ action, tab: 't', window: '1' })
    assert.deepEqual(calls.pop(), [action, 'shared'])
  }
  assert.equal(run({ action: 'navigate', tab: 't', window: '99', url: 'https://example.test/' }), null)
  second.state = { activeSpaceId: 's3', profileId: 'other' }
  second.showing = null
  state.tabs.work = { ...state.tabs.t, id: 'work', spaceId: 's3', profileId: 'other' }
  run({ action: 'select', tab: 'work' })
  assert.deepEqual(calls.pop(), ['second', 'work'])
  Object.assign(state.tabs.work, { location: 'favorite', spaceId: null })
  run({ action: 'select', tab: 'work' })
  assert.deepEqual(calls.pop(), ['second', 'work'])
  assert.equal(run({ action: 'select', tab: 'work', window: '1' }), null)
  rows.pop()
  assert.equal(run({ action: 'select', tab: 'work' }), null)
  Object.assign(state.tabs.work, { location: 'today', spaceId: 's3' })
  run({ action: 'select', tab: 'work' })
  assert.deepEqual(calls, [['select', 'work']])
})

test('the CLI rejects conflicting positional and named targets', async () => {
  const { parse } = await import('../../../../scripts/openarc.mjs')
  for (const args of [
    ['close-window', '1', '--window', '2'], ['raise', '--window', '2', '1'],
    ['focus', 's1', '--space', 's2'], ['move', 't', '--space', 's1', 's2'],
    ['open', 'https://example.test/', '--space', 's1', '--space', 's2'],
    ['open', 'https://example.test/', '--location', 'pinned', '--location', 'topApp']
  ]) assert.throws(() => parse(args))
})

test('a tab its opener can still write into never reports the requested address', () => {
  const { run, state } = fixture()
  Object.assign(state.tabs.shared, { uncommitted: true, title: 'https://example.test/shared' })
  const [row] = run({ action: 'list' })[0].tabs
  assert.deepEqual([row.id, row.url, row.title], ['t', '', ''])
  state.tabs.shared.uncommitted = false
  assert.equal(run({ action: 'list' })[0].tabs[0].url, 'https://example.test/shared')
})

test('public projections exclude private data, unrelated transients and sensitive URLs', async () => {
  const { run, updates, change, state, app } = fixture()
  let reads = 0
  Object.defineProperty(state.tabs.shared, 'url', { get() { reads++; return 'https://example.test/shared' } })
  const [win, little] = run({ action: 'list' })
  assert.equal(reads, 1)
  assert.deepEqual(updates.map(([, projection]) => projection), [win, little])
  assert.deepEqual(updates.map(([id]) => id), [1, 3])
  assert.equal(win.activeTab, 't')
  assert.deepEqual(win.spaces.map(x => x.id), ['s1', 's2', 's3'])
  assert.deepEqual(win.tabs.map(x => x.id), ['t', 'internal', 'secret'])
  assert.deepEqual(win.tabs.map(x => x.url), ['https://example.test/shared', '', ''])
  assert.deepEqual(little.tabs.map(x => x.id), ['little'])
  assert.deepEqual(little.spaces, [])
  state.tabs.shared.title = 'new title'
  change({ set: {}, entries: { tabs: { shared: state.tabs.shared } } })
  await new Promise(resolve => setTimeout(resolve, 120))
  assert.equal(updates[2][1].incremental, true)
  assert.deepEqual(updates[2][1].tabs.map(x => x.title), ['new title'])
  // AppKit rejects a whole snapshot over half of a surrogate pair.
  state.tabs.shared.title = 'cut \ud83d'
  change({ set: {}, entries: { tabs: { shared: state.tabs.shared } } })
  await new Promise(resolve => setTimeout(resolve, 120))
  assert.deepEqual(updates.at(-2)[1].tabs.map(x => x.title), ['cut \ufffd'])
  app.emit('will-quit')
})

test('window-local document actions, sidebar row actions, closed and untrusted targets', () => {
  const { run, calls } = fixture()
  for (const tab of ['priv', 'little', 'peek', 'shared', '__proto__', 'unknown']) assert.equal(run({ action: 'close', tab }), null)
  for (const window of ['2', '99', '', null]) assert.equal(run({ action: 'close-window', window }), null)
  for (const url of ['javascript:void(0)', 'data:,x', 'file:///tmp', 'openarc://history', 'https://user:pass@example.test', {}, '']) {
    assert.equal(run({ action: 'open', url }), null)
    assert.equal(run({ action: 'navigate', tab: 't', url }), null)
  }
  for (const space of ['draft', 'missing', 's3']) assert.equal(run({ action: 'move', space, tab: 't' }), null)
  assert.equal(run({ action: 'execute', tab: 't' }), null)
  assert.deepEqual(calls, [])
  for (const action of ['back', 'forward', 'stop', 'reload']) {
    run({ action, tab: 't' })
    assert.deepEqual(calls.pop(), [action, 'shared'])
  }
  run({ action: 'open', space: 's2', url: 'https://example.test', background: true })
  assert.deepEqual(calls.pop(), ['open', { spaceId: 's2', url: 'https://example.test/', background: true }])
  run({ action: 'move', space: 's2', tab: 't' })
  run({ action: 'focus', space: 's2' })
  run({ action: 'select', tab: 't' })
  run({ action: 'close', tab: 't' })
  assert.deepEqual(calls, [['move', 't', 's2'], ['focus', 's2'], ['select', 't'], ['close', 't']])
})

test('tab location changes use the existing sidebar row and active profile', () => {
  const { run, state, calls } = fixture()
  const set = location => run({ action: 'set-location', window: '1', tab: 't', location })
  assert.deepEqual(set('unpinned'), { tab: 't' })
  assert.deepEqual(calls, [])
  assert.deepEqual(set('pinned'), { tab: 't' })
  state.tabs.t.location = 'pinned'
  set('topApp')
  Object.assign(state.tabs.t, { location: 'favorite', spaceId: null })
  set('pinned')
  set('unpinned')
  assert.deepEqual(calls, [['pin', 't', 's1'], ['favorite', 't', 's1'], ['unfavorite', 't', 's1'], ['unpin', 't', 's1']])
  calls.length = 0
  for (const tab of ['peek', 'priv', 'shared', 'missing']) assert.equal(run({ action: 'set-location', tab, location: 'topApp' }), null)
  assert.equal(run({ action: 'set-location', tab: 'little', window: '3', location: 'pinned' }), null)
  Object.assign(state.tabs.t, { location: 'today', spaceId: 's3', profileId: 'other' })
  assert.equal(set('topApp'), null)
  assert.deepEqual(calls, [])
})

test('opening in a location rejects unsupported requests before creating a tab or window', () => {
  const { run, calls, rows } = fixture()
  const open = { action: 'open', url: 'https://example.test/', window: '1' }
  for (const location of ['today', 'favorite', 'constructor', '', null, ['pinned']]) assert.equal(run({ ...open, location }), null)
  assert.equal(run({ ...open, location: 'topApp', background: true, space: 's3' }), null)
  assert.equal(run({ ...open, background: 'false' }), null)
  assert.equal(run({ action: 'new-window', mode: 'incognito' }), null)
  assert.equal(run({ action: 'new-window', incognito: true }), null)
  assert.deepEqual(calls, [])
  assert.deepEqual(run({ ...open, location: 'pinned', space: 's2' }), { window: '1', tab: 'new' })
  assert.deepEqual(calls.pop(), ['open', { spaceId: 's2', url: open.url, background: false, location: 'pinned' }])
  rows.shift()
  assert.equal(run({ action: 'open', location: 'other', url: open.url }), null)
  assert.deepEqual(calls, [])
})

test('positions are validated before creation and inherit the anchor’s sidebar list', () => {
  const { run, calls, state, rows } = fixture()
  const open = { action: 'open', url: 'https://example.test/', background: true }
  const relative = { ...open, position: 'after', relativeTo: 't' }
  for (const relativeTo of ['', 'priv', 'shared', 'little', 'peek', 'missing', '__proto__', null]) assert.equal(run({ ...relative, relativeTo }), null)
  for (const position of ['beginning', 'end', 'unknown', null, undefined]) assert.equal(run({ ...relative, position }), null)
  for (const window of ['2', '3', '99']) assert.equal(run({ ...relative, window }), null)
  assert.equal(run({ ...open, position: 'before' }), null)
  assert.equal(run({ ...relative, location: 'pinned' }), null)
  assert.equal(run({ ...relative, space: 's2' }), null)
  assert.equal(run({ action: 'select', tab: 't', position: 'end' }), null)
  Object.assign(state.tabs.t, { spaceId: 'draft' })
  assert.equal(run(relative), null)
  Object.assign(state.tabs.t, { location: 'pinned', spaceId: 's2', folderId: 'f' })
  assert.equal(run(relative), null)
  assert.deepEqual(calls, [])
  state.folders.f = { id: 'f', spaceId: 's2', parentId: null, order: 1 }
  assert.deepEqual(run(relative), { window: '1', tab: 'new' })
  assert.deepEqual(calls.shift(), ['open', { spaceId: 's2', url: open.url, background: true, location: 'pinned', folderId: 'f' }])
  assert.deepEqual(calls.shift(), [{ spaceId: 's2', location: 'pinned', folderId: 'f', anchorId: 't', after: true, index: Number.MAX_SAFE_INTEGER }, 'new', 's2'])
  rows.shift()
  assert.equal(run(relative), null)
  assert.deepEqual(calls, [])
})

test('tab lists group Spaces and follow folded folders when they move', async () => {
  const { run, state, app, updates, change } = fixture()
  const pin = (id, order, folderId = null) => ({ ...state.tabs.t, spaceId: 's1', location: 'pinned', id, order, folderId })
  state.tabs.t.spaceId = 's2'
  state.tabs.t.location = 'pinned'
  Object.assign(state.tabs, { a: pin('a', 0), b: pin('b', 2), c: pin('c', 0, 'child') })
  state.folders.f = { id: 'f', spaceId: 's1', parentId: null, order: 1 }
  state.folders.child = { id: 'child', spaceId: 's1', parentId: 'f', order: 0 }
  assert.deepEqual(run({ action: 'list' })[0].tabs.map(t => t.id), ['a', 'c', 'b', 'internal', 'secret', 't'])
  state.folders.f.order = 3
  change({ set: {}, entries: { folders: state.folders } })
  await new Promise(resolve => setTimeout(resolve, 120))
  assert.deepEqual(updates[2][1].tabs.map(t => t.id), ['a', 'b', 'c', 'internal', 'secret', 't'])
  app.emit('will-quit')
})

test('MCP rejects malformed calls and never repeats an action after an uncertain reply', async () => {
  const { respond, createSession } = await import('../../../../scripts/openarc.mjs')
  const params = { name: 'openarc', arguments: { action: 'close', tab: 'fixture' } }
  const message = { jsonrpc: '2.0', method: 'tools/call', params }
  const sent = []
  const call = request => {
    sent.push(request)
    throw Error('Timed out')
  }
  for (const id of [false, null, 1.5, {}, [], Number.MAX_SAFE_INTEGER + 1]) {
    const reply = respond({ ...message, id }, call)
    assert.equal(reply.error?.code, -32600)
    assert.equal(reply.id, null)
  }
  assert.equal(respond(message, call), undefined)
  assert.equal(respond({ ...message, id: 0, result: {} }, call).error?.code, -32600)
  assert.equal(respond({ ...message, id: 0, params: { ...params, arguments: [] } }, call).error?.code, -32602)
  assert.deepEqual(sent, [])
  const session = createSession(call)
  assert.equal(session({ ...message, id: 0 }).result.isError, true)
  assert.equal(session({ ...message, id: 0 }).error.code, -32600)
  assert.equal(session({ ...message, id: '0' }).result.isError, true)
  assert.equal(session({ ...message, id: '0' }).error.code, -32600)
  assert.equal(createSession(call)({ ...message, id: 0 }).result.isError, true)
  assert.deepEqual(sent, [params.arguments, params.arguments, params.arguments])
})

test('invalid automation URLs never start the AppleScript sender', async () => {
  const { parse, perform, respond } = await import('../../../../scripts/openarc.mjs')
  let starts = 0
  const call = request => perform(request, () => {
    starts++
    return { status: 0, stdout: '{}' }
  })
  for (const url of ['file:///example', 'openarc://settings', 'https://private@example.test/', 'https://example.test/\nnext', 'invalid']) {
    for (const action of ['navigate', 'open', 'little', 'new-window']) {
      const args = parse([action, ...(action === 'navigate' ? ['fixture'] : []), url])
      assert.throws(() => call(args), /HTTP/)
      const reply = respond({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'openarc', arguments: args } }, call)
      assert.equal(reply.result.isError, true)
      assert.doesNotMatch(reply.result.content[0].text, /private|example\.test/)
    }
  }
  assert.equal(starts, 0)
  call(parse(['new-window']))
  call(parse(['open', 'https://bücher.test/path?q=%0A#section']))
  assert.equal(starts, 2)
})

test('CLI and MCP use a fixed command and transport values as data only', async () => {
  const { respond, parse, perform } = await import('../../../../scripts/openarc.mjs')
  const open = ['open', 'https://example.test/']
  for (const flag of ['before', 'after']) {
    assert.deepEqual(parse([...open, '--' + flag, 't']), { action: 'open', url: open[1], position: flag, relativeTo: 't' })
    assert.throws(() => perform({ action: 'open', url: open[1], position: flag }, assert.fail), /Invalid/)
  }
  for (const position of ['beginning', 'end']) {
    assert.equal(parse([...open, '--position', position]).position, position)
    assert.throws(() => perform({ action: 'open', url: open[1], position, relativeTo: 't' }, assert.fail), /Invalid/)
  }
  for (const args of [['--before'], ['--position', 'after'], ['--after', 'a', '--before', 'b'], ['--position', 'end', '--after', 'b']]) assert.throws(() => parse([...open, ...args]))
  assert.throws(() => perform({ action: 'select', tab: 't', position: 'end' }, assert.fail), /Invalid/)
  assert.deepEqual(parse(['new-window']), { action: 'new-window' })
  assert.deepEqual(parse(['new-window', 'https://example.test/']), { action: 'new-window', url: 'https://example.test/' })
  assert.throws(() => parse(['new-window', 'a', 'b']))
  const args = parse(['open', 'https://example.test/?text="%0Ahello', '--background', '--space', 's1'])
  perform(args, (path, argv, options) => {
    assert.equal(path, '/usr/bin/osascript')
    assert.equal(argv[1].includes('hello'), false)
    assert.deepEqual(JSON.parse(options.input), args)
    return { status: 0, stdout: '{}' }
  })
  assert.deepEqual(parse(['set-location', 't', 'topApp']), { action: 'set-location', tab: 't', location: 'topApp' })
  assert.deepEqual(parse(['open', 'https://example.test/', '--location', 'pinned']), { action: 'open', url: 'https://example.test/', location: 'pinned' })
  assert.throws(() => perform({ action: 'set-location', tab: 't', location: 'bad' }, assert.fail), /Invalid/)
  const header = { jsonrpc: '2.0', id: 1 }
  assert.equal(respond({ ...header, method: 'tools/list' }).result.tools[0].name, 'openarc')
  assert.equal(respond({ ...header, method: 'tools/call', params: { name: 'openarc', arguments: args } }, request => request).result.content[0].text, JSON.stringify(args))
  assert.throws(() => perform({ action: 'execute' }, assert.fail))
  assert.throws(() => perform({ action: 'close-window' }, assert.fail))
})

test('automation clients distinguish uncertain outcomes from refused requests without exposing a script reply', async () => {
  const { perform, respond } = await import('../../../../scripts/openarc.mjs')
  const args = { action: 'open', url: 'https://example.test/' }
  for (const [child, message] of [
    [{ status: null, error: { code: 'ETIMEDOUT' } }, /timed out.*before retrying/i],
    [{ status: 1, stderr: 'private (-1712)\n' }, /timed out.*before retrying/i],
    [{ status: 1, stderr: 'private (-1743)\n' }, /permission.*denied/i],
    [{ status: 1, stderr: 'private (-1744)\n' }, /consent.*required/i],
    [{ status: 1, stderr: 'private (-1708)\n' }, /rejected.*target/i],
    [{ status: 0, stdout: 'private text' }, /invalid reply/i],
    [{ status: 1, stderr: 'private' }, /request failed/i]
  ]) {
    let calls = 0
    const run = request => perform(request, () => { calls++; return child })
    const reply = respond({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'openarc', arguments: args } }, run)
    assert.equal(reply.result.isError, true)
    assert.equal(calls, 1)
    assert.match(reply.result.content[0].text, message)
    assert.doesNotMatch(reply.result.content[0].text, /private/)
  }
})

test('CLI help and MCP start through a symbolic link', () => {
  const tmp = mkdtempSync(join(tmpdir(), 'openarc-cli-'))
  try {
    const cli = join(tmp, 'openarc')
    symlinkSync(realpathSync('scripts/openarc.mjs'), cli)
    assert.match(execFileSync(process.execPath, [cli, '--help'], { encoding: 'utf8' }), /Usage:/)
    const input = [
      { jsonrpc: '2.0', id: 1, method: 'tools/list' },
      { jsonrpc: '2.0', method: 'notifications/initialized' },
      { jsonrpc: '2.0', id: 1, method: 'ping' },
      { jsonrpc: '2.0', id: '1', method: 'ping' }
    ].map(value => JSON.stringify(value)).join('\n') + '\n'
    const reply = execFileSync(process.execPath, [cli, 'mcp'], { input, encoding: 'utf8' })
    const lines = reply.trim().split('\n').map(line => JSON.parse(line))
    assert.equal(lines.length, 3)
    assert.equal(lines[0].result.tools[0].name, 'openarc')
    assert.equal(lines[1].error?.code, -32600)
    assert.deepEqual(lines[2], { jsonrpc: '2.0', id: '1', result: {} })
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
})

test('AppleScript dictionary compiles without launching a browser', { skip: process.platform !== 'darwin' }, () => {
  const tmp = mkdtempSync(join(tmpdir(), 'openarc-script-'))
  try {
    const app = join(tmp, 'DictionaryCheck.app')
    const contents = join(app, 'Contents')
    mkdirSync(join(contents, 'MacOS'), { recursive: true })
    mkdirSync(join(contents, 'Resources'))
    writeFileSync(join(contents, 'MacOS', 'NotExecutable'), '')
    writeFileSync(join(contents, 'Info.plist'), '<?xml version="1.0" encoding="UTF-8"?><plist version="1.0"><dict><key>CFBundleExecutable</key><string>NotExecutable</string><key>CFBundleIdentifier</key><string>com.openarc.fixture.dictionary</string><key>CFBundleName</key><string>DictionaryCheck</string><key>CFBundlePackageType</key><string>APPL</string><key>NSAppleScriptEnabled</key><true/><key>OSAScriptingDefinition</key><string>OpenArc.sdef</string></dict></plist>')
    copyFileSync('resources/OpenArc.sdef', join(contents, 'Resources', 'OpenArc.sdef'))
    const dictionary = readFileSync('resources/OpenArc.sdef', 'utf8')
    for (const key of ['index', 'visible', 'zoomed', 'minimized', 'location']) {
      assert.match(dictionary, new RegExp('<property name="' + key + '"[^>]*access="rw"'))
    }
    const input = `tell application ${JSON.stringify(app)}
      count of windows
      URL of active tab of window 1
      title of active space of window 1
      title of every space of window 1
      id of tabs of space 1 of window 1
      get {name, version, frontmost}
      set w to make new window with properties {mode:"normal", incognito:false}
      get {index, visible, zoomable, minimized, incognito} of w
      set index of w to 1
      set visible of w to false
      set visible of w to true
      set t to make new tab at end of tabs of w with properties {URL:"https://example.test/"}
      make new tab at after t with properties {URL:"https://example.test/next"}
      set location of t to "pinned"
      get location of t
      get URL of t
      select t
      close t
      select tab 1 of window 1
      set URL of active tab of window 1 to "https://example.test/"
      set t to active tab of window id "1"
      if id of t is not "expected" then error "Wrong tab selected"
      try
        set URL of t to "https://example.test/after-edit"
      on error number -1708
        return "rejected"
      end try
      focus space 1 of window 1
      go back tab 1 of window 1
      go forward tab 1 of window 1
      reload tab 1 of window 1
      stop tab 1 of window 1
      close tab 1 of window 1
      browser request "{}"
    end tell`
    execFileSync('/usr/bin/osacompile', ['-o', join(tmp, 'script.scpt'), '-'], { input })
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
})
