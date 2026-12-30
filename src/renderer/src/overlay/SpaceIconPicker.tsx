import { besideSidebar, usePopoverLayout, usePopoverMotion } from './popoverLayout'
import { memo, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { motion } from 'motion/react'
import { Award, Coffee, Flag, Gift, Heart, Search, Smile, Sun, Trash2, Truck, type LucideIcon } from 'lucide-react'
import emojiGroups from 'unicode-emoji-json/data-by-group.json'
import type { Rect } from '@shared/types'
import { GLYPH_PREFIX } from '@shared/spaceIcons'
import { SPACE_GLYPHS } from '../components/SpaceIcon'

interface Emoji {
  emoji: string
  name: string
}

/** Apple's emoji picker order, which Arc's follows; newer emoji than macOS can draw are left out. */
const CATEGORIES: { label: string; icon: LucideIcon; groups: string[] }[] = [
  { label: 'Smileys & People', icon: Smile, groups: ['Smileys & Emotion', 'People & Body'] },
  { label: 'Animals & Nature', icon: Sun, groups: ['Animals & Nature'] },
  { label: 'Food & Drink', icon: Coffee, groups: ['Food & Drink'] },
  { label: 'Activity', icon: Award, groups: ['Activities'] },
  { label: 'Travel & Places', icon: Truck, groups: ['Travel & Places'] },
  { label: 'Objects', icon: Gift, groups: ['Objects'] },
  { label: 'Symbols', icon: Heart, groups: ['Symbols'] },
  { label: 'Flags', icon: Flag, groups: ['Flags'] }
]
const MAX_EMOJI_VERSION = 15.0

const SECTIONS: { label: string; icon: LucideIcon; emojis: Emoji[] }[] = CATEGORIES.map((c) => ({
  label: c.label,
  icon: c.icon,
  emojis: (emojiGroups as { name: string; emojis: (Emoji & { emoji_version: string })[] }[])
    .filter((g) => c.groups.includes(g.name))
    .flatMap((g) => g.emojis)
    .filter((e) => Number(e.emoji_version) <= MAX_EMOJI_VERSION)
    .map(({ emoji, name }) => ({ emoji, name }))
}))

const GLYPH_NAMES = Object.keys(SPACE_GLYPHS)
const words = (name: string): string => name.replace(/([a-z])([A-Z0-9])/g, '$1 $2').toLowerCase()

const WIDTH = 284
const CARD: React.CSSProperties = {
  background: 'light-dark(rgba(246,246,247,0.98), rgba(44,44,48,0.98))',
  border: '1px solid light-dark(rgba(0,0,0,0.1), rgba(255,255,255,0.13))',
  boxShadow: '0 18px 50px rgba(0,0,0,0.38)'
}
const SYSTEM_BLUE = '#2f7cf6'

/**
 * Arc's icon picker for Spaces and tabs: Emoji / Icon tabs, remove, search, and a category bar. Opens above
 * the anchor when it's in the bottom switcher (with a pointer), otherwise beside the sidebar.
 * `onPick(null)` removes the icon.
 */
export function IconPicker({ value, onPick, anchor: source, sidebarWidth, right, onClose, beside = false }: { value: string; onPick: (icon: string | null) => void; anchor?: Rect; sidebarWidth: number; right: boolean; onClose: () => void; beside?: boolean }): React.JSX.Element {
  const [tab, setTab] = useState<'emoji' | 'icon'>(value.startsWith(GLYPH_PREFIX) ? 'icon' : 'emoji')
  const [query, setQuery] = useState('')
  const [section, setSection] = useState(0)
  const scroller = useRef<HTMLDivElement>(null)
  const search = useRef<HTMLInputElement>(null)
  useEffect(() => search.current?.focus(), [tab])

  const pick = (icon: string | null): void => {
    onPick(icon)
    onClose()
  }

  const q = query.trim().toLowerCase()
  useLayoutEffect(() => {
    if (scroller.current) scroller.current.scrollTop = 0
    setSection(0)
  }, [tab, q])

  const onScroll = (): void => {
    const el = scroller.current
    if (!el || q) return
    const headers = [...el.querySelectorAll<HTMLElement>('[data-section]')]
    let current = 0
    for (const [i, h] of headers.entries()) if (h.offsetTop - el.offsetTop <= el.scrollTop + 4) current = i
    setSection(current)
  }
  const jump = (i: number): void => {
    const el = scroller.current
    const header = el?.querySelector<HTMLElement>(`[data-section="${i}"]`)
    if (el && header) el.scrollTo({ top: header.offsetTop - el.offsetTop })
    setSection(i)
  }

  // Above the bottom switcher (with a pointer at the Space), otherwise beside the sidebar.
  const anchor = usePopoverLayout(source)
  const fromBottom = !beside && anchor?.fromBottom
  const { inert, ...entrance } = usePopoverMotion(fromBottom, 0.97)
  const left = anchor?.left(WIDTH) ?? '8px'
  const pivot = fromBottom ? `clamp(18px, ${anchor.center} - ${left}, ${WIDTH - 19}px)` : '50%'
  const position: React.CSSProperties = fromBottom
    ? { left, bottom: anchor.above(10), maxHeight: `calc(${anchor.y} - 18px)` }
    : { ...besideSidebar(right, sidebarWidth, WIDTH), top: `clamp(10px, ${anchor?.y ?? '120px'} - 40px, 100vh - 440px)` }

  return (
    <div className="absolute inset-0" inert={inert} onMouseDown={onClose}>
      <motion.div
        {...entrance}
        className="absolute flex flex-col rounded-[20px]"
        style={{ ...position, width: WIDTH, ...CARD, transformOrigin: fromBottom ? `${pivot} calc(100% + 8.5px)` : right ? 'right center' : 'left center' }}
        onMouseDown={(e) => e.stopPropagation()}
      >
        {fromBottom && (
          <div
            className="absolute h-[12px] w-[12px] rotate-45"
            style={{ left: `calc(${pivot} - 6px)`, bottom: -6.5, background: 'light-dark(rgb(246,246,247), rgb(44,44,48))', borderRight: CARD.border as string, borderBottom: CARD.border as string }}
          />
        )}
        <div className="flex items-center justify-center gap-2 px-3 pt-3">
          <div className="flex rounded-[9px] p-[2px]" style={{ background: 'light-dark(rgba(0,0,0,0.07), rgba(255,255,255,0.1))' }}>
            {(['emoji', 'icon'] as const).map((t) => (
              <button
                key={t}
                className="h-7 rounded-[7px] px-4 text-[13px] font-medium transition-colors"
                style={tab === t ? { background: SYSTEM_BLUE, color: '#fff' } : { color: 'var(--oa-text)' }}
                onClick={() => {
                  setTab(t)
                  setQuery('')
                }}
              >
                {t === 'emoji' ? 'Emoji' : 'Icon'}
              </button>
            ))}
          </div>
          <button title="Remove Icon" className="oa-icon-btn h-8 w-8" onClick={() => pick(null)}>
            <Trash2 size={16} />
          </button>
        </div>
        <div className="px-3 pt-2.5">
          <label className="flex h-8 items-center gap-2 rounded-[9px] px-2.5 focus-within:shadow-[0_0_0_2.5px_rgba(47,124,246,0.65)]" style={{ background: 'light-dark(rgba(0,0,0,0.06), rgba(0,0,0,0.28))' }}>
            <Search size={14} className="shrink-0 oa-dim" />
            <input ref={search} value={query} placeholder="Search" spellCheck={false} onChange={(e) => setQuery(e.target.value)} className="min-w-0 flex-1 bg-transparent text-[13px] outline-none placeholder:text-[var(--oa-text-faint)]" style={{ color: 'var(--oa-text)' }} />
          </label>
        </div>
        <div ref={scroller} className="oa-scroll mt-2 h-[196px] overflow-y-auto px-2.5" onScroll={onScroll}>
          <IconGrid value={value} q={q} tab={tab} onPick={onPick} onClose={onClose} />
        </div>
        {tab === 'emoji' && !q && (
          <div className="mx-2.5 flex items-center justify-between py-2" style={{ borderTop: '1px solid light-dark(rgba(0,0,0,0.08), rgba(255,255,255,0.1))' }}>
            {SECTIONS.map((s, i) => (
              <button key={s.label} title={s.label} className="flex h-7 w-7 items-center justify-center rounded-[7px] transition-colors hover:bg-[var(--oa-hover)]" style={{ color: section === i ? 'var(--oa-text)' : 'var(--oa-text-dim)', background: section === i ? 'light-dark(rgba(0,0,0,0.07), rgba(255,255,255,0.1))' : undefined }} onClick={() => jump(i)}>
                <s.icon size={16} strokeWidth={1.9} />
              </button>
            ))}
          </div>
        )}
        {(tab === 'icon' || q) && <div className="h-2.5" />}
      </motion.div>
    </div>
  )
}

// Category highlighting and window resizing shouldn't reconcile the whole emoji grid.
const IconGrid = memo(function IconGrid({ value, q, tab, onPick, onClose }: { value: string; q: string; tab: 'emoji' | 'icon'; onPick: (icon: string | null) => void; onClose: () => void }) {
  const pick = (icon: string): void => {
    onPick(icon)
    onClose()
  }
  const emojiResults = useMemo(() => {
    if (tab !== 'emoji' || !q) return null
    const terms = q.split(/\s+/)
    return SECTIONS.flatMap((s) => s.emojis).filter((e) => terms.every((w) => e.name.includes(w)))
  }, [tab, q])
  const glyphs = useMemo(() => (q ? GLYPH_NAMES.filter((n) => words(n).includes(q)) : GLYPH_NAMES), [q])
  const cell = (key: string, selected: boolean, onClick: () => void, content: React.ReactNode, title?: string): React.JSX.Element => (
    <button
      key={key}
      title={title}
      className="flex h-[31px] w-full items-center justify-center rounded-[8px] transition-colors hover:bg-[light-dark(rgba(0,0,0,0.07),rgba(255,255,255,0.1))]"
      style={{ background: selected ? 'light-dark(rgba(0,0,0,0.12), rgba(255,255,255,0.18))' : undefined }}
      onClick={onClick}
    >
      {content}
    </button>
  )
  const emojiCell = (e: Emoji): React.JSX.Element => cell(e.emoji, value === e.emoji, () => pick(e.emoji), <span className="text-[21px] leading-none">{e.emoji}</span>, e.name)

  return tab === 'emoji' ? (
    emojiResults ? (
      emojiResults.length ? (
        <div className="grid grid-cols-8 gap-0.5 pb-2">{emojiResults.slice(0, 400).map(emojiCell)}</div>
      ) : (
        <div className="py-8 text-center text-[12.5px] oa-faint">No Emoji Found</div>
      )
    ) : (
      SECTIONS.map((s, i) => (
        <div key={s.label} data-section={i}>
          <div className="px-1 pb-1 pt-1.5 text-[11px] font-semibold oa-faint">{s.label}</div>
          <div className="grid grid-cols-8 gap-0.5">{s.emojis.map(emojiCell)}</div>
        </div>
      ))
    )
  ) : glyphs.length ? (
    <div className="grid grid-cols-8 gap-0.5 py-1">
      {glyphs.map((name) => {
        const Glyph = SPACE_GLYPHS[name]
        return cell(name, value === `${GLYPH_PREFIX}${name}`, () => pick(`${GLYPH_PREFIX}${name}`), <Glyph size={17} strokeWidth={2} style={{ color: 'var(--oa-text)' }} />, words(name))
      })}
    </div>
  ) : (
    <div className="py-8 text-center text-[12.5px] oa-faint">No Icons Found</div>
  )
})
