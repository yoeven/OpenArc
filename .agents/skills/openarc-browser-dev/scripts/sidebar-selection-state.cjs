// Exercise the renderer selection store without rendering thousands of tab rows.
const assert = require('node:assert/strict')
const { readFileSync } = require('node:fs')
const { createStore } = require('zustand/vanilla')
const ts = require('typescript')

const source = ts.transpileModule(readFileSync('src/renderer/src/lib/selection.ts', 'utf8'), {
  compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS }
}).outputText
const mocks = {
  zustand: { create(init) {
    const store = createStore(init)
    return Object.assign(selector => selector(store.getState()), store)
  } },
  './store': {
    useStore: { getState: () => ({ app: { tabs: { pane: { splitId: 'pair' } }, splits: { pair: { tabIds: ['first', 'pane'] } } } }) },
    activeTabIdOf: () => 'pane'
  }
}
const selection = {}
Function('exports', 'require', source)(selection, name => mocks[name] ?? {})
const { selectTab, useSelection, useRowSelection, clearSelection } = selection
const ids = ['first', 'folder', ...Array.from({ length: 4094 }, (_, i) => 'tab' + i)]
const rows = ids.map(id => ({
  dataset: id === 'first' ? { splitRow: id } : id === 'folder' ? { folderRow: id } : { tabRow: id },
  closest: () => null
}))
rows.splice(3, 0, { dataset: { tabRow: 'exiting' }, closest: () => true }, rows[2])
const row = { closest: () => ({ querySelectorAll: () => rows }) }
const selected = () => [...useSelection.getState().ids]

selectTab(ids.at(-1), true, row)
assert.equal(selected().length, ids.length, 'a repeated row must appear only once')
assert.deepEqual(selected(), ids)
assert.ok(useSelection.getState().ids instanceof Set, 'share one membership index across row selectors')
assert.ok(ids.every(useRowSelection))
assert.equal(useRowSelection('exiting'), false)
selectTab(ids[7], false, row)
assert.equal(useRowSelection(ids[7]), false)
selectTab('folder', true, row)
assert.deepEqual(selected(), ids.slice(1, 8))
clearSelection()
assert.equal(useRowSelection('first'), undefined)
assert.equal(useSelection.getState().anchor, null)
console.log('Large sidebar range, split anchor, visible order, toggle, reverse range and reset passed')
