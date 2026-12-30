import type { Folder } from '@shared/types'
import { store, uid } from './store'
import type { BrowserWindowController } from './windows'

type Answer = false | 'once' | 'always'
const pending = new WeakMap<BrowserWindowController, { requestId: string; resolve: (answer: Answer) => void }>()

/** The whole destination path is part of the choice, including the names of enclosing folders. */
export function moveFolderTarget(spaceId: string, folderId?: string | null): () => boolean {
  const path = new Map<string, () => boolean>()
  while (folderId) {
    const folder: Folder | undefined = store.state.folders[folderId]
    if (!folder || folder.spaceId !== spaceId || path.has(folderId)) return () => false
    const { id, name, parentId }: Folder = folder
    path.set(id, () => store.state.folders[id] === folder && folder.name === name && folder.parentId === parentId && folder.spaceId === spaceId)
    folderId = parentId
  }
  return () => Array.from(path.values()).every(matches => matches())
}

/** Keep the confirmation and its move in main. Only a committed move can disable future prompts. */
export async function withProfileMove(win: BrowserWindowController, tabIds: string[], spaceId: string, move: (prompted: boolean) => boolean): Promise<boolean> {
  const space = store.state.spaces.find(s => s.id === spaceId && !s.draft)
  if (!space || win.win.isDestroyed()) return false
  const { name, profileId } = space
  const crossing = tabIds.find(id => store.state.tabs[id]?.profileId !== profileId)
  if (!crossing || !store.state.settings.confirmProfileMove) return move(false)
  const pages = tabIds.map(id => {
    const page = store.state.tabs[win.pageId(id)]
    const url = page?.url
    return () => !!page && store.state.tabs[win.pageId(id)] === page && page.url === url
  })
  cancelProfileMove(win)
  const answer = await new Promise<Answer>(resolve => {
    const requestId = uid()
    pending.set(win, { requestId, resolve })
    win.openOverlay({ kind: 'moveTab', moveRequestId: requestId, spaceId, tabId: crossing, count: tabIds.length })
  })
  if (!answer || win.win.isDestroyed() || !store.state.spaces.includes(space) || space.draft || space.name !== name ||
      space.profileId !== profileId || !pages.every(matches => matches())) return false
  if (!move(true)) return false
  if (answer === 'always') store.update(s => void (s.settings.confirmProfileMove = false))
  return true
}

export function answerProfileMove(win: BrowserWindowController, requestId: string, ok: boolean, dontAsk: boolean): void {
  const p = pending.get(win)
  if (!p || p.requestId !== requestId) return
  pending.delete(win)
  win.closeOverlay()
  p.resolve(ok ? dontAsk ? 'always' : 'once' : false)
}

export function cancelProfileMove(win: BrowserWindowController, requestId?: string): void {
  const p = pending.get(win)
  if (requestId && p?.requestId !== requestId) return
  pending.delete(win)
  p?.resolve(false)
}
