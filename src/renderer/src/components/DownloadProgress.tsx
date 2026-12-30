import { RotateCcw } from 'lucide-react'
import type { Download } from '@shared/types'
import { invoke } from '../lib/api'
import { useStore } from '../lib/store'

export const activeDownload = (d: Download): boolean => d.state === 'progressing' || d.state === 'paused' || (d.state === 'interrupted' && !!d.canResume)

export const formatBytes = (n: number): string => {
  if (n < 1000) return `${n} B`
  if (n < 1e6) return `${Math.round(n / 1000)} KB`
  if (n < 1e9) return `${(n / 1e6).toFixed(1)} MB`
  return `${(n / 1e9).toFixed(1)} GB`
}

export function DownloadProgress({ d }: { d: Download }): React.JSX.Element {
  const known = d.totalBytes > 0
  const pct = known ? Math.min(100, (100 * d.receivedBytes) / d.totalBytes) : undefined
  const seconds = d.secondsLeft
  const eta = !seconds ? '' : seconds < 60 ? `${seconds}s left` : seconds < 3600 ? `${Math.ceil(seconds / 60)}m left` : `${Math.ceil(seconds / 3600)}h left`
  const detail = d.state === 'paused' ? 'Paused' : d.state === 'interrupted' ? 'Interrupted' : eta
  const size = known ? formatBytes(d.totalBytes) : formatBytes(d.receivedBytes)
  return (
    <div className="min-w-0">
      <div className="truncate text-[11px] leading-[14px] tabular-nums oa-dim">
        {size}
        {detail && ' · ' + detail}
      </div>
      <div role="progressbar" aria-label={d.filename} aria-valuenow={pct} className="mt-0.5 h-[3px] overflow-hidden rounded-full" style={{ background: 'var(--oa-divider)' }}>
        <div
          className={`h-full rounded-full transition-[width] duration-200 motion-reduce:transition-none${known ? '' : ' oa-transfer'}`}
          style={{
            width: known ? pct + '%' : undefined,
            background: 'var(--oa-accent)',
            opacity: d.state === 'progressing' ? 1 : 0.5,
            animation: d.state === 'progressing' ? undefined : 'none'
          }}
        />
      </div>
    </div>
  )
}

export function RetryDownload({ d }: { d: Download }): React.JSX.Element | null {
  if (d.state !== 'interrupted' || d.canResume || !/^https?:/i.test(d.url)) return null
  return <RetryButton d={d} />
}

function RetryButton({ d }: { d: Download }): React.JSX.Element | null {
  const available = useStore(s => !d.profileId || s.app?.profiles.some(p => p.id === d.profileId))
  if (!available) return null
  return (
    <button className="oa-icon-btn" title="Retry download" onClick={() => invoke('download.retry', { id: d.id })}>
      <RotateCcw size={13} />
    </button>
  )
}

export function fileDrag(d: Download) {
  return {
    draggable: d.state === 'completed',
    onDragStart: (e: React.DragEvent) => {
      e.preventDefault()
      if (d.state === 'completed') invoke('download.drag', { id: d.id })
    }
  }
}

export function downloadRow(d: Download): React.HTMLAttributes<HTMLDivElement> {
  const completed = d.state === 'completed'
  return {
    ...fileDrag(d),
    title: d.filename,
    role: 'group',
    'aria-label': d.filename,
    tabIndex: completed ? 0 : undefined,
    onDoubleClick: e => {
      if (completed && !(e.target as Element).closest('button')) void invoke('download.open', { id: d.id })
    },
    onKeyDown: e => {
      if (!completed || e.key !== 'Enter' || e.target !== e.currentTarget || e.repeat) return
      e.preventDefault()
      void invoke('download.open', { id: d.id })
    }
  }
}
