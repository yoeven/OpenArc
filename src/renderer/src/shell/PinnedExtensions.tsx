import { useEffect, useState } from 'react'
import { useShallow } from 'zustand/react/shallow'
import { Puzzle } from 'lucide-react'
import type { ActionResult } from '@shared/actions'
import type { ExtensionInfo, Tab } from '@shared/types'
import { invoke, on } from '../lib/api'
import { useStore } from '../lib/store'

function badgeColor(v: number[] | null, fallback: string): string {
  return v?.[3] ? `rgba(${v[0]},${v[1]},${v[2]},${v[3] / 255})` : fallback
}

export function usePinnedExtensions(tab: Tab | null, showUrl = true) {
  const pinned = useStore(
    useShallow((s) => {
      const installed = (tab && s.app?.extensions[tab.profileId]) || []
      return (s.app?.settings.pinnedExtensions ?? [])
        .map((id) => installed.find((e) => e.id === id))
        .filter((e): e is ExtensionInfo => !!e?.enabled)
    })
  )
  const [badges, setBadges] = useState<ActionResult<'extension.badges'>>({})
  useEffect(() => {
    setBadges({})
    if (!showUrl || !tab || !pinned.length) return
    let current = true
    let frame = 0
    const refresh = (): void => {
      frame = 0
      invoke('extension.badges', { tabId: tab.id }).then((values) => { if (current) setBadges(values) })
    }
    const off = on('extensionActionChanged', (id) => {
      if (!frame && pinned.some((ext) => ext.id === id)) frame = requestAnimationFrame(refresh)
    })
    refresh()
    return () => { current = false; cancelAnimationFrame(frame); off() }
  }, [showUrl, tab?.id, tab?.webContentsId, tab?.url, pinned])

  return { pinned, badges }
}

export function ExtensionGlyph({ ext, badge }: { ext: ExtensionInfo; badge?: ActionResult<'extension.badges'>[string] }): React.JSX.Element {
  const src = badge?.icon ?? ext.icon
  const [failed, setFailed] = useState<string>()
  return (
    <span className="relative grid size-[16px] place-items-center" style={{ opacity: badge?.enabled === false ? 0.5 : 1 }}>
      {src && failed !== src ? <img src={src} onError={() => setFailed(src)} draggable={false} className="size-[16px] object-contain" /> : <Puzzle size={15} />}
      {badge?.text && <span className="absolute -right-px bottom-0 min-w-[7px] max-w-[20px] truncate rounded-[1.5px] px-px text-[5px] leading-[7px] font-bold" style={{ background: badgeColor(badge.background, '#292929'), color: badgeColor(badge.color, '#fff') }}>{badge.text}</span>}
    </span>
  )
}
