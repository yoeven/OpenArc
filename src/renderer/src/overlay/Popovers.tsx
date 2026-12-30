import { usePopoverLayout, usePopoverMotion } from './popoverLayout'
import { ConsentDialog } from './ConsentDialog'
import { activeDownload, DownloadProgress, RetryDownload, downloadRow, formatBytes } from '../components/DownloadProgress'
import { useEffect, useRef, useState } from 'react'
import { motion, useIsPresent } from 'motion/react'
import type { sitePermissionNames } from '@shared/overlays'
import { useReducedMotion } from '../lib/reducedMotion'
import { CodeXml, Image as ImageIcon, Volume2, Navigation, Piano, AppWindow, ALargeSmall, Camera, Check, FileDown, Fingerprint, FolderOpen, Hammer, KeyRound, Link, Lock, MapPin, Bell, Mic, Monitor, MoreHorizontal, Network, Pause, Pin, Play, Plus, Puzzle, ScanText, SettingsIcon, Share, ShieldAlert, Type, Wrench, X, Clipboard, SquareArrowOutUpRight, Loader2, CreditCard } from 'lucide-react'
import type { ActionMap } from '@shared/actions'
import type { OverlayState, Rect, DeviceKind } from '@shared/types'
import { floatingSidebarWidth, SIDEBAR_FLOAT } from '@shared/sidebar'
import { translateLanguageName } from '@shared/translate'
import { hostPortOf, isDevModeSite } from '@shared/urls'
import { requiresStorageContext } from '@shared/storageAccess'
import { invoke, on } from '../lib/api'
import { useStore } from '../lib/store'
import { eases, springs } from '../shell/motion'

function Popover({ overlayId, anchor: source, width, children, onClose, placement = 'below', align = 'start', radius, style }: { overlayId?: number; anchor?: Rect; width: number; children: React.ReactNode; onClose: () => void; placement?: 'below' | 'above' | 'center'; align?: 'start' | 'center'; radius?: number; style?: React.CSSProperties }): React.JSX.Element {
  const { inert, ...entrance } = usePopoverMotion()
  const anchor = usePopoverLayout(source)
  const centered = placement === 'center' || !anchor
  const edge = placement === 'above' ? 'bottom' : 'top'
  const distance = placement === 'above' ? anchor?.above(8) : anchor?.below(6)
  const pivot = centered ? '50%' : `clamp(0px, ${anchor.center} - ${anchor.left(width, align)}, 100%)`
  const pos: React.CSSProperties = centered
    ? { left: '50%', top: '22%', marginLeft: -width / 2, maxHeight: '76vh' }
    : { left: anchor.left(width, align), [edge]: distance, maxHeight: `calc(100vh - ${distance} - 8px)` }
  return (
    <div className="absolute inset-0" inert={inert} data-scroll-behind={overlayId} onMouseDown={onClose}>
      <motion.div
        {...entrance}
        style={{ ...pos, width, maxWidth: 'calc(100vw - 16px)', overflowY: 'auto', borderRadius: radius, transformOrigin: `${pivot} ${placement === 'above' ? '100%' : '0%'}`, ...style }}
        className="oa-card absolute z-[2] overflow-hidden"
        onMouseDown={(e) => e.stopPropagation()}
      >
        {children}
      </motion.div>
    </div>
  )
}

const PERMISSION_META: Record<string, { label: string; icon: typeof Camera }> = {
  camera: { label: 'Camera', icon: Camera },
  microphone: { label: 'Microphone', icon: Mic },
  'camera+microphone': { label: 'Camera and Microphone', icon: Camera },
  geolocation: { label: 'Location', icon: MapPin },
  'geolocation-approximate': { label: 'Approximate Location', icon: MapPin },
  'local-fonts': { label: 'Local Fonts', icon: Type },
  'local-network': { label: 'Local Network Devices', icon: Network },
  'local-network-access': { label: 'Local Network Access', icon: Network },
  'loopback-network': { label: 'Apps on This Device', icon: Monitor },
  'window-management': { label: 'Window Management', icon: SquareArrowOutUpRight },
  'idle-detection': { label: 'Your Device Use', icon: Wrench },
  'storage-access': { label: 'Third-Party Site Data', icon: SettingsIcon },
  'top-level-storage-access': { label: 'Embedded Site Data', icon: Wrench },
  notifications: { label: 'Notifications', icon: Bell },
  popups: { label: 'Pop-ups and Redirects', icon: SquareArrowOutUpRight },
  automaticDownloads: { label: 'Automatic Downloads', icon: FileDown },
  'clipboard-read': { label: 'Clipboard', icon: Clipboard },
  midiSysex: { label: 'MIDI Device Control', icon: Piano },
  'screen-wake-lock': { label: 'Screen Wake Lock', icon: Monitor },
  'background-sync': { label: 'Background Sync', icon: Network },
  sensors: { label: 'Motion Sensors', icon: Monitor },
  mediaKeySystem: { label: 'Protected Content', icon: ShieldAlert },
  javascript: { label: 'JavaScript', icon: CodeXml },
  images: { label: 'Images', icon: ImageIcon },
  sound: { label: 'Sound', icon: Volume2 },
  'persistent-storage': { label: 'Persistent Storage', icon: FolderOpen },
  'captured-surface-control': { label: 'Shared Tab Control', icon: Monitor },
  'automatic-fullscreen': { label: 'Automatic Fullscreen', icon: Monitor },
  'payment-handler': { label: 'Payment Handlers', icon: CreditCard },
  ar: { label: 'Augmented Reality', icon: Camera },
  vr: { label: 'Virtual Reality', icon: Monitor },
  'hand-tracking': { label: 'Hand Tracking', icon: Camera },
  midi: { label: 'MIDI Devices', icon: Piano },
  fileSystem: { label: 'File Editing', icon: FileDown },
  'display-capture': { label: 'Screen Sharing', icon: Share }
}

const SETTING_LABEL = { allow: 'Allowed', block: 'Blocked', ask: 'Ask' } as const
const NEXT_SETTING = { ask: 'allow', allow: 'block', block: 'ask' } as const
const SYSTEM_STATUS = {
  'not-determined': 'Needs macOS permission',
  denied: 'Blocked by macOS',
  disabled: 'Location Services off',
  restricted: 'Restricted by macOS',
  unavailable: 'Couldn’t verify macOS access'
} as const

function permissionStatus(p: ActionMap['site.permissions'][1][number]): string {
  const source = p.controlled ? SETTING_LABEL[p.setting] + ' · Managed by extension' : 'Allowed here'
  if (p.systemStatus) return source + ' · ' + SYSTEM_STATUS[p.systemStatus]
  if (p.controlled) return source
  if (p.inherited) return p.permission === 'fileSystem' ? 'Blocked by default · File access settings' : 'Blocked by default'
  return SETTING_LABEL[p.setting]
}

const SITE_CARD: React.CSSProperties = {
  background: 'light-dark(rgba(255,255,255,0.98), rgba(48,48,52,0.98))',
  border: '1px solid light-dark(rgba(0,0,0,0.1), rgba(255,255,255,0.13))',
  boxShadow: '0 16px 44px rgba(0,0,0,0.32)'
}
const FILL =
  'border border-[light-dark(rgba(0,0,0,0.05),rgba(255,255,255,0.05))] bg-[light-dark(rgba(0,0,0,0.05),rgba(0,0,0,0.3))] transition-colors hover:bg-[light-dark(rgba(0,0,0,0.09),rgba(0,0,0,0.45))]'
// Dark values were sampled from ArcMod 1.168.0 on 29 Dec 2026. Light and hover values are extrapolated.
const SITE_FILL = 'bg-[light-dark(rgba(0,0,0,0.065),rgba(255,255,255,0.04))] transition-colors hover:bg-[light-dark(rgba(0,0,0,0.12),rgba(255,255,255,0.08))]'
const ACTION_FILL = 'bg-[linear-gradient(light-dark(rgba(0,0,0,0.065),#262626),light-dark(rgba(0,0,0,0.065),#161616))] hover:bg-[linear-gradient(light-dark(rgba(0,0,0,0.12),#323232),light-dark(rgba(0,0,0,0.12),#222222))]'
const ACTION_RIM = 'inset 0 0.5px light-dark(transparent,rgba(255,255,255,0.22)), 0 0 0 0.5px light-dark(transparent,rgba(0,0,0,0.5))'
const TILE = 'flex h-[32px] w-full items-center justify-center rounded-[6px]'

function SiteControlsCard({ state, onClose, children }: { state: OverlayState; onClose: () => void; children: React.ReactNode }): React.JSX.Element {
  const width = 236
  const anchor = usePopoverLayout(state.anchor)
  const { inert, ...entrance } = usePopoverMotion(!!anchor)
  const left = anchor?.left(width) ?? `calc(50vw - ${width / 2}px)`
  const above = anchor?.fromBottom
  const distance = anchor ? `calc(${above ? '100vh - ' : ''}${anchor.middle} + 27px)` : '22vh'
  const pointer = anchor && `clamp(22px, ${anchor.center} - ${left}, 100% - 22px)`
  // Arc's card lets about 25% through and blurs it. The page is a separate native view that can't be blurred here, so its text would show.
  const background = 'light-dark(rgba(246,247,250,0.94), rgba(43,43,49,0.93))'
  return (
    <div className="absolute inset-0" inert={inert} data-scroll-behind={state.overlayId} onMouseDown={onClose}>
      <motion.div
        role="dialog"
        aria-label="Site Controls"
        {...entrance}
        onMouseDown={e => e.stopPropagation()}
        className="oa-card absolute z-[2]"
        style={{
          left, width, [above ? 'bottom' : 'top']: distance, transformOrigin: `${pointer ?? '50%'} ${above ? 'calc(100% + 11px)' : '-11px'}`,
          borderRadius: 20, border: 0, background, backdropFilter: 'blur(24px) saturate(140%)',
          boxShadow: 'inset 0 0 0 1px light-dark(rgba(255,255,255,0.7),transparent), inset 0 1px light-dark(transparent,rgba(255,255,255,0.27)), inset 0 -1px light-dark(transparent,rgba(255,255,255,0.27)), 0 0 0 0.5px light-dark(rgba(0,0,0,0.35),rgba(0,0,0,0.9)), 0 8px 22px rgba(0,0,0,0.3)'
        }}
      >
        {pointer && (
          <svg aria-hidden width="28" height="11" viewBox="0 0 28 11" className="absolute" style={{ left: pointer, [above ? 'bottom' : 'top']: -11, transform: `translateX(-50%) scaleY(${above ? -1 : 1})`, fill: background }}>
            <path d="M0 11C6 11 10 0 14 0S22 11 28 11Z" />
          </svg>
        )}
        <div className="oa-scroll p-[10px]" style={{ maxHeight: `calc(100vh - ${distance} - 8px)`, borderRadius: 'inherit' }}>
          {children}
        </div>
      </motion.div>
    </div>
  )
}

function SectionHeader({ title, action, spacing, onAction }: { title: string; action: string; spacing: string; onAction: () => void }): React.JSX.Element {
  return (
    <div className={`group flex h-[17px] items-center justify-between leading-[17px] ${spacing}`}>
      <span className="text-[14px] font-semibold">
        {title}
      </span>
      <button aria-label={action + ' ' + title} className="text-[12px] font-medium opacity-0 transition-opacity group-hover:opacity-100 focus-visible:opacity-100 oa-dim hover:text-[var(--oa-text)]" onClick={onAction}>
        {action}
      </button>
    </div>
  )
}

const rectOf = (el: Element): Rect => {
  const r = el.getBoundingClientRect()
  return { x: r.x, y: r.y, width: r.width, height: r.height }
}

/** Arc fills the icon only while the setting is on; off settings get a dim circle. */
function SettingRow({ icon: Icon, title, status, on, onClick }: { icon: typeof Camera; title: string; status: string; on: boolean; onClick: () => void }): React.JSX.Element {
  return (
    <button
      className="-mx-[5px] flex items-center gap-[8px] rounded-[8px] px-[5px] text-left transition-colors hover:bg-[light-dark(rgba(0,0,0,0.05),rgba(255,255,255,0.06))]"
      onKeyDown={e => {
        // Holding Return on a blocked permission must never cycle through Ask into Allow.
        if ((e.key === 'Enter' || e.key === ' ') && (e.repeat || e.nativeEvent.isComposing || e.keyCode === 229)) e.preventDefault()
      }}
      onClick={onClick}
    >
      <span
        className="flex size-[32px] shrink-0 items-center justify-center rounded-full transition-colors"
        style={on ? { background: 'light-dark(#2c2c2f, #f2f2f2)', color: 'light-dark(#f2f2f2, #2c2c2f)' } : { background: 'light-dark(rgba(0,0,0,0.08), rgba(255,255,255,0.13))', color: 'light-dark(rgba(0,0,0,0.55), rgba(255,255,255,0.72))' }}
      >
        <Icon size={16} strokeWidth={2.25} />
      </span>
      <span className="min-w-0 flex-1">
        <div className="text-[14px] font-semibold leading-[17px] [overflow-wrap:anywhere]">{title}</div>
        <div className="text-[13px] leading-[15px] oa-dim">{status}</div>
      </span>
    </button>
  )
}

export function SiteControls({ state, onClose }: { state: OverlayState; onClose: () => void }): React.JSX.Element | null {
  const tab = useStore((s) => (state.tabId ? s.app?.tabs[state.tabId] : undefined))
  const settings = useStore((s) => s.app?.settings)
  const win = useStore((s) => s.app?.windows[s.windowId])
  const installed = useStore((s) => (tab ? s.app?.extensions[tab.profileId] : undefined))
  const [reloadNeeded, setReloadNeeded] = useState(false)
  const [perms, setPerms] = useState<ActionMap['site.permissions'][1]>([])
  const read = useRef(0)
  const resetRows = useRef(new Set<string>())
  const refresh = async (): Promise<void> => {
    if (!tab || useStore.getState().overlay !== state) return
    const request = ++read.current
    const list = await invoke('site.permissions', { tabId: tab.id })
    if (request !== read.current || useStore.getState().overlay !== state) return
    const reset = new Set(resetRows.current)
    setPerms(previous => {
      // Keep existing rows in place, including permissions that disappear from the response at Ask.
      const fresh = new Map(list.map(row => [row.permission, row]))
      const visible: typeof previous = []
      for (const old of previous) {
        const row = fresh.get(old.permission)
        if (row) visible.push(row)
        else if (old.permission === 'javascript' || old.permission === 'images') visible.push({ permission: old.permission, setting: 'allow' })
        else if (reset.has(old.permission) || old.permission === 'popups' || old.permission === 'automaticDownloads') visible.push({ permission: old.permission, setting: 'ask' })
        fresh.delete(old.permission)
      }
      for (const row of fresh.values()) if (row.controlled || row.permission === 'automaticDownloads' || (row.setting !== 'ask' && !row.inheritedAllow)) visible.push(row)
      return visible
    })
  }
  useEffect(() => {
    void refresh()
    const off = on('systemAccessChanged', refresh)
    return () => {
      off()
      read.current++
    }
  }, [tab?.id, tab?.url, tab?.siteMuted, settings?.autoPip])
  if (!tab || !settings) return null
  const secure = !tab.certError && (tab.url.startsWith('https:') || tab.url.startsWith('openarc:'))
  const pip = perms.find(p => p.permission === 'automaticPictureInPicture')
  const extensions = (installed ?? []).filter((e) => e.enabled)
  const developer = isDevModeSite(tab.url, settings, win?.privateDevMode)
  const pinned = settings.pinnedExtensions
  const togglePin = (id: string): void => void invoke('settings.update', { pinnedExtensions: pinned.includes(id) ? pinned.filter((x) => x !== id) : [...pinned, id] })
  const run = (action: ActionMap['site.action'][0]['action'], anchor?: Rect): void => {
    void invoke('site.action', { tabId: tab.id, overlayId: state.overlayId, action, anchor })
  }
  const actions = [
    { icon: Share, label: 'Share', id: 'share' },
    { icon: Link, label: 'Copy Link', id: 'copy' },
    { icon: Camera, label: 'Capture a portion of this page', id: 'region' },
    { icon: ScanText, label: 'Capture the full page', id: 'fullPage' }
  ] as const
  return (
    <SiteControlsCard state={state} onClose={onClose}>
      <div className="grid grid-cols-4 gap-[8px]">
        {actions.map((a) => (
          <button
            key={a.label}
            title={a.label}
            className={`${TILE} ${ACTION_FILL}`}
            style={{ boxShadow: ACTION_RIM }}
            onClick={(e) => run(a.id, rectOf(e.currentTarget))}
          >
            <a.icon size={17} />
          </button>
        ))}
      </div>
      {win?.kind !== 'incognito' && (
        <>
          <SectionHeader title="Extensions" action="Manage" spacing="my-[10px]" onAction={() => run('extensions')} />
          <div className="grid grid-cols-4 gap-[8px]">
            {extensions.map((ext) => {
              const isPinned = pinned.includes(ext.id)
              return (
                <div key={ext.id} className="group relative">
                  <button title={ext.name} className={`${TILE} ${SITE_FILL}`} onClick={(e) => invoke('extension.activate', { tabId: tab.id, extensionId: ext.id, anchor: rectOf(e.currentTarget) })}>
                    {ext.icon ? <img src={ext.icon} alt="" draggable={false} className="size-[16px]" /> : <Puzzle size={16} />}
                  </button>
                  <button
                    title={isPinned ? 'Unpin' : 'Pin'}
                    aria-label={(isPinned ? 'Unpin ' : 'Pin ') + ext.name}
                    className={`absolute -bottom-[3px] -right-[3px] flex size-[16px] items-center justify-center rounded-full ${isPinned ? '' : 'pointer-events-none opacity-0 group-hover:pointer-events-auto group-hover:opacity-70 group-focus-within:pointer-events-auto group-focus-within:opacity-100'}`}
                    style={{ background: 'light-dark(#2c2c2f, #f2f2f2)', color: 'light-dark(#f2f2f2, #2c2c2f)', boxShadow: '0 0 0 2px light-dark(#fff, transparent)' }}
                    onClick={() => togglePin(ext.id)}
                  >
                    <Pin size={9} strokeWidth={2.5} fill={isPinned ? 'currentColor' : 'none'} className="rotate-45" />
                  </button>
                </div>
              )
            })}
            <button title="Add Extensions" className={`${TILE} ${SITE_FILL}`} onClick={() => run('addExtension')}>
              <Plus size={16} />
            </button>
          </div>
        </>
      )}
      <SectionHeader title="Settings" action="More" spacing="mb-[9px] mt-[16px]" onAction={() => run('settings')} />
      <div className="flex flex-col gap-[12px]">
        {perms.map((p) => {
          if (p === pip) return null
          const pageContent = p.permission === 'javascript' || p.permission === 'images'
          const meta = PERMISSION_META[p.permission] ?? { label: p.permission.replace('openExternal:', 'Open app for '), icon: Wrench }
          return (
            <SettingRow
              key={p.permission}
              icon={meta.icon}
              title={meta.label}
              status={permissionStatus(p)}
              on={p.setting === 'allow'}
              onClick={() => {
                if (p.controlled) return run('extensions')
                if (p.permission === 'fileSystem' && p.inherited) return run('fileSystem')
                if (requiresStorageContext(p.permission) && p.inherited) return run('settings')
                const noBlanketGrant = p.permission === 'fileSystem' || requiresStorageContext(p.permission)
                const setting = pageContent || p.permission === 'sound' ? (p.setting === 'allow' ? 'block' : 'allow') : noBlanketGrant ? (p.setting === 'block' ? 'ask' : 'block') : p.inherited ? 'allow' : NEXT_SETTING[p.setting]
                void invoke('site.setPermission', { overlayId: state.overlayId, tabId: tab.id, permission: p.permission, setting })
                  .then(() => {
                    if (useStore.getState().overlay !== state) return
                    if (pageContent) setReloadNeeded(true)
                    if (setting === 'ask') resetRows.current.add(p.permission)
                    else resetRows.current.delete(p.permission)
                    return refresh()
                  })
              }}
            />
          )
        })}
        {reloadNeeded && (
          <button className={`min-h-[32px] w-full rounded-[6px] px-[8px] text-[13px] font-semibold ${SITE_FILL}`} onClick={() => run('reload')}>
            Reload to apply changes
          </button>
        )}
        {/^https?:/.test(tab.url) && <SettingRow icon={Hammer} title="Developer Mode" status={developer ? 'On' : 'Off'} on={developer} onClick={() => invoke('site.toggleDevMode', { overlayId: state.overlayId, tabId: tab.id })} />}
        {pip && (
          <SettingRow icon={SettingsIcon} title="Automatic Picture-In-Picture" status={SETTING_LABEL[pip.setting]} on={pip.setting === 'allow'} onClick={() => {
            void invoke('site.setPermission', { overlayId: state.overlayId, tabId: tab.id, permission: pip.permission, setting: pip.setting === 'allow' ? 'block' : 'allow' }).then(refresh)
          }} />
        )}
      </div>
      <div role="separator" className="mt-[16px] h-px" style={{ background: 'light-dark(rgba(0,0,0,0.12), rgba(255,255,255,0.17))' }} />
      <div className="mt-[10px] flex items-center justify-between">
        <button
          className={`flex h-[32px] items-center gap-[6px] rounded-[6px] px-[10px] text-[13px] font-semibold ${SITE_FILL}`}
          style={secure ? undefined : { color: 'light-dark(#b43014, #ff7650)' }}
          title={secure ? 'Show Certificate' : 'This connection is not secure'}
          disabled={!tab.url.startsWith('https:')}
          onClick={() => invoke('site.certificate', { overlayId: state.overlayId, tabId: tab.id })}
        >
          {secure ? <Lock size={14} strokeWidth={2.5} /> : (
            <svg aria-hidden width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round">
              <path d="M5.3 3.4A3 3 0 0 1 11 4.7V7M8.9 7h2.8A1.3 1.3 0 0 1 13 8.3V11M11 14H4.3A1.3 1.3 0 0 1 3 12.7V8.3A1.3 1.3 0 0 1 4.3 7H5V5M1.5 1.5l13 13" />
            </svg>
          )}
          {secure ? 'Secure' : tab.url.startsWith('http:') ? 'Insecure' : 'Not Secure'}
        </button>
        <button title="More" aria-label="More site actions" className="flex size-[32px] items-center justify-center rounded-full bg-[light-dark(rgba(0,0,0,0.065),#444444)] transition-colors hover:bg-[light-dark(rgba(0,0,0,0.12),#505050)]" onClick={(e) => run('menu', rectOf(e.currentTarget))}>
          <MoreHorizontal size={16} />
        </button>
      </div>
    </SiteControlsCard>
  )
}


export function DownloadsPopover({ state, onClose }: { state: OverlayState; onClose: () => void }): React.JSX.Element {
  const list = useStore((s) => s.app?.downloads)
  const selected = state.downloadId && list?.find((d) => d.id === state.downloadId)
  const downloads = selected ? [selected] : []
  for (const active of [true, false]) {
    for (const d of list ?? []) {
      if (downloads.length === 8) break
      if (d !== selected && activeDownload(d) === active) downloads.push(d)
    }
  }
  useEffect(() => {
    if (!state.hoverDownloads || !state.anchor) return
    const anchor = state.anchor
    const move = (e: MouseEvent): void => {
      const r = document.querySelector('[data-downloads]')?.parentElement?.getBoundingClientRect()
      if (r && (e.clientX < r.left - 8 || e.clientX > r.right + 8 || e.clientY < r.top - 8 || e.clientY > anchor.y + anchor.height + 8)) onClose()
    }
    const click = (e: MouseEvent): void => {
      if (e.button === 0 && e.clientX >= anchor.x && e.clientX <= anchor.x + anchor.width && e.clientY >= anchor.y && e.clientY <= anchor.y + anchor.height) {
        void invoke('command.run', { id: 'library.open' })
      }
    }
    window.addEventListener('mousedown', click, true)
    window.addEventListener('mousemove', move)
    return () => {
      window.removeEventListener('mousedown', click, true)
      window.removeEventListener('mousemove', move)
    }
  }, [state, onClose])
  return (
    <Popover overlayId={state.overlayId} anchor={state.anchor} width={300} onClose={onClose} placement="above">
      <div className="flex items-center justify-between px-3 py-2.5">
        <span className="text-[12.5px] font-semibold">Downloads</span>
        <button className="text-[11.5px] oa-faint hover:underline" onClick={() => (onClose(), invoke('command.run', { id: 'library.downloads' }))}>
          Show All
        </button>
      </div>
      <div data-downloads className="max-h-80 overflow-y-auto px-1.5 pb-1.5">
        {downloads.length === 0 && <div className="px-2 py-4 text-center text-[12px] oa-faint">No downloads yet</div>}
        {downloads.map((d) => (
          <div key={d.id} {...downloadRow(d)} className="group flex items-center gap-2.5 rounded-[8px] px-2 py-2 hover:bg-[var(--oa-hover)] focus-visible:bg-[var(--oa-hover)]">
            <FileDown size={18} className="shrink-0 oa-dim" />
            <div className="min-w-0 flex-1">
              <div className="truncate text-[12.5px] font-medium">{d.filename}</div>
              {activeDownload(d) ? (
                <DownloadProgress d={d} />
              ) : (
                <div className="text-[11px] oa-faint">{d.state === 'completed' ? formatBytes(d.totalBytes || d.receivedBytes) : d.state}</div>
              )}
            </div>
            <RetryDownload d={d} />
            {d.state === 'progressing' && (
              <button className="oa-icon-btn h-6 w-6" title="Pause" onClick={() => invoke('download.pause', { id: d.id })}>
                <Pause size={12} />
              </button>
            )}
            {(d.state === 'paused' || !!d.canResume && d.state === 'interrupted') && (
              <button className="oa-icon-btn h-6 w-6" title="Resume" onClick={() => invoke('download.resume', { id: d.id })}>
                <Play size={12} />
              </button>
            )}
            {(activeDownload(d)) && (
              <button className="oa-icon-btn h-6 w-6" title="Cancel download" onClick={() => invoke('download.cancel', { id: d.id })}>
                <X size={12} />
              </button>
            )}
            {d.state === 'completed' && (
              <button className="oa-icon-btn h-6 w-6 opacity-0 group-hover:opacity-100 group-focus-within:opacity-100" title="Show in Finder" onClick={() => invoke('download.reveal', { id: d.id })}>
                <FolderOpen size={12} />
              </button>
            )}
          </div>
        ))}
      </div>
    </Popover>
  )
}

type SiteRequest = { icon: typeof Camera; action: string; fill?: boolean }

const SITE_REQUESTS: Record<typeof sitePermissionNames[number], SiteRequest> = {
  camera: { icon: Camera, action: 'access your camera', fill: true },
  microphone: { icon: Mic, action: 'access your microphone', fill: true },
  'camera+microphone': { icon: Camera, action: 'access your camera, microphone', fill: true },
  geolocation: { icon: Navigation, action: 'access your location', fill: true },
  'geolocation-approximate': { icon: Navigation, action: 'access your approximate location', fill: true },
  notifications: { icon: Bell, action: 'send you notifications', fill: true },
  'window-management': { icon: AppWindow, action: 'access your window management' },
  'clipboard-read': { icon: Clipboard, action: 'access your clipboard', fill: true },
  'local-fonts': { icon: ALargeSmall, action: 'access your font' },
  midi: { icon: Piano, action: 'access your MIDI devices' },
  midiSysex: { icon: Piano, action: 'control and reprogram your MIDI devices' },
  'storage-access': { icon: SettingsIcon, action: 'use cookies and site data', fill: true }
}

function SiteRequestCard({ state, origin, request, respond }: { state: OverlayState; origin: string; request: SiteRequest; respond: (allow: boolean, remember: boolean) => void }): React.JSX.Element {
  const { icon: Icon, action, fill } = request
  const sidebar = useStore(s => {
    const win = s.app?.windows[s.windowId]
    return !state.permission?.fromDocumentPip && win && win.kind !== 'little' && s.app?.settings.showUrlInSidebar && (!win.sidebarCollapsed || state.withSidebar)
  })
  const width = useStore(s => {
    const width = s.app?.settings.sidebarWidth ?? 0
    return state.withSidebar ? SIDEBAR_FLOAT + floatingSidebarWidth(width, s.app?.windows[s.windowId]?.kind) : width
  })
  const right = useStore(s => s.app?.settings.sidebarPosition === 'right')
  const present = useIsPresent()
  const reduced = useReducedMotion()
  const requestId = state.permission?.requestId
  const [ready, setReady] = useState<string>()
  useEffect(() => {
    if (!present) return
    // Keep a click that triggered a permission request from also approving it.
    const timer = setTimeout(() => setReady(requestId), 600)
    return () => clearTimeout(timer)
  }, [present, requestId])
  const center = sidebar ? right ? `calc(100vw - ${state.withSidebar ? SIDEBAR_FLOAT + 26 : 26}px)` : `${width - 26}px` : `${(state.anchor?.x ?? 0) + 118}px`
  const left = `clamp(4px, calc(${center} - 118px), 100vw - 240px)`
  const top = sidebar ? state.withSidebar ? '96px' : '91px' : `clamp(18px, ${state.anchor?.y ?? 56}px, 100vh - 228px)`
  const pointer = sidebar ? `clamp(22px, ${center} - ${left}, 100% - 22px)` : '50%'
  const parent = state.permission?.storageParent
  const label = parent ? origin : origin.replace(/^https:\/\//, '')
  const glass = 'light-dark(rgba(251,251,252,0.9),rgba(50,50,54,0.76))'
  const delay = state.withSidebar ? 0.07 : 0.016
  return (
    <div className="absolute inset-0" inert={!present} data-scroll-behind={state.overlayId} onMouseDown={() => respond(false, false)}>
      <ConsentDialog
        aria-labelledby="site-request"
        onMouseDown={(e) => e.stopPropagation()}
        initial={reduced ? false : { opacity: 0, scale: 0.03 }}
        animate={{ opacity: 1, scale: 1 }}
        exit={{ opacity: 0, scale: reduced ? 1 : 0.9, transition: { duration: reduced ? 0 : 0.08, ease: 'easeIn' } }}
        transition={reduced ? { duration: 0 } : { scale: { ...springs.permission, delay }, opacity: { delay, duration: 0.18, ease: 'easeOut' } }}
        className="absolute z-[2] w-[236px] rounded-[20px]"
        style={{
          left, top, background: glass, backdropFilter: 'blur(20px) saturate(125%)', color: 'light-dark(#222,rgba(255,255,255,0.88))',
          boxShadow: 'inset 0 0 0 1px rgba(255,255,255,0.14), 0 0 0 0.5px rgba(0,0,0,0.45), 0 6px 18px rgba(0,0,0,0.24)',
          transformOrigin: `${pointer} ${sidebar ? '-11px' : '0px'}`
        }}
      >
        {sidebar && (
          <svg aria-hidden width="28" height="11" className="absolute -top-[11px] -translate-x-1/2" style={{ left: pointer }}>
            <path d="M0 11C6 11 10 0 14 0S22 11 28 11Z" fill={glass} />
          </svg>
        )}
        <div className="relative overflow-y-auto p-[10px]" style={{ maxHeight: `calc(100vh - ${top} - 8px)` }}>
          <div className="flex items-start gap-[8px]">
            <span className="flex h-[32px] w-[32px] shrink-0 items-center justify-center rounded-full bg-[var(--oa-pill)]"><Icon aria-hidden size={Icon === Camera ? 18 : 16} className={Icon === Camera || Icon === SettingsIcon ? '[&_circle]:fill-[light-dark(#eee,#444448)]' : undefined} fill={fill ? 'currentColor' : 'none'} /></span>
            <div id="site-request" className="w-[168px] min-w-0 text-[14px] font-medium leading-[17px] tracking-[-0.15px] [overflow-wrap:anywhere]">Allow <bdi>{label.startsWith('http://') ? <>http://<wbr />{label.slice(7)}</> : label}</bdi> to {action}{parent && <> on <bdi>{parent}</bdi></>}?</div>
          </div>
          <div className="mt-[16px] flex gap-[8px] text-[14px] font-semibold">
            <button className="h-[32px] flex-1 rounded-[6px] bg-[var(--oa-pill)] hover:brightness-110" onClick={() => respond(false, true)}>Not Now</button>
            <button disabled={!present || !ready || ready !== requestId} className="h-[32px] flex-1 rounded-[6px] bg-[light-dark(rgba(0,0,0,0.1),rgba(255,255,255,0.23))] shadow-[inset_0_1px_rgba(255,255,255,0.2),0_0_0_0.5px_rgba(0,0,0,0.5)] disabled:opacity-50 enabled:hover:brightness-110" onClick={() => respond(true, true)}>Allow</button>
          </div>
        </div>
      </ConsentDialog>
    </div>
  )
}

/** Chrome's permission bubble rows: what the site is asking for. */
const ASK_ROWS: Record<string, { icon: typeof Camera; text: string }[]> = {
  'local-network': [{ icon: Network, text: 'Find and connect to devices on your local network' }],
  'local-network-access': [{ icon: Network, text: 'Find and connect to devices on your local network and apps on this device' }],
  'loopback-network': [{ icon: Monitor, text: 'Connect to apps running on this device' }],
  'idle-detection': [{ icon: Wrench, text: 'Know when you\u2019re actively using this device' }],
  'storage-access': [{ icon: Wrench, text: 'Use cookies and site data you saved on other sites' }],
  'top-level-storage-access': [{ icon: Wrench, text: 'Let embedded content use cookies and data saved on another site' }],
  fileSystem: [{ icon: FileDown, text: 'Access the selected file or folder' }],
  'persistent-storage': [{ icon: FolderOpen, text: 'Keep site data on this device' }],
  'captured-surface-control': [{ icon: Monitor, text: 'Scroll and zoom the tab you’re sharing' }],
  'automatic-fullscreen': [{ icon: Monitor, text: 'Enter full screen without a click' }],
  ar: [{ icon: Camera, text: 'Use augmented reality' }],
  vr: [{ icon: Monitor, text: 'Use virtual reality' }],
  'hand-tracking': [{ icon: Camera, text: 'Track your hand movements' }]
}

/** Chrome's tonal pill buttons. */
const TONAL = 'h-9 w-full rounded-full text-[13px] font-medium transition-colors bg-[light-dark(rgba(11,87,208,0.09),rgba(168,199,250,0.14))] text-[light-dark(#0b57d0,#a8c7fa)] hover:bg-[light-dark(rgba(11,87,208,0.15),rgba(168,199,250,0.22))]'

function promptPosition(anchor: Rect | undefined, width: number): React.CSSProperties {
  const top = `clamp(8px, ${anchor?.y ?? 56}px, 100vh - 328px)`
  return {
    width,
    maxWidth: 'calc(100vw - 16px)',
    left: `clamp(8px, ${anchor?.x ?? 16}px, 100vw - ${width + 8}px)`,
    top,
    maxHeight: `calc(100vh - ${top} - 8px)`,
    overflowY: 'auto',
    overflowWrap: 'anywhere'
  }
}

/** Keep recovery, scoped file requests and the Chrome fallback separate from Arc's two-button site prompt. */
export function PermissionPrompt({ state }: { state: OverlayState }): React.JSX.Element | null {
  const [alwaysOpen, setAlwaysOpen] = useState(false)
  const [error, setError] = useState('')
  const p = state.permission
  if (!p) return null
  const respond = (allow: boolean, remember: boolean): void => void invoke('permission.respond', { requestId: p.requestId, allow, remember })
  const host = hostPortOf(p.origin) || p.origin
  const system = p.system
  const singleUse = requiresStorageContext(p.permission) && !p.storageParent
  const pane = system && { camera: 'Camera', microphone: 'Microphone', location: 'Location Services', notifications: 'Notifications' }[system.target]
  const systemTitle = system?.target === 'notifications' ? 'Notifications for OpenArc' : pane + ' access for OpenArc'
  const request = Object.hasOwn(SITE_REQUESTS, p.permission) ? SITE_REQUESTS[p.permission as keyof typeof SITE_REQUESTS] : undefined
  if (!system && request && !singleUse) return <SiteRequestCard state={state} request={request} origin={p.origin} respond={respond} />
  const external = p.permission.startsWith('openExternal:') ? p.external?.application || p.permission.slice(13) : null
  const handler = p.webProtocol
  const restricted = p.file?.restricted && (p.file.directory ? 'folder' : 'file')
  const rows = p.file && !p.file.restricted ? [{ icon: p.file.directory ? FolderOpen : FileDown, text: (p.file.readOnly ? 'Read ' : 'Read and edit ') + (p.file.directory ? 'the folder ' : 'the file ') + '“' + p.file.name + '”' }] : ASK_ROWS[p.permission] ?? [{ icon: Wrench, text: `Use ${p.permission}` }]
  return (
    <div className="absolute inset-0" data-scroll-behind={state.overlayId} onMouseDown={() => respond(false, false)}>
      <ConsentDialog
        aria-labelledby="permission-heading"
        aria-describedby="permission-description"
        onMouseDown={(e) => e.stopPropagation()}
        initial={{ opacity: 0, y: -6, scale: 0.97 }}
        animate={{ opacity: 1, y: 0, scale: 1 }}
        exit={{ opacity: 0 }}
        transition={eases.popover}
        className="absolute rounded-[16px] p-4"
        style={{ ...promptPosition(state.anchor, 320), background: 'var(--oa-overlay-bg)', border: '1px solid var(--oa-overlay-border)', boxShadow: '0 12px 36px rgba(0,0,0,0.3)', transformOrigin: 'top left' }}
      >
        <div className="mb-2.5 flex items-start gap-2">
          <div id="permission-heading" className="min-w-0 flex-1 text-[14px] font-semibold leading-[19px]" style={{ color: 'var(--oa-text)' }}>
            {handler ? <span className="break-words">Open <bdi>{handler.scheme}</bdi> links with this site?</span> : restricted ? `Can’t open this ${restricted}` : system ? systemTitle : external ? <span className="break-words">Open <bdi>{external}</bdi>?</span> : `${host} wants to`}
          </div>
          <button className="oa-icon-btn -mr-1.5 -mt-1 h-7 w-7" title="Close" onClick={() => respond(false, false)}>
            <X size={15} />
          </button>
        </div>
        {system ? (
          <div className="flex flex-col gap-2 text-[12.5px] leading-[17px]" style={{ color: 'var(--oa-text)' }}>
            <p id="permission-description"><bdi>{host}</bdi> has your permission. {system.status === 'restricted'
              ? 'Access is restricted on this Mac. Contact your administrator.'
              : system.status === 'disabled' ? 'Turn on Location Services for this Mac and allow OpenArc.'
              : system.status === 'unavailable' ? 'OpenArc couldn’t verify access. Check System Settings and retry.'
              : system.target === 'notifications' ? 'In System Settings, choose Notifications → OpenArc and turn on Allow Notifications.'
              : <>Allow OpenArc in System Settings → Privacy &amp; Security → {pane}.</>}</p>
            {system.status !== 'restricted' && (
              <>
                <button className={TONAL} onClick={() => invoke('browser.openSystem', { target: system.target }).catch(() => setError('Open System Settings manually.'))}>Open System Settings</button>
                <p className="oa-dim">If macOS asks for a restart, save your work first. Restarting ends calls and closes Incognito windows.</p>
                <button className={TONAL} onClick={() => invoke('browser.relaunch').catch(() => setError('Quit and reopen OpenArc to restart.'))}>Restart OpenArc</button>
              </>
            )}
            {error && <p role="alert">{error}</p>}
            <div className="flex gap-2">
              <button className={TONAL} onClick={() => respond(false, false)}>Cancel</button>
              <button className={TONAL} onClick={() => respond(true, false)}>Retry</button>
            </div>
          </div>
        ) : restricted ? (
          <div className="flex flex-col gap-2">
            <p id="permission-description" className="mb-1.5 text-[12.5px] leading-[17px] oa-dim">
              <bdi>{host}</bdi> can’t open {p.file?.directory ? 'this folder' : 'files in this folder'} because it contains system files.
            </p>
            <button className={TONAL} onClick={() => respond(true, false)}>Choose a different {restricted}</button>
            <button className={TONAL} onClick={() => respond(false, false)}>Cancel</button>
          </div>
        ) : handler ? (
          <>
            <p id="permission-description" className="mb-3 break-words text-[12.5px] leading-[17px] oa-dim">
              <bdi>{p.origin}</bdi> will receive the full contents of these links when you open them in this profile.
              {handler.previousOrigin && <> This replaces the current handler at <bdi>{handler.previousOrigin}</bdi>.</>}
            </p>
            <div className="flex gap-2">
              <button className={TONAL} onClick={() => respond(false, true)}>Block</button>
              <button className={TONAL} onClick={() => respond(true, true)}>{handler.previousOrigin ? 'Replace' : 'Allow'}</button>
            </div>
          </>
        ) : external ? (
          <>
            <div id="permission-description" className="mb-3 break-words text-[12.5px] leading-[17px] oa-dim">
              {p.external?.typed ? <>Open this <bdi>{p.permission.slice(13)}</bdi> link in the application?</> : <><bdi>{p.origin}</bdi> wants to open this application.</>}
            </div>
            {p.external?.canRemember !== false && (
              <label className="mb-3.5 flex items-center gap-2 text-[12.5px]" style={{ color: 'var(--oa-text)' }}>
                <input type="checkbox" checked={alwaysOpen} onChange={(e) => setAlwaysOpen(e.target.checked)} />
                <span className="min-w-0 break-words">Always allow <bdi>{host}</bdi> to open links of this type</span>
              </label>
            )}
            <div className="flex gap-2">
              <button className={TONAL} onClick={() => respond(false, false)}>
                Cancel
              </button>
              <button className="h-9 w-full min-w-0 truncate rounded-full px-2 text-[13px] font-medium" title={`Open ${external}`} style={{ background: 'light-dark(#0b57d0, #a8c7fa)', color: 'light-dark(#fff, #062e6f)' }} onClick={() => respond(true, p.external?.canRemember !== false && alwaysOpen)}>
                Open <bdi>{external}</bdi>
              </button>
            </div>
          </>
        ) : (
          <>
            <div id="permission-description" className="flex flex-col gap-2">
              {rows.map((r) => (
                <div key={r.text} className="flex items-center gap-2.5 text-[13px]" style={{ color: 'var(--oa-text)' }}>
                  <r.icon size={17} className="shrink-0 oa-dim" />
                  {r.text}
                </div>
              ))}
              {p.storageParent && (
                <p className="break-words text-[12.5px] leading-[17px] oa-dim">This choice applies to <bdi>{p.origin}</bdi> on <bdi>{p.storageParent}</bdi>.</p>
              )}
              {singleUse && <p className="text-[12.5px] leading-[17px] oa-dim">OpenArc can’t identify the other site. Approval applies only to this request.</p>}
            </div>
            {(p.permission === 'local-network' || p.permission === 'local-network-access') && (
              <p className="mt-3 text-[12.5px] leading-[17px] oa-dim">If macOS blocks access, allow OpenArc in System Settings → Privacy &amp; Security → Local Network.</p>
            )}
            <div className="mt-4 flex gap-2">
              <button className={TONAL} onClick={() => respond(false, p.permission !== 'fileSystem')}>
                {p.permission === 'fileSystem' ? 'Cancel' : 'Block'}
              </button>
              <button className={TONAL} onClick={() => respond(true, p.permission !== 'fileSystem' && !singleUse)}>
                {singleUse ? 'Allow once' : 'Allow'}
              </button>
            </div>
          </>
        )}
      </ConsentDialog>
    </div>
  )
}

/**
 * The offer to save an address or a card a form held. Arc asks in a dialog of its own; the two sentences are Arc's.
 */
export function AutofillSaveSheet({ state }: { state: OverlayState }): React.JSX.Element | null {
  const offer = state.autofillSave
  if (!offer) return null
  const respond = (save: boolean): void => void invoke('autofill.respondSave', { requestId: offer.requestId, save })
  const card = offer.kind === 'card'
  const password = offer.kind === 'password'
  const Icon = password ? KeyRound : card ? CreditCard : MapPin
  return (
    <div className="absolute inset-0 flex items-center justify-center" style={{ background: 'rgba(0,0,0,0.22)' }} onMouseDown={() => respond(false)}>
      <ConsentDialog aria-labelledby="autofill-heading" aria-describedby="autofill-description" initial={{ opacity: 0, y: -6, scale: 0.97 }} animate={{ opacity: 1, y: 0, scale: 1 }} exit={{ opacity: 0, scale: 0.98 }} transition={eases.popover} className="oa-card max-h-[calc(100vh-16px)] w-[360px] overflow-y-auto rounded-[18px] p-5" style={SITE_CARD} onMouseDown={(e) => e.stopPropagation()}>
        <div className="mb-3 flex items-center gap-3">
          <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-full" style={{ background: 'var(--oa-accent)', color: 'var(--oa-accent-text)' }}>
            <Icon size={19} strokeWidth={2} />
          </span>
          <div className="min-w-0 flex-1">
            <div id="autofill-heading" className="truncate text-[14.5px] font-semibold" style={{ color: 'var(--oa-text)' }}>
              {password ? offer.update ? 'Update this password?' : 'Save this password?' : card ? 'Save this card?' : offer.update ? 'Update this address?' : 'Save this address?'}
            </div>
            <div id="autofill-description" className="text-[12px] leading-[16px] oa-dim">{password ? 'Confirm with Touch ID or your Mac password to store this login.' : card ? 'That way, it can be auto-filled next time.' : 'Saved addresses will appear in auto-fill next time you order something.'}</div>
          </div>
        </div>
        <div className="mb-3.5 rounded-[12px] px-3 py-2.5" style={{ background: 'var(--oa-pill)' }}>
          {offer.lines.map((line, i) => (
            <div key={i} className={`truncate text-[13px] ${i === 0 ? 'font-semibold' : 'oa-dim'}`} style={i === 0 ? { color: 'var(--oa-text)' } : undefined}>
              {line}
            </div>
          ))}
        </div>
        <div className="flex gap-2">
          <button className={`flex h-9 flex-1 items-center justify-center rounded-[10px] text-[13px] ${FILL}`} style={{ color: 'var(--oa-text)' }} onClick={() => respond(false)}>
            Not Now
          </button>
          <button className="flex h-9 flex-1 items-center justify-center rounded-[10px] text-[13px] font-medium" style={{ background: 'var(--oa-accent)', color: 'var(--oa-accent-text)' }} onClick={() => respond(true)}>
            {offer.update ? 'Update' : 'Save'}
          </button>
        </div>
      </ConsentDialog>
    </div>
  )
}

/**
 * Arc's translate bubble, measured in Arc (9 Dec 2026): a 236 pt popover with a 20 pt corner and an arrow under the
 * middle of the line that opened it, "Aa" in a 32 pt circle beside the question, then Options and the action, 104 x 32 each.
 * Arc's is a system popover of blurred glass; a view above the page has nothing to blur, so this one is the same tint, opaque.
 * Options is a native menu (translate.menu).
 */
const BUBBLE = { width: 236, arrowWidth: 26, arrowHeight: 11, drop: 11.5 }
/** Over Arc's default dark theme the glass measured (76,76,94) on a sidebar of (37,37,54): 26% white over --oa-bg, the sidebar's colour with nothing showing through. The light value is a guess. */
const BUBBLE_FILL = 'linear-gradient(light-dark(rgba(255,255,255,0.86), rgba(255,255,255,0.26)), light-dark(rgba(255,255,255,0.86), rgba(255,255,255,0.26))), var(--oa-bg)'
const BUBBLE_ARROW = 'M0 11C3 11 4.5 9.8 6 8.3L11.3 3Q13 1.3 14.7 3L20 8.3C21.5 9.8 23 11 26 11Z'
const BUBBLE_EDGE = 'light-dark(rgba(0,0,0,0.12), rgba(255,255,255,0.1))'

export function TranslatePopover({ state, onClose }: { state: OverlayState; onClose: () => void }): React.JSX.Element | null {
  const anchor = usePopoverLayout(state.anchor)
  const { inert, ...entrance } = usePopoverMotion(!!anchor)
  const translate = useStore((s) => (state.tabId ? s.app?.tabs[state.tabId]?.translate : undefined))
  // The offer went (the page left, or the site was set to never): nothing to show.
  useEffect(() => {
    if (!translate && useStore.getState().overlay === state) onClose()
  }, [translate, onClose, state])
  if (!translate || !state.tabId) return null
  const tabId = state.tabId
  const done = translate.state === 'translated'
  const busy = translate.state === 'translating'
  const act = (): void => {
    void invoke(done ? 'translate.revert' : 'translate.run', { overlayId: state.overlayId, tabId })
    onClose()
  }
  const left = anchor?.left(BUBBLE.width) ?? '8px'
  const top = anchor?.below(BUBBLE.drop) ?? '60px'
  const arrow = anchor ? `clamp(20px, ${anchor.center} - ${left}, ${BUBBLE.width - 20}px)` : `${BUBBLE.width / 2}px`
  const label = 'flex h-[32px] flex-1 items-center justify-center rounded-[7px] text-[14px] font-[550]'
  return (
    <div className="absolute inset-0" inert={inert} data-scroll-behind={state.overlayId} onMouseDown={onClose}>
      <motion.div
        {...entrance}
        className="absolute z-[2]"
        style={{ left, top, width: BUBBLE.width, transformOrigin: `${arrow} ${-BUBBLE.arrowHeight}px`, filter: `drop-shadow(0 8px 20px rgba(0,0,0,0.28)) drop-shadow(0 0 0.5px ${BUBBLE_EDGE})` }}
        onMouseDown={(e) => e.stopPropagation()}
      >
        <div className="absolute" style={{ left: `calc(${arrow} - ${BUBBLE.arrowWidth / 2}px)`, top: -BUBBLE.arrowHeight + 0.5, width: BUBBLE.arrowWidth, height: BUBBLE.arrowHeight, background: BUBBLE_FILL, clipPath: `path('${BUBBLE_ARROW}')` }} />
        <div className="rounded-[20px] p-[10px]" style={{ background: BUBBLE_FILL, color: 'light-dark(rgba(0,0,0,0.75), rgba(255,255,255,0.67))' }}>
          <div className="flex min-h-[32px] items-center gap-[8px]">
            <span className="flex h-[32px] w-[32px] shrink-0 items-center justify-center rounded-full text-[14px] font-semibold tracking-[-0.2px]" style={{ background: 'light-dark(rgba(0,0,0,0.06), rgba(255,255,255,0.07))' }}>
              Aa
            </span>
            <span className="min-w-0 text-[14px] leading-[17px]" style={{ textWrap: 'pretty' }}>
              {done ? `Translated from ${translate.source ? translateLanguageName(translate.source) : 'another language'}.` : `Translate this page to ${translateLanguageName(translate.target)}?`}
            </span>
          </div>
          <div className="mt-[16px] flex gap-[8px]">
            <button className={label} style={{ background: 'light-dark(rgba(0,0,0,0.05), rgba(255,255,255,0.05))' }} onClick={() => void invoke('translate.menu', { overlayId: state.overlayId, tabId })}>
              Options
            </button>
            <button
              className={label}
              style={{
                background: 'light-dark(linear-gradient(rgba(0,0,0,0.12), rgba(0,0,0,0.15)), linear-gradient(rgba(255,255,255,0.23), rgba(255,255,255,0.19)))',
                boxShadow: 'inset 0 0.5px 0 light-dark(rgba(255,255,255,0.5), rgba(255,255,255,0.3)), inset 0 0 0 0.5px light-dark(rgba(0,0,0,0.1), rgba(255,255,255,0.16))',
                color: 'light-dark(rgba(0,0,0,0.8), rgba(255,255,255,0.72))',
                opacity: busy ? 0.6 : 1
              }}
              disabled={busy}
              onClick={act}
            >
              {done ? 'Use Original' : 'Translate'}
            </button>
          </div>
        </div>
      </motion.div>
    </div>
  )
}

export { ScreenSharePicker } from './ScreenSharePicker'

export function RenameDialog({ state, onClose }: { state: OverlayState; onClose: () => void }): React.JSX.Element {
  const tab = useStore((s) => (state.tabId ? s.app?.tabs[state.tabId] : undefined))
  const folder = useStore((s) => (state.folderId ? s.app?.folders[state.folderId] : undefined))
  const space = useStore(s => state.spaceId ? s.app?.spaces.find(sp => sp.id === state.spaceId) : undefined)
  const [initial] = useState(tab ? tab.customTitle ?? tab.title : folder?.name ?? space?.name ?? '')
  const [value, setValue] = useState(initial)
  const save = (): void => {
    if (tab) {
      // Saving the page's own title would stop it from following the page.
      if (value !== initial) invoke('tab.rename', { tabId: tab.id, title: value })
    } else if (folder) invoke('folder.rename', { folderId: folder.id, name: value })
    else if (space && value.trim() && value.trim() !== space.name) invoke('space.update', { spaceId: space.id, name: value.trim() })
    onClose()
  }
  return (
    <Popover width={360} onClose={onClose} placement="center">
      <div className="p-3">
        <div className="mb-2 text-[12px] font-semibold oa-dim">{state.tabId ? 'Rename Tab' : state.spaceId ? 'Rename Space' : 'Rename Folder'}</div>
        <input
          autoFocus
          value={value}
          onFocus={(e) => e.target.select()}
          onChange={(e) => setValue(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && !e.repeat && !e.nativeEvent.isComposing && e.keyCode !== 229) save()
          }}
          className="w-full rounded-[8px] px-3 py-2 text-[14px] outline-none"
          style={{ background: 'var(--oa-pill)', color: 'var(--oa-text)' }}
        />
      </div>
    </Popover>
  )
}

const CHOOSER_TEXT: Record<DeviceKind, string> = {
  bluetooth: 'wants to pair with a Bluetooth device',
  hid: 'wants to connect to a HID device',
  serial: 'wants to connect to a serial port',
  usb: 'wants to connect'
}

export function DeviceChooser({ state }: { state: OverlayState }): React.JSX.Element | null {
  const [selected, setSelected] = useState<string | null>(null)
  const c = state.chooser
  const selectedIndex = c?.devices.findIndex(d => d.id === selected) ?? -1
  useEffect(() => {
    if (selected && selectedIndex < 0) setSelected(null)
    // An unselected row or Bluetooth's empty-list action can disappear while focused.
    if (c && (document.activeElement === document.body || document.activeElement?.matches(':disabled'))) {
      document.getElementById('device-cancel-' + c.requestId)?.focus()
    }
  }, [selectedIndex, selected, c])
  if (!c) return null
  const choose = (deviceId: string | null): void => void invoke('device.choose', { requestId: c.requestId, deviceId })
  const help = (): void => {
    choose(null)
    invoke('tab.new', { url: 'openarc://browser-settings/privacy/content/' + c.kind })
  }
  const onKey = (e: React.KeyboardEvent<HTMLDivElement>): void => {
    if (!c.devices.length || e.metaKey || e.altKey || e.ctrlKey || e.nativeEvent.isComposing || !['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(e.key)) return
    e.preventDefault()
    const rows = e.currentTarget.querySelectorAll<HTMLButtonElement>('button[aria-pressed]')
    const last = rows.length - 1
    const focused = [...rows].findIndex(row => row === document.activeElement)
    const start = focused < 0 ? selectedIndex : focused
    const index = e.key === 'Home' ? 0 : e.key === 'End' ? last : e.key === 'ArrowDown' ? Math.min(last, start + 1) : start < 0 ? last : Math.max(0, start - 1)
    setSelected(c.devices[index].id)
    rows[index].focus()
  }
  const action = 'h-[36px] w-[85px] rounded-full text-[13px] font-medium enabled:hover:brightness-110'
  return (
    <div className="absolute inset-0 flex items-start justify-center bg-black/10 px-[8px] pt-[50px]" onMouseDown={() => choose(null)}>
      <ConsentDialog
        aria-labelledby="device-heading"
        initial={{ opacity: 0, y: -6, scale: 0.97 }}
        animate={{ opacity: 1, y: 0, scale: 1 }}
        exit={{ opacity: 0 }}
        transition={eases.popover}
        onMouseDown={e => e.stopPropagation()}
        onKeyDown={onKey}
        className="oa-device-chooser flex w-[448px] max-w-full flex-col overflow-y-auto rounded-[12px] p-[20px] [&_button:focus-visible]:outline-2 [&_button:focus-visible]:-outline-offset-2 [&_button:focus-visible]:outline-[light-dark(#0b57d0,#bbd2f8)]"
        style={{ colorScheme: 'light dark', background: 'light-dark(#fff,#292929)', color: 'light-dark(#1f1f1f,#e9e9e9)', maxHeight: 'calc(100vh - 58px)', boxShadow: '0 5px 18px rgba(0,0,0,0.25)' }}
      >
        <h2 id="device-heading" className="text-[16px] font-semibold leading-[24px] tracking-[0.1px] [overflow-wrap:anywhere]"><bdi>{c.origin}</bdi> {CHOOSER_TEXT[c.kind]}</h2>
        <div className="oa-scroll mt-[16px] mb-[24px] h-[280px] min-h-[100px] overflow-y-auto overscroll-contain text-[12px] font-medium leading-[20px]" style={{ border: c.devices.length ? '1px solid light-dark(#c4c7c5,#a0a2a0)' : undefined }}>
          {!c.devices.length ? (
            <div className="flex h-full flex-col items-center justify-center gap-[8px]">
              {c.kind === 'bluetooth' ? (
                <>
                  <div role="status" className="flex items-center gap-[8px]"><Loader2 size={13} className="oa-spin" />Searching for devices…</div>
                  <button className="text-[light-dark(#0b57d0,#bbd2f8)]" onClick={() => invoke('browser.openSystem', { target: 'bluetooth' })}>Check Bluetooth access in System Settings</button>
                </>
              ) : <span role="status">No compatible devices found.</span>}
            </div>
          ) : c.devices.map((d, index) => (
            <button
              key={d.id}
              title={d.name}
              aria-pressed={selected === d.id}
              tabIndex={Math.max(0, selectedIndex) === index ? 0 : -1}
              className="flex h-[38px] w-full items-center px-[12px] text-left even:bg-[light-dark(#f1f3f4,#383838)] hover:bg-[light-dark(#0001,#fff1)]"
              style={{ background: selected === d.id ? 'light-dark(#d3e3fd,#245c86)' : undefined }}
              onClick={() => setSelected(d.id)}
              onDoubleClick={() => choose(d.id)}
              onKeyDown={e => {
                if (e.key !== 'Enter') return
                e.preventDefault()
                if (e.repeat || e.nativeEvent.isComposing || e.keyCode === 229) return
                if (selected === d.id) choose(d.id)
                else setSelected(d.id)
              }}
            >
              <bdi className="truncate">{d.name}</bdi>
            </button>
          ))}
        </div>
        <div className="flex shrink-0 items-center gap-[8px]">
          <button title="Learn more" aria-label="Learn more" className="mr-auto grid size-[28px] place-items-center rounded-full hover:bg-[light-dark(#0001,#fff1)]" onClick={help}>
            <span aria-hidden="true" className="grid size-[16px] place-items-center rounded-full border-2 text-[12px] font-bold leading-none text-[light-dark(#444746,#c7c7c7)]">?</span>
          </button>
          <button id={'device-cancel-' + c.requestId} autoFocus className={action} style={{ background: 'light-dark(#d3e3fd,#245c86)', color: 'light-dark(#041e49,#d3e3fd)' }} onClick={() => choose(null)}>Cancel</button>
          <button
            className={action + ' bg-[light-dark(#0b57d0,#bbd2f8)] text-[light-dark(#fff,#173e7e)] disabled:bg-[light-dark(#e3e3e3,#363636)] disabled:text-[light-dark(#747775,#777)]'}
            disabled={selectedIndex < 0}
            onClick={() => choose(selected)}
          >
            {c.kind === 'bluetooth' ? 'Pair' : 'Connect'}
          </button>
        </div>
      </ConsentDialog>
    </div>
  )
}

/** Built-in Touch ID passkey creation and sign-in sheet. */
export function PasskeySheet({ state }: { state: OverlayState }): React.JSX.Element | null {
  const p = state.passkey
  const [selected, setSelected] = useState<string | undefined>(() => p?.candidates?.[0]?.id)

  if (!p) return null
  const privateSave = p.mode === 'create' && p.incognito
  const cancel = (): void => void invoke('passkey.respond', { requestId: p.requestId, action: 'cancel' })
  const approve = (credId?: string): void => void invoke('passkey.respond', { requestId: p.requestId, action: privateSave ? 'saveInIncognito' : 'approve', credentialId: credId ?? selected })

  return (
    <div className="absolute inset-0 flex items-center justify-center" style={{ background: 'rgba(0,0,0,0.22)' }} onMouseDown={cancel}>
      <ConsentDialog
        aria-labelledby="passkey-heading"
        aria-describedby="passkey-description"
        aria-busy={!!p.verifying}
        initial={{ opacity: 0, y: -6, scale: 0.97 }}
        animate={{ opacity: 1, y: 0, scale: 1 }}
        exit={{ opacity: 0, scale: 0.98 }}
        transition={eases.popover}
        className="oa-card max-h-[calc(100vh-16px)] w-[360px] overflow-y-auto rounded-[18px] p-5"
        style={SITE_CARD}
        onMouseDown={(e) => e.stopPropagation()}
      >
        <div className="mb-3 flex items-center gap-3">
          <span
            className="flex h-10 w-10 shrink-0 items-center justify-center rounded-full"
            style={{ background: 'var(--oa-accent)', color: 'var(--oa-accent-text)' }}
          >
            <KeyRound size={19} strokeWidth={2} />
          </span>
          <div className="min-w-0 flex-1">
            <div id="passkey-heading" className="text-[14.5px] font-semibold [overflow-wrap:anywhere]" style={{ color: 'var(--oa-text)' }}>
              {p.mode === 'create' ? `Create passkey for ${p.rpId}` : `Sign in to ${p.rpId}`}
            </div>
            <div id="passkey-description" className="text-[12px] oa-dim">
              {privateSave ? 'OpenArc will keep this passkey on this Mac after you close all Incognito windows.' : p.mode === 'create' ? 'Saved securely in OpenArc on this Mac' : 'Use a passkey saved in OpenArc'}
            </div>
          </div>
        </div>

        {p.mode === 'create' ? (
          <div className="mb-3.5 rounded-[12px] px-3 py-2.5" style={{ background: 'var(--oa-pill)' }}>
            <div className="truncate text-[13px] font-semibold" style={{ color: 'var(--oa-text)' }}>
              {p.userDisplayName || p.userName || p.rpName}
            </div>
            {p.userDisplayName && p.userName && p.userName !== p.userDisplayName && <div className="truncate text-[12px] oa-dim">{p.userName}</div>}
          </div>
        ) : (
          <div className="oa-scroll mb-3.5 flex max-h-[180px] flex-col gap-1 overflow-y-auto rounded-[12px] p-1.5" style={{ background: 'var(--oa-pill)' }}>
            {(p.candidates ?? []).map((c) => {
              const active = c.id === selected
              return (
                <button
                  key={c.id}
                  aria-pressed={active}
                  disabled={p.verifying}
                  className="flex w-full items-center justify-between gap-2 rounded-[9px] px-2.5 py-2 text-left transition-colors"
                  style={active ? { background: 'color-mix(in srgb, var(--oa-accent) 22%, transparent)', boxShadow: 'inset 0 0 0 1px var(--oa-accent)' } : undefined}
                  onClick={() => setSelected(c.id)}
                  onDoubleClick={() => approve(c.id)}
                >
                  <div className="min-w-0 flex-1">
                    <div className="truncate text-[13px] font-semibold" style={{ color: 'var(--oa-text)' }}>
                      {c.userDisplayName || c.userName || 'Passkey'}
                    </div>
                    {c.userDisplayName && c.userName && c.userName !== c.userDisplayName && <div className="truncate text-[11.5px] oa-dim">{c.userName}</div>}
                  </div>
                  {active && <Check size={15} className="shrink-0" style={{ color: 'light-dark(var(--oa-accent), color-mix(in srgb, var(--oa-accent) 45%, white))' }} />}
                </button>
              )
            })}
          </div>
        )}

        {p.error && (
          <div role="alert" className="mb-3 rounded-[9px] px-3 py-2 text-[12px]" style={{ background: 'rgba(255,59,48,0.14)', color: 'light-dark(#c62828, #ff8a80)' }}>
            {p.error}
          </div>
        )}

        <div className="flex gap-2">
          <button
            disabled={p.verifying}
            className="h-9 flex-1 rounded-[10px] text-[13px] font-medium transition-colors disabled:opacity-50"
            style={{ background: 'var(--oa-pill)', color: 'var(--oa-text)' }}
            onClick={cancel}
          >
            Cancel
          </button>
          <button
            disabled={p.verifying}
            className="flex h-9 flex-[1.5] items-center justify-center gap-1.5 rounded-[10px] text-[13px] font-semibold transition-opacity disabled:opacity-70"
            style={{ background: 'var(--oa-accent)', color: 'var(--oa-accent-text)' }}
            onClick={() => approve()}
          >
            {p.verifying ? (
              <>
                <Loader2 size={14} className="oa-spin" /> Waiting for Touch ID…
              </>
            ) : p.touchIdAvailable ? (
              <>
                <Fingerprint size={15} /> {privateSave ? 'Save with Touch ID' : 'Continue with Touch ID'}
              </>
            ) : (
              privateSave ? 'Save' : 'Continue'
            )}
          </button>
        </div>
      </ConsentDialog>
    </div>
  )
}
