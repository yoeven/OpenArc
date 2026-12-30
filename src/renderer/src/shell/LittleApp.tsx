import { useLayoutEffect, useRef } from 'react'
import { ChevronDown, Link } from 'lucide-react'
import { displayUrl } from '@shared/urls'
import { IdleBackground } from '../components/IdleBackground'
import { PageRecovery } from '../components/PageRecovery'
import { invoke } from '../lib/api'
import { registerSlotCollector, reportSlots, useLayout } from '../lib/layout'
import { useFocusedTab, useStore, useWin } from '../lib/store'
import { useApplyTheme } from '../lib/theme'

function ProfileChip({ name }: { name: string }): React.JSX.Element {
  return (
    <span className="pointer-events-none flex h-[22px] max-w-[27%] items-center gap-[3px] rounded-full bg-black/20 px-[6px] text-[11px] font-semibold tracking-[-0.13px]">
      <svg width="14" height="14" viewBox="0 0 14 14" className="shrink-0" aria-hidden>
        <circle cx="7" cy="7" r="7" fill="currentColor" opacity=".1" />
        <path d="M5.25 3.7v2.55m3.5-2.55v2.55M4.1 9.2q2.9 1.9 5.8 0" stroke="currentColor" strokeWidth="1.35" strokeLinecap="round" fill="none" />
      </svg>
      <span className="truncate">{name}</span>
    </span>
  )
}

function ExtensionsGlyph(): React.JSX.Element {
  return (
    <svg width="20" height="16" viewBox="0 0 20 16" stroke="currentColor" strokeWidth="1.5" strokeLinejoin="round" fill="none" aria-hidden>
      <path d="M1.25 6V2.15Q1.25 1 2.4 1h9.9q1.2 0 1.2 1.2v4.15a2.65 2.65 0 1 1 0 3.3v4.15q0 1.2-1.2 1.2H2.4q-1.15 0-1.15-1.15V10a2.7 2.7 0 1 0 0-4Z" />
    </svg>
  )
}

export default function LittleApp(): React.JSX.Element {
  const profileId = useWin((w) => w.profileId)
  const profile = useStore((s) => s.app?.profiles.find((p) => p.id === profileId))
  const target = useStore((s) => s.app?.spaces.find((sp) => sp.id === s.app?.lastSession.activeSpaceId && !sp.draft) ?? s.app?.spaces.find((sp) => !sp.draft))
  const tab = useFocusedTab()
  const tabId = tab?.id
  const failed = !!(tab?.crashed || tab?.failure)
  const loading = tab?.loading && !failed
  const slotRef = useRef<HTMLDivElement>(null)
  const shot = useLayout((s) => (tabId ? s.shots?.[tabId] : undefined))
  useApplyTheme()

  useLayoutEffect(() => {
    const el = slotRef.current
    if (!el) return
    const unregister = registerSlotCollector(() => {
      if (!tabId || failed) return []
      const { x, y, width, height } = el.getBoundingClientRect()
      if (width < 2 || height < 2) return []
      return [{ tabId, rect: { x, y, width, height }, radius: 0 }]
    })
    reportSlots()
    const ro = new ResizeObserver(() => reportSlots())
    ro.observe(el)
    return () => {
      ro.disconnect()
      unregister()
    }
  }, [tabId, failed])

  const host = displayUrl(tab?.url ?? '')
  return (
    <div className="oa-little relative flex h-full flex-col" style={{ background: 'var(--oa-window-bg)' }}>
      <IdleBackground />
      <header className="drag relative flex h-[47px] shrink-0 items-center gap-[8px] pl-[83px] pr-[7px]">
        <div className="relative flex h-[31px] min-w-0 flex-1 items-center justify-between rounded-[5px] bg-(--oa-pill) pl-[8px]">
          {profile && <ProfileChip name={profile.name} />}
          <button
            className="no-drag absolute inset-y-0 left-[calc(50%+7px)] max-w-[42%] -translate-x-1/2 truncate px-[4px] text-[13px] font-medium tracking-[-0.15px]"
            aria-label="Edit address"
            title={tab?.url}
            onClick={() => invoke('command.run', { id: 'tab.openLocation' })}
          >
            <span className={loading ? 'inline-block max-w-full -translate-y-[4px] truncate align-middle text-[11px]' : ''}>{host || 'Little OpenArc'}</span>
            {loading && <span role="progressbar" aria-label="Loading page" className="oa-page-loading absolute inset-x-[4px] bottom-[6px] h-[3px]! w-auto!" />}
          </button>
          <div className="no-drag ml-auto flex items-center gap-[3px] pr-[2px]">
            <button className="oa-little-tool" title="Extensions" disabled={!tabId} onClick={(e) => {
              if (!tabId) return
              const { x, y, width, height } = e.currentTarget.getBoundingClientRect()
              invoke('extension.menu', { tabId, anchor: { x, y, width, height } })
            }}>
              <ExtensionsGlyph />
            </button>
            <button className="oa-little-tool" title="Copy URL" disabled={!tabId} onClick={() => invoke('tab.copyUrl', { tabId })}>
              <Link size={16} strokeWidth={2.2} />
            </button>
          </div>
        </div>
        <div className="oa-little-surface no-drag flex h-[30px] max-w-[48%] -translate-y-[0.5px] items-center rounded-[5px] text-[13px] font-semibold tracking-[-0.05px]">
          <button
            className="flex h-full min-w-0 items-center rounded-l-[5px] px-[6px] hover:bg-(--oa-pill)"
            disabled={!tabId || !target}
            title={`Open in ${target?.name ?? 'Space'} (⌘O)`}
            onClick={() => invoke('little.moveToSpace', { spaceId: target?.id })}
          >
            <span className="shrink-0 opacity-55">Open in&nbsp;</span>
            <span className="truncate">{target?.name ?? 'Space'}</span>
            <span className="oa-little-key ml-[5px] inline-flex h-[17px] w-[28px] shrink-0 items-center justify-center rounded-[3px] bg-(--oa-pill) font-bold opacity-60">⌘O</span>
          </button>
          <span className="h-[18px] w-[1.5px] shrink-0 bg-current opacity-10" />
          <button className="flex h-full w-[28px] shrink-0 items-center justify-center rounded-r-[5px] hover:bg-(--oa-pill)" title="Choose Space" disabled={!tabId} onClick={() => invoke('overlay.open', { kind: 'littleSpaces', tabId })}>
            <ChevronDown size={16} strokeWidth={2.5} className="opacity-30" />
          </button>
        </div>
      </header>
      <div ref={slotRef} className="relative min-h-0 flex-1 overflow-hidden">
        {failed && tab ? <PageRecovery key={tab.id} tab={tab} /> : shot && <img src={shot} alt="" className="absolute inset-0 h-full w-full object-cover" />}
      </div>
    </div>
  )
}
