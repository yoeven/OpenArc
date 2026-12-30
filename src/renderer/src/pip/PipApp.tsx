import { useEffect, useRef, useState } from 'react'
import type { PipState } from '@shared/types'
import { invoke, on } from '../lib/api'

/**
 * The picture-in-picture pop-outs' own UI, drawn to Arc's measured sizes (arc-parity.md › "Picture in picture").
 * `video`: the hover controls, in a transparent window that sits exactly over Chromium's picture.
 * `document`: everything around a call's page (Google Meet): the bar, the border and the gap.
 */
export default function PipApp({ kind, host }: { kind: string; host: string }): React.JSX.Element {
  return kind === 'document' ? <CallChrome host={host} /> : <VideoControls />
}

type Command = 'toggle' | 'seekBy' | 'seekTo' | 'backToTab' | 'close' | 'minimize' | 'chat' | 'wake'
const command = (name: Command, value?: number): void => void invoke('pip.command', { command: name, value })

const glyph = { fill: 'none', stroke: 'currentColor', strokeWidth: 1.15, strokeLinecap: 'round', strokeLinejoin: 'round' } as const

/** 9.5 pt glyph boxes, as Arc's tiles lay them out. */
const BackGlyph = (): React.JSX.Element => (
  <svg width="9.5" height="9.5" viewBox="0 0 9.5 9.5" {...glyph} strokeWidth={1.08}>
    <path d="M1.5 6.4V1.5h4.9M1.7 1.7l6.6 6.6" />
  </svg>
)
const MinimizeGlyph = (): React.JSX.Element => (
  <svg width="9.5" height="9.5" viewBox="0 0 9.5 9.5" {...glyph}>
    <path d="M0.5 4.75h8.5" />
  </svg>
)
const CloseGlyph = (): React.JSX.Element => (
  <svg width="9.5" height="9.5" viewBox="0 0 9.5 9.5" {...glyph}>
    <path d="M0.6 0.6l8.3 8.3M8.9 0.6L0.6 8.9" />
  </svg>
)

/** A 28 pt tile: a glyph, and its label where the pop-out is wide enough. `width` is Arc's measured width. */
function Tile({ title, label, width, onClick, children }: { title: string; label: boolean; width: number; onClick: () => void; children: React.ReactNode }): React.JSX.Element {
  return (
    <button data-control title={label ? undefined : title} onClick={onClick} className="oa-pip-tile" style={{ width, justifyContent: label ? 'flex-start' : 'center', paddingLeft: label ? 11.5 : 0 }}>
      {children}
      {label && <span className="ml-[8.5px]">{title}</span>}
    </button>
  )
}

/** Arc's skip mark, fitted to a capture of it at 33 pt: a ring open at the top left, an arrowhead at the top, the seconds inside. The ring's centre is at 17, 20.5. */
function SkipIcon({ forward, size }: { forward?: boolean; size: number }): React.JSX.Element {
  return (
    <svg className="block" width={(size * 34) / 33} height={(size * 38) / 33} viewBox="0 0 34 38" fill="none" opacity="0.91">
      <g transform={forward ? 'translate(34 0) scale(-1 1)' : undefined}>
        <path d="M17.77 5.77A14.75 14.75 0 1 1 7.13 9.54" stroke="#fff" strokeWidth="4.3" strokeLinecap="round" />
        <path d="M19.8 0.4v11.2L12.2 6z" fill="#fff" stroke="#fff" strokeWidth="1.7" strokeLinejoin="round" />
      </g>
      <text x="17" y="25.4" textAnchor="middle" fontSize="13.2" fontWeight="700" fill="#fff" style={{ letterSpacing: '-0.1px' }}>
        15
      </text>
    </svg>
  )
}

/** The big play / pause mark. `bar` is the pause bars' width and `height` their height; the triangle is as tall. Drawn as paths, which keep their fractions of a pixel. */
function PlayPause({ playing, bar, height, gap }: { playing: boolean; bar: number; height: number; gap: number }): React.JSX.Element {
  if (playing) {
    const width = bar * 2 + gap
    return (
      <svg className="block" width={width} height={height} viewBox={`0 0 ${width} ${height}`} fill="#fff">
        <rect width={bar} height={height} rx={bar / 2} />
        <rect x={bar + gap} width={bar} height={height} rx={bar / 2} />
      </svg>
    )
  }
  return (
    <svg className="block" width={(height * 38) / 43} height={height} viewBox="0 0 38 43">
      <path d="M4.5 4.5L33.5 21.5L4.5 38.5z" fill="#fff" stroke="#fff" strokeWidth="9" strokeLinejoin="round" />
    </svg>
  )
}

/** Arc seeks more finely the further the pointer is lifted above where the bar was pressed. */
const precisionFor = (lift: number): number => (lift < 27 ? 1 : lift < 87 ? 2 : lift < 147 ? 4 : lift < 207 ? 8 : 16)

/**
 * Three layouts by width: icons only, then labelled Minimize and Close with skip buttons, then a labelled Back to Tab.
 * The pause bars are one glyph at three sizes, measured to a hundredth of a point; `drop` is how far below the middle it sits.
 */
function layoutFor(width: number): { pad: number; back: number; minimize: number; close: number; labels: boolean; backLabel: boolean; bar: number; barHeight: number; barGap: number; drop: number; skip: number; skipOffset: number; bottom: number } {
  if (width < 280) return { pad: 12, back: 28, minimize: 29, close: 29, labels: false, backLabel: false, bar: 6.86, barHeight: 42.2, barGap: 10.3, drop: 0.4, skip: 0, skipOffset: 0, bottom: 9 }
  if (width < 400) return { pad: 16, back: 28, minimize: 91.5, close: 72.5, labels: true, backLabel: false, bar: 7.15, barHeight: 43.9, barGap: 10.72, drop: 0, skip: 27.2, skipOffset: 51, bottom: 13 }
  return { pad: 16, back: 109, minimize: 91.5, close: 72.5, labels: true, backLabel: true, bar: 10.74, barHeight: 66, barGap: 16.07, drop: 0, skip: 33, skipOffset: 77.5, bottom: 13 }
}

/**
 * The rim that resizes a pop-out: sides first, so the corners lie over them. Sized in styles.css (`.oa-pip-grab`); the
 * main process follows the pointer between `start` and `end`.
 */
const RESIZE_EDGES = ['n', 's', 'w', 'e', 'nw', 'ne', 'sw', 'se']

function ResizeRim({ onActive }: { onActive?: (active: boolean) => void }): React.JSX.Element {
  const start = (e: React.PointerEvent<HTMLDivElement>): void => {
    if (e.button !== 0) return
    e.stopPropagation()
    const el = e.currentTarget
    el.setPointerCapture(e.pointerId)
    onActive?.(true)
    void invoke('pip.resize', { phase: 'start', edge: el.dataset.edge })
    const up = (): void => {
      el.removeEventListener('pointerup', up)
      el.removeEventListener('pointercancel', up)
      onActive?.(false)
      void invoke('pip.resize', { phase: 'end' })
    }
    el.addEventListener('pointerup', up)
    el.addEventListener('pointercancel', up)
  }
  return (
    <>
      {RESIZE_EDGES.map((edge) => (
        <div key={edge} data-control data-edge={edge} className="oa-pip-grab absolute" onPointerDown={start} onDoubleClick={(e) => e.stopPropagation()} />
      ))}
    </>
  )
}

function VideoControls(): React.JSX.Element {
  const [pip, setPip] = useState<PipState | null>(null)
  const [hover, setHover] = useState(false)
  const [busy, setBusy] = useState(false)
  const [scrub, setScrub] = useState<{ fraction: number; precision: number } | null>(null)
  const scrubTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const [{ width, height }, setSize] = useState({ width: window.innerWidth, height: window.innerHeight })
  const [, tick] = useState(0)
  const root = useRef<HTMLDivElement>(null)

  useEffect(() => {
    invoke('pip.state').then(setPip)
    const offState = on('pipState', setPip)
    const offHover = on('pipHover', setHover)
    const resize = (): void => setSize({ width: window.innerWidth, height: window.innerHeight })
    window.addEventListener('resize', resize)
    return () => {
      offState()
      offHover()
      window.removeEventListener('resize', resize)
    }
  }, [])

  const shown = hover || busy || !!scrub
  useEffect(() => {
    if (!shown || !pip?.playing) return
    const id = setInterval(() => tick((n) => n + 1), 100)
    return () => clearInterval(id)
  }, [shown, pip?.playing])

  useEffect(() => {
    const el = root.current
    if (!el) return
    // Pinch arrives as ctrl+wheel; without preventDefault it would zoom this view instead.
    const wheel = (e: WheelEvent): void => {
      if (!e.ctrlKey) return
      e.preventDefault()
      void invoke('pip.scale', { factor: Math.exp(-e.deltaY * 0.01) })
    }
    const key = (e: KeyboardEvent): void => {
      if (e.key === ' ') command('toggle')
      else if (e.key === 'ArrowLeft') command('seekBy', -15)
      else if (e.key === 'ArrowRight') command('seekBy', 15)
      else return
      e.preventDefault()
    }
    el.addEventListener('wheel', wheel, { passive: false })
    window.addEventListener('keydown', key)
    return () => {
      el.removeEventListener('wheel', wheel)
      window.removeEventListener('keydown', key)
    }
  }, [])

  const startDrag = (e: React.PointerEvent<HTMLDivElement>): void => {
    if (e.button !== 0 || (e.target as HTMLElement).closest('[data-control]')) return
    // A press with the controls away (the pointer rested for three seconds) brings them back.
    command('wake')
    const el = e.currentTarget
    const start = { x: e.screenX, y: e.screenY }
    let dragging = false
    el.setPointerCapture(e.pointerId)
    const move = (ev: PointerEvent): void => {
      if (dragging || Math.hypot(ev.screenX - start.x, ev.screenY - start.y) < 3) return
      dragging = true
      setBusy(true)
      void invoke('pip.drag', { phase: 'start' })
    }
    const up = (): void => {
      el.removeEventListener('pointermove', move)
      el.removeEventListener('pointerup', up)
      el.removeEventListener('pointercancel', up)
      if (!dragging) return
      setBusy(false)
      void invoke('pip.drag', { phase: 'end' })
    }
    el.addEventListener('pointermove', move)
    el.addEventListener('pointerup', up)
    el.addEventListener('pointercancel', up)
  }

  const duration = pip?.duration ?? 0
  const time = pip ? Math.min(duration || Infinity, pip.time + (pip.playing ? (Date.now() - pip.at) / 1000 : 0)) : 0
  const fraction = scrub ? scrub.fraction : duration ? Math.min(1, time / duration) : 0

  const startScrub = (e: React.PointerEvent<HTMLDivElement>): void => {
    if (e.button !== 0 || !duration) return
    e.stopPropagation()
    clearTimeout(scrubTimer.current)
    const el = e.currentTarget
    const rect = el.getBoundingClientRect()
    const pressY = e.clientY
    el.setPointerCapture(e.pointerId)
    let current = Math.min(1, Math.max(0, (e.clientX - rect.left) / rect.width))
    let lastX = e.clientX
    let sent = 0
    const seek = (force: boolean): void => {
      if (!force && Date.now() - sent < 90) return
      sent = Date.now()
      command('seekTo', current * duration)
    }
    setScrub({ fraction: current, precision: 1 })
    seek(true)
    const move = (ev: PointerEvent): void => {
      const precision = precisionFor(pressY - ev.clientY)
      current = Math.min(1, Math.max(0, current + (ev.clientX - lastX) / rect.width / precision))
      lastX = ev.clientX
      setScrub({ fraction: current, precision })
      seek(false)
    }
    const up = (): void => {
      el.removeEventListener('pointermove', move)
      el.removeEventListener('pointerup', up)
      el.removeEventListener('pointercancel', up)
      seek(true)
      // Keep showing the dropped position until the page reports the new time.
      scrubTimer.current = setTimeout(() => setScrub(null), 250)
    }
    el.addEventListener('pointermove', move)
    el.addEventListener('pointerup', up)
    el.addEventListener('pointercancel', up)
  }

  const l = layoutFor(width)
  const visible = shown && !!pip
  // The marks are placed by their corners, as measured: Arc sets the big one's left edge on a whole pixel, and a skip
  // mark's ring (centred 17, 20.5 into a 33 pt mark) a quarter point right of where the offset puts it, level with the middle.
  const markWidth = pip?.playing ? l.bar * 2 + l.barGap : (l.barHeight * 38) / 43
  const mark = { left: Math.round(((width - markWidth) / 2) * devicePixelRatio) / devicePixelRatio, top: (height - l.barHeight) / 2 + l.drop }
  const skip = (side: -1 | 1): React.CSSProperties => ({ left: width / 2 + 0.25 + side * l.skipOffset - (l.skip * 17) / 33, top: height / 2 - (l.skip * 20.5) / 33 })
  return (
    <div
      ref={root}
      className="oa-pip-frame fixed inset-0 overflow-hidden text-white select-none"
      onPointerDown={startDrag}
      onDoubleClick={(e) => !(e.target as HTMLElement).closest('[data-control]') && command('backToTab')}
    >
      <div className="oa-pip-layer absolute inset-0" data-shown={visible}>
        <div className="absolute inset-0 bg-black/[0.33]" />
        <button data-control className="absolute left-1/2 flex h-[28px] -translate-x-1/2 items-center text-[13px] font-medium tracking-[-0.1px] whitespace-nowrap" style={{ top: l.pad - 1 }} onClick={() => command('backToTab')}>
          {pip?.host}
        </button>
        {/* Lets presses through to the title and the body between its tiles and marks. */}
        <div className="oa-pip-layer pointer-events-none absolute inset-0" data-shown={!scrub}>
          <div className="pointer-events-auto absolute" style={{ top: l.pad, left: l.pad }}>
            <Tile title="Back to Tab" label={l.backLabel} width={l.back} onClick={() => command('backToTab')}>
              <BackGlyph />
            </Tile>
          </div>
          <div className="pointer-events-auto absolute flex gap-[8px]" style={{ top: l.pad, right: l.pad }}>
            <Tile title="Minimize" label={l.labels} width={l.minimize} onClick={() => command('minimize')}>
              <MinimizeGlyph />
            </Tile>
            <Tile title="Close" label={l.labels} width={l.close} onClick={() => command('close')}>
              <CloseGlyph />
            </Tile>
          </div>
          <div className="oa-pip-glow pointer-events-none absolute inset-0">
            <button data-control title={pip?.playing ? 'Pause' : 'Play'} className="oa-pip-mark oa-pip-mark-main pointer-events-auto absolute" style={mark} onClick={() => command('toggle')}>
              <PlayPause playing={!!pip?.playing} bar={l.bar} height={l.barHeight} gap={l.barGap} />
            </button>
            {!!l.skip && !!duration && (
              <>
                <button data-control title="Skip back 15 seconds" className="oa-pip-mark oa-pip-mark-skip pointer-events-auto absolute" style={skip(-1)} onClick={() => command('seekBy', -15)}>
                  <SkipIcon size={l.skip} />
                </button>
                <button data-control title="Skip ahead 15 seconds" className="oa-pip-mark oa-pip-mark-skip pointer-events-auto absolute" style={skip(1)} onClick={() => command('seekBy', 15)}>
                  <SkipIcon size={l.skip} forward />
                </button>
              </>
            )}
          </div>
        </div>
        {scrub && <div className="oa-pip-glow pointer-events-none absolute inset-0 flex items-center justify-center text-[13px] font-bold whitespace-nowrap">{scrub.precision === 1 ? 'Drag upwards to seek precisely' : `Seeking at ${scrub.precision}× precision`}</div>}
        {!!duration && (
          <div data-control className={`oa-pip-scrub absolute flex h-[21px] items-center ${scrub ? 'oa-pip-scrubbing' : ''}`} style={{ left: l.pad, right: l.pad, bottom: l.bottom - 8 }} onPointerDown={startScrub}>
            <div className="oa-pip-track relative w-full overflow-hidden rounded-full">
              <div className="absolute inset-y-0 left-0 rounded-full bg-white" style={{ width: `${fraction * 100}%` }} />
            </div>
          </div>
        )}
      </div>
      <ResizeRim onActive={setBusy} />
    </div>
  )
}

/** Meet's chat mark as Arc draws it in the bar: an outlined speech bubble, filled while the chat is open. */
function ChatGlyph({ selected }: { selected: boolean }): React.JSX.Element {
  return (
    <svg width="24" height="24" viewBox="0 0 24 24" fill="none">
      <path d="M4.2 3.6h15.6a1 1 0 0 1 1 1v11.2a1 1 0 0 1-1 1H8.1l-4.9 4V4.6a1 1 0 0 1 1-1z" fill={selected ? '#fff' : 'none'} stroke="#fff" strokeWidth="1.9" strokeLinejoin="round" />
      <path d="M7.4 7.5h9.2M7.4 10.2h9.2M7.4 12.9h6" stroke={selected ? '#212122' : '#fff'} strokeWidth="1.7" />
    </svg>
  )
}

function CallChrome({ host }: { host: string }): React.JSX.Element {
  const [width, setWidth] = useState(window.innerWidth)
  const params = new URLSearchParams(window.location.search)
  const chat = params.get('chat') === '1'
  const showBack = params.get('noReturn') !== '1'
  const [chatOpen, setChatOpen] = useState(false)
  useEffect(() => {
    const resize = (): void => setWidth(window.innerWidth)
    window.addEventListener('resize', resize)
    return () => window.removeEventListener('resize', resize)
  }, [])
  const region = (value: 'drag' | 'no-drag'): React.CSSProperties => ({ WebkitAppRegion: value }) as React.CSSProperties
  const backLabel = width >= 400
  const back = !showBack ? 0 : backLabel ? 109 : 28
  // The title sits midway between Back and whatever stands left of Close.
  const right = 13 + 72.5 + (chat ? 8 + 24 : 0)
  return (
    <div className="oa-pip-frame oa-pip-call fixed inset-0 overflow-hidden text-white select-none" style={{ background: '#131314' }}>
      <div className="absolute inset-x-0 top-0 h-[54px]" style={{ background: '#212122', ...region('drag') }}>
        {showBack && (
          <div className="absolute top-[13px] left-[13px]" style={region('no-drag')}>
            <Tile title="Back to Tab" label={backLabel} width={back} onClick={() => command('backToTab')}>
              <BackGlyph />
            </Tile>
          </div>
        )}
        <div className="absolute top-[13px] flex h-[28px] items-center justify-center overflow-hidden text-[13px] font-semibold whitespace-nowrap" style={{ left: 13 + back + 8, right: right + 8 }}>
          <span className="truncate">{host}</span>
        </div>
        {chat && (
          <button
            title="Chat"
            className="oa-pip-chat absolute top-[15px] h-[24px] w-[24px]"
            style={{ right: 13 + 72.5 + 8, ...region('no-drag') }}
            onClick={() => {
              setChatOpen((v) => !v)
              command('chat')
            }}
          >
            <ChatGlyph selected={chatOpen} />
          </button>
        )}
        <div className="absolute top-[13px] right-[13px]" style={region('no-drag')}>
          <Tile title="Close" label width={72.5} onClick={() => command('close')}>
            <CloseGlyph />
          </Tile>
        </div>
      </div>
      <ResizeRim />
    </div>
  )
}
