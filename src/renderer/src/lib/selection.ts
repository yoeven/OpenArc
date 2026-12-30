import { create } from 'zustand'
import type { AppState, Folder, Tab } from '@shared/types'
import { hiddenInFolder } from '@shared/sidebar'
import { on } from './api'
import { activeSpaceIdOf, activeTabIdOf, useStore } from './store'

interface Selection {
  ids: ReadonlySet<string>
  anchor: string | null
}

export const useSelection = create<Selection>(() => ({ ids: new Set<string>(), anchor: null }))

export const clearSelection = (): void => {
  const { ids, anchor } = useSelection.getState()
  if (ids.size || anchor) useSelection.setState({ ids: new Set<string>(), anchor: null })
}

export const useRowSelection = (id: string): boolean | undefined =>
  useSelection(s => s.ids.size ? s.ids.has(id) : undefined)

const rowOf = (app: AppState | null, id: string): Tab | Folder | undefined => app?.tabs[id] ?? app?.folders[id]

export function visibleRows(scope: ParentNode): string[] {
  const rows = scope.querySelectorAll<HTMLElement>('[data-tab-row], [data-folder-row], [data-split-row]')
  return [...rows].filter(el => !el.closest('[inert]')).map(el => (el.dataset.tabRow ?? el.dataset.folderRow ?? el.dataset.splitRow)!)
}

export function selectTab(id: string, range: boolean, row: HTMLElement): void {
  const { ids, anchor } = useSelection.getState()
  const scope = row.closest('[data-space-page]') ?? document
  const order = visibleRows(scope)
  const state = useStore.getState()
  const current = activeTabIdOf(state)
  const splitId = current && state.app?.tabs[current]?.splitId
  const active = splitId ? state.app?.splits[splitId]?.tabIds.find(key => order.includes(key)) : current
  if (!range) {
    const seed = new Set(ids.size ? ids : active ? [active] : [])
    if (!seed.delete(id)) seed.add(id)
    const next = new Set(order.filter(key => seed.has(key)))
    useSelection.setState({ ids: next, anchor: next.size ? id : null })
    return
  }
  const from = anchor && order.includes(anchor) ? anchor : active && order.includes(active) ? active : id
  const a = order.indexOf(from)
  const b = order.indexOf(id)
  if (a < 0 || b < 0) return
  useSelection.setState({ ids: new Set(order.slice(Math.min(a, b), Math.max(a, b) + 1)), anchor: from })
}

if (typeof window !== 'undefined' && window.openarc) {
  on('command', ({ id }) => id === 'selection.clear' && clearSelection())
  window.addEventListener('keydown', e => e.key === 'Escape' && clearSelection())
  window.addEventListener('pointerdown', e => {
    if (e.button === 0 && !(e.target as Element).closest('[data-tab-row], [data-folder-row], [data-split]')) clearSelection()
  }, true)
  useStore.subscribe((s, prev) => {
    const { ids } = useSelection.getState()
    if (!ids.size) return
    const space = activeSpaceIdOf(s)
    if (space !== activeSpaceIdOf(prev) || activeTabIdOf(s) !== activeTabIdOf(prev) ||
      s.overlay?.kind === undefined && prev.overlay?.kind === 'sidebar') return clearSelection()
    if (s.app === prev.app || !s.app) return
    const win = s.app.windows[s.windowId]
    for (const id of ids) {
      // A Library column can select rows outside the active Space.
      const row = rowOf(s.app, id)
      if (!row || row.spaceId && row.spaceId !== (rowOf(prev.app, id)?.spaceId ?? space)) return clearSelection()
      if (!win || hiddenInFolder(s.app, win, id)) return clearSelection()
    }
  })
}
