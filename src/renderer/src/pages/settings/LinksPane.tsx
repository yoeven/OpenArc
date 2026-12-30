import { lazy, Suspense } from 'react'
import { Plane } from 'lucide-react'
import type { Settings } from '@shared/types'
import { invoke } from '../../lib/api'
import { Button, Card, Pane, Row, Select, Toggle } from './ui'

const AirTrafficControl = lazy(() => import('./AirTrafficControl').then(module => ({ default: module.AirTrafficControl })))

const set = (patch: Partial<Settings>): void => {
  invoke('settings.update', patch)
}

function LinksBanner(): React.JSX.Element {
  return (
    <div className="relative h-[118px] overflow-hidden" style={{ background: 'linear-gradient(135deg, #ff7a59 0%, #ff5d7a 42%, #f0a3b8 100%)' }}>
      <div
        className="absolute inset-0 opacity-35"
        style={{
          background:
            'radial-gradient(circle at 18% 30%, rgba(255,255,255,0.55) 0 2px, transparent 3px), radial-gradient(circle at 82% 62%, rgba(255,255,255,0.5) 0 2px, transparent 3px), radial-gradient(circle at 70% 18%, rgba(255,255,255,0.4) 0 1.5px, transparent 2.5px)'
        }}
      />
      <div className="absolute left-[12%] top-[28px] w-[120px] -rotate-[-6deg] rounded-[10px] bg-white/25 p-2 shadow-lg backdrop-blur-sm">
        <div className="mb-2 flex gap-1">
          {[0, 1, 2].map((i) => (
            <span key={i} className="h-[5px] w-[5px] rounded-full bg-white/75" />
          ))}
        </div>
        <div className="space-y-1.5">
          <div className="h-[6px] w-[78%] rounded-full bg-white/65" />
          <div className="h-[6px] w-[58%] rounded-full bg-white/45" />
        </div>
      </div>
      <div className="absolute right-[14%] top-[22px] w-[150px] rotate-[4deg] overflow-hidden rounded-[11px] bg-white shadow-[0_10px_28px_rgba(80,20,40,0.28)]">
        <div className="flex items-center gap-1.5 px-2 py-1.5" style={{ background: '#fff1f0' }}>
          <div className="flex gap-[3px]">
            <span className="h-[5px] w-[5px] rounded-full bg-[#ff5f57]" />
            <span className="h-[5px] w-[5px] rounded-full bg-[#febc2e]" />
            <span className="h-[5px] w-[5px] rounded-full bg-[#28c840]" />
          </div>
          <div className="h-[9px] flex-1 rounded-full bg-[#f3d4d0]" />
        </div>
        <div className="space-y-1.5 p-2.5">
          <div className="h-[7px] w-[52%] rounded-full bg-[#ff6b6b]/70" />
          <div className="h-[5px] w-full rounded-full bg-black/10" />
          <div className="h-[5px] w-[84%] rounded-full bg-black/10" />
        </div>
      </div>
      <svg className="absolute bottom-[-1px] left-0 h-[14px] w-full" viewBox="0 0 1200 14" preserveAspectRatio="none">
        <path d="M0 14 V7 Q150 0 300 7 T600 7 T900 7 T1200 7 V14 Z" fill="var(--set-bg)" />
      </svg>
    </div>
  )
}

export function LinksPane({ settings, routing, setRouting }: { settings: Settings; routing: boolean; setRouting: (open: boolean) => void }): React.JSX.Element {
  return (
    <>
      <LinksBanner />
      <Pane className="pt-3">
        <div className="mb-3 px-1">
          <div className="text-[13px] font-semibold">Little OpenArc</div>
          <p className="mt-1 text-[12.5px] leading-[17px] oa-dim">Little OpenArc is a smaller, simpler OpenArc window. It&apos;s perfect for quick lookups and reading funny tweets your friends send you.</p>
        </div>
        <Card>
          <Row label="Open Little OpenArc when I press ⌥⌘N in any app">
            <Toggle value={settings.littleArcGlobalShortcut !== false} onChange={(littleArcGlobalShortcut) => set({ littleArcGlobalShortcut })} />
          </Row>
          <Row label="Open Little OpenArc when clicking on links with ⌥⌘ held">
            <Toggle value={settings.littleArcOptionCmdClick !== false} onChange={(littleArcOptionCmdClick) => set({ littleArcOptionCmdClick })} />
          </Row>
          <Row label="Links from other apps open in Little OpenArc" description={settings.linkRouting?.defaultSpaceId ? 'Turning this on replaces the default Space in Air Traffic Control.' : 'Applies when no Air Traffic Control rule matches.'}>
            <Toggle value={settings.openExternalLinksInLittleArc} onChange={(openExternalLinksInLittleArc) => set({ openExternalLinksInLittleArc })} />
          </Row>
          <Row label="Archive Little OpenArcs after:">
            <Select
              value={settings.archiveLittleArcsAfter ?? '1h'}
              options={[
                ['1h', '1 hour'],
                ['12h', '12 hours'],
                ['24h', '24 hours'],
                ['never', 'Never']
              ]}
              onChange={(archiveLittleArcsAfter) => set({ archiveLittleArcsAfter })}
              width={120}
            />
          </Row>
        </Card>

        <div className="mb-3 mt-5 px-1">
          <div className="text-[13px] font-semibold">Peek</div>
          <p className="mt-1 text-[12.5px] leading-[17px] oa-dim">Peek is a way to preview a link without opening a new tab. It&apos;s perfect for quickly looking at a link from an email, news article, or tweet.</p>
        </div>
        <Card>
          <Row label="Open a Peek window when clicking on links with Shift held">
            <Toggle value={settings.peekOnShiftClick !== false} onChange={(peekOnShiftClick) => set({ peekOnShiftClick })} />
          </Row>
          <Row label="Open a Peek window when clicking on links to other sites" description="Note: This only affects Favorites and Pinned tabs.">
            <Toggle value={settings.peekEnabled} onChange={(peekEnabled) => set({ peekEnabled })} />
          </Row>
        </Card>
        <Card className="mt-4">
          <Row icon={<Plane size={18} className="text-[var(--set-accent)]" />} label="Air Traffic Control" description="Choose which Space opens a link based on its URL.">
            <Button onClick={() => setRouting(true)}>Air Traffic Control…</Button>
          </Row>
        </Card>
        {routing && <Suspense fallback={null}><AirTrafficControl settings={settings} onClose={() => setRouting(false)} /></Suspense>}
      </Pane>
    </>
  )
}
