// Run via main-eval.mjs in an empty, isolated profile.
module.exports = async (require, dir) => {
  const { app, webContents } = require('electron')
  if (!app.commandLine.hasSwitch('user-data-dir') || !process.env.OA_TEST_WINDOW) throw Error('must isolate')
  const shell = webContents.getAllWebContents().find((wc) => wc.getURL().includes('view=shell'))
  const invoke = (...args) => shell.executeJavaScript('window.openarc.invoke(...' + JSON.stringify(args) + ')')
  const state = () => invoke('state.get')
  const win = async () => Object.values((await state()).windows)[0]
  if (Object.keys((await state()).tabs).length) throw Error('must start blank')
  const checks = {}
  const home = (await win()).activeSpaceId
  const add = async (name) => {
    const tabId = await invoke('tab.new', { url: 'openarc://settings/#' + name })
    await invoke('tab.rename', { tabId, title: name })
    return tabId
  }
  const close = async (tabId) => {
    await invoke('tab.close', { tabId })
    for (let i = 0; i < 50 && (await state()).tabs[tabId]; i++) await new Promise((done) => setTimeout(done, 40))
    if ((await state()).tabs[tabId]) throw Error('close failed')
    return (await state()).archive[0].id
  }
  const reopen = () => invoke('tab.reopenClosed')
  const keep = await add('Keep')
  const removed = await add('Removed')
  await invoke('archive.delete', { id: await close(removed) })
  await reopen()
  checks.forgotten = !(await state()).tabs[removed]
  await invoke('tab.undo')
  checks.undo = !(await state()).tabs[removed]
  const library = await add('Library')
  await invoke('archive.restore', { id: await close(library) })
  await reopen()
  const restored = await state()
  checks.library = restored.tabs[library]?.customTitle === 'Library' && Object.values(restored.tabs).filter((t) => t.url.endsWith('#Library')).length === 1
  const first = await add('First')
  const second = await add('Second')
  await invoke('split.add', { tabId: first, withTabId: second })
  await invoke('tab.focusPane', { tabId: second })
  const other = await invoke('space.new', { name: 'Other' })
  await invoke('space.activate', { spaceId: home })
  checks.focus = (await win()).focusedTabId === second
  const fromDefault = await add('FromDefault')
  await close(fromDefault)
  const work = await invoke('profile.new', { name: 'Work' })
  await invoke('space.new', { name: 'Work', profileId: work })
  await invoke('command.run', { id: 'tab.undo' })
  checks.undoProfile = (await win()).profileId === work && !(await state()).tabs[fromDefault]
  await add('OtherProfile')
  await reopen()
  checks.profile = (await win()).profileId === work && !(await state()).tabs[fromDefault]
  await invoke('space.activate', { spaceId: home })
  await reopen()
  checks.retained = (await win()).focusedTabId === fromDefault
  await invoke('tab.activate', { tabId: keep })
  await invoke('space.activate', { spaceId: other })
  await invoke('tab.moveToSpace', { tabId: keep, spaceId: other })
  await invoke('space.activate', { spaceId: home })
  checks.moved = (await win()).activeTabBySpace[home] !== keep
  await close(await add('FindMeOther'))
  await close(await add('FindMeDuplicate'))
  await close(await add('FindMeDuplicate'))
  const rows = await invoke('search.query', { text: 'FindMe' })
  checks.unique = rows.some((r) => r.title === 'FindMeOther') && rows.filter((r) => r.title === 'FindMeDuplicate').length === 1
  await invoke('archive.delete', { all: true })
  await reopen()
  checks.clear = !(await state()).archive.length && !Object.values((await state()).tabs).some((t) => t.customTitle?.startsWith('FindMe'))
  await invoke('settings.update', { openExternalLinksInLittleArc: false })
  const name = 'open test.xhtml'
  const path = require('node:path').join(dir, name)
  require('node:fs').writeFileSync(path, '<html xmlns="http://www.w3.org/1999/xhtml"><head><title>Launch test</title></head></html>')
  const count = Object.keys((await state()).tabs).length
  app.emit('second-instance', {}, ['OpenArc', '--log-file=ignore.pdf', name], dir)
  await new Promise((done) => setTimeout(done, 500))
  const launched = Object.values((await state()).tabs)
  checks.launchArgs = launched.length === count + 1 && launched.some(t => t.url === require('node:url').pathToFileURL(path).href)
  return { checks, failed: Object.keys(checks).filter((key) => !checks[key]) }
}
