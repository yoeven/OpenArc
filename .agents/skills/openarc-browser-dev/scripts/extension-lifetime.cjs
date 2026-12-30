// Exercise a real extension and the same browser window across disposable profiles.
module.exports = async (req, dir) => {
  const { app, BaseWindow, session, webContents } = req('electron')
  if (app.isPackaged || !app.commandLine.hasSwitch('user-data-dir') || !process.env.OA_TEST_WINDOW) throw Error('Requires an isolated development instance')
  const fs = req('node:fs')
  const shell = webContents.getAllWebContents().find(w => w.getURL().includes('view=shell'))
  const win = BaseWindow.getAllWindows().find(w => w.contentView.children.some(v => v.webContents === shell))
  const act = (...args) => shell.executeJavaScript('window.openarc.invoke(...' + JSON.stringify(args) + ')')
  const state = () => act('state.get')
  const initial = await state()
  if (initial.profiles.length !== 1 || Object.keys(initial.tabs).length) throw Error('Start in a fresh profile')
  const wait = ms => new Promise(resolve => setTimeout(resolve, ms))
  const folder = dir + '/watch-tabs'
  fs.mkdirSync(folder)
  fs.writeFileSync(folder + '/manifest.json', JSON.stringify({ manifest_version: 3, name: 'Lifecycle', version: '1', permissions: ['tabs'] }))
  fs.writeFileSync(folder + '/page.html', '<title>Lifecycle</title>')
  const counters = () => ['focus', 'blur', 'resized', 'resize', 'closed'].map(event => win.listenerCount(event))
  const open = async profile => {
    const ses = session.fromPartition(profile.partition)
    const ext = await ses.extensions.loadExtension(folder)
    const id = await act('tab.new', { url: ext.url + 'page.html' })
    const wc = webContents.fromId((await state()).tabs[id].webContentsId)
    for (let i = 0; i < 80 && wc.getTitle() !== 'Lifecycle'; i++) await wait(50)
    const query = () => wc.executeJavaScript('Promise.all([chrome.tabs.query({}), chrome.windows.getCurrent()]).then(([rows, win]) => rows.some(r => r.active && r.windowId === win.id && r.url === location.href))')
    return { query, id, wc, ext, ses }
  }
  const checks = {}
  const warnings = []
  const warn = e => { if (e.name === 'MaxListenersExceededWarning') warnings.push(e.type) }
  process.on('warning', warn)
  try {
    const page = await open(initial.profiles[0])
    checks.initial = await page.query()
    const baseline = counters()
    const spaces = []
    for (let i = 0; i < 5; i++) {
      const profileId = await act('profile.new', { name: 'Profile ' + i })
      const spaceId = await act('space.new', { name: 'Temporary ' + i, profileId })
      const temp = await open((await state()).profiles.find(p => p.id === profileId))
      checks['extension' + i] = await temp.query()
      spaces.push({ profileId, spaceId, temp })
    }
    checks.sharedWindow = counters().every((count, i) => count === baseline[i])
    await act('space.activate', { spaceId: initial.spaces[0].id })
    for (const { profileId, spaceId, temp } of spaces) {
      await act('tab.close', { tabId: temp.id })
      await act('space.delete', { spaceId })
      await act('profile.delete', { profileId })
    }
    await wait(600)
    checks.unloaded = spaces.every(({ temp }) => temp.wc.isDestroyed() && !temp.ses.extensions.getExtension(temp.ext.id))
    checks.survivingExtension = await page.query()
    checks.finalWindow = counters().every((count, i) => count === baseline[i])
    checks.noWarnings = !warnings.length
    return { checks, warnings, baseline, end: counters(), failed: Object.keys(checks).filter(k => !checks[k]) }
  } finally {
    process.off('warning', warn)
  }
}
