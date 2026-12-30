import { createContext, useContext, useId } from 'react'
import { ArrowRight, Check, ChevronsUpDown, Info, type LucideIcon } from 'lucide-react'
import { Modal } from './Modal'

const RowLabel = createContext<string | undefined>(undefined)

export const ACCENT = 'var(--set-accent)'

export const DIVIDER =
  "relative not-first:before:absolute not-first:before:left-3 not-first:before:right-3 not-first:before:top-0 not-first:before:h-px not-first:before:bg-[var(--oa-divider)] not-first:before:content-['']"

export function Pane({ children, className = '' }: { children: React.ReactNode; className?: string }): React.JSX.Element {
  return <div className={`mx-auto w-full max-w-[580px] px-6 pb-6 pt-4 ${className}`}>{children}</div>
}

export function Card({ children, className = '' }: { children: React.ReactNode; className?: string }): React.JSX.Element {
  return (
    <div
      className={`mb-2.5 rounded-[10px] ${className}`}
      style={{
        background: 'var(--set-card)',
        border: '1px solid var(--oa-divider)'
      }}
    >
      {children}
    </div>
  )
}

export function Caption({ children }: { children: React.ReactNode }): React.JSX.Element {
  return <div className="mb-1.5 mt-4 px-2.5 text-[11.5px] font-medium oa-dim">{children}</div>
}

export function Row({
  label,
  description,
  info,
  icon,
  children
}: {
  label: React.ReactNode
  description?: React.ReactNode
  info?: string
  icon?: React.ReactNode
  children?: React.ReactNode
}): React.JSX.Element {
  const labelId = useId()
  return (
    <div className={`${DIVIDER} flex min-h-[40px] items-center gap-2.5 px-3 py-2 [overflow-wrap:anywhere]`}>
      {icon}
      <div className="min-w-0 flex-1">
        <div className="flex items-center gap-1.5 text-[13px] leading-[17px]">
          <span id={labelId}>{label}</span>
          {info && <InfoTip text={info} />}
        </div>
        {description && <div className="mt-0.5 text-[11.5px] leading-[15px] oa-dim">{description}</div>}
      </div>
      {children !== undefined && <RowLabel.Provider value={labelId}><div className="flex max-w-full shrink-0 items-center gap-2">{children}</div></RowLabel.Provider>}
    </div>
  )
}

export function LinkRow({ label, icon, onClick, disabled }: { label: string; icon: React.ReactNode; onClick: () => void; disabled?: boolean }): React.JSX.Element {
  return (
    <div className={DIVIDER}>
      <button disabled={disabled} className="flex min-h-[34px] disabled:opacity-40 w-full items-center gap-2.5 rounded-[8px] px-3 py-1.5 text-left text-[13px] hover:bg-[var(--oa-hover)]" onClick={onClick}>
        {icon}
        <span className="flex-1">{label}</span>
        <ArrowRight size={15} strokeWidth={1.8} style={{ color: ACCENT }} />
      </button>
    </div>
  )
}

function InfoTip({ text }: { text: string }): React.JSX.Element {
  return (
    <span title={text} className="inline-flex cursor-help oa-dim">
      <Info size={13} strokeWidth={1.8} />
    </span>
  )
}

export function IconSquare({ icon: Icon, color }: { icon: LucideIcon; color: string }): React.JSX.Element {
  return (
    <span className="flex h-[22px] w-[22px] shrink-0 items-center justify-center rounded-[6px]" style={{ background: color }}>
      <Icon size={13} strokeWidth={2.2} color="#fff" />
    </span>
  )
}

export function Toggle({ value, onChange, disabled }: { value: boolean; onChange: (v: boolean) => void; disabled?: boolean }): React.JSX.Element {
  return (
    <button
      role="switch"
      aria-labelledby={useContext(RowLabel)}
      aria-checked={value}
      disabled={disabled}
      className="relative h-[22px] w-[38px] shrink-0 rounded-full transition-colors duration-150 disabled:opacity-40"
      style={{
        background: value ? ACCENT : 'var(--set-switch-off)',
        boxShadow: 'inset 0 0 0 0.5px rgba(0,0,0,0.12)'
      }}
      onClick={() => onChange(!value)}
    >
      <span
        className="absolute left-[2px] top-[2px] h-[18px] w-[18px] rounded-full bg-white transition-transform duration-150"
        style={{
          transform: value ? 'translateX(16px)' : undefined,
          boxShadow: '0 1px 2px rgba(0,0,0,0.3), 0 0 0 0.5px rgba(0,0,0,0.06)'
        }}
      />
    </button>
  )
}

export function Select<T extends string>({
  value,
  options,
  onChange,
  disabled,
  width = 140
}: {
  value: T
  options: [T, string][]
  onChange: (v: T) => void
  disabled?: boolean
  width?: number
}): React.JSX.Element {
  return (
    <div
      className="relative flex h-[24px] max-w-full items-center rounded-[6px]"
      style={{
        width,
        background: 'var(--set-control)',
        boxShadow: 'var(--set-control-shadow)'
      }}
    >
      <select
        aria-labelledby={useContext(RowLabel)}
        value={value}
        disabled={disabled}
        onChange={(e) => onChange(e.target.value as T)}
        className="h-full w-full cursor-default appearance-none truncate rounded-[6px] bg-transparent pl-2.5 pr-7 text-[13px] disabled:opacity-50"
        style={{ color: 'var(--oa-text)' }}
      >
        {options.map(([v, l]) => (
          <option key={v} value={v}>
            {l}
          </option>
        ))}
      </select>
      <ChevronsUpDown size={12} strokeWidth={2} className="pointer-events-none absolute right-2 oa-dim" />
    </div>
  )
}

export function Button({
  children,
  onClick,
  disabled,
  tone,
  className = ''
}: {
  children: React.ReactNode
  onClick?: () => void
  disabled?: boolean
  tone?: 'accent' | 'danger'
  className?: string
}): React.JSX.Element {
  const style: React.CSSProperties =
    tone === 'accent'
      ? { background: ACCENT, color: '#fff' }
      : tone === 'danger'
        ? { background: '#e5484d', color: '#fff' }
        : {
            background: 'var(--set-control)',
            boxShadow: 'var(--set-control-shadow)'
          }
  return (
    <button
      disabled={disabled}
      className={`h-[24px] shrink-0 whitespace-nowrap rounded-[6px] px-2.5 text-[13px] active:brightness-90 disabled:opacity-40 ${className}`}
      style={style}
      onClick={onClick}
    >
      {children}
    </button>
  )
}

export function Checkbox({ label, value, onChange }: { label: string; value: boolean; onChange: (v: boolean) => void }): React.JSX.Element {
  return (
    <label className="flex cursor-default items-center gap-2 py-1 text-[13px]">
      <button
        role="checkbox"
        aria-label={label}
        aria-checked={value}
        className="flex h-[16px] w-[16px] items-center justify-center rounded-[4px]"
        style={
          value
            ? { background: ACCENT }
            : {
                background: 'var(--set-control)',
                boxShadow: 'var(--set-control-shadow), inset 0 0 0 1px var(--oa-divider)'
              }
        }
        onClick={() => onChange(!value)}
      >
        {value && <Check size={11} strokeWidth={3} color="#fff" />}
      </button>
      <span>{label}</span>
    </label>
  )
}

export function Sheet({ title, onClose, wide, children }: { title: string; onClose: () => void; wide?: boolean; children: React.ReactNode }): React.JSX.Element {
  return (
    <Modal
      title={title}
      onClose={onClose}
      className={`inset-x-0 mx-auto mt-0 max-w-[calc(100%_-_16px)] rounded-[12px] shadow-2xl backdrop:bg-black/25 ${
        wide ? 'top-6 flex max-h-[calc(100%_-_32px)] w-[460px] flex-col overflow-hidden p-5' : 'top-16 max-h-[calc(100%_-_72px)] w-[380px] overflow-y-auto p-5'
      }`}
      style={{
        background: 'var(--set-sheet)',
        color: 'var(--oa-text)',
        border: '1px solid var(--oa-overlay-border)'
      }}
    >
      <div className="mb-2.5 shrink-0 text-[15px] font-semibold">{title}</div>
      {children}
    </Modal>
  )
}
