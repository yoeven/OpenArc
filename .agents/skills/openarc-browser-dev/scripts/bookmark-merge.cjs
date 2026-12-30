// Real bookmark merge with in-memory sidebar rows. No browser files or macOS commands.
const assert = require('node:assert/strict')
const ts = require('typescript')
const source = require('node:fs').readFileSync('src/main/importers.ts', 'utf8') + '\nexport { addBookmarks }'
const js = ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS } }).outputText
let serial = 0
const uid = () => String(++serial)
const state = { folders: {}, tabs: {} }
const mocks = {
  electron: { app: { commandLine: { hasSwitch: () => false }, getPath: () => '/unused' } },
  'node:path': require('node:path'),
  './store': {
    store: { action: fn => fn(), update: fn => fn(state) },
    uid, newTab: fields => ({ id: uid(), windowScope: null, ...fields })
  }
}
const importer = {}
new Function('exports', 'require', js)(importer, id => mocks[id] ?? {})
const label = 'Imported from Chrome'
const add = (nodes, key = 'chrome:Default', space = 'one', name = label) => importer.addBookmarks(nodes, space, 'default', name, key)
const folders = () => Object.values(state.folders)
const pins = folder => Object.values(state.tabs).filter(tab => tab.folderId === folder.id)
const folder = (name, children, guid) => ({ type: 'folder', name, children, guid })
const link = url => ({ type: 'url', name: 'Bookmark', url })
const site = link('https://site.test/')
const empty = folder('Empty', [link('file:///unused')])
const links = folder('Links', [site, link('https://SITE.test:443')], 'links')
const bar = folder('Bar', [empty, links, site], 'bar')
const local = { id: 'local', parentId: null, name: label, spaceId: 'one', open: true, order: 5 }
state.folders.local = local
assert.equal(add([empty]), 0)
assert.deepEqual(folders(), [local])
assert.equal(add([bar]), 2, 'Deduplicate canonical URLs only within their destination folder')
assert.equal(folders().length, 3)
const root = folders().find(f => f !== local && f.parentId === null)
const child = folders().find(f => f.parentId === root.id)
assert.ok(root.order > local.order)
assert.equal(child.name, 'Links')
assert.equal(pins(root).length, 1)
Object.assign(root, { name: 'Renamed root', open: true })
Object.assign(child, { name: 'Renamed links', open: true })
Object.assign(pins(child)[0], { customTitle: 'Local title', url: 'https://site.test/chapter', order: 12 })
const before = structuredClone(state)
links.name = 'Changed at source'
assert.equal(add([bar], 'chrome:Default', 'one', 'Changed profile name'), 0)
assert.deepEqual(state, before)

links.children.push(link('https://site.test/#new'))
const other = folder('Other', [site], 'other')
assert.equal(add([other, bar]), 2, 'Keep the original flattened bar when another root appears')
assert.equal(pins(child)[1].order, 13)
assert.equal(folders().length, 4)
assert.equal(add([other]), 0, 'Keep a wrapped folder when it becomes the only root')
assert.equal(add([other, bar]), 0)
assert.equal(add([bar], 'chrome:Profile 1'), 3)
assert.equal(add([bar], 'brave:Default'), 3)
assert.equal(add([bar], 'chrome:Default', 'two'), 3)

const safari = [folder('List', [site]), folder('List', [site])]
assert.equal(add(safari, 'safari'), 2)
const lists = folders().filter(f => f.name === 'List')
assert.equal(lists.length, 2)
lists[1].name = 'Local list'
safari[1].children.push(link('https://next.test/'))
assert.equal(add(safari, 'safari'), 1)
assert.deepEqual(lists.map(f => pins(f).length), [1, 2])
assert.equal(add(safari, 'safari'), 0)

const nested = folder('Bar', [folder('Notes', [site])])
const sibling = folder('Notes', [link('https://elsewhere.test/')])
assert.equal(add([nested], 'edge:Default'), 1)
assert.equal(add([sibling, nested], 'edge:Default'), 1)
assert.equal(add([nested, sibling], 'edge:Default'), 0)
assert.deepEqual(folders().filter(f => f.name === 'Notes').map(f => pins(f).length), [1, 1])

const saved = (name, guid) => ({ ...link('https://' + name + '.test/'), guid })
const work = folder('Work', [saved('mail', 'g1'), saved('docs', 'g2')], 'work')
const shared = folder('Shared', [saved('wiki', 'g3')], 'shared')
const visible = () => Object.values(state.tabs).filter(tab => /mail|docs|wiki/.test(tab.url)).length
assert.equal(add([work, shared], 'chrome:Moves', 'moves'), 3)
const [mail, docs, wiki] = ['mail', 'docs', 'wiki'].map(name => Object.values(state.tabs).find(tab => tab.url.includes(name)))
Object.assign(mail, { folderId: null })
Object.assign(docs, { spaceId: null, folderId: null, location: 'favorite' })
Object.assign(wiki, { spaceId: 'elsewhere', folderId: null })
assert.equal(add([work, shared], 'chrome:Moves', 'moves'), 0, 'Do not add a pin again after it moves to another folder, Favorites or Space')
work.children.push(saved('new', 'g4'))
assert.equal(add([work, shared], 'chrome:Moves', 'moves'), 1)
assert.equal(visible(), 3)
assert.equal(add([work, shared], 'chrome:Moves', 'first-import'), 4, 'A Space without this import still gets every bookmark')
assert.equal(add([work, shared], 'brave:Moves', 'moves'), 4, 'Another source keeps its own copies')

const older = folder('Older', [link('https://older.test/')], 'older')
assert.equal(add([older], 'chrome:Older', 'older'), 1)
older.children[0].guid = 'g5'
assert.equal(add([older], 'chrome:Older', 'older'), 0)
Object.values(state.tabs).find(tab => tab.url === 'https://older.test/').folderId = null
assert.equal(add([older], 'chrome:Older', 'older'), 0, 'Recognize a pin from an earlier import after it has been matched once')
console.log('Passed bookmark retries, moved pins, local renames, visited pins, folder layout, order, empty branches, source profiles and Spaces')
