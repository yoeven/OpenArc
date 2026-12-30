import { useLayoutEffect, useRef, useState } from 'react'
import { ChevronUp, Search } from 'lucide-react'
import { motion } from 'motion/react'
import { usePopoverMotion } from './popoverLayout'
import { SpaceIcon } from '../components/SpaceIcon'
import { invoke } from '../lib/api'
import { useStore } from '../lib/store'

export function LittleSpaces({ onClose }: { onClose: () => void }): React.JSX.Element {
  const { inert, ...entrance } = usePopoverMotion()
  const spaces = useStore((s) => s.app?.spaces)
  const [query, setQuery] = useState('')
  const [selected, setSelected] = useState(0)
  const list = useRef<HTMLDivElement>(null)
  const matches = spaces?.filter((s) => !s.draft && s.name.toLowerCase().includes(query.trim().toLowerCase())) ?? []
  const index = Math.min(selected, matches.length - 1)
  useLayoutEffect(() => {
    list.current?.children[index]?.scrollIntoView({ block: 'nearest' })
  }, [index, query])
  const move = (spaceId: string): void => {
    invoke('little.moveToSpace', { spaceId })
  }
  return (
    <div className="absolute inset-0" inert={inert} onMouseDown={onClose}>
      <motion.div
        className="oa-little-surface absolute top-[4px] right-[4px] flex max-h-[calc(100%-8px)] w-[244px] origin-top-right flex-col overflow-hidden rounded-[8px] text-[13px] font-semibold tracking-[-0.15px]"
        {...entrance}
        onMouseDown={(e) => e.stopPropagation()}
      >
        <div className="flex h-[46px] shrink-0 items-center pl-[16px]">
          <Search size={15} strokeWidth={2.8} className="mr-[15px] shrink-0 opacity-30" />
          <input
            autoFocus
            aria-label="Search Spaces"
            className="min-w-0 flex-1 caret-[var(--oa-select)] outline-none placeholder:text-current placeholder:opacity-60"
            placeholder="Search Spaces..."
            value={query}
            onChange={(e) => { setQuery(e.target.value); setSelected(0) }}
            onKeyDown={(e) => {
              if (e.nativeEvent.isComposing || !matches.length) return
              if (e.key === 'Enter') move(matches[index].id)
              if (e.key === 'ArrowUp' || e.key === 'ArrowDown') {
                e.preventDefault()
                setSelected((index + (e.key === 'ArrowDown' ? 1 : -1) + matches.length) % matches.length)
              }
            }}
          />
          <span className="h-[18px] w-[1.5px] bg-current opacity-10" />
          <button className="grid h-full w-[36px] place-items-center opacity-30 hover:opacity-80" title="Close" onClick={onClose}><ChevronUp size={16} strokeWidth={2.5} /></button>
        </div>
        <div className="min-h-0 overflow-y-auto" ref={list}>
          {matches.map((space, i) => (
            <button key={space.id} className="flex h-[46px] w-full items-center gap-[10px] px-[10px] text-left" style={{ background: i === index ? 'color-mix(in srgb, currentColor 7%, transparent)' : undefined }} onMouseMove={() => setSelected(i)} onClick={() => move(space.id)}>
              <span className="grid size-[26px] shrink-0 place-items-center rounded-[4px] text-white shadow-sm" style={{ background: space.theme.arc === 'default' ? '#323aff' : space.theme.colors[0] ?? 'var(--oa-accent)' }}>
                <SpaceIcon icon={space.icon} size={14} />
              </span>
              <span className="truncate opacity-85">{space.name}</span>
            </button>
          ))}
          {!matches.length && <div className="px-[16px] pb-[14px] opacity-60">No matching Spaces</div>}
        </div>
      </motion.div>
    </div>
  )
}
