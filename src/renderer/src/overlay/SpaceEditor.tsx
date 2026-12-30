import { besideSidebar, usePopoverLayout, usePopoverMotion } from './popoverLayout'
import { createContext, useContext, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { motion } from 'motion/react'
import { ChevronLeft, ChevronRight, Minus, Moon, Plus, Sparkles, Sun } from 'lucide-react'
import type { OverlayState, Rect, SpaceTheme, ThemeMode } from '@shared/types'
import { hexToHsl, hslToHex } from '@shared/theme'
import { invoke } from '../lib/api'
import { useStore } from '../lib/store'
import { eases } from '../shell/motion'
import { NO_SPACE_ICON } from '@shared/spaceIcons'

type IconPickerProps = Parameters<typeof import('./SpaceIconPicker').IconPicker>[0]
let LoadedIconPicker: ((props: IconPickerProps) => React.JSX.Element) | null = null

/**
 * The icon picker carries the emoji table (about 390 KB), so it is its own chunk, fetched the first time a picker opens
 * instead of with every window's overlay. Not React.lazy: React holds content back about 300 ms once a Suspense fallback has shown.
 */
function IconPicker(props: IconPickerProps): React.JSX.Element | null {
  const [, setLoaded] = useState(!!LoadedIconPicker)
  useEffect(() => {
    if (LoadedIconPicker) return
    let mounted = true
    import('./SpaceIconPicker').then((m) => {
      LoadedIconPicker = m.IconPicker
      if (mounted) setLoaded(true)
    })
    return () => {
      mounted = false
    }
  }, [])
  return LoadedIconPicker ? <LoadedIconPicker {...props} /> : null
}

const PICKER_WIDTH = 300
const CANVAS_HEIGHT = 230
const MAX_COLORS = 3
/** Lightness range of the colour canvas, top to bottom. */
const LIGHT_TOP = 0.84
const LIGHT_BOTTOM = 0.3

const SWATCHES = [
  '#F4F1EA', '#E7A6C3', '#B48CC8', '#E5625E', '#F2A65A', '#FFD166', '#9BC53D', '#3DBE8B', '#2EC4B6', '#5BC0EB',
  '#4A7BF7', '#6E6AE8', '#9B5DE5', '#8D99AE', '#C9B79C', '#2B2D42', '#F7C59F', '#1B9AAA', '#D81159', '#218380'
]
const SWATCHES_PER_PAGE = 10


const MODES: { mode: ThemeMode; icon: typeof Sun; label: string }[] = [
  { mode: 'system', icon: Sparkles, label: 'Match system' },
  { mode: 'light', icon: Sun, label: 'Light' },
  { mode: 'dark', icon: Moon, label: 'Dark' }
]

const DragContext = createContext<(phase: 'begin' | 'end' | 'cancel') => void>(() => {})

function useThemeDrag(onMove: (x: number, y: number, e: PointerEvent) => void) {
  const phase = useContext(DragContext)
  const abort = useRef<(() => void) | null>(null)
  useEffect(() => () => abort.current?.(), [])
  return (e: React.PointerEvent<HTMLElement>, el: HTMLElement | null = e.currentTarget): void => {
    if (!el || e.button !== 0 || abort.current) return
    e.preventDefault()
    const box = el.getBoundingClientRect()
    const pointer = e.pointerId
    const report = (ev: PointerEvent): void => {
      if (ev.pointerId !== pointer) return
      onMove(Math.min(1, Math.max(0, (ev.clientX - box.left) / box.width)), Math.min(1, Math.max(0, (ev.clientY - box.top) / box.height)), ev)
    }
    const finish = (commit: boolean): void => {
      window.removeEventListener('pointermove', report)
      window.removeEventListener('pointerup', up)
      window.removeEventListener('pointercancel', cancel)
      window.removeEventListener('blur', cancel)
      abort.current = null
      phase(commit ? 'end' : 'cancel')
    }
    const up = (ev: PointerEvent): void => {
      if (ev.pointerId === pointer) finish(true)
    }
    const cancel = (): void => finish(false)
    abort.current = cancel
    phase('begin')
    report(e.nativeEvent)
    window.addEventListener('pointermove', report)
    window.addEventListener('pointerup', up)
    window.addEventListener('pointercancel', cancel)
    window.addEventListener('blur', cancel)
  }
}

function ColorCanvas({
  colors,
  mode,
  onChange,
  onMode
}: {
  colors: string[]
  mode: ThemeMode
  onChange: (colors: string[]) => void
  onMode: (mode: ThemeMode) => void
}): React.JSX.Element {
  const ref = useRef<HTMLDivElement>(null)
  const active = useRef(0)
  const toPoint = (hex: string): { x: number; y: number } => {
    const { h, l } = hexToHsl(hex)
    return { x: h / 360, y: Math.min(1, Math.max(0, (LIGHT_TOP - l) / (LIGHT_TOP - LIGHT_BOTTOM))) }
  }
  const drag = useThemeDrag((x, y) => {
    const next = [...colors]
    const s = Math.max(0.45, hexToHsl(next[active.current]).s)
    next[active.current] = hslToHex({ h: x * 359, s, l: LIGHT_TOP - y * (LIGHT_TOP - LIGHT_BOTTOM) })
    onChange(next)
  })
  const addColor = (): void => {
    if (colors.length >= MAX_COLORS) return
    const base = hexToHsl(colors[colors.length - 1])
    onChange([...colors, hslToHex({ ...base, h: (base.h + 48) % 360 })])
  }
  return (
    <div
      ref={ref}
      className="relative w-full overflow-hidden rounded-[14px]"
      style={{
        height: CANVAS_HEIGHT,
        background: `radial-gradient(circle, color-mix(in srgb, var(--oa-text) 26%, transparent) 1px, transparent 1.5px) 0 0 / 11px 11px, color-mix(in srgb, ${colors[0]} 26%, color-mix(in srgb, var(--oa-overlay-bg) 80%, black))`
      }}
    >
      <div className="absolute inset-x-0 top-2 z-[1] flex justify-center gap-1">
        {MODES.map(({ mode: m, icon: Icon, label }) => (
          <button
            key={m}
            title={label}
            className="flex h-7 w-7 items-center justify-center rounded-[8px] transition-colors"
            style={{ background: mode === m ? 'color-mix(in srgb, var(--oa-text) 18%, transparent)' : undefined, color: mode === m ? 'var(--oa-text)' : 'var(--oa-text-dim)' }}
            onClick={() => onMode(m)}
          >
            <Icon size={14} />
          </button>
        ))}
      </div>
      <div
        className="absolute inset-0 cursor-crosshair"
        onPointerDown={(e) => {
          const box = e.currentTarget.getBoundingClientRect()
          const px = (e.clientX - box.left) / box.width
          const py = (e.clientY - box.top) / box.height
          let nearest = 0
          let best = Infinity
          colors.forEach((c, i) => {
            const p = toPoint(c)
            const d = Math.hypot(p.x - px, p.y - py)
            if (d < best) [best, nearest] = [d, i]
          })
          active.current = nearest
          drag(e)
        }}
      >
        {colors.length > 1 && (
          <svg className="pointer-events-none absolute inset-0 h-full w-full">
            {colors.slice(1).map((c, i) => {
              const a = toPoint(colors[0])
              const b = toPoint(c)
              return <line key={i} x1={`${a.x * 100}%`} y1={`${a.y * 100}%`} x2={`${b.x * 100}%`} y2={`${b.y * 100}%`} stroke="rgba(255,255,255,0.35)" strokeWidth={1.5} strokeDasharray="3 4" />
            })}
          </svg>
        )}
        {colors.map((c, i) => {
          const p = toPoint(c)
          const size = i === 0 ? 30 : 24
          return (
            <div
              key={i}
              className="pointer-events-none absolute rounded-full"
              style={{ left: `clamp(0px, calc(${p.x * 100}% - ${size / 2}px), calc(100% - ${size}px))`, top: `clamp(0px, calc(${p.y * 100}% - ${size / 2}px), calc(100% - ${size}px))`, width: size, height: size, background: c, border: '3px solid white', boxShadow: '0 2px 10px rgba(0,0,0,0.35)' }}
            />
          )
        })}
      </div>
      <div className="absolute inset-x-0 bottom-2 z-[1] flex justify-center gap-3">
        <button className="oa-icon-btn h-7 w-7" title="Remove color" disabled={colors.length <= 1} style={{ opacity: colors.length <= 1 ? 0.35 : 1, background: 'color-mix(in srgb, var(--oa-overlay-bg) 70%, transparent)' }} onClick={() => onChange(colors.slice(0, -1))}>
          <Minus size={14} />
        </button>
        <button className="oa-icon-btn h-7 w-7" title="Add color" disabled={colors.length >= MAX_COLORS} style={{ opacity: colors.length >= MAX_COLORS ? 0.35 : 1, background: 'color-mix(in srgb, var(--oa-overlay-bg) 70%, transparent)' }} onClick={addColor}>
          <Plus size={14} />
        </button>
      </div>
    </div>
  )
}

/** Arc's grain control: a wavy track with a pill handle. */
function GrainSlider({ value, onChange }: { value: number; onChange: (v: number) => void }): React.JSX.Element {
  const drag = useThemeDrag((x) => onChange(x))
  const width = 180
  const wave = Array.from({ length: 61 }, (_, i) => {
    const x = (i / 60) * width
    return `${i ? 'L' : 'M'}${x.toFixed(1)},${(14 + Math.sin((i / 60) * Math.PI * 9) * 5).toFixed(1)}`
  }).join(' ')
  return (
    <div className="relative h-7 flex-1 cursor-pointer" title={`Grain ${Math.round(value * 100)}%`} onPointerDown={(e) => drag(e)}>
      <svg viewBox={`0 0 ${width} 28`} preserveAspectRatio="none" className="absolute inset-0 h-full w-full">
        <defs>
          <clipPath id="grain-fill">
            <rect x={0} y={0} width={value * width} height={28} />
          </clipPath>
        </defs>
        <path d={wave} fill="none" stroke="color-mix(in srgb, var(--oa-text) 25%, transparent)" strokeWidth={2.5} strokeLinecap="round" />
        <path d={wave} fill="none" stroke="var(--oa-text)" strokeWidth={2.5} strokeLinecap="round" clipPath="url(#grain-fill)" />
      </svg>
      <div className="pointer-events-none absolute top-0 h-7 w-3 rounded-full bg-white" style={{ left: `calc(${value * 100}% - 6px)`, boxShadow: '0 1px 6px rgba(0,0,0,0.35)' }} />
    </div>
  )
}

/** Arc's intensity dial: drag around the knob; the arc fills from -135° to +135°. */
function IntensityDial({ value, onChange }: { value: number; onChange: (v: number) => void }): React.JSX.Element {
  const ref = useRef<HTMLDivElement>(null)
  const drag = useThemeDrag((x, y) => {
    let angle = (Math.atan2(x - 0.5, 0.5 - y) * 180) / Math.PI
    angle = Math.max(-135, Math.min(135, angle))
    onChange((angle + 135) / 270)
  })
  const r = 15
  const circumference = 2 * Math.PI * r
  const sweep = 0.75 * circumference
  const knob = ((value * 270 - 135) * Math.PI) / 180
  return (
    <div ref={ref} className="relative h-10 w-10 shrink-0 cursor-grab" title={`Intensity ${Math.round(value * 100)}%`} onPointerDown={(e) => drag(e, ref.current)}>
      <svg viewBox="0 0 40 40" className="h-full w-full -rotate-[225deg]">
        <circle cx={20} cy={20} r={r} fill="none" stroke="color-mix(in srgb, var(--oa-text) 22%, transparent)" strokeWidth={3} strokeDasharray={`2 3`} />
        <circle cx={20} cy={20} r={r} fill="none" stroke="var(--oa-text)" strokeWidth={3} strokeLinecap="round" strokeDasharray={`${value * sweep} ${circumference}`} />
      </svg>
      <div className="pointer-events-none absolute h-2.5 w-2.5 rounded-full bg-white" style={{ left: 20 + Math.sin(knob) * r - 5, top: 20 - Math.cos(knob) * r - 5, boxShadow: '0 1px 4px rgba(0,0,0,0.4)' }} />
    </div>
  )
}

function ThemePicker({ theme, onChange }: { theme: SpaceTheme; onChange: (t: SpaceTheme) => void }): React.JSX.Element {
  const [page, setPage] = useState(0)
  const pages = Math.ceil(SWATCHES.length / SWATCHES_PER_PAGE)
  const swatches = SWATCHES.slice(page * SWATCHES_PER_PAGE, (page + 1) * SWATCHES_PER_PAGE)
  return (
    <div className="flex flex-col gap-3">
      <ColorCanvas colors={theme.colors} mode={theme.mode} onChange={(colors) => onChange({ ...theme, colors })} onMode={(mode) => onChange({ ...theme, mode })} />
      <div className="flex items-center gap-1">
        <button className="oa-icon-btn h-6 w-5 shrink-0" disabled={page === 0} style={{ opacity: page === 0 ? 0.3 : 1 }} onClick={() => setPage((p) => p - 1)}>
          <ChevronLeft size={14} />
        </button>
        <div className="flex flex-1 justify-between">
          {swatches.map((c) => (
            <button
              key={c}
              className="h-[22px] w-[22px] rounded-full transition-transform hover:scale-110"
              style={{ background: c, boxShadow: theme.colors[0].toLowerCase() === c.toLowerCase() ? '0 0 0 2px var(--oa-overlay-bg), 0 0 0 3.5px var(--oa-text)' : 'inset 0 0 0 1px rgba(0,0,0,0.12)' }}
              onClick={() => onChange({ ...theme, colors: [c, ...theme.colors.slice(1)] })}
            />
          ))}
        </div>
        <button className="oa-icon-btn h-6 w-5 shrink-0" disabled={page >= pages - 1} style={{ opacity: page >= pages - 1 ? 0.3 : 1 }} onClick={() => setPage((p) => p + 1)}>
          <ChevronRight size={14} />
        </button>
      </div>
      <div className="flex items-center gap-3 px-1">
        <GrainSlider value={theme.grain} onChange={(grain) => onChange({ ...theme, grain })} />
        <IntensityDial value={theme.intensity} onChange={(intensity) => onChange({ ...theme, intensity })} />
      </div>
    </div>
  )
}

/** Card attached to the sidebar edge, with a pointer at the row that opened it. */
function SidebarPopover({ anchor: source, width, children, onClose }: { anchor?: Rect; width: number; children: React.ReactNode; onClose: () => void }): React.JSX.Element {
  const sidebarWidth = useStore((s) => s.app?.settings.sidebarWidth ?? 242)
  const right = useStore((s) => s.app?.settings.sidebarPosition === 'right')
  const accent = useStore((s) => s.app?.spaces.find((sp) => sp.id === s.overlay?.spaceId)?.theme.colors[0])
  const card = useRef<HTMLDivElement>(null)
  const [height, setHeight] = useState(0)
  const { inert, ...entrance } = usePopoverMotion(!!source, 0.98)
  useLayoutEffect(() => setHeight(card.current?.offsetHeight ?? 0), [])
  const anchor = usePopoverLayout(source)
  const anchorY = anchor?.middle ?? '120px'
  const top = `clamp(10px, ${anchorY} - 64px, 100vh - ${height + 10}px)`
  const side = besideSidebar(right, sidebarWidth, width)
  const pivot = anchor ? `clamp(18px, ${anchorY} - ${top}, ${height - 19}px)` : '50%'
  return (
    <div className="absolute inset-0" inert={inert} onMouseDown={onClose}>
      <motion.div
        ref={card}
        {...entrance}
        className="absolute rounded-[18px] p-3"
        style={{
          ...side,
          top,
          width,
          background: accent ? `color-mix(in srgb, var(--oa-overlay-bg) 84%, ${accent})` : 'var(--oa-overlay-bg)',
          border: '1px solid var(--oa-overlay-border)',
          boxShadow: '0 18px 50px rgba(0,0,0,0.35)',
          transformOrigin: `${right ? 'calc(100% + 8.5px)' : '-8.5px'} ${pivot}`
        }}
        onMouseDown={(e) => e.stopPropagation()}
      >
        {anchor && (
          <div
            className="absolute h-[12px] w-[12px] rotate-45"
            style={{ [right ? 'right' : 'left']: -6.5, top: `calc(${pivot} - 6px)`, background: 'inherit', borderLeft: right ? undefined : '1px solid var(--oa-overlay-border)', borderBottom: right ? undefined : '1px solid var(--oa-overlay-border)', borderRight: right ? '1px solid var(--oa-overlay-border)' : undefined, borderTop: right ? '1px solid var(--oa-overlay-border)' : undefined }}
          />
        )}
        {children}
      </motion.div>
    </div>
  )
}

export function SpaceEditor({ state, onClose }: { state: OverlayState; onClose: () => void }): React.JSX.Element | null {
  const space = useStore((s) => s.app?.spaces.find((sp) => sp.id === state.spaceId))
  const sidebarWidth = useStore((s) => s.app?.settings.sidebarWidth ?? 242)
  const right = useStore((s) => s.app?.settings.sidebarPosition === 'right')
  const [theme, setTheme] = useState<SpaceTheme | null>(space?.theme ?? null)
  const raf = useRef(0)
  const draft = useRef<SpaceTheme | null>(null)
  useEffect(() => setTheme(space?.theme ?? null), [space?.id])
  if (!space || !theme) return null

  if (state.mode === 'icon') return <IconPicker value={space.icon} onPick={(icon) => invoke('space.update', { spaceId: space.id, icon: icon ?? NO_SPACE_ICON })} anchor={state.anchor} sidebarWidth={sidebarWidth} right={right} onClose={onClose} />

  const update = (next: SpaceTheme): void => {
    const t: SpaceTheme = next.arc === 'default' ? { ...next, arc: 'custom' } : next
    setTheme(t)
    if (!draft.current) {
      void invoke('space.update', { spaceId: space.id, theme: t })
      return
    }
    draft.current = t
    cancelAnimationFrame(raf.current)
    raf.current = requestAnimationFrame(() => invoke('space.preview', { spaceId: space.id, theme: t }))
  }
  const phase = (event: 'begin' | 'end' | 'cancel'): void => {
    if (event === 'begin') {
      draft.current = theme
      return
    }
    cancelAnimationFrame(raf.current)
    const value = draft.current
    draft.current = null
    if (event === 'end' && value) void invoke('space.update', { spaceId: space.id, theme: value })
    else setTheme(space.theme)
    void invoke('space.preview', { spaceId: space.id, theme: null })
  }
  return (
    <SidebarPopover anchor={state.anchor} width={PICKER_WIDTH} onClose={onClose}>
      <DragContext.Provider value={phase}><ThemePicker theme={theme} onChange={update} /></DragContext.Provider>
    </SidebarPopover>
  )
}

/** Arc's "Change Icon…" for a tab: the same picker, replacing the favicon in the sidebar. */
export function TabIconPicker({ state, onClose }: { state: OverlayState; onClose: () => void }): React.JSX.Element | null {
  const tab = useStore((s) => (state.tabId ? s.app?.tabs[state.tabId] : undefined))
  const sidebarWidth = useStore((s) => s.app?.settings.sidebarWidth ?? 242)
  const right = useStore((s) => s.app?.settings.sidebarPosition === 'right')
  const folder = useStore(s => state.folderId ? s.app?.folders[state.folderId] : undefined)
  if (folder) return <IconPicker value={folder.customIcon ?? ''} onPick={icon => invoke('folder.setIcon', { folderId: folder.id, icon })} anchor={state.anchor} sidebarWidth={sidebarWidth} right={right} onClose={onClose} beside />
  if (!tab) return null
  return <IconPicker value={tab.customIcon ?? ''} onPick={(icon) => invoke('tab.setIcon', { tabId: tab.id, icon })} anchor={state.anchor} sidebarWidth={sidebarWidth} right={right} onClose={onClose} beside />
}

export function NewProfileDialog({ state, onClose }: { state: OverlayState; onClose: () => void }): React.JSX.Element {
  const [name, setName] = useState('')
  const busy = useRef(false)
  const create = async (): Promise<void> => {
    if (!name.trim() || busy.current) return
    busy.current = true
    try {
      const profileId = await invoke('profile.new', { name: name.trim() })
      if (state.spaceId) await invoke('space.update', { spaceId: state.spaceId, profileId })
      onClose()
    } catch (error) {
      busy.current = false
      throw error
    }
  }
  return (
    <div className="absolute inset-0 flex items-start justify-center pt-[18vh]" onMouseDown={onClose}>
      <motion.div initial={{ opacity: 0, scale: 0.97, y: -6 }} animate={{ opacity: 1, scale: 1, y: 0, transition: eases.popover }} exit={{ opacity: 0, transition: eases.commandClose }} className="oa-card w-[320px] p-4" onMouseDown={(e) => e.stopPropagation()}>
        <div className="text-[14px] font-semibold">New Profile</div>
        <p className="mb-3 mt-1 text-[12px] oa-dim">Profiles keep logins, cookies, history and extensions separate.</p>
        <input
          autoFocus
          value={name}
          placeholder="Profile name"
          onChange={(e) => setName(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && !e.repeat && !e.nativeEvent.isComposing && e.keyCode !== 229) void create()
          }}
          className="h-9 w-full rounded-[9px] px-3 text-[13.5px] outline-none"
          style={{ background: 'var(--oa-pill)', color: 'var(--oa-text)' }}
        />
        <div className="mt-4 flex justify-end gap-2">
          <button className="rounded-[8px] px-3.5 py-1.5 text-[12.5px]" style={{ background: 'var(--oa-pill)' }} onClick={onClose}>
            Cancel
          </button>
          <button className="rounded-[8px] px-3.5 py-1.5 text-[12.5px] font-medium" style={{ background: 'var(--oa-accent)', color: 'var(--oa-accent-text)', opacity: name.trim() ? 1 : 0.5 }} onClick={create}>
            Create Profile
          </button>
        </div>
      </motion.div>
    </div>
  )
}
