import { useContext, useEffect, useMemo, useRef, useState } from 'react'
import {
  Activity,
  AppWindow,
  Bell,
  Bluetooth,
  Box,
  Cable,
  Cast,
  ChevronDown,
  Clipboard,
  CodeXml,
  Cookie,
  CreditCard,
  Database,
  FileDown,
  FilePenLine,
  FileText,
  Fullscreen,
  Glasses,
  Hand,
  Image,
  Keyboard,
  Lock,
  MapPin,
  Mic,
  Monitor,
  Network,
  Piano,
  PictureInPicture2,
  Radio,
  RefreshCw,
  ShieldCheck,
  SlidersHorizontal,
  SquareArrowOutUpRight,
  Sun,
  Trash2,
  Type,
  Usb,
  Video,
  Volume2,
  type LucideIcon
} from 'lucide-react'
import type { ActionPayload, ActionResult } from '@shared/actions'
import type { ClearRange, Settings, SiteDataEntry, SitePermissionEntry } from '@shared/types'
import { registrableDomain } from '@shared/domains'
import { validDnsServer } from '@shared/networkPreferences'
import { requiresStorageContext, storageAccessParent } from '@shared/storageAccess'
import { siteSettingsOrigin } from '@shared/urls'
import { Favicon } from '../../../components/Favicon'
import { invoke } from '../../../lib/api'
import { useStore } from '../../../lib/store'
import { ProtocolHandlerRow, useWebProtocols, WebProtocolHandlers } from './WebProtocolHandlers'
import { cookieProtection, CookiesSubpage } from './Cookies'
import { OnDevice } from './OnDevice'
import { ThreatProtection } from './ThreatProtection'
import { ZoomLevels, ZoomLevelsRow } from './ZoomLevels'
import {
  Button,
  CardHeading,
  Checkbox,
  DeleteDialog,
  Dialog,
  Empty,
  Group,
  IconButton,
  Note,
  Query,
  RadioGroup,
  Row,
  SEP,
  Select,
  set,
  Subpage,
  TextField,
  ToggleRow,
  plural,
  useNetworkEdit,
  type PageProps
} from './kit'

const SECTION = 'Privacy and security'

interface PermissionMeta {
  key: string
  path: string
  label: string
  icon: LucideIcon
  desc: string
  ask: string
  block: string
  allowed: string
  blocked: string
  /** Saved keys controlled by this category's default. */
  keys: string[]
  mode?: 'allow' | 'device'
}

const perm = (key: string, path: string, label: string, icon: LucideIcon, desc: string, ask: string, block: string, allowed: string, blocked: string, keys = [key]): PermissionMeta => ({
  key,
  path,
  label,
  icon,
  desc,
  ask,
  block,
  allowed,
  blocked,
  keys
})

const PERMISSIONS: PermissionMeta[] = [
  perm(
    'geolocation',
    'location',
    'Location',
    MapPin,
    'Sites usually use your location for relevant features or info, like local news or nearby shops',
    'Sites can ask for your location',
    'Don’t allow sites to see your location',
    'Allowed to see your location',
    'Not allowed to see your location',
    ['geolocation', 'geolocation-approximate']
  ),
  perm(
    'camera',
    'camera',
    'Camera',
    Video,
    'Sites usually use your camera for communication features, like video chatting',
    'Sites can ask to use your camera',
    'Don’t allow sites to use your camera',
    'Allowed to use your camera',
    'Not allowed to use your camera'
  ),
  perm(
    'microphone',
    'microphone',
    'Microphone',
    Mic,
    'Sites usually use your microphone for communication features, like video chatting',
    'Sites can ask to use your microphone',
    'Don’t allow sites to use your microphone',
    'Allowed to use your microphone',
    'Not allowed to use your microphone'
  ),
  perm(
    'notifications',
    'notifications',
    'Notifications',
    Bell,
    'Keep the site open for notifications. This build has no service configured for background Web Push.',
    'Sites can ask to send notifications',
    'Don’t allow sites to send notifications',
    'Allowed to send notifications',
    'Not allowed to send notifications'
  )
]

function feature(key: string, path: string, label: string, icon: LucideIcon, action: string, desc: string, mode?: PermissionMeta['mode']): PermissionMeta {
  const ask = mode === 'allow' ? `Sites can ${action}` : `Sites can ask to ${action}`
  return { ...perm(key, path, label, icon, desc, ask, `Don’t allow sites to ${action}`, `Allowed to ${action}`, `Not allowed to ${action}`), mode }
}

const MORE_PERMISSIONS: PermissionMeta[] = [
  feature('local-network', 'localNetwork', 'Local network', Network, 'connect to devices on your local network', 'A site may need to find nearby printers, TVs or other devices on your network.'),
  feature('loopback-network', 'loopbackNetwork', 'Apps on this device', Monitor, 'connect to apps on this device', 'Sites can use loopback connections to communicate with local apps and development servers.'),
  feature('local-network-access', 'localNetworkAccess', 'Local network and apps (legacy)', Network, 'connect to local devices and apps', 'This older permission covers both local network and loopback connections in one request.'),
  feature('local-fonts', 'localFonts', 'Local fonts', Type, 'use fonts installed on this device', 'Design tools can use your installed fonts to display and edit documents.'),
  feature('fileSystem', 'fileSystem', 'File access', FilePenLine, 'access files and folders you choose', 'Web editors may need permission to read or save changes to selected files.'),
  feature('bluetooth', 'bluetooth', 'Bluetooth devices', Bluetooth, 'connect to Bluetooth devices', 'Choose a nearby device to connect it to a site.', 'device'),
  feature('usb', 'usb', 'USB devices', Usb, 'connect to USB devices', 'Choose a USB device to connect it to a site.', 'device'),
  feature('hid', 'hid', 'HID devices', Keyboard, 'connect to HID devices', 'Sites can use compatible input devices such as game controllers.', 'device'),
  feature('serial', 'serial', 'Serial ports', Cable, 'connect to serial ports', 'Choose a serial port to communicate with a device such as a development board.', 'device'),
  feature('midi', 'midi', 'MIDI devices', Piano, 'use MIDI devices', 'Music apps can send and receive MIDI messages. Reprogramming devices requires separate permission.'),
  perm(
    'midiSysex',
    'midiDevices',
    'MIDI device control and reprogramming (SysEx)',
    Piano,
    'Sites usually connect to MIDI devices for features like creating and editing music',
    'Sites can ask to control and reprogram your MIDI devices',
    'Don’t allow sites to control and reprogram your MIDI devices',
    'Allowed to control and reprogram your MIDI devices',
    'Not allowed to control and reprogram your MIDI devices'
  ),
  perm(
    'clipboard-read',
    'clipboard',
    'Clipboard',
    Clipboard,
    'Sites usually see your clipboard for features like keeping the formatting of text that you copied',
    'Sites can ask to see text and images on your clipboard',
    'Don’t allow sites to see text and images on your clipboard',
    'Allowed to see your clipboard',
    'Not allowed to see your clipboard'
  ),
  perm(
    'idle-detection',
    'idleDetection',
    'Your device use',
    Activity,
    'Sites usually detect when you’re actively using your device to set your availability on chat apps',
    'Sites can ask to know when you’re actively using your device',
    'Don’t allow sites to know when you’re actively using your device',
    'Allowed to know when you’re actively using your device',
    'Not allowed to know when you’re actively using your device'
  ),
  perm(
    'window-management',
    'windowManagement',
    'Window management',
    AppWindow,
    'Sites usually open and place windows on all your displays, for example for presentations',
    'Sites can ask to manage windows on all your displays',
    'Don’t allow sites to manage windows on all your displays',
    'Allowed to manage windows on all your displays',
    'Not allowed to manage windows on all your displays'
  ),
  perm(
    'storage-access',
    'storageAccess',
    'Embedded content',
    Database,
    'Sites you visit can embed content from other sites, which may ask to use info they’ve saved about you',
    'Sites can ask to use info they’ve saved about you',
    'Don’t allow sites to use info they’ve saved about you',
    'Allowed to use info they’ve saved about you',
    'Not allowed to use info they’ve saved about you'
  ),
  feature('persistent-storage', 'persistentStorage', 'Persistent storage', Database, 'keep data on this device', 'Sites can ask to preserve offline data when storage space runs low. You can still delete the data.'),
  feature('captured-surface-control', 'capturedSurfaceControl', 'Shared tab control', Cast, 'adjust a shared tab', 'A video call may offer controls to scroll or zoom a tab you are sharing.'),
  feature('automatic-fullscreen', 'automaticFullscreen', 'Automatic full screen', Fullscreen, 'enter full screen automatically', 'A presentation may enter full screen without another click.'),
  feature('automaticDownloads', 'automaticDownloads', 'Automatic downloads', FileDown, 'automatically download multiple files', 'Sites may download related files together. This controls additional files after the first download.'),
  feature('ar', 'ar', 'Augmented reality', Box, 'use augmented reality', 'Supported devices can show virtual objects in your surroundings.'),
  feature('vr', 'vr', 'Virtual reality', Glasses, 'use virtual reality', 'Supported headsets can display immersive content.'),
  feature('hand-tracking', 'handTracking', 'Hand tracking', Hand, 'track your hand movements', 'Compatible devices can use hand gestures to interact with a scene.'),
  feature('payment-handler', 'paymentHandler', 'Payment handlers', CreditCard, 'be listed as payment handlers', 'This permission controls payment app discovery. OpenArc supports checkout forms on websites. The built-in payment sheet is unavailable.', 'allow'),
  feature('screen-wake-lock', 'screenWakeLock', 'Screen wake lock', Sun, 'keep your screen awake', 'A recipe or presentation can keep the display on while you view it.', 'allow'),
  feature('background-sync', 'backgroundSync', 'Background sync', RefreshCw, 'sync data in the background', 'Sites can retry pending tasks when your connection returns.', 'allow'),
  feature('sensors', 'sensors', 'Motion sensors', Radio, 'use motion sensors', 'Compatible devices can report motion and orientation to sites.', 'allow'),
  feature('mediaKeySystem', 'protectedContent', 'Protected content', Lock, 'play protected content', 'Streaming services may need access to a content protection system to play audio or video.', 'allow')
]

const JAVASCRIPT = feature('javascript', 'javascript', 'JavaScript', CodeXml, 'use JavaScript', 'Sites use JavaScript for interactive features. Blocking it stops page scripts on HTTP and HTTPS responses. Offline apps and existing background workers can keep running.', 'allow')
const IMAGES = feature('images', 'images', 'Images', Image, 'show images', 'Sites use images for photos, illustrations and other content. This setting applies to images on HTTP and HTTPS pages, including images from other sites.', 'allow')
const POPUPS = feature('popups', 'popups', 'Pop-ups and redirects', SquareArrowOutUpRight, 'send pop-ups and use redirects', 'Sites sometimes use pop-ups and redirects for sign-in and payments. When blocked, opening a new window normally requires a click.', 'allow')
const SOUND = feature('sound', 'sound', 'Sound', Volume2, 'play sound', 'Sites can play sound for music, video and calls. Muting a single tab takes priority over these settings.', 'allow')
const AUTO_PIP = feature('automaticPictureInPicture', 'autoPictureInPicture', 'Automatic picture-in-picture', PictureInPicture2, 'enter picture-in-picture automatically', 'A video or call can open in a floating window when you leave its tab. You can still open picture-in-picture manually.', 'allow')
const ALL_PERMISSIONS = [...PERMISSIONS, ...MORE_PERMISSIONS, AUTO_PIP, JAVASCRIPT, IMAGES, POPUPS, SOUND]
const APPROXIMATE_LOCATION = { key: 'geolocation-approximate', label: 'Approximate location', icon: MapPin }
const SITE_PERMISSIONS = [...ALL_PERMISSIONS.filter(p => p.mode !== 'device'), APPROXIMATE_LOCATION]
const SYSTEM_PANES: Partial<Record<string, ActionPayload<'browser.openSystem'>['target']>> = {
  geolocation: 'location',
  camera: 'camera',
  microphone: 'microphone',
  notifications: 'notifications',
  'local-network': 'localNetwork',
  'local-network-access': 'localNetwork',
  fileSystem: 'files',
  'clipboard-read': 'clipboard',
  bluetooth: 'bluetooth'
}

function deviceLabel(key: string): string | undefined {
  const device = MORE_PERMISSIONS.find(p => p.mode === 'device' && key.startsWith(`device:${p.key}:`))
  if (!device) return
  const id = key.slice(`device:${device.key}:`.length)
  return `${device.label} · ${id.length > 8 ? '…' + id.slice(-8) : id}`
}

const RANGES: [ClearRange, string][] = [
  ['hour', 'Last hour'],
  ['day', 'Last 24 hours'],
  ['week', 'Last 7 days'],
  ['month', 'Last 4 weeks'],
  ['all', 'All time']
]

const DNS_PROVIDERS: [string, string][] = [
  ['https://chrome.cloudflare-dns.com/dns-query', 'Cloudflare (1.1.1.1)'],
  ['https://dns.google/dns-query{?dns}', 'Google (Public DNS)'],
  ['https://dns11.quad9.net/dns-query', 'Quad9 (9.9.9.9)'],
  ['https://doh.cleanbrowsing.org/doh/family-filter{?dns}', 'CleanBrowsing (Family Filter)'],
  ['https://chromium.dns.nextdns.io', 'NextDNS']
]

type Setting = 'allow' | 'block' | 'ask'

type PermissionSettings = Settings & { blockSound: boolean; blockJavaScript: boolean; blockImages: boolean; downloadPdfs: boolean; incognito: boolean; nativeCookieBlocking: boolean; cookiesBlocked: boolean; cookieSummary: string }

function blockedByDefault(meta: Pick<PermissionMeta, 'key'>, settings: PermissionSettings): boolean {
  if (meta.key === 'notifications' && settings.incognito) return true
  if (meta === AUTO_PIP) return settings.incognito || !settings.autoPip
  if (meta === POPUPS) return !settings.allowPopups
  if (meta === JAVASCRIPT) return settings.blockJavaScript
  if (meta === IMAGES) return settings.blockImages
  if (meta === SOUND) return settings.blockSound
  return settings.blockedPermissions.includes(meta === APPROXIMATE_LOCATION ? 'geolocation' : meta.key)
}

function settingOptions(meta: Pick<PermissionMeta, 'key' | 'mode'>, settings: PermissionSettings): [Setting, string][] {
  const blocked = blockedByDefault(meta, settings)
  const fallback = blocked ? 'Block' : meta.mode === 'allow' ? 'Allow' : 'Ask'
  const options: [Setting, string][] = [['ask', `${fallback} (default)`]]
  if (meta.key !== 'fileSystem' && !requiresStorageContext(meta.key)) options.push(['allow', 'Allow'])
  options.push(['block', 'Block'])
  return options
}

// The main process splits legacy grants on the first edit. Always edit one device at a time.
function individualPermissions(entries: SitePermissionEntry[]): SitePermissionEntry[] {
  if (!entries.some(e => e.permission === 'camera+microphone')) return entries
  const explicit = new Set(entries.map(e => e.origin + ' ' + e.permission))
  return entries.flatMap(e => e.permission === 'camera+microphone'
    ? ['camera', 'microphone'].filter(key => !explicit.has(e.origin + ' ' + key)).map(permission => ({ ...e, permission }))
    : [e])
}

function usePermissions(): [SitePermissionEntry[] | null, () => void] {
  const [list, setList] = useState<SitePermissionEntry[] | null>(null)
  const load = (): void => void invoke('browser.permissions').then(individualPermissions).then(setList)
  useEffect(() => {
    load()
    window.addEventListener('focus', load)
    return () => window.removeEventListener('focus', load)
  }, [])
  return [list, load]
}

function useSites(): [SiteDataEntry[] | null, () => void] {
  const [list, setList] = useState<SiteDataEntry[] | null>(null)
  const version = useRef(0)
  const load = (): void => {
    const id = ++version.current
    void invoke('browser.sites').then(sites => { if (id === version.current) setList(sites) })
  }
  useEffect(() => {
    load()
    window.addEventListener('focus', load)
    return () => window.removeEventListener('focus', load)
  }, [])
  return [list, load]
}

const icon = (Icon: LucideIcon): React.ReactNode => <Icon size={20} strokeWidth={1.75} className="shrink-0" style={{ color: 'var(--cr-text2)' }} />

function DeviceRow({ go }: { go: PageProps['go'] }): React.JSX.Element {
  return <Row icon={icon(Database)} label="On-device site data" sub="Manage the data sites save on your device" keywords="Delete cookies, Clear on exit, Data on quit" link="arrow" onClick={() => go('privacy/content/siteData')} />
}

function PdfRow({ download, go }: { download: boolean; go: PageProps['go'] }): React.JSX.Element {
  return <Row icon={icon(FileText)} label="PDF documents" sub={download ? 'Download PDFs' : 'Open PDFs in OpenArc'} keywords="Download PDFs, Open PDFs in OpenArc" link="arrow" onClick={() => go('privacy/content/pdfDocuments')} />
}

export function PrivacyPage(props: PageProps): React.JSX.Element {
  const { settings, info, sub, go } = props
  const query = useContext(Query)
  const profile = useStore(s => s.app?.profiles.find(p => p.id === info?.profileId))
  const privateWindow = useStore(s => info?.profileId === null ? s.app?.windows[s.windowId] ?? Object.values(s.app?.windows ?? {}).find(w => w.kind === 'incognito') : undefined)
  const protection = cookieProtection(settings, info)
  const owner = privateWindow ?? profile
  const downloadPdfs = owner?.downloadPdfs === true
  const permissionSettings = {
    ...settings,
    blockedPermissions: owner?.blockedPermissions ?? settings.blockedPermissions,
    allowPopups: owner?.allowPopups ?? settings.allowPopups,
    blockJavaScript: !!owner?.blockJavaScript,
    blockImages: !!owner?.blockImages,
    blockSound: !!owner?.blockSound,
    nativeCookieBlocking: protection.native,
    cookiesBlocked: protection.native || protection.mode === 'block' || info?.cookieExtension === false,
    thirdPartyCookies: protection.mode,
    cookieSummary: protection.summary,
    downloadPdfs,
    incognito: info?.profileId === null || !!privateWindow
  }
  const matches = query ? ALL_PERMISSIONS.filter(p => p.label.toLowerCase().includes(query)) : []
  const pdfMatch = !!query && 'pdf documents download pdfs open pdfs in openarc'.includes(query)
  const zoomMatch = !!query && ['zoom levels', 'page zoom', 'site zoom'].some(text => text.includes(query))
  const deviceMatch = !!query && ['on-device site data', 'delete cookies', 'clear on exit', 'data on quit'].some(term => term.includes(query))
  const protocolMatch = !!query && 'protocol handlers email mailto web links'.includes(query)
  const [first, second, third, rest] = sub.split('/')
  if (first === 'storage' && info?.profileId) return <ProfileStorage name={profile?.name ?? info.profileName} go={go} />
  if (first === 'cookies') return <CookiesSubpage {...props} />
  if (first === 'security') return <SecuritySubpage {...props} />
  if (first === 'content') {
    if (second === 'all') return <AllSites go={go} />
    if (second?.toLowerCase() === 'sitedata') return <OnDevice back={() => go('privacy/content', true)} />
    if (second === 'cookies') return <CookiesSubpage {...props} />
    if (second === 'handlers') return <WebProtocolHandlers go={go} />
    if (second?.toLowerCase() === 'zoomlevels') return <ZoomLevels go={go} />
    if (second?.toLowerCase() === 'pdfdocuments') {
      return (
        <Subpage section={SECTION} title="PDF documents" onBack={() => go('privacy/content', true)}>
          <CardHeading title="Default behavior" sub="Sites automatically follow this setting when you visit them" />
          <RadioGroup
            sep={false}
            value={downloadPdfs ? 'download' : 'open'}
            disabled={!owner}
            onChange={value => invoke('browser.setPdfDownloads', { download: value === 'download' })}
            options={[
              { value: 'download', label: 'Download PDFs' },
              { value: 'open', label: 'Open PDFs in OpenArc' }
            ]}
          />
          <Note>This applies to PDFs opened directly from websites. Embedded PDFs and local files still open in the viewer. Sites can also send PDFs as downloads.</Note>
        </Subpage>
      )
    }
    if (second === 'site') {
      try {
        if (!third || rest !== undefined) return <AllSites go={go} />
        const target = decodeURIComponent(third)
        const origin = siteSettingsOrigin(target)
        if (origin === target) return <SiteDetails key={origin} targetOrigin={origin} domain={registrableDomain(origin)} settings={permissionSettings} go={go} />
        // All sites links to a group by its registrable domain. Never infer an origin for that group.
        const group = siteSettingsOrigin('https://' + target)
        if (!group || registrableDomain(group) !== target.toLowerCase()) return <AllSites go={go} />
        return <SiteDetails key={target} domain={target.toLowerCase()} settings={permissionSettings} go={go} />
      } catch {
        return <AllSites go={go} />
      }
    }
    const meta = ALL_PERMISSIONS.find((p) => p.path.toLowerCase() === second?.toLowerCase())
    if (meta?.key === 'notifications' && permissionSettings.incognito) {
      return (
        <Subpage section={SECTION} title={meta.label} onBack={() => go('privacy/content', true)}>
          <Row icon={icon(Bell)} label="Notifications are blocked in Incognito" sub="To receive notifications from a site, open it in a regular window." />
        </Subpage>
      )
    }
    if (meta?.key === 'notifications' && info?.webPushConfigured) {
      const desc = 'Sites can use background Web Push after you close their tabs. Keep OpenArc running to receive notifications.'
      return <PermissionSubpage key={meta.key} meta={{ ...meta, desc }} settings={permissionSettings} go={go} />
    }
    if (meta) return <PermissionSubpage key={meta.key} meta={meta} settings={permissionSettings} go={go} />
    return <SiteSettings settings={permissionSettings} go={go} />
  }
  return (
    <>
      <Group title={SECTION}>
        <Row
          icon={icon(Trash2)}
          label="Delete browsing data"
          sub="Delete history, cookies, cache, and more"
          keywords="Clear browsing data, Download history, Cached images and files"
          link="arrow"
          onClick={() => go('privacy/clear')}
        />
        {info?.profileId && <Row icon={icon(Database)} label="Profile storage" sub="See disk usage and clear cached files without signing out" keywords="Free space, cache size, offline data, extensions" link="arrow" onClick={() => go('privacy/storage')} />}
        <Row icon={icon(Cookie)} label="Third-party cookies" sub={protection.summary} keywords="Cookies, Tracking, Do Not Track, DNT, Allow third-party cookies, Block third-party cookies" link="arrow" onClick={() => go('privacy/cookies')} />
        <Row
          icon={icon(ShieldCheck)}
          label="Security"
          sub="Secure connections, secure DNS, and certificates"
          keywords="HTTPS, Always use secure connections, Secure DNS, DNS over HTTPS, Certificates, Safe Browsing, phishing, malware, domain list"
          link="arrow"
          onClick={() => go('privacy/security')}
        />
        <Row
          icon={icon(SlidersHorizontal)}
          label="Site settings"
          sub="Controls what information sites can use and show (location, camera, pop-ups, and more)"
          keywords={[...ALL_PERMISSIONS.map(p => p.label), 'Permissions, Pop-ups and redirects, Picture-in-picture, All sites, Loopback, AR, VR, File system, DRM'].join(', ')}
          link="arrow"
          onClick={() => go('privacy/content')}
        />
      </Group>
      {(matches.length > 0 || pdfMatch || zoomMatch || protocolMatch || deviceMatch) && (
        <Group title="Site settings">
          {matches.map(p => <Row key={p.key} label={p.label} icon={icon(p.icon)} link="arrow" onClick={() => go('privacy/content/' + p.path)} />)}
          {deviceMatch && <DeviceRow go={go} />}
          {pdfMatch && <PdfRow download={downloadPdfs} go={go} />}
          {zoomMatch && <ZoomLevelsRow go={go} />}
          {protocolMatch && <ProtocolHandlerRow go={go} />}
        </Group>
      )}
      {first === 'clear' && info && <ClearDataDialog profileName={profile?.name ?? info.profileName} incognito={info.profileId === null} onClose={() => go('privacy', true)} />}
    </>
  )
}

// ---------------------------------------------------------------------------
// Delete browsing data
// ---------------------------------------------------------------------------

function formatBytes(bytes: number): string {
  if (bytes < 1024 * 1024) return 'less than 1 MB'
  const mb = bytes / 1024 / 1024
  return mb >= 1024 ? `${(mb / 1024).toFixed(1)} GB` : `${Math.round(mb)} MB`
}

function ProfileStorage({ name, go }: { name: string; go: PageProps['go'] }): React.JSX.Element {
  const [usage, setUsage] = useState<ActionResult<'browser.storageUsage'>>()
  const [refresh, setRefresh] = useState(0)
  const [confirm, setConfirm] = useState(false)
  useEffect(() => {
    let current = true
    setUsage(undefined)
    invoke('browser.storageUsage').catch(() => null).then(value => {
      if (current) setUsage(value)
    })
    return () => { current = false }
  }, [refresh])
  const size = (bytes?: number | null): string => {
    if (usage === undefined) return 'Calculating…'
    if (bytes == null || bytes < 0) return 'Size unavailable'
    return bytes === 0 ? '0 MB' : formatBytes(bytes)
  }
  return (
    <Subpage section={SECTION} title="Profile storage" onBack={() => go('privacy', true)}
      actions={<IconButton title="Refresh disk usage" disabled={usage === undefined} onClick={() => setRefresh(n => n + 1)}><RefreshCw size={18} /></IconButton>}>
      <Note>Estimated sizes for “{name}”. Files shared between profiles can take up less space on disk.</Note>
      <Row icon={icon(Image)} label="Cached images and files" sub="Copies of website resources that speed up repeat visits">
        {size(usage?.cache)}
        <Button disabled={usage === undefined || usage?.cache === 0} onClick={() => setConfirm(true)}>Clear cache</Button>
      </Row>
      <Row icon={icon(Database)} label="Website storage" sub="Includes local databases and offline content">{size(usage?.sites)}</Row>
      <Row icon={icon(CodeXml)} label="Code cache" sub="Compiled scripts that help pages start faster">{size(usage?.code)}</Row>
      <Row icon={icon(Box)} label="Extensions" sub="Installed extension files in this profile">{size(usage?.extensions)}</Row>
      {confirm && (
        <DeleteDialog title="Clear cached images and files?" action="Clear cache" onClose={() => setConfirm(false)}
          onDelete={async () => {
            await invoke('browser.clearData', { range: 'all', history: false, cookies: false, cache: true })
            setRefresh(n => n + 1)
          }}>
          Some pages may load more slowly next time. “{name}” keeps its cookies, history, website storage and code cache.
        </DeleteDialog>
      )}
    </Subpage>
  )
}

function ClearDataDialog({ profileName, incognito, onClose }: { profileName: string; incognito: boolean; onClose: () => void }): React.JSX.Element {
  const [range, setRange] = useState<ClearRange>('hour')
  const [picked, setPicked] = useState({ history: !incognito, cookies: true, cache: true, downloads: false, archive: false, siteSettings: false })
  const [more, setMore] = useState(false)
  const [cache, setCache] = useState<number | null>(null)

  useEffect(() => {
    invoke('browser.cacheSize').then(setCache).catch(() => setCache(-1))
  }, [])

  const box = (key: keyof typeof picked, label: string, sub: string): React.JSX.Element => (
    <Checkbox autoFocus={key === 'downloads'} label={label} sub={sub} value={picked[key]} onChange={(v) => setPicked((p) => ({ ...p, [key]: v }))} />
  )
  const allTime = range !== 'all' && (picked.cookies || picked.cache || picked.siteSettings)

  return (
    <DeleteDialog
      title="Delete browsing data"
      action="Delete data"
      disabled={!Object.values(picked).some(Boolean)}
      onClose={onClose}
      onDelete={() => invoke('browser.clearData', { range, ...picked })}
    >
      <div className="flex items-center gap-4 pb-3">
        <span className="flex-1">Time range</span>
        <Select value={range} options={RANGES} onChange={setRange} width={180} label="Time range" />
      </div>
      {!incognito && box('history', 'Browsing history', 'Also deletes sidebar recovery points')}
      {box('cookies', 'Cookies and other site data', 'Signs you out of most sites')}
      {box('cache', 'Cached images and files', cache === null ? 'Calculating…' : cache < 0 ? 'Size unavailable' : `Frees up ${formatBytes(cache)}`)}
      {more ? (
        <>
          {box('downloads', 'Download history', 'Removes finished downloads from the list. Your files stay where they are.')}
          {!incognito && box('archive', 'Archived tabs', 'Also deletes sidebar recovery points')}
          {box('siteSettings', 'Site settings', 'Permissions you allowed or blocked for sites in this profile')}
        </>
      ) : (
        <button className="flex items-center gap-1 py-2 font-medium" style={{ color: 'var(--cr-accent)' }} onClick={() => setMore(true)}>
          More <ChevronDown size={16} />
        </button>
      )}
      <p className="pt-3 text-[12px] leading-[18px]" style={{ color: 'var(--cr-text2)' }}>
        {allTime && 'Cookies, cached files and site settings are always deleted for all time. '}
        {incognito ? 'Only data from this Incognito session is deleted.' : <>Only data from the “{profileName}” profile is deleted.</>}
      </p>
    </DeleteDialog>
  )
}

// ---------------------------------------------------------------------------
// Third-party cookies and Security
// ---------------------------------------------------------------------------

function Intro({ children }: { children: React.ReactNode }): React.JSX.Element {
  return (
    <div className="px-5 pb-4 leading-5" style={{ color: 'var(--cr-text2)' }}>
      {children}
    </div>
  )
}

function SecuritySubpage({ settings, info, go, onNetworkRetry }: PageProps): React.JSX.Element {
  const mac = useStore((s) => s.app?.platform) === 'darwin'
  const dns = settings.secureDns
  const known = !dns.server || DNS_PROVIDERS.some(([server]) => server === dns.server)
  const [customOpen, setCustomOpen] = useState(!known)
  const [custom, setCustom] = useState(known ? '' : dns.server)
  const { save, saving, error, clear } = useNetworkEdit(onNetworkRetry)
  useEffect(() => {
    setCustomOpen(!known)
    setCustom(known ? '' : dns.server)
  }, [known, dns.server])
  const provider = customOpen ? 'custom' : dns.server
  const customValid = validDnsServer(custom.trim())
  const changed = customValid && (custom.trim() !== dns.server || !!info?.dnsFailed)
  const invalid = customOpen && dns.enabled && !!custom.trim() && !customValid
  const message = error || (invalid ? 'Enter a valid HTTPS DNS provider address.' : info?.dnsFailed ? 'OpenArc couldn’t apply the saved DNS provider. Choose a different provider or check the address.' : '')
  const saveCustom = (): void => {
    if (changed) void save({ secureDns: { enabled: true, server: custom.trim() } })
  }
  return (
    <Subpage section={SECTION} title="Security" onBack={() => go('privacy', true)}>
      <ThreatProtection canEdit={!!info?.profileId} />
      <CardHeading title="Advanced" />
      <ToggleRow
        label="Always use secure connections"
        sub="Upgrade public sites to HTTPS and warn before using an insecure connection"
        value={settings.httpsFirst}
        onChange={(httpsFirst) => set({ httpsFirst })}
      />
      <ToggleRow label="Use secure DNS" sub="Determines how to connect to websites over a secure connection" value={dns.enabled} disabled={saving} onChange={(enabled) => void save({ secureDns: { ...dns, enabled } })} />
      {dns.enabled && (
        <div className="px-5 pb-4">
          <div className="flex flex-wrap items-center gap-4">
            <span className="flex-auto leading-5" style={{ color: 'var(--cr-text2)' }}>
              Select DNS provider
            </span>
            <Select
              value={provider}
              width={280}
              disabled={saving}
              label="DNS provider"
              options={[['', 'OS default (when available)'], ...DNS_PROVIDERS, ['custom', 'Add custom DNS service provider']]}
              onChange={(v) => {
                clear()
                if (v === 'custom') setCustomOpen(true)
                else if (v === dns.server && !info?.dnsFailed) setCustomOpen(false)
                else void save({ secureDns: { enabled: true, server: v } })
              }}
            />
          </div>
          {customOpen && (
            <div className="flex items-center gap-3 pt-3">
              <TextField
                value={custom}
                onChange={v => {
                  clear()
                  setCustom(v)
                }}
                disabled={saving}
                placeholder="Enter custom provider, e.g. https://dns.example/dns-query"
                invalid={invalid}
                onEnter={saveCustom}
                label="Custom DNS provider"
              />
              <Button disabled={saving || !changed} onClick={saveCustom}>
                Save
              </Button>
            </div>
          )}
        </div>
      )}
      {message && <p role="alert" className="px-5 pb-3" style={{ color: 'var(--cr-danger)' }}>{message}</p>}
      {mac && <Row label="Manage certificates" sub="Manage HTTPS/SSL certificates and settings" link="external" onClick={() => invoke('browser.openSystem', { target: 'certificates' })} />}
    </Subpage>
  )
}

// ---------------------------------------------------------------------------
// Site settings
// ---------------------------------------------------------------------------

function SiteSettings({ settings, go }: { settings: PermissionSettings; go: PageProps['go'] }): React.JSX.Element {
  const settingsPlatform = useStore((s) => s.app?.platform)
  const [moreOpen, setMoreOpen] = useState(() => history.state?.moreOpen === true)
  const [contentOpen, setContentOpen] = useState(() => history.state?.contentOpen === true)
  const toggleContent = (): void => {
    history.replaceState({ ...history.state, contentOpen: !contentOpen }, '')
    setContentOpen(!contentOpen)
  }
  const toggleMore = (): void => {
    history.replaceState({ ...history.state, moreOpen: !moreOpen }, '')
    setMoreOpen(!moreOpen)
  }
  const permRow = (p: PermissionMeta): React.JSX.Element => (
    <Row
      key={p.key}
      icon={icon(p.icon)}
      label={p.label}
      sub={p.key === 'notifications' && settings.incognito ? 'Blocked in Incognito' : blockedByDefault(p, settings) ? p.block : p.ask}
      link="arrow"
      onClick={() => go(`privacy/content/${p.path}`)}
    />
  )
  return (
    <Subpage section={SECTION} title="Site settings" onBack={() => go('privacy', true)}>
      <Row label="View permissions and data stored across sites" link="arrow" onClick={() => go('privacy/content/all')} />
      <CardHeading title="Permissions" />
      {PERMISSIONS.map(permRow)}
      <button className={`flex min-h-[48px] w-full items-center gap-5 px-5 text-left hover:bg-[var(--cr-hover)] ${SEP}`} aria-expanded={moreOpen} onClick={toggleMore}>
        <span className="flex-1">Additional permissions</span>
        <ChevronDown size={20} className={`transition-transform ${moreOpen ? 'rotate-180' : ''}`} style={{ color: 'var(--cr-text2)' }} />
      </button>
      {moreOpen && MORE_PERMISSIONS.map(permRow)}
      {moreOpen && <ProtocolHandlerRow go={go} />}
      {moreOpen && settingsPlatform === 'darwin' && <Row label="Screen and system audio recording" sub="Manage access in macOS. If OpenArc is missing, start sharing a window or screen to request access." link="external" onClick={() => invoke('browser.openSystem', { target: 'screen' })} />}
      <CardHeading title="Content" />
      <Row icon={icon(Cookie)} label="Third-party cookies" sub={settings.cookieSummary} link="arrow" onClick={() => go('privacy/cookies')} />
      {permRow(AUTO_PIP)}
      {permRow(JAVASCRIPT)}
      {permRow(IMAGES)}
      {permRow(POPUPS)}
      <button className={`flex min-h-[48px] w-full items-center gap-5 px-5 text-left hover:bg-[var(--cr-hover)] ${SEP}`} aria-expanded={contentOpen} onClick={toggleContent}>
        <span className="flex-1">Additional content settings</span>
        <ChevronDown size={20} className={`transition-transform ${contentOpen ? 'rotate-180' : ''}`} style={{ color: 'var(--cr-text2)' }} />
      </button>
      {contentOpen && <DeviceRow go={go} />}
      {contentOpen && permRow(SOUND)}
      {contentOpen && <PdfRow download={settings.downloadPdfs} go={go} />}
      {contentOpen && <ZoomLevelsRow go={go} />}
    </Subpage>
  )
}

function SiteEntry({ origin, label, children }: { origin: string; label?: string; children?: React.ReactNode }): React.JSX.Element {
  return (
    <div className="flex min-h-[48px] items-center gap-5 pl-10 pr-5 max-[520px]:gap-2 max-[520px]:pl-5">
      <Favicon url={origin} size={16} />
      <span className="min-w-0 flex-1 truncate leading-5">
        {origin.replace(/^https:\/\//, '')}
        {label && <span style={{ color: 'var(--cr-text2)' }}> · {label}</span>}
      </span>
      {children}
    </div>
  )
}

function storageAccessRow(origin: string, permission: string, value: Setting, reload: () => void): React.JSX.Element | null {
  const parent = storageAccessParent(permission)
  if (!parent) return null
  const update = (setting: Setting): void => void invoke('browser.setPermission', { origin, permission, setting }).then(reload)
  const label = `Embedded content from ${origin}`
  return (
    <Row key={`${origin} ${permission}`} icon={icon(Database)} label={label} sub={`On ${parent}`}>
      <Select
        label={`${label} on ${parent}`}
        value={value}
        options={[['allow', 'Allow'], ['block', 'Block']]}
        width={110}
        onChange={update}
      />
      <IconButton title={`Remove embedded content permission for ${origin} on ${parent}`} onClick={() => update('ask')}>
        <Trash2 size={18} />
      </IconButton>
    </Row>
  )
}

function ContentException({ meta, setting, onClose, reload }: { meta: PermissionMeta; setting: 'allow' | 'block'; onClose: () => void; reload: () => void }): React.JSX.Element {
  const [input, setInput] = useState('')
  const text = input.trim()
  const site = /^https?:\/\//i.test(text) ? text : 'https://' + text
  const origin = /^https?:\/\/[^/\\?#\s]+\/?$/i.test(site) ? siteSettingsOrigin(site) : null
  const save = (): void => {
    if (!origin) return
    void invoke('browser.setPermission', { origin, permission: meta.key, setting }).then(reload)
    onClose()
  }
  return (
    <Dialog
      title="Add a site"
      onClose={onClose}
      buttons={<><Button onClick={onClose}>Cancel</Button><Button primary disabled={!origin} onClick={save}>Add</Button></>}
    >
      <TextField autoFocus label="Site" placeholder="https://example.com" value={input} onChange={setInput} onEnter={save} invalid={!!text && !origin} />
      <div className="mt-2 break-words text-[12px]" style={{ color: 'var(--cr-text2)' }}>
        {origin ? `${setting === 'allow' ? 'Allow' : 'Block'} ${meta === JAVASCRIPT ? meta.label : meta.label.toLowerCase()} on ${origin}` : 'Enter a single site, including the port if needed.'}
      </div>
    </Dialog>
  )
}

function PermissionSubpage({ meta, settings, go }: { meta: PermissionMeta; settings: PermissionSettings; go: PageProps['go'] }): React.JSX.Element {
  const [permissions, reload] = usePermissions()
  const mac = useStore((s) => s.app?.platform) === 'darwin'
  const target = SYSTEM_PANES[meta.key]
  const pageContent = meta === JAVASCRIPT || meta === IMAGES
  const [contentException, setContentException] = useState<'allow' | 'block' | null>(null)
  const blocked = blockedByDefault(meta, settings)
  const device = meta.mode === 'device'
  const entries = (permissions ?? []).filter((p) => {
    if (device) return p.permission.startsWith(`device:${meta.key}:`)
    return meta.keys.includes(p.permission) || (meta.key === 'storage-access' && !!storageAccessParent(p.permission))
  })
  const setDefault = (v: Setting): void => {
    if (meta.key === 'javascript' || meta.key === 'images') return void invoke('browser.setContentDefault', { key: meta.key, blocked: v === 'block' })
    if (meta === SOUND) return void invoke('browser.setSoundDefault', { blocked: v === 'block' })
    if (meta === POPUPS) return set({ allowPopups: v === 'allow' })
    const rest = settings.blockedPermissions.filter((k) => !meta.keys.includes(k))
    set({ blockedPermissions: v === 'block' ? [...rest, meta.key] : rest })
  }
  const list = (title: string, setting: 'allow' | 'block'): React.JSX.Element => {
    const items = entries.filter((e) => e.setting === setting)
    return (
      <>
        <div className={`flex items-center justify-between gap-2 px-5 pb-1 pt-4 font-medium leading-5 ${SEP}`}>
          {title}
          {(meta === SOUND || meta === AUTO_PIP || meta.key === 'automaticDownloads' || pageContent) && <Button onClick={() => setContentException(setting)}>Add</Button>}
        </div>
        {items.map((e) => storageAccessRow(e.origin, e.permission, e.setting, reload) ?? (
          <SiteEntry key={`${e.origin} ${e.permission}`} origin={e.origin} label={e.permission === APPROXIMATE_LOCATION.key ? APPROXIMATE_LOCATION.label : undefined}>
            {meta.key !== 'fileSystem' && !requiresStorageContext(e.permission) && (
              <Select
                value={e.setting}
                width={110}
                label="Permission"
                options={[
                  ['allow', 'Allow'],
                  ['block', 'Block']
                ]}
                onChange={(v) => invoke('browser.setPermission', { origin: e.origin, permission: e.permission, setting: v }).then(reload)}
              />
            )}
            <IconButton title="Remove" onClick={() => invoke('browser.setPermission', { origin: e.origin, permission: e.permission, setting: 'ask' }).then(reload)}>
              <Trash2 size={18} />
            </IconButton>
          </SiteEntry>
        ))}
        {permissions && !items.length && <Empty>No sites added</Empty>}
      </>
    )
  }
  return (
    <Subpage section={SECTION} title={meta.label} onBack={() => go('privacy/content', true)}>
      <Intro>{meta.desc}{pageContent && ' Reload open pages to apply changes. Extensions can override these settings.'}</Intro>
      {settings.cookiesBlocked && requiresStorageContext(meta.key) && (
        <Row label={settings.cookieSummary} sub={settings.nativeCookieBlocking ? 'To use saved permissions, turn off blocking and relaunch OpenArc.' : 'Saved permissions are paused while blocking is on.'} link="arrow" onClick={() => go('privacy/cookies')} />
      )}
      {!settings.cookiesBlocked && requiresStorageContext(meta.key) && (settings.thirdPartyCookies === 'filter' || (settings.incognito && settings.thirdPartyCookies === 'incognito')) && (
        <Row label={settings.incognito ? 'Third-party cookies are blocked by default' : 'Third-party cookies are filtered'} sub="With your permission, embedded content can use its own cookies on this site." link="arrow" onClick={() => go('privacy/cookies')} />
      )}
      {mac && target && (
        <Row label="Open macOS settings" sub={target === 'localNetwork' ? 'In Privacy & Security, choose Local Network and turn on OpenArc' : `Manage ${meta.label.toLowerCase()} access for OpenArc`} link="external" onClick={() => invoke('browser.openSystem', { target })} />
      )}
      <CardHeading title="Default behavior" sub="Sites automatically follow this setting when you visit them" />
      {meta === AUTO_PIP ? (
        settings.incognito ? (
          <Row icon={icon(PictureInPicture2)} label="Blocked by default in Incognito" sub="Exceptions apply until you close this profile’s last Incognito window." />
        ) : (
          <ToggleRow
            icon={icon(PictureInPicture2)}
            label="Keep videos playing in a floating window when switching tabs"
            value={settings.autoPip}
            onChange={() => invoke('settings.toggle', { key: 'autoPip' })}
          />
        )
      ) : (
        <RadioGroup
          sep={false}
          value={blocked ? 'block' : meta.mode === 'allow' ? 'allow' : 'ask'}
          onChange={setDefault}
          options={[
            { value: meta.mode === 'allow' ? 'allow' : 'ask', label: meta.ask },
            { value: 'block', label: meta.block }
          ]}
        />
      )}
      {device ? (
        <>
          <CardHeading title="Saved connections" />
          {entries.map(e => (
            <SiteEntry key={`${e.origin} ${e.permission}`} origin={e.origin} label={deviceLabel(e.permission)}>
              <Button onClick={() => invoke('browser.setPermission', { origin: e.origin, permission: e.permission, setting: 'ask' }).then(reload)}>Revoke</Button>
            </SiteEntry>
          ))}
          {permissions && !entries.length && <Empty>No saved connections</Empty>}
        </>
      ) : (
        <>
          <CardHeading title="Customized behaviors" sub="Sites listed below follow a custom setting instead of the default" />
          {list(meta.blocked, 'block')}
          {list(meta.allowed, 'allow')}
          {contentException && <ContentException meta={meta} setting={contentException} onClose={() => setContentException(null)} reload={reload} />}
        </>
      )}
    </Subpage>
  )
}

interface SiteSummary {
  domain: string
  hasData: boolean
  cookies: number
  permissions: number
}

function AllSites({ go }: { go: PageProps['go'] }): React.JSX.Element {
  const [sites, reloadSites] = useSites()
  const [permissions, reloadPermissions] = usePermissions()
  const { data: handlers, update, error } = useWebProtocols()
  const [filter, setFilter] = useState<string>(() => history.state?.siteFilter ?? '')
  const details = (domain: string): void => {
    history.replaceState({ ...history.state, siteFilter: filter }, '')
    go('privacy/content/site/' + encodeURIComponent(domain))
  }
  const [confirm, setConfirm] = useState<{ domain?: string } | null>(null)

  const summaries = useMemo(() => {
    const map = new Map<string, SiteSummary>()
    const entry = (domain: string): SiteSummary => map.get(domain) ?? map.set(domain, { domain, cookies: 0, hasData: false, permissions: 0 }).get(domain)!
    for (const s of sites ?? []) {
      const site = entry(s.domain)
      site.hasData = true
      site.cookies += s.cookies
    }
    for (const p of permissions ?? []) {
      const domain = registrableDomain(p.origin)
      entry(domain).permissions++
      const parent = storageAccessParent(p.permission)
      if (parent && registrableDomain(parent) !== domain) entry(registrableDomain(parent)).permissions++
    }
    for (const handler of handlers?.entries ?? []) entry(registrableDomain(handler.origin)).permissions++
    return [...map.values()].sort((a, b) => a.domain.localeCompare(b.domain))
  }, [sites, permissions, handlers])

  const f = filter.trim().toLowerCase()
  const shown = summaries.filter((s) => s.domain.includes(f))
  const remove = async (domain?: string): Promise<void> => {
    await invoke('browser.deleteSite', { domain, resetPermissions: true })
    reloadSites()
    reloadPermissions()
    void update({ action: 'list' })
  }

  return (
    <Subpage
      section={SECTION}
      title="All sites"
      onBack={() => go('privacy/content', true)}
      actions={
        <span className="w-[200px] max-w-[50%]">
          <TextField value={filter} onChange={setFilter} placeholder="Search" label="Search sites" />
        </span>
      }
    >
      <div className="flex items-center gap-4 px-5 pb-3">
        <span className="flex-1 leading-5" style={{ color: 'var(--cr-text2)' }}>
          {sites && permissions ? `${plural(summaries.length, 'site')} listed with stored data or permissions in this profile` : 'Loading…'}
        </span>
        <Button disabled={!sites || !permissions} onClick={() => setConfirm({})}>
          Delete all data
        </Button>
      </div>
      {error && <Note>{error}</Note>}
      {shown.map((s) => (
        <div key={s.domain} className={`flex items-center pr-3 hover:bg-[var(--cr-hover)] ${SEP}`}>
          <button className="flex min-h-[56px] min-w-0 flex-1 items-center gap-5 pl-5 text-left" onClick={() => details(s.domain)}>
            <Favicon url={`https://${s.domain}`} size={16} />
            <span className="block min-w-0 flex-1">
              <span className="block truncate leading-5">{s.domain}</span>
              <span className="block leading-5" style={{ color: 'var(--cr-text2)' }}>
                {[s.cookies ? plural(s.cookies, 'cookie') : s.hasData && 'Site data', s.permissions && plural(s.permissions, 'permission')].filter(Boolean).join(' · ')}
              </span>
            </span>
          </button>
          <IconButton title={`Delete data for ${s.domain}`} onClick={() => setConfirm({ domain: s.domain })}>
            <Trash2 size={18} />
          </IconButton>
        </div>
      ))}
      {sites && permissions && !shown.length && <Empty>{summaries.length ? 'No matching sites' : 'No sites to show'}</Empty>}
      {confirm && (
        <DeleteDialog
          title={confirm.domain === undefined ? 'Delete all site data and permissions?' : 'Delete ' + confirm.domain + ' data and permissions?'}
          onClose={() => setConfirm(null)}
          onDelete={() => remove(confirm.domain)}
        >
          {confirm.domain === undefined
            ? 'This deletes all cookies and data sites stored in this profile, including sites that aren’t listed, and resets the permissions you gave them. You’ll be signed out of most sites.'
            : <>This deletes cookies and data {confirm.domain} stored in this profile, and resets its permissions. You may be signed out of it.</>}
        </DeleteDialog>
      )}
    </Subpage>
  )
}

function SiteDetails({ domain, targetOrigin, settings, go }: { domain: string; targetOrigin?: string; settings: PermissionSettings; go: PageProps['go'] }): React.JSX.Element {
  const [sites, reloadSites] = useSites()
  const [permissions, reloadPermissions] = usePermissions()
  const { data: handlers, update, error } = useWebProtocols()
  const site = sites?.find((s) => s.domain === domain)
  const [confirm, setConfirm] = useState(false)
  const byOrigin = useMemo(() => {
    const result = new Map<string, { settings: Map<string, Setting>; pairs: SitePermissionEntry[] }>()
    const matches = (origin: string): boolean => targetOrigin ? origin === targetOrigin : registrableDomain(origin) === domain
    const group = (origin: string) => {
      if (!result.has(origin)) result.set(origin, { settings: new Map(), pairs: [] })
      return result.get(origin)!
    }
    if (targetOrigin && permissions) group(targetOrigin)
    for (const { origin } of handlers?.entries ?? []) if (matches(origin)) group(origin)
    for (const entry of permissions ?? []) {
      const parent = storageAccessParent(entry.permission)
      if (parent) {
        // Display both sides of a grant, but always edit the requesting origin's key.
        if (matches(entry.origin)) group(entry.origin).pairs.push(entry)
        if (parent !== entry.origin && matches(parent)) group(parent).pairs.push(entry)
      } else if (matches(entry.origin)) {
        group(entry.origin).settings.set(entry.permission, entry.setting)
      }
    }
    return result
  }, [domain, targetOrigin, permissions, handlers])
  const origins = [...byOrigin.keys()]
  const saved = (origin: string, key: string): Setting => byOrigin.get(origin)?.settings.get(key) ?? 'ask'
  const reset = async (origin: string): Promise<void> => {
    await invoke('browser.resetPermissions', { origin })
    reloadPermissions()
    void update({ action: 'list' })
  }

  return (
    <Subpage section={SECTION} title={targetOrigin ?? domain} onBack={() => go('privacy/content/all', true)}>
      {targetOrigin && <Row label="All site settings" link="arrow" onClick={() => go('privacy/content')} />}
      <CardHeading title="Usage" />
      <Row label={!sites ? 'Loading…' : !site ? 'No stored data found' : site.cookies ? plural(site.cookies, 'cookie') : 'Site data'} sub={'Cookies and site data for ' + domain + ' across all subdomains and ports'}>
        <Button disabled={!site} onClick={() => setConfirm(true)}>Delete domain data</Button>
      </Row>
      <Row icon={icon(Cookie)} label="Third-party cookies" sub={settings.cookieSummary} link="arrow" onClick={() => go('privacy/cookies')} />
      <DeviceRow go={go} />
      {confirm && (
        <DeleteDialog
          title={'Delete data for all of ' + domain + '?'}
          onClose={() => setConfirm(false)}
          onDelete={async () => {
            await invoke('browser.deleteSite', { domain })
            reloadSites()
          }}
        >
          This deletes cookies and site data for {domain} across all subdomains and ports in this profile. You may be signed out.
        </DeleteDialog>
      )}
      <CardHeading title="Permissions" sub={origins.length ? 'Reload open pages after changing JavaScript or Images. Extensions can override site settings.' : undefined} />
      {error && <Note>{error}</Note>}
      {permissions && !origins.length && <Note>This site hasn’t been allowed or blocked from anything. When it asks for a permission, your choice shows up here.</Note>}
      {origins.map((origin) => (
        <div key={origin} className={SEP} role="group" aria-label={origin}>
          <div className="flex min-h-[48px] items-center gap-5 px-5">
            <Favicon url={origin} size={16} />
            <span className="min-w-0 flex-1 font-medium [overflow-wrap:anywhere]">{origin}</span>
            <Button disabled={!byOrigin.get(origin)?.settings.size && !byOrigin.get(origin)?.pairs.length && !handlers?.entries.some(h => h.origin === origin)} onClick={() => void reset(origin)}>Reset permissions</Button>
          </div>
          {handlers?.entries.filter(h => h.origin === origin).map(handler => (
            <Row key={handler.scheme} label={`Protocol handler · ${handler.scheme}`} sub={handler.blocked ? 'Blocked' : handlers.enabled ? 'Registered' : 'Inactive while protocol handlers are turned off'}>
              <IconButton title={`Remove ${origin} for ${handler.scheme}`} onClick={() => void update({ action: 'remove', ...handler })}>
                <Trash2 size={18} />
              </IconButton>
            </Row>
          ))}
          {byOrigin.get(origin)!.pairs.map((entry) => storageAccessRow(entry.origin, entry.permission, entry.setting, reloadPermissions))}
          {[...byOrigin.get(origin)!.settings].filter(([key]) => key.startsWith('openExternal:')).map(([permission, setting]) => {
            const scheme = permission.slice('openExternal:'.length)
            return (
              <Row key={permission} className="[overflow-wrap:anywhere]" label={`Open app for ${scheme}`} sub={setting === 'allow' ? 'Allowed' : 'Blocked'}>
                <IconButton title={`Reset app permission for ${scheme} on ${origin}`} onClick={() => invoke('browser.setPermission', { origin, permission, setting: 'ask' }).then(reloadPermissions)}>
                  <Trash2 size={18} />
                </IconButton>
              </Row>
            )
          })}
          {[...byOrigin.get(origin)!.settings.keys()].filter(key => key.startsWith('device:')).map(permission => (
            <div key={permission} className="flex min-h-[48px] items-center gap-5 pl-10 pr-5 max-[520px]:gap-2 max-[520px]:pl-5">
              <span className="flex-1">{deviceLabel(permission) ?? 'Saved device'}</span>
              <Button onClick={() => invoke('browser.setPermission', { origin, permission, setting: 'ask' }).then(reloadPermissions)}>Revoke</Button>
            </div>
          ))}
          {SITE_PERMISSIONS
            .filter((p) => p !== APPROXIMATE_LOCATION || saved(origin, p.key) !== 'ask')
            .map((p) => (
              <div key={p.key} className="flex min-h-[48px] items-center gap-5 pl-10 pr-5 max-[520px]:gap-2 max-[520px]:pl-5">
                {icon(p.icon)}
                <span className="min-w-0 flex-1 [overflow-wrap:anywhere]">{p.label}</span>
                {p.key === 'notifications' && settings.incognito ? (
                  <Select disabled value="block" options={[['block', 'Blocked in Incognito']]} label={p.label} width={160} onChange={() => {}} />
                ) : p.key === 'fileSystem' && saved(origin, p.key) === 'allow' ? (
                  <Button onClick={() => invoke('browser.setPermission', { origin, permission: p.key, setting: 'ask' }).then(reloadPermissions)}>Revoke</Button>
                ) : (
                  <Select
                    value={saved(origin, p.key)}
                    options={settingOptions(p, settings)}
                    width={160}
                    label={p.label}
                    onChange={(setting) => invoke('browser.setPermission', { origin, permission: p.key, setting }).then(reloadPermissions)}
                  />
                )}
              </div>
            ))}
        </div>
      ))}
    </Subpage>
  )
}
