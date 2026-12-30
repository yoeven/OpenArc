// Only the guarded packaged launcher can supply this fresh profile. No live source or store downloads.
import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { assertTestProfile } from './test-profile.mjs'

export async function migrationJourney(profile, launch) {
  assertTestProfile(profile)
  const root = join(profile, 'home/Library/Application Support/ArcMod')
  const user = join(root, 'User Data')
  for (const dir of ['Default', 'Profile 1']) mkdirSync(join(user, dir), { recursive: true })
  const json = (path, content) => writeFileSync(path, JSON.stringify(content), { flag: 'wx', mode: 0o600 })
  json(join(user, 'Local State'), { profile: { info_cache: { Default: { name: 'Default' }, 'Profile 1': { name: 'Team' } } } })
  const extension = { from_webstore: true, location: 1, disable_reasons: [] }
  for (const dir of ['Default', 'Profile 1']) {
    json(join(user, dir, 'Preferences'), { extensions: { settings: {
      ['a'.repeat(32)]: extension, ['b'.repeat(32)]: { ...extension, location: 4 }
    } } })
  }
  const team = { custom: { _0: { directoryBasename: 'Profile 1' } } }
  const spaces = [{ id: 'home', title: 'Home' }, { id: 'work', title: 'Work', profile: team }, { id: 'research', title: 'Research', profile: team }]
  json(join(root, 'StorableSidebar.json'), { sidebar: { containers: [{ spaces: spaces.flatMap(s => [s.id, s]), items: [] }] } })
  const archivedAt = (Date.now() - 60_000) / 1000 - 978307200
  const url = 'https://archive.example.test/document'
  const items = spaces.flatMap(({ id, title }) => [id, {
    archivedAt, source: { space: { _0: id } }, reason: { manual: {} },
    sidebarItem: { id: 'item-' + id, title, data: { tab: { savedURL: url } } }
  }])
  json(join(root, 'StorableArchiveItems.json'), { version: 1, items })
  const source = 'arcmod'
  const read = (invoke, ...what) => invoke('app.import', { source, what })
  const verify = async (invoke, linked) => {
    const s = await invoke('state.get')
    assert.equal(s.profiles.length, 2)
    const teamId = s.profiles.find(p => p.arcModDirectory === 'Profile 1')?.id
    assert.ok(teamId && teamId !== s.profiles[0].id)
    assert.equal(s.archive.length, 3)
    for (const { title, id } of spaces) {
      const entry = s.archive.find(a => a.title === title)
      assert.equal(entry?.url, url)
      assert.equal(entry.profileId, id === 'home' ? s.profiles[0].id : teamId)
      if (linked) {
        const space = s.spaces.find(sp => sp.arcSpaceId === id)
        assert.equal(space?.profileId, entry.profileId)
        assert.equal(entry.spaceId, space.id)
      }
    }
    return s
  }
  await launch(1, async ({ invoke }) => {
    const preview = await invoke('app.importPreview', { source })
    assert.deepEqual([preview.profiles, preview.spaces, preview.archivedTabs, preview.extensions], [2, 3, 3, 2])
    const result = await read(invoke, 'archive', 'extensions')
    assert.ifError(result.error)
    assert.deepEqual([result.extensions, result.extensionsSkipped, result.extensionsFailed], [0, 2, 0])
    assert.equal(result.archivedTabs, 3, 'Same URL and time in separate Spaces')
    await verify(invoke, false)
  })
  await launch(2, async ({ invoke }) => {
    await verify(invoke, false)
    const sidebar = await read(invoke, 'bookmarks')
    assert.ifError(sidebar.error)
    await verify(invoke, true)
    const again = await read(invoke, 'archive')
    assert.equal(again.archivedTabs, 0)
  })
  await launch(3, async ({ invoke }) => {
    const s = await verify(invoke, true)
    const entry = s.archive.find(a => a.title === 'Research')
    const work = s.spaces.find(sp => sp.arcSpaceId === 'work')
    await invoke('space.activate', { spaceId: s.spaces.find(sp => sp.arcSpaceId === 'home').id })
    await invoke('archive.restore', { id: entry.id })
    assert.equal((await invoke('state.get')).archive.length, 3, 'Other profile cannot consume this entry')
    await invoke('space.activate', { spaceId: work.id })
    await invoke('archive.restore', { id: entry.id })
    const after = await invoke('state.get')
    const win = Object.values(after.windows)[0]
    assert.equal(after.archive.length, 2)
    assert.equal(win.activeSpaceId, entry.spaceId)
    assert.equal(after.tabs[win.focusedTabId].profileId, entry.profileId)
    assert.equal(after.tabs[win.focusedTabId].url, url)
  })
  console.log('Verified ArcMod profile and Space ownership, repeat import, isolated extension skips and archive restore across three launches')
}
