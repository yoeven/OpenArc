import { removeFolderTree } from './folderTree'
import { copyText, pageLink } from './linkCopy'
import { calculate } from '@shared/calculator'
import { rowAtDestination, sidebarHidden, splitCommandPlacement } from '@shared/sidebar'
import { app, dialog, Menu, ShareMenu, shell, type MenuItemConstructorOptions } from 'electron'
import { pathToFileURL } from 'node:url'
import type { ArchiveEntry, Folder, Rect, Space, SplitDirection, Tab } from '@shared/types'
import { addressText, isDevModeSite, shownUrl } from '@shared/urls'
import { THEME_PRESETS } from '@shared/theme'
import { spaceLabel } from '@shared/spaceIcons'
import { nativeWindows } from './nativeWindows'
import { moveFolderTarget, withProfileMove } from './moveConfirm'
import { printPage, savePage } from './pageOutput'
import { profileSession } from './profiles'
import { clearSite, shareTab, toggleDevMode } from './siteControls'
import { store, uid } from './store'
import { tabs } from './tabs'
import { revertTranslation, translatePage, undoRevert } from './translate'
import { checkForUpdates } from './updater'
import { windows, type BrowserWindowController } from './windows'

let defaultRequest: Promise<boolean> | undefined

function isDefaultBrowser(): boolean {
  return app.isDefaultProtocolClient('http') && app.isDefaultProtocolClient('https')
}

export function refreshDefaultBrowser(): boolean {
  const active = isDefaultBrowser()
  if (store.state.isDefaultBrowser !== active) store.update((s) => (s.isDefaultBrowser = active), { persist: false })
  return active
}

async function requestDefaultBrowser(): Promise<boolean> {
  if (refreshDefaultBrowser()) return true
  if (!store.state.settings.promptedDefaultBrowser) store.update((s) => (s.settings.promptedDefaultBrowser = true))
  const request = nativeWindows()?.requestDefaultBrowser
  if (request) {
    await new Promise<boolean>((resolve) => {
      if (!request(resolve)) resolve(false)
    })
  } else {
    app.setAsDefaultProtocolClient('http')
    if (process.platform !== 'darwin') app.setAsDefaultProtocolClient('https')
  }
  return refreshDefaultBrowser()
}

export function setDefaultBrowser(): Promise<boolean> {
  return (defaultRequest ??= requestDefaultBrowser().finally(() => {
    defaultRequest = undefined
  }))
}

function openInternal(win: BrowserWindowController, page: string): void {
  const url = `openarc://${page}`
  const existing = Object.values(store.state.tabs).find(
    (t) => t.url.startsWith(url) && (win.kind === 'main' ? t.spaceId === win.state.activeSpaceId && t.windowScope === null : t.windowScope === win.id)
  )
  if (existing) win.activateTab(existing.id)
  else win.newTab({ url })
}

interface PendingClose {
  matches: () => boolean
  commands: string[]
  done?: Promise<void>
}

const pendingCloses = new WeakMap<BrowserWindowController, PendingClose>()
const orderedCommands = new Set(['tab.close', 'tab.archive', 'tab.undo', 'tab.redo', 'tab.reopenClosed'])

export function runCommand(win: BrowserWindowController, id: string, arg?: unknown): void | Promise<void> {
  if (win.win.isDestroyed() || !win.state) return
  const pending = pendingCloses.get(win)
  if (pending && orderedCommands.has(id) && pending.matches()) {
    pending.commands.push(id)
    return pending.done
  }
  if (!['tab.close', 'tab.archive', 'tab.undo', 'tab.redo'].includes(id)) return executeCommand(win, id, arg)

  // Keep separate key presses in order while Chromium checks beforeunload. A cancelled
  // close or a selection change must never redirect the remaining keys to another tab.
  const { profileId, activeSpaceId } = win.state
  const current = () => !win.win.isDestroyed() && win.state?.profileId === profileId && win.state.activeSpaceId === activeSpaceId
  let target = win.focusedTabId()
  const job: PendingClose = { commands: [id], matches: () => current() && win.focusedTabId() === target }
  const drain = async (): Promise<void> => {
    try {
      for (const command of job.commands) {
        if (!current() || pendingCloses.get(win) !== job) break
        target = win.focusedTabId()
        let accepted = false
        const closing = executeCommand(win, command, undefined, () => { accepted = job.matches() })
        if (closing) {
          await closing
          if (!accepted) break
        }
      }
    } finally {
      if (pendingCloses.get(win) === job) pendingCloses.delete(win)
    }
  }
  pendingCloses.set(win, job)
  job.done = drain()
  return job.done
}

/** Drops views of tabs that no longer exist after undo/redo. */
function reconcileViews(): void {
  tabs.pruneDetachedState()
  for (const id of tabs.liveTabIds()) {
    const tab = tabs.get(id)
    if (!tab) tabs.resetSession(id)
    else if (tab.windowScope === null && tabs.view(id)?.webContents.session !== profileSession(tab.profileId)) {
      tabs.resetSession(id)
      for (const w of windows.all()) w.restorePageView(id)
    }
  }
}

function confirmStep(win: BrowserWindowController, redo: boolean, pages: string[], closes: boolean): boolean {
  const action = redo ? 'Redo' : 'Undo'
  return dialog.showMessageBoxSync(win.win, {
    type: 'warning',
    message: `${action} and ${closes ? 'close' : 'reload'} ${pages.length > 1 ? 'these pages' : 'this page'}?`,
    detail: pages.some((id) => tabs.liveState(id)?.formEdited) ? 'Changes you made may not be saved.' : 'Any call or recording will end.',
    buttons: ['Cancel', action],
    defaultId: 0,
    cancelId: 0
  }) === 1
}

/** Undo and Redo can take away a page in use. Ask as closing it would and archive what Undo removes. Every other step is instant. */
export function stepTabs(win: BrowserWindowController, redo = false, beforeStep?: () => void): void | Promise<void> {
  if (win.kind !== 'main' || !(redo ? store.canRedoIn(win.state.profileId) : store.canUndoIn(win.state.profileId))) return
  const step = store.nextStep(redo)
  if (!step) return
  const { entry, removed, moved } = step
  const live = (rows: string[]): string[] => rows.flatMap((id) => tabs.documentIds(id)).filter((id) => tabs.view(id))
  const closing = live(removed)
  const moving = live(moved)
  const pages = [...closing, ...moving]
  const used = removed.filter((id) => tabs.get(id)?.asleep || tabs.get(id)?.failure || closing.some((page) => tabs.rowId(page) === id))

  const commit = (): void => {
    beforeStep?.()
    for (const id of removed) tabs.prepareArchive(id, tabs.get(win.pageId(id)))
    const left = used.flatMap((id): ArchiveEntry[] => {
      const tab = tabs.get(id)
      if (!tab?.url || tab.url === 'about:blank') return []
      const { url, favicon, spaceId, profileId } = tab
      // Without reopen details, the next Undo cannot bring the page straight back as a tab of its own.
      return [{ id: uid(), url, title: tab.customTitle ?? tab.title, favicon, spaceId, profileId, archivedAt: Date.now(), reason: 'manual' }]
    })
    const removing = new Set(removed)
    const active = win.activeTabId()
    for (const w of windows.all()) {
      const id = w.activeTabId()
      if (id && removing.has(id)) w.beforeTabRemoved(id, removing, undefined, w !== win && id === active && !tabs.get(id)?.splitId)
    }
    if (redo) store.redo()
    else store.undo(left)
    reconcileViews()
    for (const id of moving) if (!tabs.view(id)) for (const w of windows.all()) w.restorePageView(id)
  }

  if (!pages.length) return commit()
  const atRisk = pages.filter((id) => {
    const state = tabs.liveState(id)
    return state?.formEdited || state?.sharing || state?.capturing
  })
  // A refusal must also stop the keys pressed after this one, as a cancelled close does.
  if (atRisk.length) return confirmStep(win, redo, atRisk, atRisk.some((id) => closing.includes(id))) ? commit() : Promise.resolve()
  return tabs.requestStepUnload(closing, moving).then((accepted) => {
    if (win.win.isDestroyed() || !win.state) return
    if (accepted && store.nextStep(redo)?.entry === entry) return commit()
    // An earlier page can already have closed when a later one refuses.
    for (const id of pages) if (!tabs.view(id)) for (const w of windows.all()) w.refreshDocument(id)
  })
}

function executeCommand(win: BrowserWindowController, id: string, arg?: unknown, beforeClose?: () => void): void | Promise<void> {
  // The setup dialog masks the shell, but native menus and shortcuts can still reach the hidden workspace.
  if (win.kind === 'main' && !store.state.settings.onboarded && !/^(app|window|settings|appearance|littleArc|passwords)\./.test(id)) return
  const focused = win.focusedTabId()
  const row = focused && tabs.rowId(focused)
  const active = win.activeTabId()
  const s = win.state
  if (win.kind === 'incognito' && ['tab.pin', 'tab.favorite', 'space.edit', 'archive.clear', 'folder.new', 'folder.open', 'menu.folder', 'menu.space'].includes(id)) return
  switch (id) {
    case 'window.new':
      windows.newWindow()
      break
    case 'window.blank':
      windows.createMain({ blank: true })
      break
    case 'window.incognito':
      windows.createIncognito({ profileId: win.state.profileId })
      break
    case 'littleArc.open':
      windows.createLittle()
      break
    case 'tab.new':
      win.openOverlay({ kind: 'commandBar', mode: 'new' })
      break
    case 'tab.openLocation': {
      const tab = focused ? tabs.get(focused) : null
      if (tab && win.kind !== 'little' && !s.peekTabId && isDevModeSite(shownUrl(tab), store.state.settings, s.privateDevMode)) {
        win.shell.webContents.send('command', { id: 'dev.editLocation' })
        break
      }
      if (tab && !s.peekTabId && win.kind === 'main' && !sidebarHidden(win.state) && store.state.settings.showUrlInSidebar) {
        win.send('command', { id: 'tab.openLocation' })
        break
      }
      win.openOverlay({ kind: 'commandBar', mode: tab ? 'current' : 'new', query: tab ? addressText(shownUrl(tab)) : undefined, tabId: focused ?? undefined })
      break
    }
    case 'sidebar.toggle':
      win.send('command', { id: 'sidebar.toggle' })
      break
    case 'tab.reopenClosed': {
      if (win.kind !== 'main') break
      const tab = tabs.reopenClosed(win.state.profileId)
      if (tab) win.activateTab(tab.id)
      break
    }
    case 'tab.copyUrl':
      if (focused) tabs.copyUrl(focused, false, win)
      break
    case 'tab.copyMarkdown':
      if (focused) tabs.copyUrl(focused, true, win)
      break
    case 'tab.copyQuote':
      if (focused) void tabs.copyQuote(focused)
      break
    case 'space.select': {
      const space = store.state.spaces[Number(arg) - 1]
      if (space) win.selectSpace(space.id)
      break
    }
    case 'split.focus': {
      const tab = active ? tabs.get(active) : null
      const target = tab?.splitId ? store.state.splits[tab.splitId]?.tabIds[Number(arg) - 1] : undefined
      if (target) dispatch(win, 'tab.focusPane', { tabId: target })
      break
    }
    case 'tab.clearToday':
      dispatch(win, 'tab.clearToday', { spaceId: s.activeSpaceId })
      break
    case 'tab.reveal': {
      const tab = active ? tabs.get(active) : null
      if (tab?.folderId) openFolderPath(tab.folderId)
      else if (tab?.location === 'pinned' && tab.spaceId) dispatch(win, 'space.togglePinned', { spaceId: tab.spaceId, open: true })
      if (sidebarHidden(s)) win.send('command', { id: 'sidebar.toggle' })
      win.send('command', { id: 'tab.reveal' })
      break
    }
    case 'space.reset':
      for (const t of Object.values(store.state.tabs)) {
        if (t.spaceId !== s.activeSpaceId || t.location !== 'pinned') continue
        tabs.resetSession(t.id)
        tabs.patch(t.id, { url: t.savedUrl ?? t.url, title: t.savedTitle ?? t.title }, true)
        for (const owner of windows.all()) owner.restorePageView(t.id)
      }
      win.toast('Space reset')
      break
    case 'tab.back':
      if (focused) tabs.back(focused)
      break
    case 'tab.forward':
      if (focused) tabs.forward(focused)
      break
    case 'library.downloads':
    case 'library.open':
    case 'library.spaces':
    case 'archive.view': {
      const section = id === 'library.downloads' ? 'downloads' : id === 'archive.view' ? 'archive' : id === 'library.spaces' ? 'spaces' : 'media'
      if (win.kind !== 'main') {
        openInternal(win, section === 'media' ? 'library' : `library/${section}`)
        break
      }
      if (win.overlayKind() === 'commandBar' || win.overlayKind() === 'sidebar') win.closeOverlay()
      if (sidebarHidden(s)) win.send('command', { id: 'sidebar.toggle' })
      win.send('command', { id: `library:${section}` })
      break
    }
    case 'history.view':
      openInternal(win, 'history')
      break
    case 'extensions.manage':
      openInternal(win, 'extensions')
      break
    case 'extensions.store':
      win.newTab({ url: 'https://chromewebstore.google.com/category/extensions' })
      break
    case 'app.quit':
      app.quit()
      break
    case 'find.open':
      win.setFindOpen(true)
      break
    case 'tab.close':
      if (win.overlayKind() === 'peek') win.closeOverlay()
      else if (focused) return tabs.requestClose(focused, 'closed', { beforeClose, owner: win })
      else if (win.kind !== 'main') win.win.close()
      break
    case 'tab.archive':
      if (focused) return tabs.requestClose(focused, 'manual', { beforeClose, owner: win })
      break
    case 'window.minimize':
      win.win.minimize()
      break
    case 'window.close':
      win.win.close()
      break
    case 'window.fullscreen':
      if (!win.exitHtmlFullscreen()) win.win.setFullScreen(!win.win.isFullScreen())
      break
    case 'tab.next':
      win.cycleTab(1)
      break
    case 'tab.previous':
      win.cycleTab(-1)
      break
    case 'tab.switcher':
      win.openOverlay({ kind: 'tabSwitcher', query: String(Date.now()) })
      break
    case 'menu.plus':
      plusMenu(win)
      break
    case 'tab.select': {
      const order = win.sidebarOrder()
      const n = Number(arg)
      const target = n === 9 ? order[order.length - 1] : order[n - 1]
      if (target) win.activateTab(target)
      break
    }
    case 'space.new':
      newDraftSpace(win)
      break
    case 'space.next':
      win.cycleSpace(1)
      break
    case 'space.previous':
      win.cycleSpace(-1)
      break
    case 'space.edit':
      win.openOverlay({ kind: 'spaceEditor', spaceId: (arg as string) ?? s.activeSpaceId })
      break
    case 'tab.pin': {
      if (!row) break
      const t = tabs.get(row)
      if (!t) break
      const pin = t.location === 'today'
      dispatch(win, pin ? 'tab.pin' : 'tab.unpin', { tabId: row })
      pinToast(win, row, pin)
      break
    }
    case 'tab.unfavorite':
      if (win.kind === 'main' && row && tabs.get(row)?.location === 'favorite') dispatch(win, 'tab.unfavorite', { tabId: row })
      break
    case 'folder.withTab': {
      const tab = row && tabs.get(row)
      if (win.kind !== 'main' || !tab || tab.windowScope !== null) break
      const members = tab.splitId && store.state.splits[tab.splitId]?.tabIds
      dispatch(win, 'folder.new', { spaceId: s.activeSpaceId, tabIds: members || [tab.id] })
      break
    }
    case 'tab.favorite':
      if (row) dispatch(win, 'tab.favorite', { tabId: row })
      break
    case 'folder.new':
      dispatch(win, 'folder.new', { spaceId: s.activeSpaceId })
      break
    case 'tab.rename':
      if (row) renameTab(win, row)
      break
    case 'tab.duplicate':
      if (row) dispatch(win, 'tab.duplicate', { tabId: row })
      break
    case 'tab.reset':
      if (row) dispatch(win, 'tab.reset', { tabId: row })
      break
    case 'tab.replacePin':
      if (row) dispatch(win, 'tab.replacePin', { tabId: row })
      break
    case 'profile.new':
      newDraftSpace(win, true)
      break
    case 'split.horizontal':
    case 'split.vertical':
    case 'split.next':
    case 'split.previous':
    case 'split.duplicate': {
      const splitId = row && tabs.get(row)?.splitId
      if (!row || !splitId || !win.canEditSplit(splitId)) break
      const split = store.state.splits[splitId]
      if (!split?.tabIds.includes(row)) break
      if (id === 'split.duplicate') duplicateSplit(win, splitId)
      else if (id === 'split.horizontal' || id === 'split.vertical') dispatch(win, 'split.setDirection', { splitId, direction: id === 'split.horizontal' ? 'row' : 'column' })
      else {
        const panes = split.tabIds
        const step = id === 'split.next' ? 1 : -1
        const tabId = panes[(panes.indexOf(row) + panes.length + step) % panes.length]
        dispatch(win, 'tab.focusPane', { tabId })
      }
      break
    }
    case 'split.add':
      win.addSplit({})
      break
    case 'split.remove':
      if (row) {
        tabs.leaveSplit(row)
        win.activateTab(row)
      }
      break
    case 'split.expand':
      if (row) win.expandSplit(row)
      break
    case 'settings.open':
      dispatch(win, 'settings.open', {})
      break
    case 'app.import':
      dispatch(win, 'settings.open', { section: 'import' })
      break
    case 'app.setDefault':
      if (!defaultRequest && !refreshDefaultBrowser()) {
        void setDefaultBrowser().then((active) => {
          if (active) win.toast('OpenArc is now your default browser')
        })
      }
      break
    case 'tab.undo': {
      if (win.kind !== 'main') break
      // Arc's ⌘Z: undo the last tab action, showing a tab it brings back; with nothing to undo, reopen the last closed tab.
      if (undoRevert(win.focusedTabId())) break
      if (!store.canUndoIn(win.state.profileId)) {
        const tab = tabs.reopenClosed(win.state.profileId)
        if (tab) {
          store.pushRedo(tab.profileId, tab.id, () => tabs.closeTab(tab.id))
          win.activateTab(tab.id)
        }
        break
      }
      let before: Set<string> | undefined
      const show = (): void => {
        const restored = before && Object.keys(store.state.tabs).find((tabId) => !before!.has(tabId))
        if (restored) win.activateTab(restored)
      }
      const asking = stepTabs(win, false, () => {
        before = new Set(Object.keys(store.state.tabs))
        beforeClose?.()
      })
      if (asking) return asking.then(show)
      show()
      break
    }
    case 'tab.redo':
      return stepTabs(win, true, beforeClose)
    case 'tab.switcherBack':
      win.openOverlay({ kind: 'tabSwitcher', query: `back:${Date.now()}` })
      break
    case 'find.next':
    case 'find.previous':
      win.hudView('find')?.webContents.send('findOpen', { text: id === 'find.next' ? '__next' : '__previous' })
      break
    case 'file.open':
      void dialog.showOpenDialog(win.win, { properties: ['openFile'] }).then((res) => {
        const file = res.filePaths[0]
        if (!res.canceled && file) win.newTab({ url: pathToFileURL(file).href })
      })
      break
    case 'page.viewSource': {
      const url = focused ? store.state.tabs[focused]?.url : undefined
      if (url && /^https?:/.test(url)) win.newTab({ url: `view-source:${url}` })
      break
    }
    case 'devtools.console':
      dispatch(win, 'site.devtools', { panel: 'console' })
      break
    case 'privacy.clearData':
      win.newTab({ url: 'openarc://browser-settings/privacy/clear' })
      break
    case 'page.saveAs':
      if (focused) void savePage(tabs.view(focused)?.webContents)
      break
    case 'page.print':
      if (focused) printPage(tabs.view(focused)?.webContents)
      break
    case 'tab.reload':
      if (focused) tabs.reload(focused)
      break
    case 'tab.hardReload':
      if (focused) tabs.reload(focused, true)
      break
    case 'zoom.reset':
      if (focused) tabs.zoom(focused, 'reset')
      break
    case 'zoom.in':
      if (focused) tabs.zoom(focused, 0.1)
      break
    case 'zoom.out':
      if (focused) tabs.zoom(focused, -0.1)
      break
    case 'appearance.system':
    case 'appearance.light':
    case 'appearance.dark': {
      if (win.kind !== 'main') break
      const mode = id === 'appearance.system' ? 'system' : id === 'appearance.light' ? 'light' : 'dark'
      store.update((st) => {
        const sp = st.spaces.find((x) => x.id === s.activeSpaceId)
        if (sp) sp.theme = { ...sp.theme, mode }
      })
      tabs.syncAllThemeData(s.activeSpaceId)
      break
    }
    case 'devtools.toggle':
      dispatch(win, 'site.devtools', {})
      break
    case 'little.moveToSpace':
      if (win.kind === 'little' && active) {
        const overlay = win.overlayKind()
        if (overlay === 'littleSpaces') win.closeOverlay()
        else if (!overlay || overlay === 'commandBar') win.openOverlay({ kind: 'littleSpaces', tabId: active })
      }
      break
    case 'menu.tab':
      tabMenu(win, String(arg))
      break
    case 'menu.tabs':
      multiTabMenu(win, arg as string[])
      break
    case 'menu.folder':
      folderMenu(win, String(arg))
      break
    case 'menu.split':
      splitMenu(win, String(arg))
      break
    case 'menu.space': {
      const { spaceId, anchor } = typeof arg === 'string' ? { spaceId: arg, anchor: undefined } : (arg as { spaceId: string; anchor?: Rect })
      spaceMenu(win, spaceId, anchor)
      break
    }
    case 'peek.expand':
    case 'peek.split':
      win.expandPeek(id === 'peek.split' ? 'split' : 'tab')
      break
    case 'split.addVertical':
    case 'split.addLeft':
    case 'split.addRight':
    case 'split.addTop':
    case 'split.addBottom': {
      const placement = splitCommandPlacement(id)
      if (!placement || !row) break
      const group = tabs.get(row)?.splitId
      if (group && store.state.splits[group]?.direction !== placement.direction) {
        win.toast(placement.direction === 'column' ? 'Convert to Vertical Split View first' : 'Convert to Horizontal Split View first')
        break
      }
      win.addSplit(placement)
      break
    }
    case 'tab.pinTo': {
      const { spaceId, folderId } = arg as { spaceId: string; folderId?: string }
      if (row) void placeTab(win, row, spaceId, 'pinned', folderId ?? null)
      break
    }
    case 'tab.moveToToday':
      if (row) void placeTab(win, row, (arg as { spaceId: string }).spaceId, 'today', null)
      break
    case 'space.focus':
      win.selectSpace(String(arg))
      break
    case 'folder.open':
      openFolder(win, String(arg))
      break
    case 'space.changeProfile':
      if (win.kind === 'main') spaceProfileMenu(win, s.activeSpaceId, centreAnchor(win))
      break
    case 'folders.expandAll':
    case 'folders.collapseAll':
      if (win.kind !== 'main') break
      store.update((st) => {
        const expand = id === 'folders.expandAll'
        const space = st.spaces.find(sp => sp.id === s.activeSpaceId)
        if (space && expand) space.pinnedOpen = true
        for (const f of Object.values(st.folders)) if (f.spaceId === s.activeSpaceId) f.open = expand
      })
      break
    case 'tab.stop':
      if (focused) tabs.stop(focused)
      break
    case 'tab.mute':
      if (focused && !tabs.get(focused)?.siteMuted) tabs.toggleMute(focused)
      break
    case 'tabs.unmuteAll':
    case 'tabs.muteAll':
      for (const t of Object.values(store.state.tabs)) {
        if (id === 'tabs.muteAll' ? !t.audible || t.muted : !t.muted) continue
        const owner = t.windowScope !== null && store.state.windows[t.windowScope]?.kind === 'incognito' ? t.windowScope : null
        if (owner === (win.kind === 'incognito' ? win.id : null)) tabs.toggleMute(t.id)
      }
      break
    case 'tab.share':
      if (focused) shareTab(win, focused, centreAnchor(win))
      break
    case 'space.rename':
      if (win.kind === 'main') renameSpace(win, s.activeSpaceId)
      break
    case 'site.clearCache':
    case 'site.clearCookies':
      if (focused && /^https?:/.test(tabs.get(focused)?.url ?? '')) void clearSite(focused, id === 'site.clearCache' ? 'cache' : 'cookies')
      break
    case 'site.devMode':
      if (focused) toggleDevMode(focused)
      break
    case 'devtools.network':
      dispatch(win, 'site.devtools', { panel: 'network' })
      break
    case 'devtools.inspect':
      dispatch(win, 'site.devtools', { panel: 'elements' })
      break
    case 'page.screenshot':
    case 'page.fullScreenshot':
      if (focused && /^https?:/.test(tabs.get(focused)?.url ?? '')) {
        if (id === 'page.screenshot') win.openOverlay({ kind: 'captureArea', tabId: focused })
        else dispatch(win, 'tab.capture', { tabId: focused, fullPage: true })
      }
      break
    case 'page.translate':
    case 'page.revertTranslation':
      if (focused && /^https?:/.test(tabs.get(focused)?.url ?? '')) {
        if (id === 'page.translate') void translatePage(focused)
        else revertTranslation(focused)
      }
      break
    case 'calculator.copy': {
      const answer = typeof arg === 'string' && calculate(arg)
      if (answer) void copyText(win, answer, 'Copied Result')
      break
    }
    case 'page.copy':
      if (focused) tabs.view(focused)?.webContents.copy()
      break
    case 'page.selectAll':
      if (focused) tabs.view(focused)?.webContents.selectAll()
      break
    case 'settings.airTrafficControl':
      dispatch(win, 'settings.open', { section: 'air-traffic-control' })
      break
    case 'settings.search':
      openInternal(win, 'browser-settings/search')
      break
    case 'settings.siteSearch':
      openInternal(win, 'browser-settings/search/searchEngines')
      break
    case 'settings.security':
      openInternal(win, 'browser-settings/privacy/security')
      break
    case 'settings.site':
      openInternal(win, 'browser-settings/privacy/content')
      break
    case 'settings.languages':
      openInternal(win, 'browser-settings/languages')
      break
    case 'settings.shortcuts':
    case 'settings.advanced':
    case 'settings.links':
    case 'settings.profiles':
    case 'settings.icon':
      dispatch(win, 'settings.open', { section: id.slice(9) })
      break
    case 'browser.settings':
      openInternal(win, 'browser-settings')
      break
    case 'tasks.open':
      openInternal(win, 'browser-settings/performance')
      break
    case 'passwords.manage':
      openInternal(win, 'browser-settings/autofill')
      break
    case 'archive.clear': {
      const profileId = s.profileId
      void dialog.showMessageBox(win.win, { type: 'warning', message: 'Clear the archive?', detail: 'This removes all archived tabs and sidebar recovery points in this profile. This can’t be undone.', buttons: ['Clear Archive', 'Cancel'], defaultId: 1, cancelId: 1 }).then((res) => {
        if (res.response === 0) {
          store.forgetSidebar(profileId)
          store.removeArchived((a) => a.profileId === profileId)
          store.retireBackup()
        }
      })
      break
    }
    case 'app.about':
      app.showAboutPanel()
      break
    case 'app.copyInfo':
      void copyText(win, `OpenArc ${app.getVersion()}\nChromium ${process.versions.chrome}\nElectron ${process.versions.electron}\nmacOS ${process.getSystemVersion()} (${process.arch})`, 'Copied OpenArc Info')
      break
    case 'app.restoreData':
      restoreData(win)
      break
    case 'app.revealData':
      void shell.openPath(app.getPath('userData'))
      break
    case 'app.hide':
      app.hide()
      break
    case 'app.hideOthers':
      Menu.sendActionToFirstResponder('hideOtherApplications:')
      break
    case 'app.checkForUpdates':
      void checkForUpdates(true)
      break
    default:
      console.warn(`Unknown command ${id}${active ? '' : ''}`)
  }
}

function restoreData(win: BrowserWindowController): void {
  if (!store.state.settings.onboarded) return
  if (win.kind !== 'main') {
    void dialog.showMessageBox(win.win, {
      message: 'Restore data in a regular window?',
      detail: 'Only regular windows have saved sidebar data.',
      buttons: ['Continue', 'Cancel'], defaultId: 1, cancelId: 1
    }).then(({ response }) => {
      if (response !== 0 || win.win.isDestroyed()) return
      const main = windows.anyMain() ?? windows.createMain({ blank: true })
      main.reveal('window')
      restoreData(main)
    })
    return
  }
  const points = store.sidebarPoints()
  if (!points.length) {
    void dialog.showMessageBox(win.win, {
      message: 'No sidebar data to restore',
      detail: 'OpenArc keeps recent deletions of Spaces, folders, pinned tabs, Favorites and groups of tabs on this Mac. Look in the Archive for individual closed tabs.'
    })
    return
  }
  const count = (n: number, noun: string) => n ? n + ' ' + noun + (n === 1 ? '' : 's') : ''
  const items: MenuItemConstructorOptions[] = [{ label: 'Restore Sidebar Data', enabled: false }]
  for (const point of points) {
    const profile = store.state.profiles.find(p => p.id === point.profileId)!
    const date = new Date(point.time).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'medium' })
    const summary = [count(point.spaces, 'Space'), count(point.folders, 'folder'), count(point.tabs, 'tab')].filter(Boolean).join(', ')
    const name = profile.name
    items.push({
      label: [date, name, summary].join('  ·  ').replaceAll('&', '&&'),
      click: async () => {
        if (win.win.isDestroyed()) return
        const { response } = await dialog.showMessageBox(win.win, {
          message: 'Restore ' + summary + '?',
          detail: 'These items were removed from “' + name + '” on ' + date + '. OpenArc will keep your current tabs and edits. Restored tabs load when you select them.',
          buttons: ['Restore', 'Cancel'], defaultId: 1, cancelId: 1
        })
        if (response !== 0 || win.win.isDestroyed()) return
        if (profile.name !== name || !store.state.profiles.includes(profile) || !store.restoreSidebar(point)) {
          win.toast('Sidebar changed. Choose Restore Data again.')
          return
        }
        win.toast('Restored ' + summary + ' in “' + name + '”')
      }
    })
  }
  win.popupMenu(Menu.buildFromTemplate(items))
}

/** Arc's toast after pinning or unpinning the current tab from the keyboard. It only shows while the sidebar is hidden. */
function pinToast(win: BrowserWindowController, tabId: string, pinned: boolean): void {
  const tab = tabs.get(tabId)
  const folder = pinned && tab?.folderId ? store.state.folders[tab.folderId] : undefined
  const space = store.state.spaces.find((sp) => sp.id === tab?.spaceId)
  if (folder) win.toastIfSidebarHidden(`Pinned to “${folder.name}”`)
  else if (space) win.toastIfSidebarHidden(`${pinned ? 'Pinned Tab to' : 'Un-Pinned Tab from'} “${space.name}”`)
}

/** A point for menus opened from the Command Bar, which has no button to hang them on. */
function centreAnchor(win: BrowserWindowController): Rect {
  const { width, height } = win.win.getContentBounds()
  return { x: Math.round(width / 2), y: Math.round(height / 3), width: 0, height: 0 }
}

/**
 * Arc's "Pin to …" and "Move to Today in …": asks first when the Space is on another Profile, moves the tab,
 * then shows it in its new Space.
 */
async function placeTab(win: BrowserWindowController, tabId: string, spaceId: string, location: 'pinned' | 'today', folderId: string | null): Promise<void> {
  const tab = tabs.get(tabId)
  const space = store.state.spaces.find(sp => sp.id === spaceId && !sp.draft)
  if (!tab || win.kind !== 'main' || tab.windowScope !== null || !space) return
  if (rowAtDestination(store.state, tab, spaceId, location, folderId)) return
  if (tab.splitId && !win.canEditSplit(tab.splitId)) return
  const folder = folderId ? store.state.folders[folderId] : undefined
  if (folderId !== null && folder?.spaceId !== spaceId) return
  // Capture the entire sidebar row before the sheet opens. Its live pane list can change underneath us.
  const tabIds = tab.splitId ? store.state.splits[tab.splitId]?.tabIds.slice() : [tabId]
  if (!tabIds?.includes(tabId)) return
  const here = tab.spaceId === spaceId && tab.location !== 'favorite'
  const plan = planSidebarMove(win, tabIds)
  const pathMatches = moveFolderTarget(spaceId, folderId)
  await withProfileMove(win, tabIds, spaceId, () => {
    if (!plan.valid() || !pathMatches()) return false
    dispatch(win, 'tabs.move', { tabIds, location, spaceId, folderId, index: location === 'today' ? 0 : Number.MAX_SAFE_INTEGER })
    if (folderId) openFolderPath(folderId)
    if (win.state.activeSpaceId !== spaceId) win.activateSpace(spaceId)
    win.activateTab(tabId)
    if (location === 'pinned') pinToast(win, tabId, true)
    else if (here) pinToast(win, tabId, false)
    return true
  })
}

function openFolderPath(folderId: string): void {
  store.update((st) => {
    let f: Folder | undefined = st.folders[folderId]
    const space = st.spaces.find((sp) => sp.id === f?.spaceId)
    if (space) space.pinnedOpen = true
    while (f) {
      f.open = true
      f = f.parentId ? st.folders[f.parentId] : undefined
    }
  })
}

/** Arc's "Open <folder>": with the sidebar hidden it slides in for two seconds to show the folder. */
function openFolder(win: BrowserWindowController, folderId: string): void {
  const folder = store.state.folders[folderId]
  if (!folder || win.kind !== 'main') return
  openFolderPath(folderId)
  if (win.state.activeSpaceId !== folder.spaceId) win.activateSpace(folder.spaceId)
  if (sidebarHidden(win.state)) win.peekSidebar(2000)
  setTimeout(() => win.send('command', { id: `folder.reveal:${folderId}` }), 120)
}

let dispatchImpl: ((win: BrowserWindowController, name: string, payload: unknown) => void) | null = null
export function setDispatcher(fn: typeof dispatchImpl): void {
  dispatchImpl = fn
}
function dispatch(win: BrowserWindowController, name: string, payload: unknown): void {
  dispatchImpl?.(win, name, payload)
}

function tabMenu(win: BrowserWindowController, tabId: string): void {
  const template = tabMenuTemplate(win, tabId)
  if (template) win.popupMenu(Menu.buildFromTemplate(template))
}

/** The menu and the profile sheet can both outlive a change to the selected rows. */
export function planSidebarMove(win: BrowserWindowController, tabIds: string[]) {
  const { activeSpaceId, profileId } = win.state
  const ids = new Set(tabIds)
  const splits = new Set<string>()
  const rows = tabIds.map(id => {
    const tab = tabs.get(id)
    if (tab?.windowScope !== null) return () => false
    if (tab.splitId) splits.add(tab.splitId)
    return tabs.sidebarTarget(tab)
  })
  const valid = () => win.kind === 'main' && !win.win.isDestroyed() && win.state.activeSpaceId === activeSpaceId && win.state.profileId === profileId &&
    rows.every(matches => matches())
  const apply = (spaceId: string, move: () => void): boolean => {
    if (!valid()) return false
    const leaving = new Set(tabIds.filter(id => tabs.get(id)?.spaceId !== spaceId))
    // leaveSplit splices both arrays in place. Keep full rows intact across the individual moves.
    const whole = [...splits].flatMap(id => {
      const split = store.state.splits[id]
      return split && split.tabIds.every(key => ids.has(key)) && split.tabIds.some(key => leaving.has(key)) ? [structuredClone(split)] : []
    })
    return store.action(() => {
      for (const owner of windows.all()) {
        const active = owner.activeTabId()
        if (active && leaving.has(active) && owner.state.activeSpaceId !== spaceId) owner.beforeTabRemoved(active, leaving)
      }
      move()
      if (whole.length) store.update(s => {
        for (const split of whole) {
          if (!split.tabIds.every(id => s.tabs[id]?.spaceId === spaceId)) continue
          s.splits[split.id] = split
          for (const id of split.tabIds) s.tabs[id].splitId = split.id
        }
      })
      return true
    })
  }
  return { valid, apply }
}

function moveMenu(win: BrowserWindowController, ids: string[], spaces: Space[], clearSelection = false): MenuItemConstructorOptions {
  const plan = planSidebarMove(win, ids)
  const move = (spaceId: string, profileId: string, name: string): void => {
    if (clearSelection) win.send('command', { id: 'selection.clear' })
    if (!plan.valid() || !store.state.spaces.some(sp => sp.id === spaceId && sp.profileId === profileId && sp.name === name && !sp.draft)) return
    void withProfileMove(win, ids, spaceId, () => plan.apply(spaceId, () => {
      // Each move prepends to its destination list. Preserve the sidebar's visible order.
      for (const tabId of ids.toReversed()) dispatch(win, 'tab.moveToSpace', { tabId, spaceId })
    }))
  }
  return {
    label: 'Move to', enabled: spaces.length > 0,
    submenu: spaces.map(sp => {
      const { id, profileId, name } = sp
      return { label: spaceLabel(sp, '  ').replaceAll('&', '&&'), click: () => move(id, profileId, name) }
    })
  }
}

// The selection and its placement belong to sidebar rows. Links, titles and audio belong to this window's documents.
function menuPage(win: BrowserWindowController, row: Tab): Tab {
  return tabs.get(win.pageId(row.id)) ?? row
}

/** Arc's tab menu: Today tabs end with archive actions, pinned tabs and Favorites with removing the pin. */
function tabMenuTemplate(win: BrowserWindowController, tabId: string): MenuItemConstructorOptions[] | null {
  const tab = tabs.get(tabId)
  if (!tab || !win.canTargetTab(tabId)) return null
  const page = menuPage(win, tab)
  const saved = tab.location !== 'today'
  const spaces = win.kind === 'incognito' ? [] : store.state.spaces.filter((sp) => sp.id !== tab.spaceId && !sp.draft)
  const drifted = !!tab.savedUrl && page.url !== tab.savedUrl
  const openInSplit = (): void => {
    const current = win.activeTabId()
    if (!current || current === tabId) win.addSplit({ tabId })
    else win.addSplit({ tabId: current, withTabId: tabId })
  }
  return [
    { label: 'Copy Link', accelerator: 'Shift+CmdOrCtrl+C', registerAccelerator: false, click: () => tabs.copyUrl(page.id, false, win) },
    ...(process.platform === 'darwin' && /^https?:/.test(shownUrl(page)) ? [{ label: 'Share', role: 'shareMenu' as const, sharingItem: { urls: [pageLink(shownUrl(page))] } }] : []),
    { type: 'separator' },
    { label: 'Change Icon…', click: () => win.send('command', { id: `tabIcon:${tabId}` }) },
    { label: 'Rename…', click: () => renameTab(win, tabId) },
    { label: page.muted ? 'Unmute' : 'Mute', enabled: page.audible || page.muted, click: () => tabs.toggleMute(page.id) },
    ...(saved
      ? [
          {
            label: 'Edit Pinned Page',
            submenu: [
              { label: 'Back to Pinned URL', enabled: drifted, click: () => dispatch(win, 'tab.reset', { tabId }) },
              { label: 'Replace Pinned URL with Current', enabled: drifted, click: () => dispatch(win, 'tab.replacePin', { tabId }) }
            ]
          }
        ]
      : []),
    { type: 'separator' },
    tab.splitId
      ? { label: 'Remove from Split View', click: () => dispatch(win, 'split.remove', { tabId }) }
      : { label: saved ? 'Open in Split View' : 'Add Split View', click: openInSplit },
    { label: 'Duplicate', click: () => dispatch(win, 'tab.duplicate', { tabId }) },
    moveMenu(win, [tabId], spaces),
    { type: 'separator' },
    ...(!saved
      ? [
          { label: win.kind === 'incognito' ? 'Close Tab' : 'Archive Tab', click: () => tabs.requestClose(tabId, 'manual', { owner: win }) },
          {
            label: win.kind === 'incognito' ? 'Close Tabs Below' : 'Archive Tabs Below',
            click: tabs.archiveMenuAction([tab], 'below', win)
          }
        ]
      : [{ label: tab.location === 'favorite' ? 'Remove from Favorites' : 'Remove Pin', click: () => dispatch(win, tab.location === 'favorite' ? 'tab.unfavorite' : 'tab.unpin', { tabId }) }])
  ]
}

/** Arc's menu for several selected tabs. Actions clear the sidebar selection; dismissing keeps it. */
function multiTabMenu(win: BrowserWindowController, tabIds: string[]): void {
  // A split is one sidebar item. Its first pane represents all panes in selection events.
  const panes = (id: string) => {
    const split = tabs.get(id)?.splitId
    return split ? store.state.splits[split]?.tabIds ?? [id] : [id]
  }
  if (!Array.isArray(tabIds) || !tabIds.every(id => typeof id === 'string' && (win.canTargetTab(id) || win.kind === 'main' && Object.hasOwn(store.state.folders, id)))) return
  const selection = [...new Set(tabIds.map(id => panes(id)[0]))]
  const expanded = () => [...new Set(selection.flatMap(panes))]
  if (selection.some(id => Object.hasOwn(store.state.folders, id))) {
    if (win.kind !== 'main') return
    if (selection.length === 1) return folderMenu(win, selection[0])
    const { activeSpaceId: spaceId, profileId } = win.state
    const spaces = store.state.spaces.filter(sp => !sp.draft && sp.id !== spaceId)
    const snapshot = () => {
      if (win.win.isDestroyed() || win.state?.activeSpaceId !== spaceId || win.state.profileId !== profileId) return
      const s = store.state
      if (!s.spaces.some(sp => sp.id === spaceId && sp.profileId === profileId && !sp.draft)) return
      const folders = new Set<string>()
      const pages = new Set<string>()
      const items = expanded()
      for (const id of items) {
        if (folders.has(id) || pages.has(id)) continue
        const folder = s.folders[id]
        if (folder) {
          if (folder.spaceId !== spaceId) return
          const branch = folderContents(folder)
          for (const f of branch.folders) folders.add(f.id)
          for (const t of branch.pages) pages.add(t.id)
        } else {
          const t = s.tabs[id]
          if (!t || t.windowScope !== null || t.profileId !== profileId || (t.spaceId !== spaceId && t.location !== 'favorite')) return
          pages.add(id)
        }
      }
      const parent = (id: string) => s.folders[id]?.parentId ?? s.tabs[id]?.folderId ?? null
      const roots = items.filter(id => !folders.has(parent(id) ?? ''))
      const parents = new Set(roots.map(parent))
      const signature = JSON.stringify([
        [...folders].map(id => [id, parent(id), s.folders[id].name]),
        [...pages].map(id => [id, parent(id), s.tabs[id].location, tabs.documentIds(id).map(doc => [doc, s.tabs[doc]?.url])])
      ])
      return { roots, parentId: parents.size === 1 ? parent(roots[0]) : null, pages, signature }
    }
    const chosen = snapshot()
    if (!chosen?.roots.length) return
    const { roots, parentId, pages } = chosen
    const links = [...new Set([...pages].map(id => pageLink(shownUrl(menuPage(win, store.state.tabs[id])))))]
    const shareable = links.filter(url => /^https?:/.test(url))
    // A menu or confirmation can stay open while another window edits this tree.
    const action = (fn: () => void) => () => {
      if (snapshot()?.signature !== chosen.signature) return
      fn()
      win.send('command', { id: 'selection.clear' })
    }
    const group = () => store.action(() => {
      const before = new Set(Object.keys(store.state.folders))
      dispatch(win, 'folder.new', { spaceId, parentId })
      const id = Object.keys(store.state.folders).find(key => !before.has(key))
      if (id) dispatch(win, 'sidebar.move', { ids: roots, spaceId, parentId: id })
    })
    const remove = action(() => tabs.closeMany(roots.filter(id => tabs.get(id)?.location === 'today'), 'manual', win, () => {
      const activeId = win.activeTabId()
      for (const owner of windows.all()) {
        const active = owner.activeTabId()
        if (active && pages.has(active)) owner.beforeTabRemoved(active, pages, undefined, owner !== win && active === activeId)
      }
      for (const id of roots) {
        if (store.state.folders[id]) removeFolderTree(id)
        else if (tabs.get(id)?.location !== 'today') tabs.removeSaved(id)
      }
    }))
    const n = selection.length
    win.popupMenu(Menu.buildFromTemplate([
      {
        label: 'Copy Links', enabled: !!links.length,
        click: action(() => {
          void copyText(win, links.join('\n'), 'Copied item links')
        })
      },
      {
        label: `Share ${n} Items…`, enabled: !!shareable.length,
        click: action(() => new ShareMenu({ urls: shareable }).popup({ window: win.win }))
      },
      { type: 'separator' },
      { label: 'Open in Split View', enabled: false },
      {
        label: 'Move to', enabled: !!spaces.length,
        submenu: spaces.map(sp => ({
          label: spaceLabel(sp, '  ').replaceAll('&', '&&'),
          click: action(() => dispatch(win, 'sidebar.move', { ids: roots, spaceId: sp.id, parentId: null }))
        }))
      },
      { label: `New Folder with ${n} Items`, click: action(group) },
      { type: 'separator' },
      {
        label: 'Delete',
        click: () => {
          if (![...pages].some(id => tabs.documentIds(id).some(doc => tabs.get(doc)?.live))) return remove()
          if (snapshot()?.signature !== chosen.signature) return
          void dialog.showMessageBox(win.win, {
            type: 'warning', message: `Delete ${n} items?`,
            detail: 'This will close the tabs inside selected folders. Unsaved changes may be lost and active media sessions will end.',
            buttons: ['Delete', 'Cancel'], cancelId: 1, defaultId: 1
          }).then(({ response }) => {
            if (response === 0) remove()
          })
        }
      }
    ]))
    return
  }
  if (!expanded().every(id => win.canTargetTab(id))) return
  const members = expanded().map((id) => tabs.get(id)).filter((t): t is NonNullable<typeof t> => !!t)
  if (members.length < 2) {
    if (members[0]) tabMenu(win, members[0].id)
    return
  }
  const n = selection.length
  const ids = members.map((t) => t.id)
  const documents = members.map(t => menuPage(win, t))
  const links = documents.map(t => pageLink(shownUrl(t)))
  const urls = links.filter(u => /^https?:/.test(u))
  const spaceIds = new Set(members.map((t) => t.spaceId))
  const spaces = win.kind === 'incognito' ? [] : store.state.spaces.filter((sp) => !sp.draft && !(spaceIds.size === 1 && spaceIds.has(sp.id)))
  const allToday = members.every((t) => t.location === 'today')
  const sounding = documents.filter((t) => t.audible || t.muted)
  const done = (fn: () => void) => (): void => {
    store.action(fn)
    win.send('command', { id: 'selection.clear' })
  }
  const template: MenuItemConstructorOptions[] = [
    {
      label: 'Copy Links',
      click: done(() => {
        void copyText(win, links.join('\n'), 'Copied item links')
      })
    },
    {
      label: `Share ${n} Items…`,
      enabled: urls.length > 0,
      click: done(() => (process.platform === 'darwin' ? new ShareMenu({ urls }).popup({ window: win.win }) : void copyText(win, urls.join('\n'))))
    },
    { type: 'separator' },
    { label: 'Change Icon…', enabled: false },
    {
      label: sounding.length && sounding.every((t) => t.muted) ? 'Unmute' : 'Mute',
      enabled: sounding.length > 0,
      click: done(() => {
        const unmute = sounding.every((t) => t.muted)
        for (const t of sounding) if (!!t.muted === unmute) tabs.toggleMute(t.id)
      })
    },
    { type: 'separator' },
    {
      label: 'Open in Split View',
      enabled: members.length <= 4 && win.kind !== 'little',
      click: done(() => {
        for (const id of ids) tabs.leaveSplit(id)
        for (const id of ids.slice(1)) win.addSplit({ tabId: ids[0], withTabId: id })
        win.activateTab(ids[0])
      })
    },
    { label: 'Duplicate', click: done(() => ids.forEach((tabId) => dispatch(win, 'tab.duplicate', { tabId }))) },
    moveMenu(win, ids, spaces, true),
    {
      label: `New Folder with ${n} Items`,
      enabled: win.kind === 'main',
      click: done(() => dispatch(win, 'folder.new', { spaceId: win.state.activeSpaceId, tabIds: ids }))
    },
    { type: 'separator' },
    { label: win.kind === 'incognito' ? 'Close Tabs' : 'Archive Tabs', click: done(tabs.archiveMenuAction(members, 'selected', win)) },
    {
      label: win.kind === 'incognito' ? 'Close Tabs Below' : 'Archive Tabs Below',
      enabled: allToday && spaceIds.size === 1,
      click: done(tabs.archiveMenuAction(members, 'below', win))
    }
  ]
  win.popupMenu(Menu.buildFromTemplate(template))
}

/** Arc's menu for a Split View row in the sidebar. */
function splitMenu(win: BrowserWindowController, splitId: string): void {
  if (!win.canEditSplit(splitId)) return
  const split = store.state.splits[splitId]
  if (!split) return
  const members = split.tabIds.map((id) => tabs.get(id)).filter((t): t is NonNullable<typeof t> => !!t)
  if (!members.length) return
  const vertical = split.direction === 'column'
  const first = members[0]
  const current = tabs.splitMenuTarget(first, win)
  const guard = (action: () => void) => () => { if (current()) action() }
  const spaces = win.kind === 'incognito' ? [] : store.state.spaces.filter((sp) => sp.id !== first.spaceId && !sp.draft)
  const today = first.location === 'today'
  const documents = members.map(t => menuPage(win, t))
  const urls = documents.map(t => pageLink(shownUrl(t)))
  const template: MenuItemConstructorOptions[] = [
    {
      label: 'Share Split View…',
      click: guard(() => process.platform === 'darwin' ? new ShareMenu({ urls }).popup({ window: win.win }) : void copyText(win, urls.join('\n')))
    },
    { type: 'separator' },
    { label: 'Separate All Tabs', click: guard(() => win.expandSplit(first.id)) },
    { label: 'Add Tab…', enabled: members.length < 4, click: guard(() => win.addSplit({ tabId: members[members.length - 1].id })) },
    { label: vertical ? 'Convert to Horizontal Split View' : 'Convert to Vertical Split View', click: guard(() => dispatch(win, 'split.setDirection', { splitId, direction: vertical ? 'row' : 'column' })) },
    { type: 'separator' },
    { label: 'Tab Options', enabled: false },
    ...members.map((t, i) => ({ label: (t.customTitle || documents[i].title || urls[i]).slice(0, 44).replaceAll('&', '&&'), submenu: tabMenuTemplate(win, t.id) ?? [] })),
    { type: 'separator' },
    { label: 'Change Icon…', click: guard(() => win.send('command', { id: `tabIcon:${first.id}` })) },
    { label: 'Rename…', click: guard(() => win.send('command', { id: `rename:split:${splitId}` })) },
    { type: 'separator' },
    { label: 'Duplicate', click: guard(() => duplicateSplit(win, splitId)) },
    moveMenu(win, members.map(t => t.id), spaces),
    { type: 'separator' },
    { label: win.kind === 'incognito' ? 'Close Split View' : 'Archive Item', click: tabs.archiveMenuAction(members, 'selected', win) },
    {
      label: win.kind === 'incognito' ? 'Close Tabs Below' : 'Archive Tabs Below',
      enabled: today,
      click: tabs.archiveMenuAction(members, 'below', win)
    }
  ]
  win.popupMenu(Menu.buildFromTemplate(template))
}

function duplicateSplit(win: BrowserWindowController, splitId: string): void {
  const split = store.state.splits[splitId]
  if (!split) return
  let after = split.tabIds[split.tabIds.length - 1]
  const copies = split.tabIds.map((id) => (after = win.newTab({ url: tabs.get(win.pageId(id))?.url ?? 'about:blank', afterTabId: after, background: true })))
  for (const id of copies.slice(1)) win.addSplit({ tabId: copies[0], withTabId: id, direction: split.direction })
}

function rebuildSplit(spaceId: string, tabIds: string[], direction: SplitDirection, sizes: number[], title?: string): void {
  store.update((s) => {
    const ids = tabIds.filter((id) => s.tabs[id]?.spaceId === spaceId)
    if (ids.length < 2) return
    const id = uid()
    s.splits[id] = { id, tabIds: ids, direction, sizes: ids.length === tabIds.length ? sizes : ids.map(() => 1 / ids.length), title }
    for (const t of ids) s.tabs[t].splitId = id
  })
}

function renameTab(win: BrowserWindowController, tabId: string): void {
  const tab = tabs.get(tabId)
  const inSidebar = !sidebarHidden(win.state) && win.kind !== 'little' && !tab?.splitId && tab?.location !== 'favorite'
  if (inSidebar) win.send('command', { id: `rename:${tabId}` })
  else win.openOverlay({ kind: 'rename', tabId })
}

function plusMenu(win: BrowserWindowController): void {
  const menu = Menu.buildFromTemplate([
    { label: 'New Tab', accelerator: 'CmdOrCtrl+T', click: () => runCommand(win, 'tab.new') },
    { label: 'New Split View', click: () => runCommand(win, 'split.add') },
    { label: 'New Folder', click: () => runCommand(win, 'folder.new') },
    { type: 'separator' },
    { label: 'New Space…', click: () => runCommand(win, 'space.new') },
    { label: 'New Profile…', click: () => runCommand(win, 'profile.new') },
    { type: 'separator' },
    { label: 'New Little OpenArc Window', click: () => windows.createLittle() },
    { label: 'New Incognito Window', click: () => windows.createIncognito({ profileId: win.state.profileId }) }
  ])
  win.popupMenu(menu)
}

// Preserve the interleaved order of pinned pages and subfolders even when a branch is collapsed.
function folderContents(folder: Folder) {
  const { spaceId } = folder
  const profileId = store.state.spaces.find(sp => sp.id === spaceId)?.profileId
  const pinned = Object.values(store.state.tabs).filter(t => t.spaceId === spaceId && t.profileId === profileId && t.location === 'pinned' && t.windowScope === null)
  type Entry = Folder | (typeof pinned)[number]
  const children = new Map<string, Entry[]>()
  for (const item of [...Object.values(store.state.folders), ...pinned]) {
    const parent = 'parentId' in item ? item.parentId : item.folderId
    if (!parent || item.spaceId !== spaceId) continue
    const list = children.get(parent) ?? []
    list.push(item)
    children.set(parent, list)
  }
  const folders: Folder[] = []
  const pages: typeof pinned = []
  const seen = new Set<string>()
  const stack: Entry[] = [folder]
  while (stack.length) {
    const item = stack.pop()!
    if (!('parentId' in item)) pages.push(item)
    else if (!seen.has(item.id)) {
      seen.add(item.id)
      folders.push(item)
      stack.push(...(children.get(item.id) ?? []).sort((a, b) => b.order - a.order))
    }
  }
  const ids = new Set(pages.map(t => t.id))
  const splits = Object.values(store.state.splits).filter(split => split.tabIds.every(id => ids.has(id)))
  return { folders, pages, splits }
}

function folderMenu(win: BrowserWindowController, folderId: string): void {
  const folder = store.state.folders[folderId]
  const space = store.state.spaces.find(sp => sp.id === folder?.spaceId && !sp.draft)
  if (win.kind !== 'main' || !folder || !space) return
  const { profileId, id: spaceId } = space
  const spaces = store.state.spaces.filter(sp => !sp.draft && sp.id !== spaceId)
  const available = () => !win.win.isDestroyed() && store.state.folders[folderId] === folder && folder.spaceId === spaceId &&
    store.state.spaces.some(sp => sp.id === spaceId && sp.profileId === profileId)
  const action = (fn: () => void) => () => {
    if (available()) fn()
  }

  const duplicate = (): void => store.action(() => {
    const { folders, pages, splits } = folderContents(folder)
    const ids = new Map<string, string>()
    for (const f of folders) ids.set(f.id, uid())
    store.update(s => {
      for (const f of folders) {
        const id = ids.get(f.id)!
        const parentId = f === folder ? f.parentId : ids.get(f.parentId!)!
        s.folders[id] = { ...f, id, parentId, arcItemId: undefined, arcItemAliases: undefined, importSource: undefined, importRoot: undefined }
      }
      for (const t of pages) {
        const page = menuPage(win, t)
        const copy = tabs.duplicate(page.id)
        if (!copy) continue
        ids.set(t.id, copy.id)
        Object.assign(copy, {
          location: 'pinned', folderId: ids.get(t.folderId!), order: t.order, savedUrl: t.savedUrl, savedTitle: t.savedTitle,
          customTitle: t.customTitle, customIcon: t.customIcon, muted: page.muted
        })
      }
    })
    for (const split of splits) rebuildSplit(spaceId, split.tabIds.map(id => ids.get(id)!), split.direction, [...split.sizes], split.title)
    dispatch(win, 'folder.move', { folderId: ids.get(folderId), spaceId, parentId: folder.parentId, anchorId: folderId, after: true, index: 0 })
  })

  const promote = (): void => {
    const id = uid()
    const focused = win.focusedTabId()
    const row = focused && tabs.rowId(focused)
    const { folders, pages } = folderContents(folder)
    const promoted = store.action(() => {
      store.update(s => {
        s.spaces.push({ id, name: folder.name, icon: folder.customIcon || '●', profileId, theme: structuredClone(space.theme) })
      })
      dispatch(win, 'folder.move', { folderId, spaceId: id, parentId: null, index: 0 })
      if (folder.spaceId !== id) {
        store.update(s => { s.spaces = s.spaces.filter(sp => sp.id !== id) })
        return false
      }
      // Only unwrap the moved folder. Deleting the subtree here would also close its pages.
      store.update(s => {
        for (const f of folders) if (f.parentId === folderId) f.parentId = null
        for (const page of pages) if (page.folderId === folderId) page.folderId = null
        delete s.folders[folderId]
      })
      return true
    })
    if (!promoted) return
    win.activateSpace(id)
    if (row && pages.some(t => t.id === row)) win.activateTab(row)
  }

  const urls = folderContents(folder).pages.map(t => pageLink(shownUrl(menuPage(win, t))))
  const shareable = urls.filter(url => /^https?:/.test(url))
  const menu = Menu.buildFromTemplate([
    {
      label: 'Share Links…', enabled: shareable.length > 0,
      click: action(() => new ShareMenu({ urls: shareable }).popup({ window: win.win }))
    },
    { type: 'separator' },
    { label: 'New Nested Folder…', click: action(() => dispatch(win, 'folder.new', { spaceId, parentId: folderId })) },
    { label: `Turn “${folder.name.replaceAll('&', '&&')}” into Space`, click: action(promote) },
    {
      label: 'Copy All Links', enabled: urls.length > 0,
      click: action(() => {
        void copyText(win, urls.join('\n'), 'Copied item links')
      })
    },
    { type: 'separator' },
    { label: 'Change Icon…', click: action(() => win.send('command', { id: `folder.icon:${folderId}` })) },
    { label: 'Rename…', click: action(() => win.send('command', { id: `rename:${folderId}` })) },
    { type: 'separator' },
    { label: 'Duplicate', click: action(duplicate) },
    {
      label: 'Move to', enabled: !!spaces.length,
      submenu: spaces.map(sp => ({
        label: spaceLabel(sp, '  ').replaceAll('&', '&&'),
        click: action(() => dispatch(win, 'sidebar.move', { ids: [folderId], spaceId: sp.id, parentId: null }))
      }))
    },
    { type: 'separator' },
    { label: 'Delete', click: action(() => dispatch(win, 'folder.delete', { folderId })) }
  ])
  win.popupMenu(menu)
}

/** Arc's "New Space": a draft Space opens right away and the sidebar becomes its "Create a Space" panel. */
function newDraftSpace(win: BrowserWindowController, newProfile = false): void {
  if (win.kind !== 'main') return
  const id = store.state.spaces.find((sp) => sp.draft)?.id ?? uid()
  if (!store.state.spaces.some((sp) => sp.id === id)) {
    const theme = THEME_PRESETS[Math.floor(Math.random() * THEME_PRESETS.length)]
    store.update((st) => {
      st.spaces.push({ id, name: '', icon: '●', profileId: win.state.profileId, theme: { ...theme }, draft: true, returnTo: win.state.activeSpaceId })
    })
  }
  if (newProfile) store.update((st) => void (st.spaces.find((sp) => sp.id === id)!.askProfile = true))
  if (sidebarHidden(win.state)) win.send('command', { id: 'sidebar.toggle' })
  win.activateSpace(id)
  if (newProfile) win.send('command', { id: `space.newProfile:${id}` })
}

function profileItems(win: BrowserWindowController, spaceId: string, newProfile: () => void): MenuItemConstructorOptions[] {
  const space = store.state.spaces.find((sp) => sp.id === spaceId)
  return [
    ...store.state.profiles.map((p) => ({
      label: p.name,
      type: 'radio' as const,
      checked: space?.profileId === p.id,
      click: () => dispatch(win, 'space.update', { spaceId, profileId: p.id })
    })),
    { type: 'separator' },
    { label: 'New Profile…', click: newProfile }
  ]
}

export function spaceProfileMenu(win: BrowserWindowController, spaceId: string, anchor: Rect): void {
  win.popupMenu(Menu.buildFromTemplate(profileItems(win, spaceId, () => win.send('command', { id: `space.newProfile:${spaceId}` }))), {
    x: Math.round(anchor.x),
    y: Math.round(anchor.y + anchor.height + 4)
  })
}

function renameSpace(win: BrowserWindowController, spaceId: string): void {
  if (win.win.isDestroyed() || !store.state.spaces.some(space => space.id === spaceId)) return
  if (sidebarHidden(win.state)) return win.openOverlay({ kind: 'rename', spaceId })
  // Only the shell knows whether the sidebar or Manage Spaces currently owns the header.
  if (!win.shell.webContents.isDestroyed()) win.shell.webContents.send('command', { id: `space.rename:${spaceId}` })
}

function spaceMenu(win: BrowserWindowController, spaceId: string, anchor?: Rect): void {
  const space = store.state.spaces.find((s) => s.id === spaceId)
  if (!space) return
  // An unfinished New Space is no replacement. Cancelling it would leave nothing.
  const canDelete = (): boolean => store.state.spaces.some((s) => s.id !== spaceId && !s.draft)
  const menu = Menu.buildFromTemplate([
    { label: 'Change Space Icon…', click: () => win.openOverlay({ kind: 'spaceEditor', spaceId, mode: 'icon', anchor }) },
    { label: 'Rename Space…', click: () => renameSpace(win, spaceId) },
    { label: 'Edit Theme Color…', click: () => win.openOverlay({ kind: 'spaceEditor', spaceId }) },
    { label: 'Set Profile', submenu: profileItems(win, spaceId, () => win.openOverlay({ kind: 'newProfile', spaceId })) },
    { type: 'separator' },
    { label: 'New Folder', click: () => dispatch(win, 'folder.new', { spaceId }) },
    { type: 'separator' },
    { label: 'New Space…', click: () => newDraftSpace(win) },
    { label: 'Manage Spaces…', click: () => runCommand(win, 'library.spaces') },
    { type: 'separator' },
    {
      label: 'Delete Space',
      enabled: canDelete(),
      click: async () => {
        const target = store.state.spaces.find(s => s.id === spaceId)
        if (win.win.isDestroyed() || !target || !canDelete()) return
        const { name, profileId } = target
        const res = await dialog.showMessageBox(win.win, { type: 'warning', message: `Delete "${name}"?`, detail: 'All pinned and Today tabs in this Space will be removed.', buttons: ['Delete', 'Cancel'], defaultId: 1, cancelId: 1 })
        if (res.response !== 0 || win.win.isDestroyed()) return
        // Another window can rename, move or remove the Space while the sheet is open.
        const current = store.state.spaces.find(s => s.id === spaceId)
        if (current && current.name === name && current.profileId === profileId) dispatch(win, 'space.delete', { spaceId })
      }
    }
  ])
  win.popupMenu(menu)
}
