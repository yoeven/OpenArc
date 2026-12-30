import { app, type WebContents } from 'electron'
import { lstatSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { ActionPayload } from '@shared/actions'
import type { Tab } from '@shared/types'
import { store, type RecoveryWindow } from './store'
import { windows, type BrowserWindowController } from './windows'

/** Only the process holding the instance lock owns this empty marker. A cancelled quit must leave it in place. */
function markSession(): boolean {
  const path = join(app.getPath('userData'), 'SessionRunning')
  try {
    const previous = lstatSync(path, { throwIfNoEntry: false })
    if (!previous) writeFileSync(path, '', { flag: 'wx', mode: 0o600 })
    const marker = previous ?? lstatSync(path)
    if (!marker.isFile() || marker.size || marker.nlink !== 1 || (process.getuid && marker.uid !== process.getuid())) return false
    app.once('quit', (_event, code) => {
      if (code !== 0) return
      try {
        const now = lstatSync(path, { throwIfNoEntry: false })
        if (now?.dev === marker.dev && now.ino === marker.ino && now.size === 0) unlinkSync(path)
      } catch {
        console.warn('Unable to clear the session marker')
      }
    })
    return !!previous
  } catch {
    console.warn('Unable to mark this session for crash recovery')
    return false
  }
}

export function beginSession(): boolean {
  const interrupted = markSession()
  const previous = store.recoveryWindows
  const { settings, lastSession } = store.state
  if (!interrupted || !settings.restoreSession || !settings.onboarded) {
    store.recoveryWindows = undefined
  } else if (previous) {
    // The most recently focused main window can differ from the last one whose tab changed.
    const first = previous[0]
    if (first) {
      const { activeSpaceId, activeTabBySpace, mru, sidebarCollapsed, bounds } = first
      store.state.lastSession = { activeSpaceId, activeTabBySpace, mru, sidebarCollapsed, bounds }
    } else lastSession.activeTabBySpace = {}
  }
  return interrupted
}

interface Recovery {
  owner: BrowserWindowController
  ids: string[]
  saved: WeakSet<Tab>
  valid: () => boolean
  finish: (restore: boolean) => void
}

let pending: Recovery | undefined

/** The selected panes would normally be visible and exempt from auto-archive. */
export function pendingRecoveryTabs(): readonly string[] {
  return pending?.ids ?? []
}

/** An extension can reload any tab it can enumerate, including a saved page in another Space. */
export function isDeferredRecoveryTab(tab: Tab): boolean {
  return !!pending && !tab.webContentsId && pending.saved.has(tab)
}

export function offerStartupRecovery(owner: BrowserWindowController): void {
  const { lastSession, tabs, splits } = store.state
  const { activeTabBySpace: selection, activeSpaceId: spaceId } = lastSession
  if (pending || !spaceId || owner.kind !== 'main' || !owner.state) return
  const previous: RecoveryWindow[] = store.recoveryWindows ?? [{ ...lastSession, kind: 'main', profileId: owner.state.profileId, activeSpaceId: spaceId }]
  store.recoveryWindows = undefined
  const claimed = new Set<string>()
  const targets = previous.map(row => {
    const selected = row.activeTabBySpace[row.activeSpaceId] ?? null
    const splitId = selected ? tabs[selected]?.splitId : null
    const panes = splitId ? splits[splitId]?.tabIds ?? [] : selected ? [selected] : []
    // A native view belongs to one window. Keep a shared selection in the most recently focused window.
    if (panes.some(id => claimed.has(id))) {
      const blank = { ...row, activeTabBySpace: { ...row.activeTabBySpace, [row.activeSpaceId]: null } }
      return { row: blank, selected: null, splitId: null, pages: [] }
    }
    const pages = panes.map(id => {
      claimed.add(id)
      return { id, tab: tabs[id], url: tabs[id]?.url }
    })
    return { row, selected, splitId, pages }
  })
  const first = targets[0]
  if (!first || (targets.length === 1 && !first.selected)) return
  const shell = owner.shell.webContents
  const valid = (): boolean => {
    const { settings, lastSession, tabs, splits, spaces } = store.state
    if (!settings.onboarded || !settings.restoreSession || owner.kind !== 'main' || owner.win.isDestroyed() ||
        owner.state?.activeSpaceId !== spaceId || owner.state.profileId !== first.row.profileId || owner.activeTabId() || owner.state.peekTabId) return false
    // A new selection in any regular window supersedes this startup snapshot.
    if (lastSession.activeTabBySpace !== selection || lastSession.activeSpaceId !== spaceId) return false
    const elsewhere = windows.shownElsewhere(owner)
    return targets.every(({ row, selected, splitId, pages }) => {
      if (!spaces.some(sp => sp.id === row.activeSpaceId && sp.profileId === row.profileId && !sp.draft) ||
          (row.activeTabBySpace[row.activeSpaceId] ?? null) !== selected) return false
      if (!selected) return true
      const panes = splitId && splits[splitId]?.tabIds
      if (splitId && (!panes || !panes.includes(selected) || panes.length !== pages.length || pages.some(({ id }, i) => panes[i] !== id))) return false
      return pages.every(({ id, tab, url }) => tab && tabs[id] === tab && tab.url === url && tab.windowScope === null &&
        tab.profileId === row.profileId && tab.splitId === splitId && (tab.location === 'favorite' || tab.spaceId === row.activeSpaceId) && !elsewhere.has(id))
    })
  }
  if (!valid()) return

  const dismiss = (): void => finish(false)
  const unsubscribe = store.onChange(() => {
    if (!valid()) dismiss()
  })
  const finish = (restore: boolean): void => {
    pending = undefined
    store.recoveryWindows = undefined
    unsubscribe()
    owner.win.off('closed', dismiss)
    if (!owner.win.isDestroyed() && !shell.isDestroyed()) shell.send('startupRecoveryEnded')
    if (restore) {
      for (const { row, selected } of targets.slice(1)) {
        const sibling = windows.createMain({ blank: true, inactive: true, spaceId: row.activeSpaceId, sidebarCollapsed: row.sidebarCollapsed, bounds: row.bounds ?? undefined })
        store.updateWindow(sibling.id, w => {
          w.activeTabBySpace = { ...row.activeTabBySpace }
          w.focusedTabId = selected
          w.mru = [...row.mru]
        }, false)
      }
      store.updateWindow(owner.id, w => { w.activeTabBySpace = { ...selection, [spaceId]: null } }, !first.selected)
      if (first.selected) owner.activateTab(first.selected)
    } else store.dismissRecovery(selection)
  }
  owner.win.once('closed', dismiss)
  store.recoveryWindows = targets.map(target => target.row)
  pending = { owner, ids: [...claimed], saved: new WeakSet(Object.values(tabs)), valid, finish }
}

export function startupRecovery(sender: WebContents, action: ActionPayload<'session.recovery'>['action']): boolean {
  if (!pending || sender !== pending.owner.shell.webContents || sender.isDestroyed() || !sender.session.isPersistent()) return false
  if (!pending.valid()) {
    pending.finish(false)
    return false
  }
  if (action === 'check') return true
  if (action === 'dismiss' || action === 'restore') pending.finish(action === 'restore' && !pending.owner.overlayKind())
  return false
}
