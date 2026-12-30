import { useLayoutEffect, useRef } from 'react'
import { sidebarHidden } from '@shared/sidebar'
import { invoke, on } from '../lib/api'
import { useStore, useWin } from '../lib/store'

// The floating sidebar may not exist yet when a blank window picks its first tab.
const positions = new Map<string, number>()
const lists = new Map<string, HTMLElement>()
const revealed = new WeakSet<HTMLElement>()
const floating = document.documentElement.dataset.view === 'overlay'

export function revealSidebarRow(list: HTMLElement, top: number, reduced: boolean): void {
  // The previous owner's last scroll can arrive after the new owner starts
  // revealing a row. Its saved position is stale until it owns the list again.
  revealed.add(list)
  list.scrollTo({ top, behavior: reduced ? 'instant' : 'smooth' })
}

function hasSpace({ app, windowId }: ReturnType<typeof useStore.getState>, spaceId: string): boolean {
  // Incognito lists belong to a virtual Space that never enters the saved Spaces.
  const win = app?.windows[windowId]
  if (win && win.kind !== 'main') return win.activeSpaceId === spaceId
  return !!app?.spaces.some(space => space.id === spaceId)
}

useStore.subscribe((state, previous) => {
  if (!state.app || state.app.spaces === previous.app?.spaces) return
  for (const id of positions.keys()) if (!hasSpace(state, id)) positions.delete(id)
})
on('sidebarScroll', ({ spaceId, top }) => {
  const state = useStore.getState()
  if (state.app && !hasSpace(state, spaceId)) return
  const list = lists.get(spaceId)
  if (list && revealed.has(list)) return
  positions.set(spaceId, top)
  if (list && list.scrollTop !== top) list.scrollTop = top
})

export function useSidebarScroll(spaceId: string) {
  const ref = useRef<HTMLDivElement>(null)
  const ownsList = useWin(sidebarHidden) === floating
  const active = useStore(s => s.app?.windows[s.windowId]?.activeSpaceId === spaceId && (!s.spaceOverride || s.spaceOverride.spaceId === spaceId))
  useLayoutEffect(() => {
    const list = ref.current
    if (!ownsList || !list) return
    lists.set(spaceId, list)
    const saved = positions.get(spaceId)
    if (saved !== undefined && saved !== list.scrollTop) list.scrollTop = saved

    const save = (): void => {
      if (!hasSpace(useStore.getState(), spaceId)) return
      const top = list.scrollTop
      if (top === (positions.get(spaceId) ?? 0)) return
      positions.set(spaceId, top)
      void invoke('sidebar.scrollPosition', { spaceId, top })
    }
    // A click (including one forwarded by the picker) can arrive before scrollend.
    list.addEventListener('pointerup', save, true)
    list.addEventListener('scrollend', save)

    return () => {
      list.removeEventListener('pointerup', save, true)
      list.removeEventListener('scrollend', save)
      revealed.delete(list)
      lists.delete(spaceId)
      save()
    }
  }, [spaceId, ownsList])
  // A profile switch can change Favorites above every mounted Space. Only
  // compensate for a header that resizes while this very list stays visible.
  useLayoutEffect(() => {
    const list = ref.current
    if (!active || !ownsList || !list) return
    const sidebar = list.closest('[data-sidebar]')!
    const offset = (): number => list.getBoundingClientRect().top - sidebar.getBoundingClientRect().top
    let y = offset()
    const resize = new ResizeObserver(() => {
      const next = offset()
      if (y !== next && list.scrollTop > 0) list.scrollTop += next - y
      y = next
    })
    resize.observe(list)
    return () => resize.disconnect()
  }, [active, ownsList])
  return ref
}
