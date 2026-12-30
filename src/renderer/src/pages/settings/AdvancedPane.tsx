import { AppWindow, Palette, PanelTop, PictureInPicture2, Quote, RectangleEllipsis } from 'lucide-react'
import type { Settings } from '@shared/types'
import { invoke } from '../../lib/api'
import { useStore } from '../../lib/store'
import { Button, Card, IconSquare, Pane, Row, Toggle } from './ui'

const set = (patch: Partial<Settings>): void => {
  invoke('settings.update', patch)
}

export function AdvancedPane({ settings, canExport }: { settings: Settings; canExport: boolean }): React.JSX.Element {
  const version = useStore((s) => s.app?.appVersion ?? '')
  return (
    <Pane>
      <Card>
        <Row icon={<IconSquare icon={AppWindow} color="#30b158" />} label="When opening OpenArc, restore windows from previous session">
          <Toggle value={settings.restoreSession} onChange={(restoreSession) => set({ restoreSession })} />
        </Row>
        <Row icon={<IconSquare icon={PanelTop} color="#30b158" />} label="Allow window dragging from the top of webpages">
          <Toggle value={settings.dragFromTopOfWebpages} onChange={() => invoke('settings.toggle', { key: 'dragFromTopOfWebpages' })} />
        </Row>
        <Row icon={<IconSquare icon={RectangleEllipsis} color="#ec4b4b" />} label="Show full URL when Toolbar is enabled">
          <Toggle value={settings.showFullUrlInToolbar} onChange={() => invoke('settings.toggle', { key: 'showFullUrlInToolbar' })} />
        </Row>
        <Row
          icon={<IconSquare icon={Quote} color="#ec4b4b" />}
          label="Enable Shared Quotes when highlighting text."
          description="If disabled, you can still copy URL as a quote using ⌃⇧⌘C."
        >
          <Toggle value={settings.sharedQuotes} onChange={() => invoke('settings.toggle', { key: 'sharedQuotes' })} />
        </Row>
      </Card>
      <Card>
        <Row icon={<IconSquare icon={PictureInPicture2} color="#c74fd6" />} label="Enable Picture in Picture when you leave a video tab">
          <Toggle value={settings.autoPip} onChange={() => invoke('settings.toggle', { key: 'autoPip' })} />
        </Row>
        <Row icon={<IconSquare icon={Palette} color="#c74fd6" />} label="Allow websites to get your theme data">
          <Toggle value={settings.shareThemeData} onChange={(shareThemeData) => set({ shareThemeData })} />
        </Row>
      </Card>
      <div className="mt-3 flex items-center gap-2">
        <Button onClick={() => invoke('tab.new', { url: 'openarc://browser-settings' })}>More Settings...</Button>
        <div className="flex-1" />
        <Button disabled={!canExport} onClick={() => invoke('app.exportData')}>Export Data</Button>
      </div>
      {version && <div className="mt-6 text-center text-[11.5px] oa-faint">OpenArc v{version}</div>}
    </Pane>
  )
}
