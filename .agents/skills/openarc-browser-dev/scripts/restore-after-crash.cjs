// An interrupted local session across two profiles. Startup must leave every document dormant.
const { join } = require('node:path')
const { pathToFileURL } = require('node:url')
const { mkdirSync, writeFileSync } = require('node:fs')
const waitFor = require('./wait-for-startup.cjs')

module.exports = async (req, dir) => {
  const { app, BaseWindow, webContents } = req('electron')
  if (app.isPackaged || !process.env.OA_TEST_WINDOW || !['user-data-dir', 'oa-isolated-test', 'use-mock-keychain'].every(flag => app.commandLine.hasSwitch(flag))) throw Error('Requires an isolated development profile')
  const shell = webContents.getAllWebContents().find(wc => wc.getURL().includes('view=shell'))
  const win = BaseWindow.getAllWindows().find(w => w.contentView.children.some(v => v.webContents === shell))
  const state = () => shell.executeJavaScript('window.openarc.invoke("state.get")')
  const check = () => shell.executeJavaScript('!!document.querySelector("[data-session-recovery]")')
  await waitFor('recovery card', check)
  const checks = {}
  const initial = await state()
  checks.blank = Object.keys(initial.windows).length === 1 && initial.windows[win.id].activeSpaceId === 'test' &&
    !initial.windows[win.id].focusedTabId && Object.values(initial.tabs).every(tab => !tab.webContentsId)
  checks.privateExcluded = !initial.tabs.private && !('recoveryWindows' in initial)
  checks.dormantIcons = initial.tabs.active.favicon === null && initial.tabs.other.favicon?.startsWith('data:image/')
  checks.noLoads = !webContents.getAllWebContents().some(wc => Object.values(initial.tabs).some(tab => tab.url === wc.getURL()))
  writeFileSync(join(dir, 'restore.png'), await require('./capture-view.cjs')(shell))
  const cdp = shell.debugger
  cdp.attach('1.3')
  try {
    const point = await shell.executeJavaScript(`(() => {
      const button = [...document.querySelectorAll('[data-session-recovery] button')].find(b => b.textContent === 'Restore')
      const { x, y, width, height } = button.getBoundingClientRect()
      return { x: x + width / 2, y: y + height / 2 }
    })()`)
    for (const type of ['mousePressed','mouseReleased']) await cdp.sendCommand('Input.dispatchMouseEvent', { ...point, type, button: 'left', clickCount: 1 })
    const restored = await waitFor('selected document after Restore', async () => {
      const s = await state()
      const target = s.tabs.active.webContentsId && webContents.fromId(s.tabs.active.webContentsId)
      return target && target.getTitle() === 'Recovered document' && win.contentView.children.some(v => v.webContents === target && v.getVisible()) && s
    })
    checks.restored = restored.windows[win.id].focusedTabId === 'active' && !restored.tabs.other.webContentsId
    const second = await waitFor('second window with both selected panes', async () => {
      const s = await state()
      const sibling = Object.values(s.windows).find(w => w.id !== win.id && w.kind === 'main')
      if (!sibling) return
      const native = BaseWindow.getAllWindows().find(w => w.id === sibling.id)
      const visible = id => {
        const page = s.tabs[id]?.webContentsId && webContents.fromId(s.tabs[id].webContentsId)
        return page && !page.isLoadingMainFrame() && page.getURL() === initial.tabs[id].url && page.getTitle() === 'Recovered document' &&
          native?.contentView.children.some(v => v.webContents === page && v.getVisible())
      }
      return native?.isVisible() && visible('work') && visible('pane') && { s, sibling }
    })
    checks.secondSpace = second.sibling.activeSpaceId === 'office' && second.sibling.profileId === 'work' &&
      second.sibling.activeTabBySpace.office === 'pane' && second.sibling.focusedTabId === 'pane' && second.sibling.sidebarCollapsed
    const page = id => webContents.fromId(second.s.tabs[id].webContentsId)
    checks.separateProfiles = page('active').session !== page('work').session && page('work').session === page('pane').session
    checks.originalOwner = win.contentView.children.some(v => v.webContents === page('active') && v.getVisible()) &&
      second.s.lastSession.activeSpaceId === 'test' && !second.s.tabs.other.webContentsId
    await shell.executeJavaScript('window.openarc.invoke("session.recovery", {action:"restore"})')
    checks.onlyOnce = Object.keys((await state()).windows).length === 2
    checks.dismissed = !await check()
    checks.consumed = !await shell.executeJavaScript('window.openarc.invoke("session.recovery", {action:"check"})')
    return { checks, failed: Object.keys(checks).filter(k => !checks[k]) }
  } finally {
    if (!shell.isDestroyed() && cdp.isAttached()) cdp.detach()
  }
}

module.exports.prepare = dir => {
  const profile = join(dir, 'profile')
  mkdirSync(profile)
  writeFileSync(join(profile, 'SessionRunning'), '', { flag: 'wx', mode: 0o600 })
  const tabs = {}
  for (const id of ['active', 'other', 'work', 'pane', 'private']) {
    const page = join(dir, id + '.html')
    writeFileSync(page, '<title>Recovered document</title>')
    const favicon = id === 'active' ? 'https://icons.invalid/active.png' : 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='
    const work = id === 'work' || id === 'pane'
    tabs[id] = { id, favicon, location: 'today', profileId: work ? 'work' : 'default', spaceId: work ? 'office' : 'test', splitId: work ? 'pair' : null,
      windowScope: id === 'private' ? 77 : null, order: Object.keys(tabs).length, title: id, url: pathToFileURL(page).href, createdAt: Date.now(), lastActiveAt: Date.now() }
  }
  writeFileSync(join(profile, 'state.json'), JSON.stringify({
    profiles: [{ id: 'default', name: 'Default', partition: 'persist:profile-default' }, { id: 'work', name: 'Work', partition: 'persist:profile-work' }],
    spaces: [{ id: 'test', profileId: 'default', name: 'Test Space', icon: '★' }, { id: 'office', profileId: 'work', name: 'Office', icon: '◆' }], tabs,
    splits: { pair: { id: 'pair', tabIds: ['work', 'pane'], direction: 'row', sizes: [0.5, 0.5] } },
    settings: { onboarded: true, warnBeforeQuit: false, autoUpdate: false, restoreSession: true, littleArcGlobalShortcut: false },
    lastSession: { activeSpaceId: 'office', activeTabBySpace: { office: 'work' }, mru: ['work'] },
    recoveryWindows: [
      { kind: 'main', profileId: 'default', activeSpaceId: 'test', activeTabBySpace: { test: 'active' }, mru: ['active', 'other'] },
      { kind: 'main', profileId: 'work', activeSpaceId: 'office', activeTabBySpace: { office: 'pane' }, mru: ['pane', 'work'], sidebarCollapsed: true },
      { kind: 'incognito', profileId: 'default', activeSpaceId: 'test', activeTabBySpace: { test: 'private' }, mru: ['private'] }
    ]
  }))
}
