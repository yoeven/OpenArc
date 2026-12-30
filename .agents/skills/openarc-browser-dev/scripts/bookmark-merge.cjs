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
const add = (nodes, key = 'chrome:Default', space = 'one', favicon) => importer.addBookmarks(nodes, space, 'default', key, favicon)
const folders = (space = 'one') => Object.values(state.folders).filter(f => f.spaceId === space)
const pins = (folderId = null, space = 'one') => Object.values(state.tabs).filter(tab => tab.folderId === folderId && tab.spaceId === space && tab.location === 'pinned').sort((a, b) => a.order - b.order)
const urls = (...args) => pins(...args).map(tab => new URL(tab.url).hostname.split('.')[0])
const folder = (name, children, guid, bar) => ({ type: 'folder', name, children, guid, bar })
const link = url => ({ type: 'url', name: 'Bookmark', url })
const site = link('https://site.test/')
const empty = folder('Empty', [link('file:///unused')])
const links = folder('Links', [site, link('https://SITE.test:443')], 'links')
const bar = folder('Bar', [empty, links, site], 'bar', true)
const local = { id: 'local', parentId: null, name: 'Local', spaceId: 'one', open: true, order: 5 }
state.folders.local = local
assert.equal(add([empty]), 0)
assert.deepEqual(folders(), [local])
assert.equal(add([bar]), 2, 'Deduplicate canonical URLs only within their destination folder')
assert.equal(folders().length, 2, 'The bar opens out into the pinned section instead of a folder')
const child = folders().find(f => f !== local)
assert.deepEqual([child.name, child.parentId, child.open], ['Links', null, false])
assert.ok(child.order > local.order)
assert.equal(pins().length, 1)
assert.ok(pins()[0].order > child.order, 'Keep the order of folders and bookmarks')
Object.assign(child, { name: 'Renamed links', open: true })
Object.assign(pins(child.id)[0], { customTitle: 'Local title', url: 'https://site.test/chapter', order: 12 })
const before = structuredClone(state)
links.name = 'Changed at source'
assert.equal(add([bar]), 0)
assert.deepEqual(state, before)

links.children.push(link('https://site.test/#new'))
const other = folder('Other', [site], 'other')
assert.equal(add([other, bar]), 2, 'Other bookmarks keep their own folder')
assert.equal(pins(child.id)[1].order, 13)
assert.equal(folders().length, 3)
assert.equal(add([other]), 0, 'Keep a folder when it becomes the only root')
assert.equal(add([other, bar]), 0)
assert.equal(add([bar], 'brave:Default', 'brave'), 3)
assert.equal(add([bar], 'chrome:Default', 'two'), 3)

// A Space's own pin is reused, whichever browser the bookmark comes from.
state.tabs.own = { id: 'own', windowScope: null, profileId: 'default', spaceId: 'own', location: 'pinned', folderId: null, order: 0, url: 'https://own.test/', customTitle: 'Mine' }
assert.equal(add([folder('Bar', [{ ...link('https://own.test/'), guid: 'own' }], 'bar', true)], 'chrome:Default', 'own'), 0)
assert.deepEqual([state.tabs.own.customTitle, state.tabs.own.arcItemId], ['Mine', 'chrome:Default/own'])

const safari = [folder('List', [site]), folder('List', [site])]
assert.equal(add(safari, 'safari', 'safari'), 2)
const lists = folders('safari')
assert.deepEqual(lists.map(f => [f.name, f.parentId]), [['List', null], ['List', null]])
lists[1].name = 'Local list'
safari[1].children.push(link('https://next.test/'))
assert.equal(add(safari, 'safari', 'safari'), 1)
assert.deepEqual(lists.map(f => pins(f.id, 'safari').length), [1, 2])
assert.equal(add(safari, 'safari', 'safari'), 0)

// A browser with nothing in its bar fills it later. The first root stays opened out.
const loose = folder('Other', [folder('Notes', [site], 'notes-a'), { ...link('https://loose.test/'), guid: 'loose' }])
const later = folder('Bar', [folder('Notes', [link('https://elsewhere.test/')], 'notes-b')], undefined, true)
assert.equal(add([loose], 'edge:Default', 'edge'), 2)
assert.deepEqual(urls(null, 'edge'), ['loose'])
loose.children.push({ ...link('https://extra.test/'), guid: 'extra' })
assert.equal(add([later, loose], 'edge:Default', 'edge'), 2)
assert.deepEqual(urls(null, 'edge'), ['loose', 'extra'])
assert.ok(folders('edge').every(f => f.name === 'Notes' && f.parentId === null))
assert.equal(add([later, loose], 'edge:Default', 'edge'), 0)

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
assert.equal(add([work, shared], 'brave:Moves', 'other-source'), 4, 'Another source keeps its own copies')

const older = folder('Older', [link('https://older.test/')], 'older')
assert.equal(add([older], 'chrome:Older', 'older'), 1)
older.children[0].guid = 'g5'
assert.equal(add([older], 'chrome:Older', 'older'), 0)
assert.equal(Object.values(state.tabs).find(tab => tab.url === 'https://older.test/').arcItemId, 'chrome:Older/g5')

// Earlier versions put everything in one folder, with the bar as a folder of its own when other roots had bookmarks.
const legacy = (space, key, fields = {}) => {
  const row = (id, more) => { state.folders[space + id] = { id: space + id, spaceId: space, open: false, ...more } }
  const pin = (id, folderId, order, guid) => { state.tabs[space + id] = { id: space + id, windowScope: null, profileId: 'default', spaceId: space, location: 'pinned', folderId: folderId && space + folderId, order, url: 'https://' + id + '.test/', savedUrl: 'https://' + id + '.test/', arcItemId: guid && key + '/' + guid } }
  pin('first', null, 0)
  row('wrapper', { name: 'Imported from Chrome · Work', parentId: null, order: 1, importSource: key, ...fields })
  pin('last', null, 2)
  row('bar', { name: 'Bar', parentId: space + 'wrapper', order: 0, importSource: key + '/0/root:id:bar' })
  row('other', { name: 'Other', parentId: space + 'wrapper', order: 1, importSource: key + '/0/root:id:other' })
  row('team', { name: 'My team', parentId: space + 'bar', order: 1, importSource: key + '/0/id:team' })
  pin('one', 'bar', 0, 'b1')
  pin('two', 'team', 0, 'b2')
  pin('three', 'other', 0, 'b3')
}
const filed = [folder('Bar', [saved('one', 'b1'), folder('Team', [saved('two', 'b2'), saved('four', 'b4')], 'team')], 'bar', true), folder('Other', [saved('three', 'b3')], 'other')]
const key = 'chrome:Profile 2'
legacy('old', key)
assert.equal(add(filed, key, 'old'), 1)
const rows = space => [...pins(null, space), ...folders(space).filter(f => !f.parentId)].sort((a, b) => a.order - b.order).map(row => row.name ?? new URL(row.url).hostname.split('.')[0])
assert.deepEqual(rows('old'), ['first', 'one', 'My team', 'Other', 'last'], 'The old folder opens out where it was')
assert.deepEqual(urls('oldteam', 'old'), ['two', 'four'])
assert.equal(add(filed, key, 'old'), 0)
assert.equal(folders('old').length, 2)
legacy('kept', 'chrome:Kept', { name: 'My bookmarks' })
assert.equal(add(filed, 'chrome:Kept', 'kept'), 1)
assert.deepEqual(rows('kept'), ['first', 'My bookmarks', 'last'], 'A renamed folder belongs to the user')
assert.deepEqual(urls('keptteam', 'kept'), ['two', 'four'])

assert.equal(add([folder('Bar', [saved('icon', 'i1')], 'bar', true)], 'chrome:Icons', 'icons', url => 'icon:' + url), 1)
assert.equal(pins(null, 'icons')[0].favicon, 'icon:https://icon.test/')
console.log('Passed top-level pins, bookmark retries, moved pins, local renames, visited pins, order, empty branches, earlier folders, source profiles and Spaces')
