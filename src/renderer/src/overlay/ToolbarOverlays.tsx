import { usePopoverLayout, usePopoverMotion } from './popoverLayout'
import { useEffect, useRef, useState } from 'react'
import { motion } from 'motion/react'
import { Camera, Pin, Puzzle, UserRound } from 'lucide-react'
import type { OverlayState, Rect } from '@shared/types'
import { invoke } from '../lib/api'
import { useStore } from '../lib/store'

type Props = { state: OverlayState; onClose: () => void }

function ToolbarCard({ state, onClose, children }: Props & { children: React.ReactNode }): React.JSX.Element {
  const width = 250
  const anchor = usePopoverLayout(state.anchor)
  const { inert, ...entrance } = usePopoverMotion(!!anchor)
  const left = anchor?.left(width) ?? `calc(100vw - ${width + 8}px)`
  const top = anchor?.below(5) ?? '13px'
  const pointer = anchor ? `clamp(12px, ${anchor.center} - ${left}, ${width - 12}px)` : `${width / 2 + 8}px`
  const background = 'light-dark(#fff, #0d0d12)'
  return (
    <div className="absolute inset-0" inert={inert} data-scroll-behind={state.overlayId} onMouseDown={onClose}>
      <motion.div {...entrance} role="dialog" className="absolute z-[2] shadow-2xl" style={{ left, top, width, background, borderRadius: 12, color: 'light-dark(#17171b, white)', transformOrigin: `${pointer} -6px` }} onMouseDown={(e) => e.stopPropagation()}>
        <div className="absolute -translate-x-1/2 rotate-45 rounded-tl-[3px]" style={{ background, left: pointer, top: -4, width: 9, aspectRatio: 1 }} />
        <div className="relative overflow-y-auto" style={{ maxHeight: `min(316px, 100vh - ${top} - 8px)`, borderRadius: 'inherit' }}>{children}</div>
      </motion.div>
    </div>
  )
}

export function ToolbarExtensions({ state, onClose }: Props): React.JSX.Element | null {
  const tab = useStore((s) => s.app?.tabs[state.tabId!])
  const profile = useStore((s) => s.app?.profiles.find((p) => p.id === tab?.profileId))
  const installed = useStore((s) => tab && s.app?.extensions[tab.profileId])
  const pinned = useStore((s) => s.app?.settings.pinnedExtensions) ?? []
  if (!tab) return null
  const list = (installed ?? []).filter((ext) => ext.enabled).sort((a, b) => a.name.localeCompare(b.name))
  const row = 'flex h-[40px] w-full items-center rounded-[9px] px-[7px] hover:bg-[var(--oa-hover)] focus-within:bg-[var(--oa-active)]'
  return (
    <ToolbarCard state={state} onClose={onClose}>
      <div className="flex flex-col gap-[6px] p-[8px] text-[13px] font-semibold">
        <div className="mx-[8px] flex h-[22px] items-center gap-[2px] self-start rounded-md bg-[var(--oa-hover)] px-1.5 text-[11px]">
          <UserRound size={14} />{profile?.name}
        </div>
        {list.map((ext) => {
          const isPinned = pinned.includes(ext.id)
          return (
            <div key={ext.id} className={row} onContextMenu={() => invoke('extension.toolbarMenu', { tabId: tab.id, extensionId: ext.id })}>
              <button title={ext.name} className="flex h-full min-w-0 flex-1 items-center gap-[10px]" onClick={() => invoke('extension.activate', { tabId: tab.id, extensionId: ext.id, anchor: state.anchor! })}>
                {ext.icon ? <img src={ext.icon} className="size-[22px] shrink-0 object-contain" /> : <Puzzle size={22} className="shrink-0" />}
                <span className="truncate">{ext.name}</span>
              </button>
              <button title={isPinned ? 'Unpin' : 'Pin'} aria-label={`${isPinned ? 'Unpin' : 'Pin'} ${ext.name}`} aria-pressed={isPinned} className="grid size-[24px] place-items-center opacity-55 hover:opacity-100" onClick={() => invoke('settings.update', { pinnedExtensions: isPinned ? pinned.filter((id) => id !== ext.id) : [...pinned, ext.id] })}>
                <Pin size={16} fill={isPinned ? 'currentColor' : 'none'} />
              </button>
            </div>
          )
        })}
        <hr className="mx-1 my-2 border-current opacity-20" />
        {['Add Extension…', 'Manage Extensions…'].map((label, i) => (
          <button className={row} key={label} onClick={() => {
            onClose()
            invoke('command.run', { id: i ? 'extensions.manage' : 'extensions.store' })
          }}>{label}</button>
        ))}
      </div>
    </ToolbarCard>
  )
}

type Frame = { rect: Rect; image: HTMLImageElement }
type Point = { x: number; y: number }
const selection = (a: Point, b: Point): Rect => ({ x: Math.min(a.x, b.x), y: Math.min(a.y, b.y), width: Math.abs(a.x - b.x), height: Math.abs(a.y - b.y) })

function renderCapture({ rect, image }: Frame, crop: Rect): HTMLCanvasElement {
  const canvas = document.createElement('canvas')
  const w = image.naturalWidth
  const h = image.naturalHeight
  const x = Math.round(crop.x * w / rect.width)
  const y = Math.round(crop.y * h / rect.height)
  canvas.width = Math.round((crop.x + crop.width) * w / rect.width) - x
  canvas.height = Math.round((crop.y + crop.height) * h / rect.height) - y
  canvas.getContext('2d')!.drawImage(image, -x, -y)
  return canvas
}

export function CaptureOverlay({ state, onClose }: Props): React.JSX.Element {
  const [frame, setFrame] = useState<Frame>()
  const [crop, setCrop] = useState<Rect>()
  const [error, setError] = useState(false)
  const start = useRef<Point | null>(null)
  const busy = useRef(false)
  const tabId = state.tabId!
  const url = useStore((s) => s.app?.tabs[tabId]?.url)
  const original = useRef(url)
  const active = (): boolean => useStore.getState().overlay === state && useStore.getState().app?.tabs[tabId]?.url === original.current

  useEffect(() => {
    if (url !== original.current && useStore.getState().overlay === state) onClose()
  }, [url])

  useEffect(() => {
    let live = true
    let url: string | undefined
    const load = async (): Promise<void> => {
      const shot = await invoke('tab.captureFrame', { tabId, overlayId: state.overlayId })
      if (!live) return
      if (!shot) return setError(true)
      const image = new Image()
      url = URL.createObjectURL(new Blob([new Uint8Array(shot.png)], { type: 'image/png' }))
      image.src = url
      await image.decode()
      if (live) setFrame({ image, rect: shot.rect })
    }
    load().catch(() => { if (live) setError(true) })
    const dismiss = (): void => { if (active()) onClose() }
    window.addEventListener('resize', dismiss)
    return () => {
      live = false
      if (url) URL.revokeObjectURL(url)
      window.removeEventListener('resize', dismiss)
    }
  }, [tabId])

  const copy = async (area: Rect): Promise<void> => {
    if (!frame || busy.current || !active()) return
    busy.current = true
    try {
      const canvas = renderCapture(frame, area)
      const blob = await new Promise<Blob | null>((done) => canvas.toBlob(done))
      if (!blob) throw Error('Image encoding failed')
      const png = new Uint8Array(await blob.arrayBuffer())
      if (!active()) return
      await invoke('tab.copyCapture', { tabId, overlayId: state.overlayId, png })
      if (active()) onClose()
    } catch {
      setError(true)
    }
  }
  if (error) return <button className="absolute inset-0" onClick={onClose}><span className="oa-card p-4">Couldn’t capture this page. Click to dismiss.</span></button>
  if (!frame) return <div className="absolute inset-0 cursor-progress" onClick={onClose} />
  const { x, y, width, height } = frame.rect
  const point = (e: React.PointerEvent): Point => ({ x: Math.max(0, Math.min(width, e.clientX - x)), y: Math.max(0, Math.min(height, e.clientY - y)) })
  return (
    <div className="absolute inset-0" onPointerDown={onClose}>
      <div
        role="region"
        aria-label="Capture selection"
        className="absolute cursor-crosshair touch-none select-none overflow-hidden"
        style={{ left: x, top: y, width, height }}
        onPointerDown={(e) => {
          e.stopPropagation()
          if (e.button !== 0 || busy.current) return
          e.currentTarget.setPointerCapture(e.pointerId)
          start.current = point(e)
          setCrop(selection(start.current, start.current))
        }}
        onPointerMove={(e) => { if (start.current) setCrop(selection(start.current, point(e))) }}
        onPointerCancel={onClose}
        onPointerUp={(e) => {
          if (!start.current) return
          const area = selection(start.current, point(e))
          start.current = null
          if (area.width < 1 || area.height < 1) return setCrop(undefined)
          setCrop(area)
          void copy(area)
        }}
      >
        <img className="pointer-events-none absolute inset-0 size-full" src={frame.image.src} />
        {crop ? <div className="pointer-events-none absolute outline outline-white" style={{ left: crop.x, top: crop.y, width: crop.width, height: crop.height, boxShadow: '0 0 0 100vmax #0005' }} /> : (
          <div className="pointer-events-none absolute bottom-[35px] left-1/2 flex h-[67px] -translate-x-1/2 items-center gap-3 whitespace-nowrap rounded-2xl bg-black/80 px-8 text-[13px] font-semibold text-white shadow-lg"><Camera size={19} />Drag to capture a portion of this page</div>
        )}
      </div>
    </div>
  )
}
