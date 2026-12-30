import { useState } from 'react'
import { invoke } from '../../lib/api'
import { ACCENT, Pane } from './ui'

interface IconVariant {
  id: string
  name: string
  colors: string[]
  /** Finished 1024px artwork with the macOS icon margins. */
  art?: string
}

/** The app bundle's own icon, stored as null. */
export const DEFAULT_ICON = 'hologram'

export const VARIANTS: IconVariant[] = [
  { id: DEFAULT_ICON, name: 'Hologram', colors: [], art: new URL('../../../../../build/icon.png', import.meta.url).href },
  { id: 'classic', name: 'Classic', colors: [], art: new URL('../../../../../build/icon-classic.png', import.meta.url).href },
  { id: 'midnight', name: 'Midnight', colors: ['#1b1d3a', '#3a3f8f'] },
  { id: 'mint', name: 'Mint', colors: ['#12b886', '#74c0fc'] },
  { id: 'sunset', name: 'Sunset', colors: ['#ff6b6b', '#ffd43b'] },
  { id: 'mono', name: 'Mono', colors: ['#2b2b2b', '#6b6b6b'] },
  { id: 'candy', name: 'Candy', colors: ['#f783ac', '#b197fc'] }
]

const RING_R = 0.24
const RING_W = 0.11
const DOT_R = 0.042
const GAP = 64
const GAP_CENTER = -45
const rad = (d: number): number => (d * Math.PI) / 180
const START = rad(GAP_CENTER + GAP / 2)
const END = rad(GAP_CENTER - GAP / 2 + 360)

export function IconPreview({ variant, size = 48 }: { variant: IconVariant; size?: number }): React.JSX.Element {
  if (variant.art) {
    // Match the visible 824px tile to the other previews, excluding the macOS icon margins.
    return <img src={variant.art} alt="" width={size} height={size} className="shrink-0" style={{ transform: 'scale(1.24)' }} />
  }
  const gid = `oa-icon-${variant.id}`
  const p = (a: number): string => `${50 + RING_R * 100 * Math.cos(a)} ${50 + RING_R * 100 * Math.sin(a)}`
  const dotX = 50 + RING_R * 100 * Math.cos(rad(GAP_CENTER))
  const dotY = 50 + RING_R * 100 * Math.sin(rad(GAP_CENTER))
  return (
    <svg width={size} height={size} viewBox="0 0 100 100" className="shrink-0" style={{ filter: 'drop-shadow(0 1px 2px rgba(0,0,0,0.25))' }}>
      <defs>
        <linearGradient id={gid} x1="0" y1="0" x2="1" y2="1">
          {variant.colors.map((c, i) => (
            <stop key={i} offset={i / (variant.colors.length - 1)} stopColor={c} />
          ))}
        </linearGradient>
        <linearGradient id={`${gid}-hl`} x1="0" y1="0" x2="0" y2="1">
          <stop offset="0" stopColor="#fff" stopOpacity="0.22" />
          <stop offset="0.5" stopColor="#fff" stopOpacity="0" />
        </linearGradient>
      </defs>
      <rect width="100" height="100" rx="22" fill={`url(#${gid})`} />
      <rect width="100" height="100" rx="22" fill={`url(#${gid}-hl)`} />
      <path d={`M${p(START)} A${RING_R * 100} ${RING_R * 100} 0 1 1 ${p(END)}`} fill="none" stroke="#fff" strokeWidth={RING_W * 100} strokeLinecap="round" />
      <circle cx={dotX} cy={dotY} r={DOT_R * 100} fill="#fff" />
    </svg>
  )
}

async function renderIcon(variant: IconVariant): Promise<string> {
  const S = 1024
  const canvas = document.createElement('canvas')
  canvas.width = S
  canvas.height = S
  const ctx = canvas.getContext('2d')!
  if (variant.art) {
    const image = new Image()
    image.src = variant.art
    await image.decode()
    ctx.drawImage(image, 0, 0, S, S)
    return canvas.toDataURL('image/png')
  }
  const inset = 100
  const body = S - inset * 2
  const radius = body * 0.22
  ctx.save()
  ctx.shadowColor = 'rgba(0,0,0,0.3)'
  ctx.shadowBlur = 24
  ctx.shadowOffsetY = 10
  const grad = ctx.createLinearGradient(inset, inset, inset + body, inset + body)
  variant.colors.forEach((c, i) => grad.addColorStop(i / (variant.colors.length - 1), c))
  ctx.fillStyle = grad
  ctx.beginPath()
  ctx.roundRect(inset, inset, body, body, radius)
  ctx.fill()
  ctx.restore()
  const hl = ctx.createLinearGradient(0, inset, 0, inset + body)
  hl.addColorStop(0, 'rgba(255,255,255,0.22)')
  hl.addColorStop(0.5, 'rgba(255,255,255,0)')
  ctx.fillStyle = hl
  ctx.beginPath()
  ctx.roundRect(inset, inset, body, body, radius)
  ctx.fill()
  const c = S / 2
  ctx.strokeStyle = '#fff'
  ctx.lineWidth = RING_W * body
  ctx.lineCap = 'round'
  ctx.beginPath()
  ctx.arc(c, c, RING_R * body, START, END, false)
  ctx.stroke()
  ctx.fillStyle = '#fff'
  ctx.beginPath()
  ctx.arc(c + RING_R * body * Math.cos(rad(GAP_CENTER)), c + RING_R * body * Math.sin(rad(GAP_CENTER)), DOT_R * body, 0, Math.PI * 2)
  ctx.fill()
  return canvas.toDataURL('image/png')
}

export function IconPane({ current }: { current: string | null }): React.JSX.Element {
  const [pending, setPending] = useState<string | null>(null)
  const selected = pending ?? current ?? DEFAULT_ICON

  const choose = async (v: IconVariant): Promise<void> => {
    setPending(v.id)
    try {
      if (v.id === DEFAULT_ICON) await invoke('app.setDockIcon', { id: null, dataUrl: null })
      else await invoke('app.setDockIcon', { id: v.id, dataUrl: await renderIcon(v) })
    } finally {
      setPending(null)
    }
  }

  return (
    <Pane>
      <div
        className="rounded-[10px] py-1"
        style={{
          background: 'var(--set-card)',
          border: '1px solid var(--oa-divider)'
        }}
      >
        {VARIANTS.map((v, i) => {
          const active = selected === v.id
          return (
            <button key={v.id} className="flex w-full items-center gap-4 pl-4 text-left" onClick={() => !active && choose(v)}>
              <span
                className="flex h-[18px] w-[18px] shrink-0 items-center justify-center rounded-full"
                style={
                  active
                    ? { background: ACCENT }
                    : {
                        background: 'var(--set-control)',
                        boxShadow: 'var(--set-control-shadow), inset 0 0 0 1px var(--oa-divider)'
                      }
                }
              >
                {active && <span className="h-[7px] w-[7px] rounded-full bg-white" />}
              </span>
              <span
                className="flex flex-1 items-center gap-3.5 py-3 pr-4"
                style={{
                  borderTop: i ? '1px solid var(--oa-divider)' : undefined
                }}
              >
                <IconPreview variant={v} />
                <span className="flex flex-col">
                  <span className="text-[14px] font-semibold">{v.name}</span>
                  {(current ?? DEFAULT_ICON) === v.id && (
                    <span className="mt-0.5 text-[10.5px] font-semibold uppercase tracking-[0.04em]" style={{ color: ACCENT }}>
                      Current Icon
                    </span>
                  )}
                </span>
              </span>
            </button>
          )
        })}
      </div>
      <p className="mt-3 px-1 text-[11.5px] leading-[15px] oa-dim">Changes the OpenArc icon shown in the Dock.</p>
    </Pane>
  )
}
