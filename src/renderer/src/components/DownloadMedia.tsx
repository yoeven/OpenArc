import { memo, useEffect, useRef, useState } from 'react'
import { FileImage, Play } from 'lucide-react'
import type { Download } from '@shared/types'
import { invoke } from '../lib/api'
import { useStore } from '../lib/store'
import { fileDrag } from './DownloadProgress'

export function mediaKind(d: Pick<Download, 'filename' | 'mimeType'>): 'image' | 'video' | null {
  if (/^image\//i.test(d.mimeType) || /\.(?:png|jpe?g|gif|webp|svg|heic|heif|avif|bmp|tiff?|ico)$/i.test(d.filename)) return 'image'
  if (/^video\//i.test(d.mimeType) || /\.(?:mp4|mov|m4v|webm|mkv|avi|wmv|flv)$/i.test(d.filename)) return 'video'
  return null
}

export function DownloadThumbnail({ d, small = false }: { d: Download; small?: boolean }): React.JSX.Element {
  const ref = useRef<HTMLSpanElement>(null)
  const [src, setSrc] = useState<string | null>(null)
  const canPreview = useStore(s => {
    const owner = s.app?.windows[s.windowId]
    return !owner || owner.kind === 'incognito' || (d.profileId ?? 'default') === owner.profileId
  })
  useEffect(() => {
    const el = ref.current
    if (!el || !canPreview) return setSrc(null)
    let generation = 0
    const observer = new IntersectionObserver(([entry]) => {
      const token = ++generation
      if (!entry.isIntersecting) return setSrc(null)
      void invoke('download.thumbnail', { id: d.id }).then(url => {
        if (generation === token) setSrc(url)
      }).catch(() => {})
    })
    observer.observe(el)
    return () => {
      generation++
      observer.disconnect()
    }
  }, [d.id, canPreview])

  return (
    <span ref={ref} className={small ? 'flex h-[20px] w-[22px] shrink-0 items-center justify-center' : 'flex h-full w-full items-center justify-center'}>
      {canPreview && src ? (
        <img src={src} alt="" draggable={false} decoding="async" className={small ? 'h-4 w-[22px] rounded-[3px] object-cover' : 'h-full w-full object-cover'} />
      ) : (
        <FileImage size={small ? 20 : 24} strokeWidth={1.5} className={small ? 'oa-dim' : 'text-neutral-400'} />
      )}
    </span>
  )
}

export const MediaTile = memo(function MediaTile({ d, video, showName = false }: { d: Download; video: boolean; showName?: boolean }): React.JSX.Element {
  const timer = useRef<number | undefined>(undefined)
  useEffect(() => () => window.clearTimeout(timer.current), [])

  const open = (): void => {
    window.clearTimeout(timer.current)
    void invoke('download.open', { id: d.id })
  }

  return (
    <button
      {...fileDrag(d)}
      title={d.filename}
      onClick={() => {
        window.clearTimeout(timer.current)
        timer.current = window.setTimeout(() => invoke('download.reveal', { id: d.id }), 220)
      }}
      onDoubleClick={open}
      onKeyDown={e => {
        if (e.key !== 'Enter') return
        e.preventDefault()
        if (!e.repeat) open()
      }}
      className="group relative min-w-0 cursor-default overflow-hidden rounded-[8px] text-left outline-none focus-visible:ring-2 focus-visible:ring-[var(--oa-accent)]"
      style={{ background: 'var(--oa-overlay-bg)', boxShadow: '0 0 0 1px var(--oa-divider)' }}
    >
      <span className="flex aspect-[4/3] w-full items-center justify-center" style={{ background: video ? '#141418' : '#f4f4f5' }}>
        {video ? (
          <span className="flex h-9 w-9 items-center justify-center rounded-full bg-white/15">
            <Play size={15} fill="currentColor" strokeWidth={0} className="ml-[2px] text-white" />
          </span>
        ) : <DownloadThumbnail d={d} />}
      </span>
      {showName ? (
        <span className="block truncate px-2 py-1.5 text-[11.5px]">{d.filename}</span>
      ) : (
        <span className="pointer-events-none absolute inset-x-[6px] bottom-[6px] flex justify-center opacity-0 transition-opacity duration-100 group-hover:opacity-100 group-focus-visible:opacity-100">
          <span className="max-w-full truncate rounded-[6px] px-[7px] py-[3px] text-[11px] font-medium text-white" style={{ background: 'rgba(18,18,26,0.88)' }}>
            {d.filename}
          </span>
        </span>
      )}
    </button>
  )
})
