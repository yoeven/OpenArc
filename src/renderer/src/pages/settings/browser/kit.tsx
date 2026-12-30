import { createContext, useContext, useEffect, useState } from 'react'
import { Check, Info, Trash2 } from 'lucide-react'
import type { BrowserInfo, Settings } from '@shared/types'
import { invoke } from '../../../lib/api'
import { useStore } from '../../../lib/store'
import { Modal } from '../Modal'
import { DEFAULT_ICON, IconPreview, VARIANTS } from '../IconPane'

export interface PageProps {
  settings: Settings
  info: BrowserInfo | null
  onNetworkRetry?: () => void
  /** The path inside the page, e.g. "content/location" for privacy/content/location. Empty while searching. */
  sub: string
  go: (path: string, back?: boolean) => void
  searching: boolean
}

export const set = (patch: Partial<Settings>): void => {
  invoke('settings.update', patch)
}

export function useNetworkEdit(onRetry?: () => void) {
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')
  const save = async (patch: Pick<Settings, 'proxy'> | Pick<Settings, 'secureDns'>): Promise<void> => {
    if (saving) return
    setSaving(true)
    setError('')
    try {
      await invoke('settings.update', patch)
      // Reapplying the same value after a startup failure does not trigger a settings patch.
      onRetry?.()
    } catch (e) {
      if (e instanceof Error && e.message.includes('could not restore the previous proxy')) setError('OpenArc could not restore the previous proxy. Relaunch before browsing.')
      else if ('proxy' in patch) setError('Couldn’t apply the proxy. Check the server and try again.')
      else setError('Couldn’t apply secure DNS. Check the provider address and try again.')
    } finally {
      setSaving(false)
    }
  }
  return { save, saving, error, clear: () => setError('') }
}

export const openTab = (url: string): void => {
  invoke('tab.new', { url })
}

/** Chrome's Material 3 settings palettes. */
export const CR_DARK = {
  '--cr-bg': '#202124',
  '--cr-card': '#292a2d',
  '--cr-text': '#e8eaed',
  '--cr-text2': '#bdc1c6',
  '--cr-accent': '#a8c7fa',
  '--cr-on-accent': '#062e6f',
  '--cr-divider': 'rgba(255,255,255,0.1)',
  '--cr-hover': 'rgba(255,255,255,0.06)',
  '--cr-outline': '#5f6368',
  '--cr-field': '#292a2d',
  '--cr-search': '#171819',
  '--cr-nav-selected': '#004a77',
  '--cr-nav-selected-text': '#c2e7ff',
  '--cr-toggle-off': '#36373a',
  '--cr-toggle-off-knob': '#8e918f',
  '--cr-highlight': '#ffeb3b',
  '--cr-dialog': '#2f3033',
  '--cr-scrim': 'rgba(0,0,0,0.6)',
  '--cr-shadow': 'none',
  '--cr-danger': '#f28b82'
} as React.CSSProperties

export const CR_LIGHT = {
  '--cr-bg': '#f8f9fa',
  '--cr-card': '#ffffff',
  '--cr-text': '#202124',
  '--cr-text2': '#5f6368',
  '--cr-accent': '#0b57d0',
  '--cr-on-accent': '#ffffff',
  '--cr-divider': 'rgba(0,0,0,0.08)',
  '--cr-hover': 'rgba(0,0,0,0.04)',
  '--cr-outline': '#c4c7c5',
  '--cr-field': '#ffffff',
  '--cr-search': '#e9eef6',
  '--cr-nav-selected': '#d3e3fd',
  '--cr-nav-selected-text': '#041e49',
  '--cr-toggle-off': '#e3e3e3',
  '--cr-toggle-off-knob': '#747775',
  '--cr-highlight': '#ffeb3b',
  '--cr-dialog': '#ffffff',
  '--cr-scrim': 'rgba(0,0,0,0.4)',
  '--cr-shadow': '0 1px 2px rgba(60,64,67,0.3), 0 1px 3px 1px rgba(60,64,67,0.15)',
  '--cr-danger': '#b3261e'
} as React.CSSProperties

/** The lowercased search query; empty when not searching. */
export const Query = createContext('')
const useQuery = (): string => useContext(Query)

const MARK: React.CSSProperties = { background: 'var(--cr-highlight)', color: '#202124' }

/** Text with search matches highlighted. Groups without any highlight are hidden while searching. */
export function Hl({ text }: { text: string }): React.JSX.Element {
  const q = useQuery()
  if (!q) return <>{text}</>
  const lower = text.toLowerCase()
  const parts: React.ReactNode[] = []
  let i = 0
  for (let at = lower.indexOf(q); at !== -1; at = lower.indexOf(q, i)) {
    if (at > i) parts.push(text.slice(i, at))
    parts.push(
      <mark key={at} className="rounded-[2px]" style={MARK}>
        {text.slice(at, at + q.length)}
      </mark>
    )
    i = at + q.length
  }
  parts.push(text.slice(i))
  return <>{parts}</>
}

const hl = (node: React.ReactNode): React.ReactNode => (typeof node === 'string' ? <Hl text={node} /> : node)

/** Chrome's search bubble, for a row that matches something it doesn't show (like its subpage). */
function Bubble({ label, sub, keywords }: { label: React.ReactNode; sub?: React.ReactNode; keywords?: string }): React.JSX.Element | null {
  const q = useQuery()
  if (!q || !keywords) return null
  if ([label, sub].some((t) => typeof t === 'string' && t.toLowerCase().includes(q))) return null
  const hit = keywords
    .split(',')
    .map((k) => k.trim())
    .find((k) => k.toLowerCase().includes(q))
  if (!hit) return null
  return (
    <mark className="ml-2 inline-block rounded-[4px] px-1.5 text-[11.5px] font-medium leading-[18px]" style={MARK}>
      {hit}
    </mark>
  )
}

export const SEP = 'border-t border-[var(--cr-divider)] first:border-t-0'
const ROW = 'flex min-h-[48px] w-full items-center gap-5 px-5 py-3 text-left [overflow-wrap:anywhere]'

const ArrowRightIcon = (): React.JSX.Element => (
  <svg width="24" height="24" viewBox="0 0 24 24" fill="currentColor" aria-hidden>
    <path d="M10 17l5-5-5-5v10z" />
  </svg>
)

export const OpenInNewIcon = ({ size = 20 }: { size?: number }): React.JSX.Element => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="currentColor" aria-hidden>
    <path d="M19 19H5V5h7V3H5a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14c1.1 0 2-.9 2-2v-7h-2v7zM14 3v2h3.59l-9.83 9.83 1.41 1.41L19 6.41V10h2V3h-7z" />
  </svg>
)

const ArrowBackIcon = (): React.JSX.Element => (
  <svg width="20" height="20" viewBox="0 0 24 24" fill="currentColor" aria-hidden>
    <path d="M20 11H7.83l5.59-5.59L12 4l-8 8 8 8 1.41-1.41L7.83 13H20v-2z" />
  </svg>
)

export const CancelIcon = (): React.JSX.Element => (
  <svg width="20" height="20" viewBox="0 0 24 24" fill="currentColor" aria-hidden>
    <path d="M12 2C6.47 2 2 6.47 2 12s4.47 10 10 10 10-4.47 10-10S17.53 2 12 2zm5 13.59L15.59 17 12 13.41 8.41 17 7 15.59 10.59 12 7 8.41 8.41 7 12 10.59 15.59 7 17 8.41 13.41 12 17 15.59z" />
  </svg>
)

interface RowText {
  label: React.ReactNode
  sub?: React.ReactNode
  /** Comma-separated terms that also match this row in search, shown in a bubble. */
  keywords?: string
}

function RowBody({ label, sub, keywords, icon }: RowText & { icon?: React.ReactNode }): React.JSX.Element {
  return (
    <>
      {icon}
      <span className="block min-w-0 flex-1">
        <span className="block leading-5" style={{ color: 'var(--cr-text)' }}>
          {hl(label)}
          <Bubble label={label} sub={sub} keywords={keywords} />
        </span>
        {sub && (
          <span className="block leading-5" style={{ color: 'var(--cr-text2)' }}>
            {hl(sub)}
          </span>
        )}
      </span>
    </>
  )
}

/** A settings row: a link row when `onClick` is set (with a ▸ or ↗ when `link` is), otherwise a label with controls. */
export function Row({
  icon,
  children,
  onClick,
  link,
  disabled,
  className = '',
  ...text
}: RowText & { icon?: React.ReactNode; children?: React.ReactNode; onClick?: () => void; link?: 'arrow' | 'external'; disabled?: boolean; className?: string }): React.JSX.Element {
  const trailing = (
    <>
      {children !== undefined && <span className="flex max-w-full shrink-0 flex-wrap items-center gap-3">{children}</span>}
      {link && (
        <span className={`flex shrink-0 ${link === 'arrow' ? '-mr-1.5' : ''}`} style={{ color: 'var(--cr-text2)' }}>
          {link === 'arrow' ? <ArrowRightIcon /> : <OpenInNewIcon />}
        </span>
      )}
    </>
  )
  if (!onClick) {
    return (
      <div className={`${ROW} ${SEP} ${className}`}>
        <RowBody icon={icon} {...text} />
        {trailing}
      </div>
    )
  }
  return (
    <button disabled={disabled} className={`${ROW} ${SEP} hover:bg-[var(--cr-hover)] disabled:opacity-50 ${className}`} onClick={onClick}>
      <RowBody icon={icon} {...text} />
      {trailing}
    </button>
  )
}

export function Switch({ on, disabled }: { on: boolean; disabled?: boolean }): React.JSX.Element {
  return (
    <span
      className={`relative inline-block h-4 w-[26px] shrink-0 rounded-full border transition-colors duration-150 ${disabled ? 'opacity-40' : ''}`}
      style={{ background: on ? 'var(--cr-accent)' : 'var(--cr-toggle-off)', borderColor: on ? 'var(--cr-accent)' : 'var(--cr-toggle-off-knob)' }}
    >
      <span
        className="absolute top-1/2 rounded-full transition-all duration-150"
        style={
          on
            ? { width: 12, height: 12, left: 11, marginTop: -6, background: 'var(--cr-on-accent)' }
            : { width: 8, height: 8, left: 3, marginTop: -4, background: 'var(--cr-toggle-off-knob)' }
        }
      />
    </span>
  )
}

export function Toggle({ value, onChange, disabled, label }: { value: boolean; onChange: (v: boolean) => void; disabled?: boolean; label?: string }): React.JSX.Element {
  return (
    <button role="switch" aria-checked={value} aria-label={label} disabled={disabled} className="flex h-8 items-center" onClick={() => onChange(!value)}>
      <Switch on={value} disabled={disabled} />
    </button>
  )
}

/** A row that toggles when clicked anywhere, like Chrome's settings-toggle-button. */
export function ToggleRow({
  value,
  onChange,
  disabled,
  icon,
  ...text
}: RowText & { value: boolean; onChange: (v: boolean) => void; disabled?: boolean; icon?: React.ReactNode }): React.JSX.Element {
  const toggle = (): void => {
    if (!disabled) onChange(!value)
  }
  return (
    <div
      role="switch"
      aria-checked={value}
      aria-disabled={disabled}
      tabIndex={disabled ? -1 : 0}
      className={`${ROW} ${SEP} cursor-default outline-none focus-visible:bg-[var(--cr-hover)]`}
      onClick={toggle}
      onKeyDown={(e) => {
        if (e.key !== ' ' && e.key !== 'Enter') return
        e.preventDefault()
        if (!e.repeat) toggle()
      }}
    >
      <RowBody icon={icon} {...text} />
      <Switch on={value} disabled={disabled} />
    </div>
  )
}

export function RadioDot({ on }: { on: boolean }): React.JSX.Element {
  return (
    <span className="flex h-4 w-4 shrink-0 items-center justify-center rounded-full border-2" style={{ borderColor: on ? 'var(--cr-accent)' : 'var(--cr-text2)' }}>
      {on && <span className="h-2 w-2 rounded-full" style={{ background: 'var(--cr-accent)' }} />}
    </span>
  )
}

interface RadioOption<T extends string> {
  value: T
  label: string
  sub?: React.ReactNode
}

export function RadioGroup<T extends string>({
  value,
  options,
  onChange,
  sep = true,
  disabled
}: {
  value: T | null
  options: RadioOption<T>[]
  onChange: (v: T) => void
  sep?: boolean
  disabled?: boolean
}): React.JSX.Element {
  return (
    <div role="radiogroup" className={`py-1 ${sep ? SEP : ''}`}>
      {options.map((o, index) => (
        <button
          key={o.value}
          role="radio"
          tabIndex={o.value === value || (index === 0 && value === null) ? 0 : -1}
          onKeyDown={(e) => {
            if (e.altKey || e.ctrlKey || e.metaKey) return
            const delta = e.key === 'ArrowDown' || e.key === 'ArrowRight' ? 1 : e.key === 'ArrowUp' || e.key === 'ArrowLeft' ? -1 : 0
            if (!delta && e.key !== 'Home' && e.key !== 'End') return
            e.preventDefault()
            const next = e.key === 'Home' ? 0 : e.key === 'End' ? options.length - 1 : (index + delta + options.length) % options.length
            e.currentTarget.parentElement?.querySelectorAll<HTMLButtonElement>('[role=radio]')[next]?.focus()
            if (next !== index) onChange(options[next].value)
          }}
          aria-checked={o.value === value}
          disabled={disabled}
          className="flex min-h-[48px] w-full items-center gap-5 px-5 py-1 text-left disabled:opacity-50"
          onClick={() => onChange(o.value)}
        >
          <RadioDot on={o.value === value} />
          <span className="block min-w-0 flex-1">
            <span className="block leading-5">{hl(o.label)}</span>
            {o.sub && (
              <span className="block leading-5" style={{ color: 'var(--cr-text2)' }}>
                {hl(o.sub)}
              </span>
            )}
          </span>
        </button>
      ))}
    </div>
  )
}

export function Select<T extends string>({
  value,
  options,
  onChange,
  width = 200,
  disabled,
  label
}: {
  value: T
  options: [T, string][]
  onChange: (v: T) => void
  width?: number
  disabled?: boolean
  label?: string
}): React.JSX.Element {
  return (
    <span className="relative inline-flex max-w-full shrink-0" style={{ width }}>
      <select
        value={value}
        disabled={disabled}
        aria-label={label}
        onChange={(e) => onChange(e.target.value as T)}
        className="h-9 w-full cursor-default appearance-none truncate rounded-[8px] border pl-3 pr-8 text-[13px] outline-none focus-visible:border-[var(--cr-accent)] disabled:opacity-50"
        style={{ background: 'var(--cr-field)', borderColor: 'var(--cr-outline)', color: 'var(--cr-text)' }}
      >
        {options.map(([v, l]) => (
          <option key={v} value={v}>
            {l}
          </option>
        ))}
      </select>
      <svg className="pointer-events-none absolute right-3 top-1/2 -mt-[2.5px]" width="10" height="5" viewBox="0 0 10 5" style={{ color: 'var(--cr-text2)' }} aria-hidden>
        <path d="M0 0l5 5 5-5z" fill="currentColor" />
      </svg>
    </span>
  )
}

export function Button({
  children,
  onClick,
  primary,
  disabled,
  className = ''
}: {
  children: React.ReactNode
  onClick?: () => void
  primary?: boolean
  disabled?: boolean
  className?: string
}): React.JSX.Element {
  return (
    <button
      disabled={disabled}
      onClick={onClick}
      className={`h-8 shrink-0 whitespace-nowrap rounded-full px-4 text-[13px] font-medium disabled:opacity-40 ${primary ? 'hover:brightness-110' : 'border hover:bg-[var(--cr-hover)]'} ${className}`}
      style={primary ? { background: 'var(--cr-accent)', color: 'var(--cr-on-accent)' } : { borderColor: 'var(--cr-outline)', color: 'var(--cr-accent)' }}
    >
      {children}
    </button>
  )
}

export function IconButton({ title, onClick, disabled, children }: { title: string; onClick: () => void; disabled?: boolean; children: React.ReactNode }): React.JSX.Element {
  return (
    <button
      title={title}
      aria-label={title}
      disabled={disabled}
      className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full hover:bg-[var(--cr-hover)] disabled:opacity-35"
      style={{ color: 'var(--cr-text2)' }}
      onClick={onClick}
    >
      {children}
    </button>
  )
}

export function Checkbox({
  label,
  sub,
  value,
  onChange,
  disabled,
  autoFocus
}: {
  label: React.ReactNode
  sub?: React.ReactNode
  value: boolean
  onChange: (v: boolean) => void
  disabled?: boolean
  autoFocus?: boolean
}): React.JSX.Element {
  return (
    <button autoFocus={autoFocus} role="checkbox" aria-checked={value} disabled={disabled} className="flex w-full items-start gap-4 py-2 text-left disabled:opacity-50" onClick={() => onChange(!value)}>
      <span
        className="mt-0.5 flex h-4 w-4 shrink-0 items-center justify-center rounded-[3px] border-2"
        style={value ? { background: 'var(--cr-accent)', borderColor: 'var(--cr-accent)' } : { borderColor: 'var(--cr-text2)' }}
      >
        {value && <Check size={12} strokeWidth={3.5} color="var(--cr-on-accent)" />}
      </span>
      <span className="block min-w-0 flex-1">
        <span className="block leading-5">{label}</span>
        {sub && (
          <span className="block leading-5" style={{ color: 'var(--cr-text2)' }}>
            {sub}
          </span>
        )}
      </span>
    </button>
  )
}

export function TextField({
  value,
  onChange,
  placeholder,
  onEnter,
  invalid,
  disabled,
  autoFocus,
  label
}: {
  value: string
  onChange: (v: string) => void
  placeholder?: string
  onEnter?: () => void
  invalid?: boolean
  disabled?: boolean
  autoFocus?: boolean
  label?: string
}): React.JSX.Element {
  return (
    <input
      value={value}
      autoFocus={autoFocus}
      data-initial-focus={autoFocus || undefined}
      aria-label={label}
      aria-invalid={invalid || undefined}
      disabled={disabled}
      placeholder={placeholder}
      spellCheck={false}
      onChange={(e) => onChange(e.target.value)}
      onKeyDown={(e) => e.key === 'Enter' && !e.nativeEvent.isComposing && !invalid && onEnter?.()}
      className="h-9 w-full rounded-[8px] border px-3 text-[13px] outline-none focus:border-[var(--cr-accent)]"
      style={{ background: 'var(--cr-field)', borderColor: invalid ? 'var(--cr-danger)' : 'var(--cr-outline)', color: 'var(--cr-text)' }}
    />
  )
}

export function Card({ children, className = '' }: { children: React.ReactNode; className?: string }): React.JSX.Element {
  return (
    <div className={`overflow-hidden rounded-[12px] ${className}`} style={{ background: 'var(--cr-card)', boxShadow: 'var(--cr-shadow)' }}>
      {children}
    </div>
  )
}

function Heading({ title }: { title: string }): React.JSX.Element {
  return (
    <h2 className="pb-3 pt-7 text-[15px] font-medium leading-6" style={{ color: 'var(--cr-text)' }}>
      <Hl text={title} />
    </h2>
  )
}

/** A heading and its card. While searching, groups without a match are hidden. */
export function Group({ title, id, children }: { title?: string; id?: string; children: React.ReactNode }): React.JSX.Element {
  return (
    <section data-group id={id} className="scroll-mt-4">
      {title ? <Heading title={title} /> : <div className="h-7" />}
      <Card>{children}</Card>
    </section>
  )
}

/** A heading inside a card, like "Default behavior" on Chrome's site settings pages. */
export function CardHeading({ title, sub }: { title: string; sub?: string }): React.JSX.Element {
  return (
    <div className={`px-5 pb-2 pt-4 ${SEP}`}>
      <div className="font-medium leading-5">
        <Hl text={title} />
      </div>
      {sub && (
        <div className="leading-5" style={{ color: 'var(--cr-text2)' }}>
          <Hl text={sub} />
        </div>
      )}
    </div>
  )
}

/** Secondary text inside a card, without a divider. */
export function Empty({ children }: { children: React.ReactNode }): React.JSX.Element {
  return (
    <div className="px-10 pb-4 leading-5" style={{ color: 'var(--cr-text2)' }}>
      {children}
    </div>
  )
}

/** Explains something OpenArc can't do (yet), instead of a control that wouldn't work. */
export function Note({ children }: { children: React.ReactNode }): React.JSX.Element {
  return (
    <div className={`${ROW} ${SEP}`} style={{ color: 'var(--cr-text2)' }}>
      <Info size={20} strokeWidth={1.75} className="shrink-0" />
      <span className="block flex-1 leading-5">{children}</span>
    </div>
  )
}

/** A subpage card (Chrome's settings-subpage) with a back arrow, shown in place of its page. */
export function Subpage({
  section,
  title,
  onBack,
  actions,
  children
}: {
  section: string
  title: string
  onBack: () => void
  actions?: React.ReactNode
  children: React.ReactNode
}): React.JSX.Element {
  return (
    <section data-group>
      <Heading title={section} />
      <Card>
        <div className="flex min-h-[56px] items-center gap-2 py-2 pl-2 pr-5">
          <IconButton title="Back" onClick={onBack}>
            <ArrowBackIcon />
          </IconButton>
          <h3 className="min-w-0 flex-1 text-[15px] [overflow-wrap:anywhere] leading-6">{title}</h3>
          {actions}
        </div>
        <div>{children}</div>
      </Card>
    </section>
  )
}

export function Dialog({
  title,
  onClose,
  children,
  buttons,
  width = 512
}: {
  title: string
  onClose: () => void
  children: React.ReactNode
  buttons?: React.ReactNode
  width?: number
}): React.JSX.Element {
  return (
    <Query.Provider value="">
      <Modal
        title={title}
        onClose={onClose}
        className="inset-0 m-auto max-h-[calc(100%_-_3rem)] w-[calc(100%_-_3rem)] flex-col overflow-hidden rounded-[12px] p-0 open:flex backdrop:bg-[var(--cr-scrim)]"
        style={{ maxWidth: width, background: 'var(--cr-dialog)', color: 'var(--cr-text)', boxShadow: '0 4px 8px 3px rgba(0,0,0,0.15), 0 1px 3px rgba(0,0,0,0.3)' }}
      >
        <div className="shrink-0 px-6 pb-4 pt-6 text-[16px] leading-6">{title}</div>
        <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-6 leading-5">{children}</div>
        {buttons && <div className="flex shrink-0 flex-wrap justify-end gap-2 px-6 pb-6 pt-6">{buttons}</div>}
      </Modal>
    </Query.Provider>
  )
}

export function DeleteDialog({
  title,
  action = 'Delete',
  disabled,
  onDelete,
  onClose,
  children
}: {
  title: string
  action?: string
  disabled?: boolean
  onDelete: () => Promise<void>
  onClose: () => void
  children: React.ReactNode
}): React.JSX.Element {
  const [status, setStatus] = useState<'ready' | 'busy' | 'done' | 'error'>('ready')
  const busy = status === 'busy' || status === 'done'
  // Only navigate away if the original dialog is still mounted.
  useEffect(() => {
    if (status === 'done') onClose()
  }, [status, onClose])
  return (
    <Dialog
      title={title}
      onClose={() => !busy && onClose()}
      buttons={
        <>
          <Button disabled={busy} onClick={onClose}>Cancel</Button>
          <Button
            primary
            disabled={busy || disabled}
            onClick={async () => {
              setStatus('busy')
              try {
                await onDelete()
                setStatus('done')
              } catch {
                setStatus('error')
              }
            }}
          >
            {busy ? 'Deleting…' : action}
          </Button>
        </>
      }
    >
      <fieldset disabled={busy} className="min-w-0">{children}</fieldset>
      {status === 'error' && <p role="alert" className="pt-2" style={{ color: 'var(--cr-danger)' }}>Some data couldn’t be deleted. Try again.</p>}
    </Dialog>
  )
}

export function RemoveItem({ title, onRemove, children }: { title: string; onRemove: () => Promise<void>; children: React.ReactNode }): React.JSX.Element {
  const [open, setOpen] = useState(false)
  return (
    <>
      <IconButton title={title} onClick={() => setOpen(true)}>
        <Trash2 size={16} />
      </IconButton>
      {open && (
        <DeleteDialog title={title + '?'} action="Remove" onClose={() => setOpen(false)} onDelete={onRemove}>
          {children}
        </DeleteDialog>
      )}
    </>
  )
}

/** The app icon, in the variant chosen for the Dock. */
export function Logo({ size }: { size: number }): React.JSX.Element {
  const id = useStore((s) => s.app?.settings.dockIcon) ?? DEFAULT_ICON
  return <IconPreview variant={VARIANTS.find((v) => v.id === id) ?? VARIANTS[0]} size={size} />
}

export function OpenArcMark({ size = 20 }: { size?: number }): React.JSX.Element {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2.2} strokeLinejoin="round" strokeLinecap="round" aria-hidden>
      <circle cx="12" cy="11.5" r="7.5" />
      <path d="M4 21 12 3 20 21" />
    </svg>
  )
}

export const formatMB = (mb: number): string => (mb >= 1024 ? `${(mb / 1024).toFixed(1)} GB` : `${Math.round(mb)} MB`)
export const plural = (n: number, word: string): string => `${n} ${word}${n === 1 ? '' : 's'}`
