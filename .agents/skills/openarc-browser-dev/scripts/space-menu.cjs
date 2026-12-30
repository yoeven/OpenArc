// Run via main-eval.mjs with a fresh isolated profile.
module.exports = async (require) => {
  const { app, Menu, webContents } = require('electron')
  if (!app.commandLine.hasSwitch('user-data-dir') || !process.env.OA_TEST_WINDOW) throw Error('must isolate')
  const shell = webContents.getAllWebContents().find((wc) => wc.getURL().includes('view=shell'))
  const invoke = (...args) => shell.executeJavaScript('window.openarc.invoke(...' + JSON.stringify(args) + ')')
  const menu = async () => {
    await new Promise((resolve) => setImmediate(resolve))
    const items = Menu.getApplicationMenu().items.find((item) => item.label === 'Spaces').submenu.items
    return items.filter((item) => /^Ctrl\+\d$/.test(item.accelerator))
  }
  const popup = Menu.prototype.popup
  let shown
  const deletable = async (spaceId) => {
    shown = undefined
    Menu.prototype.popup = function () { shown = this }
    try {
      await invoke('space.menu', { spaceId })
    } finally {
      Menu.prototype.popup = popup
    }
    return shown?.items.find((item) => item.label === 'Delete Space')?.enabled
  }
  const initial = await menu()
  const spaceId = await invoke('space.new', { name: 'Work' })
  const added = await menu()
  await invoke('space.update', { spaceId, name: 'Renamed' })
  const renamed = await menu()
  await invoke('space.reorder', { spaceId, index: 0 })
  const moved = await menu()
  await invoke('space.activate', { spaceId: (await invoke('state.get')).spaces[1].id })
  moved[0]?.click()
  const selected = (await invoke('state.get')).lastSession.activeSpaceId
  const withOther = await deletable(spaceId)
  await invoke('space.delete', { spaceId })
  const removed = await menu()
  // An unfinished New Space cannot replace the only other one.
  await invoke('command.run', { id: 'space.new' })
  const drafting = await invoke('state.get')
  const draft = drafting.spaces.find((space) => space.draft)
  const only = drafting.spaces.find((space) => !space.draft)
  const onlyEnabled = await deletable(only.id)
  await invoke('space.delete', { spaceId: only.id })
  const kept = (await invoke('state.get')).spaces.some((space) => space.id === only.id)
  const checks = {
    added: added.length === initial.length + 1 && added.at(-1).label.endsWith('Work'),
    renamed: renamed.at(-1)?.label.endsWith('Renamed'),
    reordered: moved[0]?.label.endsWith('Renamed') && selected === spaceId,
    removed: removed.length === initial.length && removed[0]?.label === initial[0]?.label,
    draftIsNoReplacement: drafting.spaces.length === 2 && !!draft && withOther === true && onlyEnabled === false && kept
  }
  return { checks, failed: Object.keys(checks).filter((k) => !checks[k]) }
}
