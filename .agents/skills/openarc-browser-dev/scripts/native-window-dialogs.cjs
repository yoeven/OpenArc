// Cancel only real sheets in a disposable process. Simulate affirmative results separately.
const until = require('./wait-for-startup.cjs')
const { join } = require('node:path')

module.exports = async (req, dir) => {
  const { app, BaseWindow, BrowserWindow, dialog, Menu, webContents } = req('electron')
  const native = globalThis.__testSheets
  delete globalThis.__testSheets
  const flags = app.commandLine
  if (process.platform !== 'darwin' || app.isPackaged || process.env.OA_TEST_WINDOW !== 'desktop' || !native ||
      !['oa-isolated-test', 'use-mock-keychain', 'disable-background-networking'].every(k => flags.hasSwitch(k)) ||
      flags.getSwitchValue('proxy-server') !== 'http://127.0.0.1:1' || flags.getSwitchValue('user-data-dir') !== join(dir, 'profile')) throw Error('Use the isolated loopback runner')
  const respond = req(join(dir, 'prompt-test.node'))
  const shell = webContents.getAllWebContents().find(w => w.getURL().includes('view=shell'))
  const invoke = (wc, ...args) => wc.executeJavaScript('window.openarc.invoke(...' + JSON.stringify(args) + ')')
  const state = () => invoke(shell, 'state.get')
  const initial = await state()
  if (!shell.isAudioMuted() || Object.keys(initial.windows).length !== 1 || Object.keys(initial.tabs).length) throw Error('Use one blank test window')
  const owner = wc => BaseWindow.getAllWindows().find(w => w.contentView.children.some(v => v.webContents === wc))
  const first = owner(shell)
  await invoke(shell, 'command.run', { id: 'window.new' })
  const secondShell = await until('second shell', () => webContents.getAllWebContents().find(w => w !== shell && w.getURL().includes('view=shell') && !w.isLoading() && owner(w)))
  const second = owner(secondShell)
  const spaceId = await invoke(secondShell, 'space.new', { name: 'Disposable' })
  const space = async () => (await state()).spaces.find(s => s.id === spaceId)
  const url = 'openarc://browser-settings/downloads'
  await invoke(secondShell, 'tab.new', { url })
  const page = await until('second Settings tab', () => webContents.getAllWebContents().find(w => w.getURL() === url && !w.isLoading() && owner(w) === second))
  const original = { showOpenDialog: dialog.showOpenDialog, showSaveDialog: dialog.showSaveDialog, showMessageBox: dialog.showMessageBox }
  const popup = Menu.prototype.popup
  const checks = {}
  let remove
  Menu.prototype.popup = function (options) {
    if (options?.window === second) remove = this.items.find(i => i.label === 'Delete Space')
    options?.callback?.()
  }
  const deleteSpace = async (id = spaceId) => {
    remove = null
    await invoke(secondShell, 'space.menu', { spaceId: id })
    if (!remove?.enabled) throw Error('Missing second window Space menu')
    return remove.click()
  }
  const cancel = async (label, kind, expected, action) => {
    const method = { open: 'showOpenDialog', save: 'showSaveDialog', confirm: 'showMessageBox' }[kind]
    const cancelled = { canceled: true, filePaths: [], response: 1 }
    let called = false
    dialog[method] = async (parent, options) => {
      called = true
      checks[label + 'Parent'] = parent === expected && parent !== first
      if (!checks[label + 'Parent']) return cancelled
      const result = native[kind](parent, options)
      const number = await until(label + ' sheet', () => respond(kind === 'confirm' ? 'CancelDelete' : 'CancelSave'))
      checks[label + 'Sheet'] = number === Number(expected.getMediaSourceId().split(':')[1])
      const answer = await result
      checks[label + 'Cancel'] = kind === 'confirm' ? answer.response === 1 : answer.canceled
      return cancelled
    }
    try {
      await action()
      if (!called) throw Error('Missing ' + label)
    } finally {
      dialog[method] = original[method]
    }
  }
  const settings = async (label, parent, wc) => {
    await cancel(label + 'Downloads', 'open', parent, () => invoke(wc, 'settings.chooseDownloadPath'))
    await cancel(label + 'Export', 'save', parent, () => invoke(wc, 'app.exportData'))
  }
  try {
    first.emit('focus')
    await settings('tab', second, page)
    await cancel('delete', 'confirm', second, deleteSpace)
    checks.cancelled = !!await space() && (await state()).settings.downloadPath === initial.settings.downloadPath
    for (const label of ['Close Tab', 'Close Window']) {
      await invoke(secondShell, 'settings.open', { section: 'profiles' })
      const prefs = await until('Preferences', () => BrowserWindow.getAllWindows().find(w => w.webContents.getURL().startsWith('openarc://settings/') && !w.webContents.isLoading()))
      if (label === 'Close Tab') await settings('prefs', prefs, prefs.webContents)
      second.emit('focus')
      const file = Menu.getApplicationMenu().items.find(i => i.label === 'File').submenu
      file.items.find(i => i.label === label).click({}, prefs, prefs.webContents)
      await until(label + ' closes only Preferences', () => prefs.isDestroyed())
      checks[label] = !first.isDestroyed() && !second.isDestroyed() && !page.isDestroyed() && owner(page) === second
    }
    const folder = join(dir, 'download-folder')
    const fs = req('node:fs')
    fs.mkdirSync(folder)
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [folder] })
    checks.choose = await invoke(page, 'settings.chooseDownloadPath') === folder && (await state()).settings.downloadPath === folder
    const exportFile = join(dir, 'fixture.json')
    dialog.showSaveDialog = async () => ({ canceled: false, filePath: exportFile })
    checks.exported = await invoke(page, 'app.exportData') && JSON.parse(fs.readFileSync(exportFile, 'utf8')).state.spaces.some(s => s.id === spaceId)
    const disposable = await invoke(secondShell, 'space.new', { name: 'Remove only this Space' })
    dialog.showMessageBox = async () => ({ response: 0 })
    await deleteSpace(disposable)
    await until('approved deletion', async () => !(await state()).spaces.some(s => s.id === disposable))
    checks.approved = !!await space() && (await state()).windows[first.id].activeSpaceId === initial.windows[first.id].activeSpaceId
    await invoke(secondShell, 'space.activate', { spaceId })
    await until('restored Settings page', () => owner(page) === second)
    let answer
    dialog.showMessageBox = () => new Promise(resolve => { answer = resolve })
    const pending = deleteSpace()
    await until('Space confirmation', () => answer)
    await invoke(shell, 'space.update', { spaceId, name: 'Renamed elsewhere' })
    answer({ response: 0 })
    await pending
    checks.staleName = (await space())?.name === 'Renamed elsewhere'
    if (checks.staleName) {
      let open, save
      const output = join(dir, 'late-export.json')
      dialog.showOpenDialog = () => new Promise(resolve => { open = resolve })
      dialog.showSaveDialog = () => new Promise(resolve => { save = resolve })
      for (const name of ['app.exportData', 'settings.chooseDownloadPath']) void invoke(page, name).catch(() => {})
      answer = null
      const deletion = deleteSpace()
      await until('pending dialogs', () => open && save && answer)
      second.close()
      await until('closed parent', () => second.isDestroyed())
      open({ canceled: false, filePaths: [dir] })
      save({ canceled: false, filePath: output })
      answer({ response: 0 })
      await deletion
      await new Promise(resolve => setTimeout(resolve, 200))
      checks.closedDownload = (await state()).settings.downloadPath === folder
      checks.closedExport = !fs.existsSync(output)
      checks.closedDelete = !!await space() && !first.isDestroyed()
    }
    return { checks, failed: Object.keys(checks).filter(k => !checks[k]) }
  } finally {
    Object.assign(dialog, original)
    Menu.prototype.popup = popup
  }
}
