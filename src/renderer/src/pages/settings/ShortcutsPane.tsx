import { useLayoutEffect, useState } from 'react'
import { Command, RotateCcw, Search } from 'lucide-react'
import type { Settings } from '@shared/types'
import { COMMANDS, acceleratorFor, formatAccelerator } from '@shared/commands'
import { invoke } from '../../lib/api'
import { ACCENT, Button, DIVIDER } from './ui'

const SECTIONS = ['Navigation', 'Organization', 'Split View', 'Tools', 'Other'] as const

// Match the physical keys used by shortcuts.ts even when Shift or Option changes the character.
const KEY_NAMES: Record<string, string> = {
  ArrowUp: 'Up',
  ArrowDown: 'Down',
  ArrowLeft: 'Left',
  ArrowRight: 'Right',
  Space: 'Space',
  Equal: '=',
  Minus: '-',
  BracketLeft: '[',
  BracketRight: ']',
  Backslash: '\\',
  Comma: ',',
  Period: '.',
  Slash: '/',
  Semicolon: ';',
  Quote: "'",
  Backquote: '`'
}

function toAccelerator(e: KeyboardEvent): string | null {
  if (!e.metaKey && !e.ctrlKey) return null
  if (['Meta', 'Control', 'Shift', 'Alt'].includes(e.key)) return null
  const parts: string[] = []
  if (e.metaKey) parts.push('CmdOrCtrl')
  if (e.ctrlKey) parts.push('Ctrl')
  if (e.altKey) parts.push('Alt')
  if (e.shiftKey) parts.push('Shift')
  const key = KEY_NAMES[e.code] ?? e.code.replace(/^(?:Key|Digit)/, '')
  if (!KEY_NAMES[e.code] && !/^(?:[A-Z0-9]|F(?:[1-9]|1\d|2[0-4])|Tab|Enter|Backspace|Delete|Home|End|PageUp|PageDown)$/.test(key)) return null
  return [...parts, key].join('+')
}

function matchesKeys(accelerator: string | undefined, query: string): boolean {
  if (!accelerator) return false
  const keys = formatAccelerator(accelerator).toLowerCase()
  if (keys.includes(query)) return true
  const normalized = query.replace(/\b(?:command|cmd|meta)\b/g, '⌘').replace(/\b(?:control|ctrl)\b/g, '⌃')
    .replace(/\b(?:option|alt)\b/g, '⌥').replace(/\bshift\b/g, '⇧').replace(/[+\s]/g, '')
  const modifiers = normalized.match(/[⌘⌃⌥⇧]/g) ?? []
  if (!modifiers.length || !modifiers.every(mod => keys.includes(mod))) return false
  const key = normalized.replace(/[⌘⌃⌥⇧]/g, '')
  return !key || key === accelerator.split('+').at(-1)?.toLowerCase() || key === keys.replace(/[⌘⌃⌥⇧]/g, '')
}

function KeyCap({ children, label, recording, onClick }: { children: React.ReactNode; label: string; recording: boolean; onClick: () => void }): React.JSX.Element {
  return (
    <button
      data-keycap
      title={label}
      aria-label={label}
      aria-pressed={recording}
      className="h-[24px] min-w-[62px] rounded-[5px] px-2 text-center text-[12.5px] font-medium tracking-[0.04em]"
      style={{
        background: recording ? 'var(--set-control)' : 'var(--set-keycap)',
        color: recording ? ACCENT : 'var(--set-keycap-text)',
        boxShadow: recording ? `0 0 0 2px ${ACCENT}` : '0 1px 0 rgba(0,0,0,0.35), 0 0 0 0.5px rgba(0,0,0,0.18)'
      }}
      onClick={onClick}
    >
      {children}
    </button>
  )
}

export function ShortcutsPane({ settings }: { settings: Settings }): React.JSX.Element {
  const [filter, setFilter] = useState('')
  const [recording, setRecording] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const q = filter.trim().toLowerCase()

  const update = (id: string, accelerator: string | null, menu = false): void => {
    setRecording(null)
    setError(null)
    void invoke('settings.shortcut', { id, accelerator, menu }).then(setError, () => setError('Could not save this shortcut.'))
  }

  useLayoutEffect(() => {
    if (!recording) return
    void invoke('settings.shortcutRecording', { active: true })
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Tab' && !e.metaKey && !e.ctrlKey && !e.altKey) return setRecording(null)
      e.preventDefault()
      e.stopPropagation()
      if (e.isComposing || e.repeat) return
      if (e.key === 'Escape') return setRecording(null)
      const acc = toAccelerator(e)
      if (!acc) return
      update(recording, acc)
    }
    const onDown = (e: MouseEvent): void => {
      if (!(e.target as HTMLElement).closest('[data-keycap]')) setRecording(null)
    }
    const onBlur = (): void => setRecording(null)
    window.addEventListener('keydown', onKey, true)
    window.addEventListener('mousedown', onDown, true)
    window.addEventListener('blur', onBlur)
    return () => {
      void invoke('settings.shortcutRecording', { active: false })
      window.removeEventListener('keydown', onKey, true)
      window.removeEventListener('mousedown', onDown, true)
      window.removeEventListener('blur', onBlur)
    }
  }, [recording])

  const groups = SECTIONS.map(
    (section) =>
      [
        section,
        COMMANDS.filter(
          (c) => c.section === section && (!q || c.title.toLowerCase().includes(q) || c.keywords?.some(k => k.toLowerCase().includes(q)) ||
            matchesKeys(acceleratorFor(c.id, settings.shortcuts), q) || matchesKeys(c.accelerator, q))
        )
      ] as const
  ).filter(([, list]) => list.length)

  return (
    <div className="mx-auto flex h-full w-full max-w-[580px] gap-4 px-6 pb-5 pt-4 max-[560px]:h-auto max-[560px]:flex-col">
      <div
        className="flex min-w-0 flex-1 flex-col overflow-hidden rounded-[10px] max-[560px]:h-[320px] max-[560px]:flex-none"
        style={{
          background: 'var(--set-card)',
          border: '1px solid var(--oa-divider)'
        }}
      >
        <div className="flex h-[36px] shrink-0 items-center gap-2 px-3" style={{ borderBottom: '1px solid var(--oa-divider)' }}>
          <Search size={14} className="oa-dim" />
          <input
            aria-label="Search shortcuts"
            value={filter}
            onChange={(e) => {
              setFilter(e.target.value)
              setError(null)
            }}
            placeholder='Type a feature name or shortcut (like "Command")'
            className="min-w-0 flex-1 bg-transparent text-[13px] outline-none placeholder:text-[var(--oa-text-faint)]"
            style={{ color: 'var(--oa-text)' }}
          />
        </div>
        <div className="px-3 pb-1 pt-2 text-[11.5px] font-semibold oa-dim">Default Shortcuts</div>
        <div className="min-h-0 flex-1 overflow-y-auto">
          {groups.map(([section, list]) => (
            <div key={section}>
              <div className="sticky top-0 z-10 px-3 pb-1 pt-2.5 text-[11.5px] font-semibold oa-dim" style={{ background: 'var(--set-card-solid)' }}>
                {section}
              </div>
              <div>
                {list.map((c) => {
                  const overridden = !!settings.shortcuts[c.id]
                  const current = formatAccelerator(acceleratorFor(c.id, settings.shortcuts))
                  const label = [c.title, current || 'No shortcut', overridden && `Default ${formatAccelerator(c.accelerator) || 'none'}`].filter(Boolean).join(' · ')
                  return (
                    <div key={c.id} className={`${DIVIDER} flex h-[44px] items-center gap-2 px-3`} onContextMenu={e => {
                      e.preventDefault()
                      e.stopPropagation()
                      update(c.id, null, true)
                    }}>
                      <span className="min-w-0 flex-1 truncate text-[13px]">{c.title}</span>
                      {overridden && (
                        <button
                          className="flex h-6 w-6 items-center justify-center rounded-[6px] oa-dim hover:bg-[var(--oa-hover)]"
                          title="Reset to default"
                          aria-label={`Reset ${c.title} to default`}
                          onClick={() => update(c.id, null)}
                        >
                          <RotateCcw size={12} />
                        </button>
                      )}
                      <KeyCap label={label} recording={recording === c.id} onClick={() => {
                        setError(null)
                        setRecording(recording === c.id ? null : c.id)
                      }}>
                        {recording === c.id ? 'Type…' : current || '---'}
                      </KeyCap>
                    </div>
                  )
                })}
              </div>
            </div>
          ))}
          {!groups.length && <div className="px-3 py-8 text-center text-[12.5px] oa-dim [overflow-wrap:anywhere]">No shortcuts match “{filter}”</div>}
        </div>
      </div>
      <div className="flex w-[170px] shrink-0 flex-col max-[560px]:w-full">
        <div className="flex gap-1.5">
          {[
            <Command key="c" size={26} strokeWidth={2} />,
            <span key="face" className="text-[26px] leading-none">
              🙂
            </span>
          ].map((glyph, i) => (
            <div
              key={i}
              className="flex h-[60px] w-[60px] items-center justify-center rounded-[12px] text-white"
              style={{
                background: `linear-gradient(180deg, color-mix(in srgb, ${ACCENT} 80%, white), ${ACCENT})`,
                boxShadow: `0 3px 0 color-mix(in srgb, ${ACCENT} 60%, black), inset 0 0 0 1px rgba(255,255,255,0.25)`
              }}
            >
              {glyph}
            </div>
          ))}
        </div>
        <div className="mt-4 text-[13px] font-semibold">Custom Shortcuts</div>
        <p className="mt-1 text-[12px] leading-[16px] oa-dim">Click a shortcut, then press a key with Command or Control. Press Escape to cancel.</p>
        {error && <p role="alert" className="mt-2 text-[12px] leading-[16px] [overflow-wrap:anywhere]">{error}</p>}
        <div className="flex-1" />
        <div className="flex items-center gap-1.5">
          <Button disabled={!Object.keys(settings.shortcuts).length} onClick={() => {
            setError(null)
            void invoke('settings.update', { shortcuts: {} })
          }} className="self-start">
            Reset All Shortcuts
          </Button>
        </div>
      </div>
    </div>
  )
}
