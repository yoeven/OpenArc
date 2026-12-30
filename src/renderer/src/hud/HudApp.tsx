import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import type { EventMap } from '@shared/actions'
import { ArrowLeft, ArrowRight, ChevronDown, ChevronUp, CreditCard, KeyRound, MapPin, Settings2, X } from 'lucide-react'
import type { AutofillPopup } from '@shared/autofill'
import { invoke, on } from '../lib/api'
import { onReducedMotionChange, prefersReducedMotion, useReducedMotion } from '../lib/reducedMotion'
import { useStore } from '../lib/store'
import { useApplyTheme } from '../lib/theme'

function Status(): React.JSX.Element {
  const [{ url, right }, setLink] = useState<EventMap['linkHover']>({ url: '', right: false })
  const little = useStore((s) => s.app?.windows[s.windowId]?.kind === 'little')
  useEffect(() => on('linkHover', setLink), [])
  if (little) return <div className={`h-[24px] w-fit max-w-full truncate rounded-full border border-white/20 bg-[#0c104a] px-[8px] text-[12px] font-semibold leading-[22px] text-[#b3b6d3] ${right ? 'ml-auto' : ''}`}>{url}</div>
  return (
    <div className={`flex h-full items-end ${right ? 'justify-end' : ''}`}>
      {url && (
        <div className={`max-w-full truncate px-2.5 py-1 text-[11.5px] ${right ? 'rounded-tl-[8px]' : 'rounded-tr-[8px]'}`} style={{ background: 'var(--oa-overlay-bg)', color: 'var(--oa-text-dim)', borderStyle: 'solid', borderColor: 'var(--oa-overlay-border)', borderWidth: right ? '1px 0 0 1px' : '1px 1px 0 0' }}>
          {url}
        </div>
      )}
    </div>
  )
}

/** The toast's Share button mark: SF Symbols' square.and.arrow.up as Arc draws it, 11.5 x 15 pt of ink. */
function ShareGlyph(): React.JSX.Element {
  return (
    <svg className="-translate-y-[0.25px]" width="11.5" height="15" viewBox="0 0 11.5 15" fill="none" stroke="currentColor" strokeWidth="1.35">
      <path d="M3.65 5.2H2a1.32 1.32 0 0 0-1.32 1.32v6.46A1.32 1.32 0 0 0 2 14.3h7.5a1.32 1.32 0 0 0 1.32-1.32V6.52A1.32 1.32 0 0 0 9.5 5.2H7.85" />
      <path d="M5.8 9.1V0.9M3.75 2.75L5.8 0.75l2.05 2" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  )
}

// Samples from Arc at 60 Hz, relative to the top centre of the card.
const enterScale = [0, 0.036, 0.127, 0.25, 0.38, 0.51, 0.63, 0.735, 0.82, 0.89, 0.943, 0.983, 1.012, 1.03, 1.04, 1.044, 1.043, 1.04, 1.035, 1.029, 1.023, 1.018, 1.013, 1.009, 1.005, 1.002, 1]
const exitScale = [1, 0.94, 0.84, 0.73, 0.61, 0.49, 0.38, 0.28, 0.19, 0.11, 0.05, 0]
const enterFrames = enterScale.map((s) => ({ transform: `scale(${s})` }))
const exitFrames = exitScale.map((s) => ({ transform: `scale(${s})` }))

function Toast(): React.JSX.Element | null {
  const [toast, setToast] = useState<EventMap['toast'] | null>(null)
  const card = useRef<HTMLDivElement>(null)
  const motion = useRef<Animation | null>(null)
  useEffect(() => on('toast', setToast), [])
  useLayoutEffect(() => {
    const el = card.current
    if (!el || !toast) return
    const previous = motion.current
    if (!prefersReducedMotion()) {
      let frames = enterFrames
      if (previous) {
        // Arc overlaps the departing and incoming cards at the same anchor. Draw their
        // outer envelope on one layer so a burst never creates a queue of Share buttons.
        const transform = previous.playState === 'finished' ? 'none' : getComputedStyle(el).transform
        const scale = transform === 'none' ? 1 : new DOMMatrixReadOnly(transform).a
        frames = [scale, ...enterScale.map((s, i) => Math.max(s, scale * (exitScale[i + 1] ?? 0)))].map((s) => ({ transform: `scale(${s})` }))
      }
      previous?.cancel()
      motion.current = el.animate(frames, { duration: (frames.length - 1) * 1000 / 60 })
      motion.current.startTime = performance.now()
    } else {
      previous?.cancel()
      motion.current = null
    }
    // Keep the original expiry when the user turns on Reduce Motion mid-toast.
    let exiting = false
    const unsubscribe = onReducedMotionChange(() => {
      if (!prefersReducedMotion()) return
      motion.current?.cancel()
      motion.current = null
      if (exiting) setToast(null)
    })
    const timer = setTimeout(() => {
      if (prefersReducedMotion()) return setToast(null)
      exiting = true
      const exit = el.animate(exitFrames, { duration: 180, fill: 'forwards' })
      motion.current = exit
      exit.onfinish = () => {
        if (motion.current !== exit) return
        motion.current = null
        setToast(null)
      }
    }, 5000)
    return () => {
      unsubscribe()
      clearTimeout(timer)
    }
  }, [toast])
  if (!toast) return null
  const share = !!toast.shareId
  const words = toast.message.split(/(⌘\S+)/)
  const keyed = words.length > 1
  return (
    <div className="flex h-full items-start justify-end pr-[8px] pt-[8px]">
      <div
        ref={card}
        role="status"
        className={`flex max-w-full items-center px-[12px] text-[15px] leading-none tracking-[-0.36px] ${toast.screenSettings ? 'h-[56px] gap-3' : share ? 'h-[46.5px] gap-[8px]' : keyed ? 'h-[46.5px]' : 'h-[41.5px]'}`}
        style={{ background: 'var(--oa-toast)', color: 'var(--oa-toast-text)', fontWeight: 440, borderRadius: 14, boxShadow: 'inset 0 -0.5px 0 rgba(0,0,0,0.15)', transformOrigin: 'top center', WebkitFontSmoothing: 'auto' }}
      >
        {toast.screenSettings ? (
          <>
            <div className="min-w-0 leading-[18px]">
              <div className="truncate">{toast.message}</div>
              <div className="truncate text-[12px]">Check access, then share again.</div>
            </div>
            <button
              type="button"
              className="h-[27px] shrink-0 rounded-[7.5px] px-2 text-[13px]"
              style={{ background: 'var(--oa-toast-chip)', boxShadow: 'var(--oa-toast-chip-edge)' }}
              title="Open Screen & System Audio Recording in System Settings"
              onClick={() => invoke('browser.openSystem', { target: 'screen' }).catch(() => {
                setToast(current => current === toast ? { message: 'Check Screen & System Audio Recording in System Settings' } : current)
              })}
            >
              System Settings
            </button>
          </>
        ) : keyed ? (
          words.map((word, i) =>
            i % 2 ? (
              <span key={i} className="mx-[8px] flex h-[27px] shrink-0 items-center rounded-[7.5px] px-[8px] text-[14px]" style={{ background: 'var(--oa-toast-chip)', boxShadow: 'var(--oa-toast-chip-edge)' }}>
                {word}
              </span>
            ) : (
              <span key={i} className={i ? 'shrink-0 whitespace-pre' : 'min-w-0 truncate whitespace-pre'}>
                {word.trim()}
              </span>
            )
          )
        ) : (
          <span className="min-w-0 truncate">{toast.message}</span>
        )}
        {share && (
          <button
            type="button"
            aria-label="Share"
            className="flex h-[27px] w-[31px] shrink-0 items-center justify-center rounded-[7.5px]"
            style={{ background: 'var(--oa-toast-chip)', color: 'var(--oa-toast-text)', boxShadow: 'var(--oa-toast-chip-edge)' }}
            onClick={(e) => {
              // Arc opens the share menu from the middle of the button.
              const r = e.currentTarget.getBoundingClientRect()
              if (toast.shareId) invoke('toast.share', { shareId: toast.shareId, anchor: { x: r.x + r.width / 2, y: r.y + r.height / 2, width: 0, height: 0 } })
            }}
          >
            <ShareGlyph />
          </button>
        )}
      </div>
    </div>
  )
}

/** Arc's history swipe indicator: a dark half-circle that slides out of the page edge with the pull. */
function SwipeArrow(): React.JSX.Element {
  const [state, setState] = useState<{ side: 'left' | 'right'; progress: number } | null>(null)
  const reduced = useReducedMotion()
  useEffect(() => on('swipe', setState), [])
  if (!state) return <div />
  const p = Math.min(1, state.progress)
  const armed = state.progress >= 1
  const left = state.side === 'left'
  const Icon = left ? ArrowLeft : ArrowRight
  const radius = 84
  const visible = 18 + p * 62
  return (
    <div className="relative h-full w-full overflow-hidden">
      <div
        className="absolute top-1/2 rounded-full"
        style={{
          width: radius * 2,
          height: radius * 2,
          marginTop: -radius,
          [left ? 'left' : 'right']: visible - radius * 2,
          background: armed ? 'rgba(72,72,74,0.96)' : 'rgba(52,52,54,0.92)',
          boxShadow: '0 6px 24px rgba(0,0,0,0.35)',
          opacity: Math.min(1, 0.25 + p * 1.2),
          transition: 'background 120ms ease'
        }}
      >
        <span
          className="absolute top-1/2 flex items-center justify-center"
          style={{ [left ? 'right' : 'left']: 0, width: visible, height: 40, marginTop: -20, color: '#fff', transform: reduced ? undefined : `scale(${armed ? 1.12 : 0.9 + p * 0.1})`, transition: reduced ? 'none' : 'transform 140ms cubic-bezier(0.2, 0.8, 0.2, 1)' }}
        >
          <Icon size={26} strokeWidth={2.8} />
        </span>
      </div>
    </div>
  )
}

function FindBar(): React.JSX.Element {
  const ref = useRef<HTMLInputElement>(null)
  const [text, setText] = useState('')
  const committed = useRef('')
  const composing = useRef(false)
  const [result, setResult] = useState({ activeMatchOrdinal: 0, matches: 0 })
  useEffect(() => {
    const offOpen = on('findOpen', (p) => {
      if (p.reset) {
        committed.current = ''
        composing.current = false
        setText('')
        setResult({ activeMatchOrdinal: 0, matches: 0 })
      }
      if (composing.current) return
      if (p?.text === '__next' || p?.text === '__previous') {
        if (committed.current) invoke('find.start', { text: committed.current, findNext: true, forward: p.text === '__next' })
        return
      }
      ref.current?.focus()
      ref.current?.select()
    })
    const offResult = on('findResult', setResult)
    return () => {
      offOpen()
      offResult()
    }
  }, [])

  const search = (value: string, findNext = false, forward = true): void => {
    if (composing.current || (!findNext && value === committed.current) || (findNext && !value)) return
    committed.current = value
    invoke('find.start', { text: value, findNext, forward })
    if (!value) setResult({ activeMatchOrdinal: 0, matches: 0 })
  }

  return (
    <div className="flex h-full items-start justify-end p-1" onKeyDown={(e) => { if (e.key === 'Escape' && !composing.current && !e.nativeEvent.isComposing) invoke('find.stop') }}>
      <div className="flex h-[40px] w-full items-center gap-1 rounded-[10px] pl-3 pr-1.5" style={{ background: 'var(--oa-overlay-bg)', border: '1px solid var(--oa-overlay-border)', boxShadow: '0 8px 24px rgba(0,0,0,0.25)' }}>
        <input
          ref={ref}
          autoFocus
          aria-label="Find on page"
          spellCheck={false}
          value={text}
          placeholder="Find on page"
          onCompositionStart={() => { composing.current = true }}
          onCompositionEnd={(e) => {
            composing.current = false
            setText(e.currentTarget.value)
            search(e.currentTarget.value)
          }}
          onChange={(e) => {
            setText(e.target.value)
            search(e.target.value)
          }}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && !e.nativeEvent.isComposing) search(e.currentTarget.value, true, !e.shiftKey)
          }}
          className="min-w-0 flex-1 bg-transparent text-[13px] outline-none"
          style={{ color: 'var(--oa-text)' }}
        />
        <span role="status" className="shrink-0 text-[11.5px] tabular-nums oa-faint">{text && text === committed.current ? `${result.activeMatchOrdinal}/${result.matches}` : ''}</span>
        <button aria-label="Previous match" className="oa-icon-btn h-6 w-6" onClick={() => search(text, true, false)}>
          <ChevronUp size={14} />
        </button>
        <button aria-label="Next match" className="oa-icon-btn h-6 w-6" onClick={() => search(text, true, true)}>
          <ChevronDown size={14} />
        </button>
        <button aria-label="Close find" className="oa-icon-btn h-6 w-6" onClick={() => invoke('find.stop')}>
          <X size={14} />
        </button>
      </div>
    </div>
  )
}

/**
 * The autofill list under a form field: what each saved address or card would put in the field, with a second line
 * that tells them apart, and Chrome's "Manage…" at the foot. The page keeps the keyboard; presses here are sent on.
 */
function AutofillList(): React.JSX.Element | null {
  const [popup, setPopup] = useState<AutofillPopup | null>(null)
  useEffect(() => on('autofill', setPopup), [])
  if (!popup) return null
  const Icon = popup.kind === 'password' ? KeyRound : popup.kind === 'card' ? CreditCard : MapPin
  return (
    <div className="h-full p-[5px]">
      <div
        className="flex h-full flex-col overflow-hidden rounded-[10px]"
        style={{ background: 'var(--oa-overlay-bg)', border: '1px solid var(--oa-overlay-border)', boxShadow: '0 3px 10px rgba(0,0,0,0.28)', color: 'var(--oa-text)' }}
        onMouseLeave={() => void invoke('autofill.hover', { index: -1 })}
      >
        {popup.items.map((item, i) => (
          <button
            key={`${item.id}-${i}`}
            className="flex h-[48px] w-full shrink-0 items-center gap-3 px-3 text-left"
            style={{ background: i === popup.selected ? 'var(--oa-pill)' : 'transparent' }}
            onMouseEnter={() => void invoke('autofill.hover', { index: i })}
            onMouseDown={(e) => {
              e.preventDefault()
              void invoke('autofill.pick', { index: i })
            }}
          >
            <Icon size={18} strokeWidth={1.75} className="shrink-0 oa-dim" />
            <span className="min-w-0 flex-1">
              <span className="block truncate text-[13px] leading-[17px]">{item.label}</span>
              <span className="block truncate text-[11.5px] leading-[15px] oa-dim">{item.sublabel}</span>
            </span>
          </button>
        ))}
        <button
          className="flex h-[40px] w-full shrink-0 items-center gap-3 px-3 text-left text-[12.5px] oa-dim"
          style={{ borderTop: '1px solid var(--oa-overlay-border)' }}
          onMouseEnter={() => void invoke('autofill.hover', { index: -1 })}
          onMouseDown={(e) => {
            e.preventDefault()
            void invoke('autofill.manage')
          }}
        >
          <Settings2 size={16} strokeWidth={1.75} className="shrink-0" />
          {popup.kind === 'password' ? 'Manage saved passwords…' : popup.kind === 'card' ? 'Manage payment methods…' : 'Manage addresses…'}
        </button>
      </div>
    </div>
  )
}

export default function HudApp({ name }: { name: string }): React.JSX.Element {
  useApplyTheme()
  // Runs after the child's listeners are registered (child effects run first).
  useEffect(() => void invoke('hud.ready', { hud: name }), [name])
  if (name === 'toast') return <Toast />
  if (name === 'find') return <FindBar />
  if (name === 'swipe') return <SwipeArrow />
  if (name === 'autofill') return <AutofillList />
  return <Status />
}
