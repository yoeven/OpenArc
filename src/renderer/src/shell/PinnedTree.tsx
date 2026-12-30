import { useReducedMotion } from '../lib/reducedMotion'
import { memo } from 'react'
import { AnimatePresence, motion, useIsPresent } from 'motion/react'
import { SortableContext, verticalListSortingStrategy } from '@dnd-kit/sortable'
import { useDroppable } from '@dnd-kit/core'
import { useShallow } from 'zustand/react/shallow'
import type { Folder, Split, Tab } from '@shared/types'
import { folderPreviews } from '@shared/sidebar'
import { invoke } from '../lib/api'
import { SpaceIcon } from '../components/SpaceIcon'
import { clearSelection, selectTab, useRowSelection, useSelection } from '../lib/selection'
import { dragFlag } from '../lib/layout'
import { isFolder, usePinnedEntries, useStore } from '../lib/store'
import { activateSidebarRow, InlineRename, rowIndent, SplitRow, TabRow, useRowDnd, useRowIds } from './TabRow'

export function FolderGlyph({ folder, preview }: { folder: Folder; preview?: boolean }): React.JSX.Element {
  if (folder.customIcon) return <SpaceIcon icon={folder.customIcon} size={17} />
  return (
    <svg width="22" height="20" viewBox="0 0 22 20" strokeLinejoin="round" strokeLinecap="round" className="shrink-0" aria-hidden="true">
      <g fill="var(--oa-folder-fill)" stroke="var(--oa-text)" strokeWidth="1.45">
        {folder.open ? (
          <>
            <path d="M4 16 1 5Q.6 3 2.6 3h4q.8 0 1.6.7l1 1h5q1.6 0 2 2L18 16Z" fill="color-mix(in srgb,var(--oa-folder-fill) 60%, white)" />
            <path d="m4 15 2.1-7.3Q6.6 6 8.4 6h11Q21.6 6 21 8l-2.4 7.8Q18.1 18 16 18H5.6Q3.3 18 4 15Z" />
          </>
        ) : (
          <>
            <path d="M2.5 6V4A2 2 0 0 1 4.5 2H9q.8 0 1.5.6L13 4h4.5q2 0 2 2" fill="color-mix(in srgb,var(--oa-folder-fill) 50%, white)" />
            <rect x="2.5" y="5.6" width="17" height="13.1" rx="2" />
            {preview && <g stroke="none" fill="var(--oa-text)">{[7, 11, 15].map(x => <circle key={x} cx={x} cy="12" r="1.15" />)}</g>}
          </>
        )}
      </g>
    </svg>
  )
}

const FolderRow = memo(function FolderRow({ folder, preview, depth, container, renaming, clearRenaming }: { folder: Folder; preview: boolean; depth: number; container: string; renaming: boolean; clearRenaming: (id: null) => void }): React.JSX.Element {
  const { attributes, listeners, setNodeRef, present, style } = useRowDnd(folder.id, { kind: 'folder', container, folderId: folder.id }, renaming)
  const selected = useRowSelection(folder.id)
  return (
    <div inert={!present} className="flex h-[41px] items-center">
      <div
        ref={setNodeRef}
        {...attributes}
        {...listeners}
        className="oa-row group flex h-[36px] w-full items-center gap-[8px] pr-2"
        style={{ ...style, marginLeft: rowIndent(depth), paddingLeft: 8, minWidth: 0 }}
        data-folder-row={folder.id}
        data-active={selected ?? false}
        aria-pressed={selected}
        aria-expanded={folder.open}
        aria-label={folder.name}
        onClick={e => {
          if (renaming || dragFlag.active || e.ctrlKey) return
          if (e.metaKey || e.shiftKey) return selectTab(folder.id, e.shiftKey, e.currentTarget)
          clearSelection()
          invoke('folder.toggle', { folderId: folder.id })
        }}
        onKeyDown={e => {
          if (renaming || e.target !== e.currentTarget || dragFlag.active) return
          activateSidebarRow(e, folder.id)
          if (!e.altKey && !e.metaKey && !e.ctrlKey && !e.shiftKey && (e.key === 'ArrowLeft' || e.key === 'ArrowRight')) {
            e.preventDefault()
            if (!e.repeat && folder.open !== (e.key === 'ArrowRight')) invoke('folder.toggle', { folderId: folder.id, open: e.key === 'ArrowRight' })
          }
        }}
        onContextMenu={(e) => {
          e.preventDefault()
          e.stopPropagation()
          const { ids } = useSelection.getState()
          if (ids.size > 1 && ids.has(folder.id)) return void invoke('tabs.menu', { tabIds: [...ids] })
          clearSelection()
          invoke('folder.menu', { folderId: folder.id })
        }}
      >
        {/* Disclosure replaces the SVG under a rapid second press. Keep both events on the row. */}
        <span className="pointer-events-none flex h-[20px] w-[20px] shrink-0 items-center justify-center">
          <FolderGlyph folder={folder} preview={preview} />
        </span>
        {renaming ? (
          <InlineRename
            value={folder.name}
            onDone={(v) => {
              clearRenaming(null)
              if (v?.trim() && v.trim() !== folder.name) invoke('folder.rename', { folderId: folder.id, name: v.trim() })
            }}
          />
        ) : (
          <span className="min-w-0 flex-1 truncate text-[14px] font-semibold" style={{ color: 'var(--oa-text)' }}>
            {folder.name}
          </span>
        )}
      </div>
    </div>
  )
})

function FolderContents({ children }: { children: React.ReactNode }): React.JSX.Element {
  const present = useIsPresent()
  const reduced = useReducedMotion()
  return (
    <motion.div inert={!present} initial={{ height: 0, opacity: 0 }} animate={{ height: 'auto', opacity: 1 }} exit={{ height: 0, opacity: 0 }}
      transition={{ duration: reduced ? 0 : present ? 0.21 : 0.22, ease: 'easeOut' }} style={{ overflow: 'hidden' }}>
      {children}
    </motion.div>
  )
}

export const SplitEntry = memo(function SplitEntry({ split, container, activeTabId, depth = 0 }: { depth?: number; split: Split; container: string; activeTabId: string | null }): React.JSX.Element | null {
  const members = useStore(useShallow((s) => split.tabIds.map((id) => s.app?.tabs[id]).filter((t): t is Tab => !!t)))
  const active = members.some((t) => t.id === activeTabId)
  const focusedTabId = useStore((s) => (active ? (s.app?.windows[s.windowId]?.focusedTabId ?? null) : null))
  if (!members.length) return null
  return <SplitRow depth={depth} split={split} tabs={members} active={active} focusedTabId={focusedTabId} container={container} />
})

interface PinnedProps {
  spaceId: string
  parentId: string | null
  depth: number
  activeTabId: string | null
  renamingId: string | null
  clearRenaming: (id: null) => void
}

export const PinnedList = memo(function PinnedList(props: PinnedProps): React.JSX.Element {
  const previews = useStore(useShallow(s => {
    const win = s.app?.windows[s.windowId]
    return s.app && win ? folderPreviews(s.app, win, props.spaceId) : {}
  }))
  return <PinnedBranch {...props} previews={previews} />
})

const PinnedBranch = memo(function PinnedBranch({ spaceId, parentId, depth, activeTabId, renamingId, clearRenaming, previews, partial }: PinnedProps & { previews: Record<string, string>; partial?: boolean }): React.JSX.Element {
  const container = `pinned:${parentId ?? `root:${spaceId}`}`
  const all = usePinnedEntries(spaceId, parentId, partial ? previews : undefined)
  const collapsed = useStore((s) => depth === 0 && s.app?.spaces.find((sp) => sp.id === spaceId)?.pinnedOpen === false)
  const current = useStore((s) => collapsed && activeTabId ? s.app?.tabs[activeTabId] : undefined)
  const entries = collapsed ? current?.location === 'pinned' && current.spaceId === spaceId ? [current] : [] : all
  const foldersWithPreviews = new Set(Object.values(previews))
  const splits = useStore((s) => s.app?.splits)
  const { setNodeRef } = useDroppable({ id: container, data: { kind: 'container', container, folderId: parentId, spaceId } })

  const seen = new Set<string>()
  const visible = entries.filter((e) => {
    if (isFolder(e) || !e.splitId || !splits?.[e.splitId]) return true
    if (seen.has(e.splitId)) return false
    seen.add(e.splitId)
    return true
  })
  const items = useRowIds(visible)

  return (
    <SortableContext id={container} items={items} strategy={verticalListSortingStrategy}>
      <div ref={setNodeRef} style={{ minHeight: depth === 0 ? 8 : 0 }}>
        <AnimatePresence initial={false} presenceAffectsLayout={false}>
          {visible.map((e) => {
            if (isFolder(e)) {
              const preview = !e.open && foldersWithPreviews.has(e.id)
              return (
                <div key={e.id} data-folder-group={e.id}>
                  <FolderRow folder={e} depth={depth} preview={preview} container={container} renaming={renamingId === e.id} clearRenaming={clearRenaming} />
                  <AnimatePresence initial={false}>
                    {(e.open || preview) && (
                      <FolderContents>
                        <PinnedBranch spaceId={spaceId} parentId={e.id} depth={depth + 1} activeTabId={activeTabId} renamingId={renamingId} clearRenaming={clearRenaming} previews={previews} partial={preview} />
                      </FolderContents>
                    )}
                  </AnimatePresence>
                </div>
              )
            }
            // A projected row may visually skip over one or more folded ancestors.
            const owner = e.folderId ? `pinned:${e.folderId}` : container
            const split = e.splitId ? splits?.[e.splitId] : undefined
            if (split) return <SplitEntry depth={depth} key={e.id} split={split} container={owner} activeTabId={activeTabId} />
            return <TabRow key={e.id} tab={e} active={e.id === activeTabId} container={owner} depth={depth} renaming={renamingId === e.id} clearRenaming={clearRenaming} />
          })}
        </AnimatePresence>
      </div>
    </SortableContext>
  )
})
