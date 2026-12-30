import { useReducedMotion } from '../lib/reducedMotion'
import { useLayoutEffect, useRef, useState } from 'react'
import { motion, useIsPresent } from 'motion/react'
import { Columns2, Maximize2, X } from 'lucide-react'
import type { OverlayState, SpaceTheme } from '@shared/types'
import { PEEK_IN, PEEK_OUT, PEEK_EXIT_MS, PEEK_RADIUS } from '@shared/motion'
import { DEFAULT_THEME } from '@shared/theme'
import { canSplitPeek } from '@shared/sidebar'
import { PageRecovery } from '../components/PageRecovery'
import { invoke } from '../lib/api'
import { useActiveSpace, useStore } from '../lib/store'

function PeekButton({ title, onClick, children }: { title: string; onClick: () => void; children: React.ReactNode }): React.JSX.Element {
  return (
    <button
      title={title}
      aria-label={title}
      className="oa-peek-button flex h-[33.5px] w-[34.5px] items-center justify-center rounded-full"
      onClick={onClick}
    >
      {children}
    </button>
  )
}

function PeekBackdrop({ covered, theme }: { covered: boolean; theme?: SpaceTheme }): React.JSX.Element {
  const systemDark = useStore(s => s.systemDark)
  const dark = theme?.mode === 'dark' || (theme?.mode === 'system' && systemDark)
  const standard = theme?.arc === 'default' || (!theme?.arc && theme?.colors.length === 1 && theme.colors[0] === DEFAULT_THEME.colors[0] && theme.intensity === DEFAULT_THEME.intensity)
  return (
    <div aria-hidden className={`oa-peek-backdrop${covered ? ' oa-peek-covered' : ''}`}>
      <div className="oa-peek-tint">
        <div className="absolute inset-0" style={{ background: dark && standard ? 'linear-gradient(to bottom right, #242537, #322437 78%)' : 'var(--oa-bg)' }}>
          <div className="oa-grain" />
        </div>
      </div>
    </div>
  )
}

const openFrames = PEEK_IN.map((s) => `scale(${s})`)
const closeFrames = PEEK_OUT.map((s) => `scale(${s})`)

export function Peek({ state }: { state: OverlayState }): React.JSX.Element {
  const theme = useActiveSpace()?.theme
  const slot = useRef<HTMLDivElement>(null)
  const card = useRef<HTMLDivElement>(null)
  const present = useIsPresent()
  const reduced = useReducedMotion()
  const [animateEntry, setAnimateEntry] = useState(!reduced)
  const covered = !!state.peekBehind
  const tabId = state.peekBehind ?? state.tabId
  const failedTab = useStore((s) => {
    const tab = tabId ? s.app?.tabs[tabId] : undefined
    return tab && (tab.crashed || tab.failure) ? tab : null
  })
  const failed = !!failedTab

  const image = useRef<HTMLImageElement>(null)
  const opened = useRef(false)
  const closing = !!state.peekClosing
  const canSplit = useStore(s => !!s.app && canSplitPeek(s.app, s.app.windows[s.windowId]))
  const control = (action: 'close' | 'expand' | 'split'): void => {
    if (!present || closing || state.kind !== 'peek' || state.overlayId === undefined || !tabId) return
    void invoke('peek.control', { action, tabId, overlayId: state.overlayId })
  }
  // The page has a single native layout size. Only its temporary preview is transformed.
  useLayoutEffect(() => {
    const el = slot.current
    const img = image.current
    if (!el || !tabId || !present) return
    // Restoring motion must not replay the entry behind an already attached native page.
    if (reduced) setAnimateEntry(false)
    // The recovery surface already fills the card. Never ask a failed page
    // for an animation frame, and reattach immediately when it recovers.
    if (failed) {
      opened.current = true
      if (closing) void invoke('peek.dismiss', { tabId, reduced })
      return
    }
    if (!img) return
    const rect = () => {
      const { x, y, width, height } = el.getBoundingClientRect()
      return { x, y, width, height }
    }
    const report = (): void => {
      opened.current = true
      invoke('peek.slot', { tabId, rect: rect() }).then(() => {
        if (active && !closing) {
          img.style.opacity = '0'
          img.removeAttribute('src')
        }
      })
    }
    let active = true
    const frame = async (): Promise<void> => {
      const bytes = await invoke('peek.frame', { tabId, rect: rect() })
      if (!active || !bytes || (!closing && opened.current)) return
      const url = URL.createObjectURL(new Blob([new Uint8Array(bytes)], { type: 'image/jpeg' }))
      try {
        img.src = url
        await img.decode()
        if (active && (closing || !opened.current)) img.style.opacity = '1'
      } finally {
        URL.revokeObjectURL(url)
      }
    }
    let timer: ReturnType<typeof setTimeout> | undefined
    let pendingFrame = 0
    if (closing) {
      const dismiss = (): void => {
        if (active) invoke('peek.dismiss', { tabId, reduced })
      }
      if (reduced) dismiss()
      else frame().catch(() => undefined).then(() => requestAnimationFrame(dismiss))
    } else if (reduced || opened.current) report()
    else {
      // A cold or occluded renderer can start its animation after the timer.
      // Only hand off to the full-size native view once the card catches up.
      const attach = (): void => {
        if (!active || opened.current) return
        const width = el.getBoundingClientRect().width
        if (card.current && width && card.current.getBoundingClientRect().width >= width * 0.998) report()
        else pendingFrame = requestAnimationFrame(attach)
      }
      timer = setTimeout(attach, 200)
      frame().catch(() => undefined)
    }
    const resize = (): void => {
      if (opened.current && !closing) report()
    }
    window.addEventListener('resize', resize)
    return () => {
      active = false
      clearTimeout(timer)
      cancelAnimationFrame(pendingFrame)
      window.removeEventListener('resize', resize)
    }
  }, [tabId, present, closing, reduced, failed])

  return (
    <motion.div
      className="absolute inset-0 flex justify-center py-[12px]"
      initial={{ opacity: 0 }}
      animate={{ opacity: 1 }}
      exit={{ opacity: 0 }}
      transition={{ duration: reduced ? 0 : 0.16, ease: 'easeOut' }}
      inert={covered || closing || !present}
      style={{ pointerEvents: present && !closing && !covered ? 'auto' : 'none' }}
      onMouseDown={() => control('close')}
    >
      <PeekBackdrop covered={covered} theme={theme} />
      <div ref={slot} className="relative h-full w-[80%] max-w-[calc(100%-104px)]" onMouseDown={(e) => e.stopPropagation()}>
        <motion.div
          ref={card}
          className="absolute inset-0"
          style={{ borderRadius: PEEK_RADIUS, background: covered ? undefined : 'var(--oa-overlay-bg)', boxShadow: '0 3px 12px rgb(0 0 0 / 30%)' }}
          initial={reduced ? false : { transform: openFrames[0] }}
          animate={{ transform: animateEntry && !reduced ? openFrames : 'none' }}
          transition={{ duration: reduced ? 0 : (PEEK_IN.length - 1) / 60, ease: 'linear' }}
          exit={{ transform: reduced ? 'none' : closing ? closeFrames : 'scale(0.5)', transition: { duration: reduced ? 0 : PEEK_EXIT_MS / 1000, ease: 'linear' } }}
        >
          {failedTab ? (
            <div className="absolute inset-0 overflow-hidden rounded-[inherit]" style={{ background: 'var(--oa-overlay-bg)' }}>
              {!covered && <PageRecovery tab={failedTab} />}
            </div>
          ) : <img ref={image} alt="" className="h-full w-full rounded-[inherit] opacity-0" />}
          <div data-peek-theme={theme?.arc} className="absolute left-[calc(100%+13px)] top-[7.5px] flex flex-col gap-[10px]">
            <PeekButton title="Close (Esc)" onClick={() => control('close')}>
              <X size={20} strokeWidth={2.25} />
            </PeekButton>
            <PeekButton title="Open as Tab" onClick={() => control('expand')}>
              <Maximize2 size={18} strokeWidth={2.3} className="-scale-x-100" />
            </PeekButton>
            {canSplit && <PeekButton title="Open in Split View" onClick={() => control('split')}>
              <Columns2 size={16} strokeWidth={2.2} />
            </PeekButton>}
          </div>
        </motion.div>
      </div>
    </motion.div>
  )
}
