import { useEffect } from 'react'
import { AnimatePresence, motion } from 'motion/react'
import { Pause, Play, PictureInPicture2, SkipBack, SkipForward, X } from 'lucide-react'
import type { AppState, Tab, WindowState } from '@shared/types'
import { Favicon } from '../components/Favicon'
import { invoke } from '../lib/api'
import { activeSpaceIdOf, mediaTabIds, tabTitle, useStore } from '../lib/store'

/** The most recent tab playing media that is not currently on screen. */
function backgroundMediaTab(app: AppState, win: WindowState, spaceId = win.activeSpaceId): Tab | null {
  const active = win.activeTabBySpace[spaceId]
  const splitTabs = active && app.tabs[active]?.splitId ? app.splits[app.tabs[active].splitId!]?.tabIds : undefined
  let best: Tab | null = null
  for (const id of mediaTabIds(app.tabs)) {
    const t = app.tabs[id]
    if (!t.live || !t.media || !(t.audible || t.media.playing || t.media.resume)) continue
    if (win.kind === 'main' ? t.windowScope !== null : t.windowScope !== win.id) continue
    if (t.id === active || splitTabs?.includes(t.id)) continue
    const playing = !!(t.audible || t.media.playing)
    const selectedPlaying = !!(best?.audible || best?.media?.playing)
    if (!best || (playing && !selectedPlaying) || (playing === selectedPlaying && t.lastActiveAt > best.lastActiveAt)) best = t
  }
  return best
}

export function useBackgroundMediaTab(): Tab | null {
  return useStore((s) => {
    const win = s.app?.windows[s.windowId]
    return s.app && win ? backgroundMediaTab(s.app, win, activeSpaceIdOf(s)) : null
  })
}

export function MiniPlayer({ tab }: { tab: Tab | null }): React.JSX.Element {
  const tabId = tab?.id
  const artwork = tab?.media?.artworkRequest
  useEffect(() => {
    if (tabId && artwork) void invoke('tab.media', { tabId, command: { artwork } }).catch(() => undefined)
  }, [tabId, artwork])

  return (
    <AnimatePresence>
      {tab?.media && (
        <motion.div
          key={tab.id}
          initial={{ opacity: 0, y: 12, scale: 0.97 }}
          animate={{ opacity: 1, y: 0, scale: 1 }}
          exit={{ opacity: 0, y: 12, scale: 0.97 }}
          transition={{ type: 'spring', stiffness: 500, damping: 38 }}
          className="no-drag mx-1.5 mb-1 overflow-hidden rounded-[12px]"
          style={{ background: 'var(--oa-tile)' }}
        >
          <div className="flex items-center gap-2.5 p-2" onClick={() => invoke('tab.activate', { tabId: tab.id })}>
            <button className="flex min-w-0 flex-1 items-center gap-2.5 text-left">
              {tab.media.artwork ? (
                <img src={tab.media.artwork} alt="" className="h-10 w-10 shrink-0 rounded-[7px] object-cover" draggable={false} />
              ) : (
                <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-[7px]" style={{ background: 'var(--oa-pill)' }}>
                  <Favicon src={tab.favicon} url={tab.url} size={18} />
                </span>
              )}
              <span className="min-w-0 flex-1">
                <span className="block truncate text-[12.5px] font-medium" style={{ color: 'var(--oa-text)' }}>
                  {tab.media.title || tabTitle(tab)}
                </span>
                <span className="block truncate text-[11px] oa-dim">{tab.media.artist}</span>
              </span>
            </button>
            <button
              className="oa-icon-btn h-6 w-6 shrink-0"
              onClick={(e) => {
                e.stopPropagation()
                invoke('tab.media', { tabId: tab.id, command: 'dismiss' })
              }}
              title="Dismiss"
            >
              <X size={12} />
            </button>
          </div>
          <div className="flex items-center justify-center gap-1 pb-1.5">
            {tab.media.hasVideo && (
              <button className="oa-icon-btn h-7 w-7" title="Picture in Picture" onClick={() => invoke('tab.media', { tabId: tab.id, command: 'pip' })}>
                <PictureInPicture2 size={14} />
              </button>
            )}
            {tab.media.previous && (
              <button className="oa-icon-btn h-7 w-7" title="Previous track" onClick={() => invoke('tab.media', { tabId: tab.id, command: 'previous' })}>
                <SkipBack size={14} />
              </button>
            )}
            <button className="oa-icon-btn h-7 w-7" title={tab.media.playing ? 'Pause' : 'Play'} onClick={() => invoke('tab.media', { tabId: tab.id, command: 'toggle' })}>
              {tab.media.playing ? <Pause size={15} fill="currentColor" /> : <Play size={15} fill="currentColor" />}
            </button>
            {tab.media.next && (
              <button className="oa-icon-btn h-7 w-7" title="Next track" onClick={() => invoke('tab.media', { tabId: tab.id, command: 'next' })}>
                <SkipForward size={14} />
              </button>
            )}
          </div>
        </motion.div>
      )}
    </AnimatePresence>
  )
}
