import { useCallback, useEffect, useState } from 'react'
import { motion } from 'motion/react'
import { Copy, Keyboard, Settings as SettingsIcon, Shapes, SlidersHorizontal, User } from 'lucide-react'
import { invoke, on } from '../lib/api'
import { useStore } from '../lib/store'
import { useAppearanceDark } from '../lib/theme'
import { AdvancedPane } from './settings/AdvancedPane'
import { GeneralPane } from './settings/GeneralPane'
import { IconPane } from './settings/IconPane'
import { LinksPane } from './settings/LinksPane'
import { ProfilesPane } from './settings/ProfilesPane'
import { ShortcutsPane } from './settings/ShortcutsPane'

const TABS = [
  { id: 'general', label: 'General', icon: SettingsIcon },
  { id: 'profiles', label: 'Profiles', icon: User },
  { id: 'links', label: 'Links', icon: Copy },
  { id: 'shortcuts', label: 'Shortcuts', icon: Keyboard },
  { id: 'icon', label: 'Icon', icon: Shapes },
  { id: 'advanced', label: 'Advanced', icon: SlidersHorizontal }
] as const

type PaneId = (typeof TABS)[number]['id']

const DARK_VARS = {
  '--set-accent': '#0a84ff',
  '--set-bg': '#1e1e1e',
  '--set-card': 'color-mix(in srgb, var(--oa-text) 4%, transparent)',
  '--set-card-solid': 'color-mix(in srgb, var(--oa-text) 4%, #1e1e1e)',
  '--set-control': 'rgba(255,255,255,0.1)',
  '--set-control-shadow': 'inset 0 0.5px 0 rgba(255,255,255,0.08), 0 1px 1px rgba(0,0,0,0.25)',
  '--set-switch-off': 'rgba(255,255,255,0.14)',
  '--set-sheet': '#2a2a2b',
  '--set-keycap': '#f2f2f2',
  '--set-keycap-text': '#1d1d1f'
} as React.CSSProperties

const LIGHT_VARS = {
  '--set-accent': '#007aff',
  '--set-bg': '#f0f0f2',
  '--set-card': 'color-mix(in srgb, var(--oa-text) 4%, transparent)',
  '--set-card-solid': 'color-mix(in srgb, var(--oa-text) 4%, #f0f0f2)',
  '--set-control': '#ffffff',
  '--set-control-shadow': '0 0 0 0.5px rgba(0,0,0,0.14), 0 1px 1.5px rgba(0,0,0,0.12)',
  '--set-switch-off': 'rgba(0,0,0,0.1)',
  '--set-sheet': '#fbfbfb',
  '--set-keycap': '#ffffff',
  '--set-keycap-text': '#1d1d1f'
} as React.CSSProperties

function parseSection(raw: string): { pane: PaneId; importOpen: boolean; routing?: boolean } {
  const id = raw.replace(/^#/, '').toLowerCase()
  if (id === 'air-traffic-control') return { pane: 'links', importOpen: false, routing: true }
  if (id === 'import') return { pane: 'general', importOpen: true }
  const tab = TABS.find((t) => t.id === id)
  return { pane: tab?.id ?? 'general', importOpen: false }
}

export function SettingsPage(): React.JSX.Element | null {
  const settings = useStore((s) => s.app?.settings)
  const dark = useAppearanceDark()
  const [profileId, setProfileId] = useState<string | null>()
  const [profileRequest, setProfileRequest] = useState<{ id?: string; key: number }>({ key: 0 })
  const [pane, setPane] = useState<PaneId>(() => parseSection(location.hash).pane)
  const [routing, setRouting] = useState(() => !!parseSection(location.hash).routing)
  const [importOpen, setImportOpen] = useState(() => parseSection(location.hash).importOpen)

  const go = useCallback((section: string, requestedId?: string) => {
    const next = parseSection(section)
    if (next.pane === 'profiles') setProfileRequest(current => ({ id: requestedId, key: current.key + 1 }))
    setRouting(!!next.routing)
    setPane(next.pane)
    setImportOpen(next.importOpen)
  }, [])

  useEffect(() => {
    const refresh = async (): Promise<void> => {
      const { profileId, request } = await invoke('settings.context')
      setProfileId(profileId)
      if (!request) return
      const next = parseSection(request.section)
      history.replaceState(null, '', '#' + (next.importOpen ? 'import' : next.pane))
      go(request.section, request.profileId)
    }
    const off = on('settingsSection', refresh)
    void refresh()
    return off
  }, [go])
  useEffect(() => {
    const onHash = (): void => go(location.hash)
    window.addEventListener('hashchange', onHash)
    return () => window.removeEventListener('hashchange', onHash)
  }, [go])

  const select = (next: PaneId): void => {
    if (next === pane && !importOpen) return
    history.pushState(null, '', '#' + next)
    go(next)
  }
  const changeImport = (open: boolean): void => {
    setImportOpen(open)
    if (!open && parseSection(location.hash).importOpen) history.replaceState(null, '', '#general')
  }

  const label = TABS.find((t) => t.id === pane)?.label ?? 'Settings'
  useEffect(() => {
    document.title = label
  }, [label, dark])

  if (!settings || profileId === undefined) return null

  return (
    <div
      className="relative flex h-full select-none flex-col"
      style={{
        ...(dark ? DARK_VARS : LIGHT_VARS),
        background: 'var(--set-bg)',
        color: 'var(--oa-text)'
      }}
    >
      <div className="drag shrink-0">
        <div className="flex h-[30px] items-end justify-center text-[13px] font-semibold oa-dim">{label}</div>
        <div className="flex justify-center gap-1 px-4 pb-2 pt-1.5 max-[460px]:gap-0 max-[460px]:px-1">
          {TABS.map((t) => {
            const active = t.id === pane
            return (
              <button
                key={t.id}
                aria-current={active ? 'page' : undefined}
                className="no-drag flex min-w-[62px] max-[460px]:min-w-0 max-[460px]:px-1.5 flex-col items-center gap-[2px] rounded-[8px] px-2 pb-[4px] pt-[5px] hover:bg-[var(--oa-hover)]"
                style={{
                  background: active ? 'var(--oa-active)' : undefined,
                  color: active ? 'var(--set-accent)' : 'var(--oa-text-dim)'
                }}
                onClick={() => select(t.id)}
              >
                <span className="flex h-[24px] items-center">
                  <t.icon size={21} strokeWidth={1.6} />
                </span>
                <span className="whitespace-nowrap text-[11px] leading-[13px]">{t.label}</span>
              </button>
            )
          })}
        </div>
      </div>
      <div key={pane} className="min-h-0 flex-1 overflow-y-auto">
        <motion.div className="h-full" initial={{ opacity: 0 }} animate={{ opacity: 1 }} transition={{ duration: 0.1, ease: 'easeOut' }}>
          {pane === 'general' && <GeneralPane settings={settings} profileId={profileId} onOpenProfiles={() => select('profiles')} onOpenLinks={() => select('links')} importOpen={importOpen} setImportOpen={changeImport} />}
          {pane === 'profiles' && <ProfilesPane key={profileRequest.key} settings={settings} profileId={profileRequest.id ?? profileId} />}
          {pane === 'links' && <LinksPane settings={settings} routing={routing} setRouting={setRouting} />}
          {pane === 'shortcuts' && <ShortcutsPane settings={settings} />}
          {pane === 'icon' && <IconPane current={settings.dockIcon} />}
          {pane === 'advanced' && <AdvancedPane settings={settings} canExport={!!profileId} />}
        </motion.div>
      </div>
    </div>
  )
}
