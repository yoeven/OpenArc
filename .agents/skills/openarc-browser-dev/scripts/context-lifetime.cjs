// Stale native menus must never edit or inspect a replacement document. No Electron process or real clipboard.
const assert = require('node:assert/strict')
const { EventEmitter } = require('node:events')
const { readFileSync } = require('node:fs')
const ts = require('typescript')
const source = readFileSync('src/main/contextMenu.ts', 'utf8')
const js = ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS } }).outputText

const address = 'https://first.example/path'
const link = 'https://target.example/link'
const calls = []
const record = name => () => calls.push(name)
const navigateTab = name => id => {
  assert.equal(id, 'tab')
  calls.push(name)
}
let popup
class Menu extends EventEmitter {
  static buildFromTemplate(items) {
    return Object.assign(new Menu(), { items })
  }
  append(item) { this.items.push(item) }
  popup() {
    this.emit('menu-will-show')
    popup = this
  }
}
class MenuItem {
  constructor(options) { Object.assign(this, options) }
}

const makeFrame = () => ({ isDestroyed: () => false, detached: false, executeJavaScript: async () => { calls.push('media') } })
const wc = Object.assign(new EventEmitter(), {
  mainFrame: makeFrame(),
  getURL: () => address,
  isDestroyed: () => false,
  isCrashed: () => false,
  session: { addWordToSpellCheckerDictionary: record('dictionary') },
  navigationHistory: { canGoForward: () => true },
  isDevToolsOpened: () => true
})
wc.focusedFrame = wc.mainFrame
for (const key of ['undo', 'redo', 'cut', 'copy', 'paste', 'pasteAndMatchStyle', 'selectAll', 'replaceMisspelling', 'downloadURL', 'copyImageAt', 'inspectElement']) wc[key] = record(key)
const view = { webContents: wc }
const tab = { profileId: 'profile', sharedTabId: 'row' }
const win = {
  id: 2, kind: 'main', state: {}, win: { isDestroyed: () => false }, isShowing: () => true,
  popupMenu(menu) { menu.popup() },
  openPeek: record('peek'),
  canAddSplit: id => id === tab.sharedTabId,
  openInSplit: (id, url) => {
    assert.equal(id, 'tab')
    assert.equal(url, link)
    calls.push('split')
  }
}
const modules = {
  electron: { app: {}, Menu, MenuItem },
  'node:util': require('node:util'),
  '@shared/urls': { isExternalDestination: () => false, isLikelyUrl: () => false, SEARCH_ENGINES: { google: { name: 'Google' } }, searchUrl: () => address },
  '@shared/translate': { translateLanguageName: () => 'English' },
  './translate': { translatable: () => true, translateTarget: () => 'en', translatePage: record('translate') },
  './linkCopy': { pageLink: url => url, linkAddress: url => url, copyText: (_win, text) => calls.push(text), highlightLink: (url, text) => url + '#' + text },
  './profiles': { extensionsFor: () => null, saveDownloadAs: (page, url, windowId) => {
    assert.equal(page, wc)
    assert.equal(windowId, win.id)
    calls.push('saveAs')
    page.downloadURL(url)
  } },
  './pageOutput': { printPage: record('print'), savePage: record('save') },
  './store': { store: { state: { settings: { searchEngine: 'google' } } } },
  './tabs': { tabs: { get: () => tab, rowId: id => id === 'tab' ? tab.sharedTabId : id, view: () => view, canGoBack: () => true, back: navigateTab('back'), forward: navigateTab('forward'), reload: navigateTab('reload') } },
  './windows': { windows: { forTab: () => win } }
}
const api = {}
new Function('exports', 'require', js)(api, id => modules[id])
const listenerCount = () => wc.listenerCount('did-start-navigation')
const baseline = listenerCount()
const context = (overrides = {}) => {
  const params = {
    x: 1, y: 2, frame: wc.mainFrame, pageURL: address, selectionText: '', linkURL: '', srcURL: '',
    mediaType: 'none', mediaFlags: {}, editFlags: {}, ...overrides
  }
  popup = undefined
  api.showContextMenu('tab', wc, params)
  const menu = popup
  assert.ok(menu)
  assert.equal(listenerCount(), baseline + 1)
  const click = (...labels) => {
    for (const label of labels) {
      const item = menu.items.find(item => item.label === label)
      assert.equal(typeof item?.click, 'function', label)
      if (label === 'Open Link in Split View') assert.equal(item.enabled, true, 'Split eligibility belongs to the shared sidebar row')
      item.click()
    }
  }
  const close = () => {
    menu.emit('menu-will-close')
    assert.equal(listenerCount(), baseline)
  }
  return { click, close, params }
}
const navigate = (frame = wc.mainFrame, isSameDocument = false) =>
  wc.emit('did-start-navigation', { frame, isSameDocument, isMainFrame: frame === wc.mainFrame })

const cases = [
  [{}, ['Back', 'Forward', 'Reload', 'Save As…', 'Print…', 'Translate to English', 'Inspect'], ['back', 'forward', 'reload', 'save', 'print', 'translate', 'inspectElement']],
  [{ isEditable: true }, ['Cut', 'Copy', 'Paste', 'Paste and Match Style', 'Undo', 'Redo', 'Select All'], ['cut', 'copy', 'paste', 'pasteAndMatchStyle', 'undo', 'redo', 'selectAll']],
  [{ isEditable: true, misspelledWord: 'hed', dictionarySuggestions: ['head'] }, ['head', 'Add to Dictionary'], ['replaceMisspelling', 'dictionary']],
  [{ mediaType: 'video', srcURL: link }, ['Loop', 'Show Controls', 'Picture in Picture', 'Save Video As…'], ['media', 'media', 'media', 'saveAs', 'downloadURL']],
  [{ mediaType: 'image', srcURL: link }, ['Copy Image', 'Save Image As…'], ['copyImageAt', 'saveAs', 'downloadURL']],
  [{ linkURL: link }, ['Peek Link', 'Open Link in Split View', 'Save Link As…'], ['peek', 'split', 'saveAs', 'downloadURL']],
  [{ selectionText: 'selected' }, ['Copy', 'Print…'], ['copy', 'print']]
]
for (const [params, labels, expected] of cases) {
  const menu = context(params)
  navigate(makeFrame())
  navigate(wc.mainFrame, true)
  menu.click(...labels)
  assert.deepEqual(calls.splice(0), expected)
  navigate()
  menu.click(...labels)
  assert.deepEqual(calls.splice(0), [], 'Same-URL reload invalidated ' + labels)
  menu.close()
}

const child = makeFrame()
for (const [from, to] of [[wc.mainFrame, child], [child, wc.mainFrame], [child, null]]) {
  wc.focusedFrame = from
  const edit = context({ frame: from, isEditable: true })
  wc.focusedFrame = to
  edit.click('Paste', 'Paste and Match Style', 'Cut', 'Copy', 'Select All', 'Undo', 'Redo')
  assert.deepEqual(calls.splice(0), [], 'Edits followed a focus change')
  edit.close()
}
wc.focusedFrame = child
const spell = context({ frame: child, isEditable: true, misspelledWord: 'hed', dictionarySuggestions: ['head'] })
spell.click('head', 'Undo')
assert.deepEqual(calls.splice(0), ['replaceMisspelling', 'undo'])
wc.focusedFrame = wc.mainFrame
spell.click('head')
assert.deepEqual(calls.splice(0), [], 'Correction followed a focus change')
spell.close()

for (const [object, key, stale] of [
  [wc, 'isDestroyed', () => true], [wc, 'isCrashed', () => true],
  [wc, 'mainFrame', makeFrame()], [wc, 'getURL', () => link],
  [view, 'webContents', {}], [win.win, 'isDestroyed', () => true], [win, 'isShowing', () => false]
]) {
  const menu = context({ isEditable: true })
  const original = object[key]
  object[key] = stale
  menu.click('Paste', 'Cut', 'Inspect')
  assert.deepEqual(calls.splice(0), [], 'Stale ' + key)
  object[key] = original
  menu.close()
}
for (const update of [m => navigate(m.params.frame), m => { m.params.frame.detached = true }, m => { m.params.frame = null }]) {
  const menu = context({ isEditable: true, frame: makeFrame() })
  update(menu)
  menu.click('Paste', 'Inspect')
  assert.deepEqual(calls.splice(0), [])
  menu.close()
}
const captured = context({ linkURL: link, linkText: 'Read more', selectionText: 'passage' })
wc.focusedFrame = child
captured.click('Copy')
assert.deepEqual(calls, [], 'Text copy followed a focus change')
navigate()
captured.click('Copy Link Address', 'Copy Link Text', 'Copy Link to Highlight')
assert.deepEqual(calls, [link, 'Read more', address + '#passage'])
captured.close()
wc.focusedFrame = wc.mainFrame
for (let i = 0; i < 150; i++) context().close()
console.log('Page, edit, spelling, selection, link, media and inspect menu actions verified across reload, focus changes, frame replacement and 150 cleanup cycles')
