import { useState } from 'react'
import { SortableContext, rectSortingStrategy, useSortable } from '@dnd-kit/sortable'
import { useDroppable } from '@dnd-kit/core'
import type { Tab } from '@shared/types'
import { Favicon } from '../components/Favicon'
import { SpaceIcon } from '../components/SpaceIcon'
import { invoke } from '../lib/api'
import { dragFlag } from '../lib/layout'
import { tabTitle } from '../lib/store'
import { activateSidebarRow, RecordingDot, tabFailure, useRowIds } from './TabRow'

function FavoriteTile({ tab, active }: { tab: Tab; active: boolean }): React.JSX.Element {
  const { listeners, setNodeRef } = useSortable({ id: tab.id, data: { kind: 'tab', container: 'favorites' }, transition: null })
  const failure = tabFailure(tab)
  const drifted = tab.savedUrl && tab.url !== tab.savedUrl && (tab.live || !!failure)
  const [badGlow, setBadGlow] = useState<string | null>(null)
  const glow = !failure && !tab.customIcon && tab.favicon && tab.favicon !== badGlow ? tab.favicon : null
  return (
    <div
      ref={setNodeRef}
      data-favorite={tab.id}
      {...listeners}
      role="button"
      tabIndex={0}
      aria-current={active ? 'page' : undefined}
      aria-label={tabTitle(tab)}
      aria-description={failure?.label}
      onKeyDown={e => activateSidebarRow(e)}
      title={failure ? `${tabTitle(tab)} — ${failure.label}` : tabTitle(tab)}
      onClick={() => !dragFlag.active && invoke('tab.activate', { tabId: tab.id, fromSidebar: true })}
      onDoubleClick={() => drifted && invoke('tab.reset', { tabId: tab.id })}
      onContextMenu={(e) => {
        e.preventDefault()
        invoke('tab.menu', { tabId: tab.id })
      }}
      className="relative flex h-[47px] items-center justify-center oa-sidebar-tile transition-colors *:pointer-events-none"
      style={{ background: active ? 'var(--oa-tile-active)' : 'var(--oa-tile)' }}
    >
      {/* Arc rims the selected Favorite with its own favicon, blurred out to the tile's edges. */}
      {active && (
        <>
          <span className="pointer-events-none absolute inset-0 overflow-hidden oa-sidebar-tile">
            {glow && <img src={glow} draggable={false} onError={() => setBadGlow(glow)} className="absolute inset-0 h-full w-full" style={{ filter: 'blur(13.5px) saturate(2.4)', transform: 'scale(1.5)' }} />}
          </span>
          <span className="pointer-events-none absolute inset-[2px] rounded-[13.5px]" style={{ background: 'var(--oa-tile-fill)' }} />
        </>
      )}
      {failure ? (
        <failure.Icon size={16} className="relative oa-dim" aria-hidden />
      ) : tab.customIcon ? (
        <span className={`relative flex ${tab.live || active ? '' : 'opacity-80'}`} style={{ color: 'var(--oa-text)' }}>
          <SpaceIcon icon={tab.customIcon} size={16} />
        </span>
      ) : (
        <Favicon src={tab.favicon} url={tab.url} size={16} className={`relative ${tab.live || active ? '' : 'opacity-80'}`} />
      )}
      {tab.live && !active && <span className="absolute bottom-[5px] h-[3px] w-[3px] rounded-full" style={{ background: 'var(--oa-text-faint)' }} />}
      {/* Measured on Arc: the dot sits 6 px in from the tile's bottom right, and a Favorite has no audio mark. */}
      {tab.recording && <RecordingDot className="absolute bottom-[6px] right-[6px]" />}
    </div>
  )
}

/** `placeholder` shows the empty drop target while a tab is dragged and there are no favorites yet. */
export function Favorites({ tabs, activeTabId, placeholder = false }: { tabs: Tab[]; activeTabId: string | null; placeholder?: boolean }): React.JSX.Element {
  const { setNodeRef, isOver } = useDroppable({ id: 'favorites', data: { kind: 'container', container: 'favorites' } })
  const items = useRowIds(tabs)
  const cols = tabs.length <= 3 ? 3 : tabs.length === 4 ? 4 : 3
  return (
    <SortableContext id="favorites" items={items} strategy={rectSortingStrategy}>
      <div
        ref={setNodeRef}
        className="grid gap-[8px] oa-sidebar-tile transition-colors"
        style={{ gridTemplateColumns: `repeat(${cols}, minmax(0, 1fr))`, minHeight: tabs.length ? undefined : 10, background: isOver && !tabs.length ? 'var(--oa-hover)' : undefined }}
      >
        {tabs.map((t) => (
          <FavoriteTile key={t.id} tab={t} active={t.id === activeTabId} />
        ))}
        {placeholder && (
          <div
            className="col-span-full flex h-[47px] items-center justify-center oa-sidebar-tile text-[11px] transition-colors"
            style={{ border: `1px dashed ${isOver ? 'var(--oa-text-faint)' : 'var(--oa-divider)'}`, color: isOver ? 'var(--oa-text-dim)' : 'var(--oa-text-faint)' }}
          >
            Drop here to add to Favorites
          </div>
        )}
      </div>
    </SortableContext>
  )
}
