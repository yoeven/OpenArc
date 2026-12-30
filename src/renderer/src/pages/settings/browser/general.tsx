import { useEffect, useMemo, useState } from 'react'
import { ArrowUp, CircleCheck, Pencil, Trash2, X } from 'lucide-react'
import type { ProxySettings, SearchEngineId } from '@shared/types'
import { HOMEPAGE } from '@shared/help'
import { proxyServer } from '@shared/networkPreferences'
import { TRANSLATE_LANGUAGES, translateCode, translateLanguageName } from '@shared/translate'
import { SEARCH_ENGINES, SITE_SEARCHES, siteSearchError, type SiteShortcut } from '@shared/urls'
import { zoomLevels } from '@shared/zoom'
import { AppIcon } from '../../../components/AppIcon'
import { invoke } from '../../../lib/api'
import { useStore } from '../../../lib/store'
import {
  Button,
  CardHeading,
  Checkbox,
  Dialog,
  DeleteDialog,
  Group,
  Hl,
  IconButton,
  openTab,
  RadioGroup,
  Row,
  SEP,
  Select,
  set,
  Subpage,
  TextField,
  Toggle,
  ToggleRow,
  useNetworkEdit,
  type PageProps
} from './kit'

const useMac = (): boolean => useStore((s) => s.app?.platform) === 'darwin'

// ---------------------------------------------------------------------------
// Appearance
// ---------------------------------------------------------------------------

const FONT_SIZES: [string, string][] = [
  ['9', 'Very small'],
  ['12', 'Small'],
  ['16', 'Medium (Recommended)'],
  ['20', 'Large'],
  ['24', 'Very large']
]

export function AppearancePage({ settings }: PageProps): React.JSX.Element {
  const zooms = zoomLevels(settings.defaultZoom)
  return (
    <Group title="Appearance">
      <Row label="Theme" sub="Each Space has its own colors. Edit the current Space’s theme." keywords="Colors" link="external" onClick={() => invoke('command.run', { id: 'space.edit' })} />
      <Row label="Customize OpenArc" sub="App icon, keyboard shortcuts and more" keywords="Customize your toolbar" link="external" onClick={() => invoke('settings.open', {})} />
      <Row label="Mode" keywords="Dark mode, Light mode">
        <Select
          value={settings.appearance}
          label="Mode"
          options={[
            ['system', 'Device'],
            ['light', 'Light'],
            ['dark', 'Dark']
          ]}
          onChange={(appearance) => set({ appearance })}
        />
      </Row>
      <ToggleRow label="Show URL bar in the sidebar" keywords="Address bar" value={settings.showUrlInSidebar} onChange={(showUrlInSidebar) => set({ showUrlInSidebar })} />
      <Row label="Sidebar position" keywords="Side panel">
        <Select
          value={settings.sidebarPosition}
          label="Sidebar position"
          options={[
            ['left', 'Left'],
            ['right', 'Right']
          ]}
          onChange={(sidebarPosition) => set({ sidebarPosition })}
        />
      </Row>
      <Row label="Font size" sub="Used by pages that don’t set their own size" keywords="Text size">
        <Select value={String(settings.fontSize)} options={FONT_SIZES} onChange={(v) => set({ fontSize: Number(v) })} label="Font size" />
      </Row>
      <Row label="Page zoom" sub="Pages you zoom yourself keep their own level" keywords="Zoom level">
        <Select value={String(settings.defaultZoom)} options={zooms.map((z) => [String(z), `${Math.round(z * 100)}%`])} onChange={(v) => set({ defaultZoom: Number(v) })} label="Page zoom" />
      </Row>
    </Group>
  )
}

// ---------------------------------------------------------------------------
// Search engine
// ---------------------------------------------------------------------------

const ENGINE_OPTIONS = Object.entries(SEARCH_ENGINES).map(([id, e]): [SearchEngineId, string] => [id as SearchEngineId, e.name])

export function SearchPage({ settings, sub, go }: PageProps): React.JSX.Element {
  if (sub === 'searchEngines') return <SearchEngines engine={settings.searchEngine} sites={settings.siteSearches ?? SITE_SEARCHES} go={go} />
  return (
    <Group title="Search engine">
      <Row label="Search engine used in the Command Bar" sub="The Command Bar is OpenArc’s address bar" keywords="Address bar, Default search engine">
        <Select value={settings.searchEngine} options={ENGINE_OPTIONS} onChange={(searchEngine) => set({ searchEngine })} label="Search engine" />
      </Row>
      <ToggleRow
        label="Show search suggestions"
        sub="Suggestions from your search engine as you type in the Command Bar"
        keywords="Autocomplete"
        value={settings.searchSuggestions}
        onChange={(searchSuggestions) => set({ searchSuggestions })}
      />
      <Row label="Manage search engines and site search" keywords="Site search, Shortcuts, Tab to search" link="arrow" onClick={() => go('search/searchEngines')} />
    </Group>
  )
}

function SearchEngines({ engine, sites, go }: { engine: SearchEngineId; sites: SiteShortcut[]; go: PageProps['go'] }): React.JSX.Element {
  const [editing, setEditing] = useState<{ original?: SiteShortcut; draft: SiteShortcut } | null>(null)
  const [removing, setRemoving] = useState<SiteShortcut | null>(null)
  const [saving, setSaving] = useState(false)
  const [failure, setFailure] = useState('')
  const unchanged = (s: SiteShortcut, old?: SiteShortcut): boolean => old?.keyword === s.keyword && old.name === s.name && old.url === s.url
  const remaining = sites.filter(s => !unchanged(s, editing?.original))
  const changed = !!editing?.original && remaining.length === sites.length
  const error = editing && siteSearchError(editing.draft, remaining)
  const edit = (draft: SiteShortcut, original?: SiteShortcut): void => {
    setFailure('')
    setEditing({ draft, original })
  }
  const save = async (): Promise<void> => {
    if (!editing || changed || error || saving) return
    setSaving(true)
    try {
      await invoke('settings.update', { siteSearches: editing.original
        ? sites.map(s => unchanged(s, editing.original) ? editing.draft : s) : [...sites, editing.draft] })
      setEditing(null)
    } catch {
      setFailure('Couldn’t save this shortcut. Check the fields and try again.')
    } finally {
      setSaving(false)
    }
  }
  const close = (): void => { if (!saving) setEditing(null) }

  return (
    <Subpage section="Search engine" title="Manage search engines and site search" onBack={() => go('search', true)}>
      <CardHeading title="Search engines" sub="The default search engine is used when you search from the Command Bar" />
      {ENGINE_OPTIONS.map(([id, name]) => (
        <div key={id} className="flex min-h-[48px] items-center gap-5 pl-10 pr-5">
          <span className="block min-w-0 flex-1">
            <span className="block leading-5">
              {name}
              {id === engine && <span style={{ color: 'var(--cr-text2)' }}> (Default)</span>}
            </span>
            <span className="block truncate leading-5" style={{ color: 'var(--cr-text2)' }}>
              {SEARCH_ENGINES[id].url}
            </span>
          </span>
          {id !== engine && <Button onClick={() => set({ searchEngine: id })}>Make default</Button>}
        </div>
      ))}
      <div className="flex items-center justify-between gap-2 pr-5">
        <CardHeading title="Site search" sub="Type a shortcut in the Command Bar, then press Tab to search that site." />
        <Button disabled={sites.length >= 100} onClick={() => edit({ name: '', keyword: '', url: '' })}>Add</Button>
      </div>
      {sites.map(s => (
        <div key={s.keyword} className="flex min-h-[52px] items-center gap-2 pl-10 pr-5">
          <div className="min-w-0 flex-1">
            <div className="flex items-center gap-2">
              <span className="truncate">{s.name}</span>
              <span className="max-w-[45%] truncate rounded-md bg-[var(--cr-field)] px-2 py-0.5 text-[12px]">{s.keyword}</span>
            </div>
            <div className="truncate text-[12px] leading-5" style={{ color: 'var(--cr-text2)' }} title={s.url}>{s.url}</div>
          </div>
          <IconButton title={`Edit ${s.name}`} onClick={() => edit(s, s)}><Pencil size={15} /></IconButton>
          <IconButton title={`Remove ${s.name}`} onClick={() => setRemoving(s)}><Trash2 size={15} /></IconButton>
        </div>
      ))}
      {editing && (
        <Dialog title={editing.original ? 'Edit site search' : 'Add site search'} onClose={close} buttons={<>
          <Button disabled={saving} onClick={close}>Cancel</Button>
          <Button primary disabled={!!error || changed || saving} onClick={save}>{editing.original ? 'Save' : 'Add'}</Button>
        </>}>
          {([['name', 'Name', 'Documentation'], ['keyword', 'Shortcut', '@docs'], ['url', 'URL with %s in place of the query', 'https://example.com/search?q=%s']] as const).map(([key, label, placeholder]) => (
            <label key={key} className="mb-3 block"><span className="mb-1 block text-[12px]">{label}</span>
              <TextField label={label} autoFocus={key === 'name'} placeholder={placeholder} disabled={saving} value={editing.draft[key]}
                onChange={value => edit({ ...editing.draft, [key]: value }, editing.original)} onEnter={save} />
            </label>
          ))}
          <div role="status" style={{ color: 'var(--cr-danger)' }}>{changed ? 'This shortcut changed in another window. Reopen it to edit.' :
            failure || (Object.values(editing.draft).every(Boolean) ? error : '')}</div>
        </Dialog>
      )}
      {removing && (
        <DeleteDialog title="Remove site search?" action="Remove" onClose={() => setRemoving(null)}
          onDelete={() => invoke('settings.update', { siteSearches: sites.filter(s => !unchanged(s, removing)) })}>
          Remove the shortcut for {removing.name}? Your search history will stay in this profile.
        </DeleteDialog>
      )}
    </Subpage>
  )
}

// ---------------------------------------------------------------------------
// Default browser and On startup
// ---------------------------------------------------------------------------

export function DefaultBrowserPage({ settings, info }: PageProps): React.JSX.Element {
  const isDefault = useStore((s) => s.app?.isDefaultBrowser ?? false)
  return (
    <Group title="Default browser">
      <Row label="Default browser" sub={isDefault ? 'OpenArc is your default browser' : 'Make OpenArc the default browser'} keywords="Set as default">
        {isDefault ? <CircleCheck size={20} style={{ color: 'var(--cr-accent)' }} /> : <Button onClick={() => invoke('app.setDefaultBrowser')}>Make default</Button>}
      </Row>
      <ToggleRow
        label="Open links from other apps in Little OpenArc"
        sub={info?.profileId === null ? 'Change link routing in a regular window' : settings.linkRouting?.defaultSpaceId ? 'Turning this on replaces the default Space in Air Traffic Control' : 'Applies when no Air Traffic Control rule matches'}
        disabled={!info || info.profileId === null}
        value={settings.openExternalLinksInLittleArc}
        onChange={(openExternalLinksInLittleArc) => set({ openExternalLinksInLittleArc })}
      />
    </Group>
  )
}

export function StartupPage({ settings }: PageProps): React.JSX.Element {
  return (
    <Group title="On startup">
      <RadioGroup
        sep={false}
        value={settings.restoreSession ? 'continue' : 'blank'}
        onChange={(v) => set({ restoreSession: v === 'continue' })}
        options={[
          { value: 'blank', label: 'Open a new window', sub: 'Your Spaces and tabs stay in the sidebar, but none of them is open' },
          { value: 'continue', label: 'Continue where you left off', sub: 'Reopen the tab you were on in each Space' }
        ]}
      />
    </Group>
  )
}

// ---------------------------------------------------------------------------
// Languages
// ---------------------------------------------------------------------------

const LANGUAGE_CODES =
  'af am ar az be bg bn bs ca cs cy da de de-AT de-CH el en en-AU en-CA en-GB en-IN en-NZ en-US en-ZA es es-419 es-ES es-MX et eu fa fi fil fr fr-CA fr-CH fr-FR ga gl gu he hi hr hu hy id is it ja ka kk km kn ko lo lt lv mk ml mn mr ms my nb ne nl pa pl pt pt-BR pt-PT ro ru si sk sl sq sr sv sw ta te th tr uk ur uz vi zh zh-CN zh-HK zh-TW zu'.split(' ')

function useLanguageName(): (code: string) => string {
  const names = useMemo(() => new Intl.DisplayNames([navigator.language], { type: 'language', languageDisplay: 'standard' }), [])
  return (code) => {
    try {
      return names.of(code) ?? code
    } catch {
      return code
    }
  }
}

export function LanguagesPage({ settings, info }: PageProps): React.JSX.Element {
  const mac = useMac()
  const label = useLanguageName()
  const [adding, setAdding] = useState(false)
  const custom = settings.preferredLanguages.length > 0
  const preferred = custom ? settings.preferredLanguages : info?.systemLanguages ?? []
  const save = (list: string[]): void => set({ preferredLanguages: list })
  const moveUp = (i: number): void => save([...preferred.slice(0, i - 1), preferred[i], preferred[i - 1], ...preferred.slice(i + 1)])

  return (
    <>
      <Group title="Preferred languages">
        <Row label="Websites will show content in your preferred languages, when possible" sub={custom ? undefined : 'Using your Mac’s language order'} keywords="Accept-Language, Add languages" />
        {preferred.map((code, i) => (
          <div key={code} className={`flex min-h-[48px] items-center gap-4 pl-5 pr-3 ${SEP}`}>
            <span className="w-5 tabular-nums" style={{ color: 'var(--cr-text2)' }}>
              {i + 1}.
            </span>
            <span className="min-w-0 flex-1 truncate">
              <Hl text={label(code)} />
            </span>
            <IconButton title="Move up" disabled={i === 0} onClick={() => moveUp(i)}>
              <ArrowUp size={18} />
            </IconButton>
            <IconButton title="Remove" disabled={preferred.length === 1} onClick={() => save(preferred.filter((c) => c !== code))}>
              <X size={18} />
            </IconButton>
          </div>
        ))}
        <div className={`flex gap-2 px-5 py-3 ${SEP}`}>
          <Button onClick={() => setAdding(true)}>Add languages</Button>
          {custom && <Button onClick={() => save([])}>Use system languages</Button>}
        </div>
      </Group>
      <TranslateGroup settings={settings} preferred={preferred} />
      <Group title="Spell check">
        <ToggleRow label="Check for spelling errors when you type text on web pages" keywords="Spelling, Dictionary" value={settings.spellcheck} onChange={(spellcheck) => set({ spellcheck })} />
        {settings.spellcheck &&
          (mac ? (
            <Row label="Spell check languages" sub="macOS detects the language you’re typing in automatically" />
          ) : (
            info && <SpellcheckLanguages available={info.spellcheckLanguages} selected={settings.spellcheckLanguages.length ? settings.spellcheckLanguages : info.activeSpellcheckLanguages} label={label} />
          ))}
      </Group>
      {adding && (
        <AddLanguagesDialog
          existing={preferred}
          extra={info?.spellcheckLanguages ?? []}
          label={label}
          onAdd={(codes) => save([...preferred, ...codes])}
          onClose={() => setAdding(false)}
        />
      )}
    </>
  )
}

const TRANSLATE_CODES = TRANSLATE_LANGUAGES.map((l) => l.code)

/** Chrome's "Google Translate" card: the switch, the language pages are translated into, and the always and never lists. */
function TranslateGroup({ settings, preferred }: { settings: PageProps['settings']; preferred: string[] }): React.JSX.Element {
  const [adding, setAdding] = useState<'always' | 'never' | null>(null)
  const target = settings.translateTarget ?? (translateCode(preferred[0]) || 'en')
  // Until the list is edited it is the languages you read, as in Chrome.
  const never = settings.translateNeverLanguages ?? [...new Set(preferred.map(translateCode).filter(Boolean))]
  const always = settings.translateAlwaysLanguages
  const sites = settings.translateNeverSites
  const list = (codes: string[], remove: (code: string) => void, empty: string, name: (code: string) => string = translateLanguageName): React.JSX.Element =>
    codes.length ? (
      <>
        {codes.map((code) => (
          <div key={code} className={`flex min-h-[48px] items-center gap-4 pl-5 pr-3 ${SEP}`}>
            <span className="min-w-0 flex-1 truncate">
              <Hl text={name(code)} />
            </span>
            <IconButton title="Remove" onClick={() => remove(code)}>
              <X size={18} />
            </IconButton>
          </div>
        ))}
      </>
    ) : (
      <div className={`px-5 py-3 ${SEP}`} style={{ color: 'var(--cr-text2)' }}>
        {empty}
      </div>
    )
  return (
    <Group title="Google Translate" id="translate">
      <ToggleRow
        label="Use Google Translate"
        sub="When on, Google Translate will offer to translate sites into your preferred language. It can also automatically translate sites."
        keywords="Translate, Translation, Languages"
        value={settings.translateEnabled}
        onChange={(translateEnabled) => set({ translateEnabled })}
      />
      {settings.translateEnabled && (
        <>
          <Row label="Translate into this language">
            <Select value={target} options={TRANSLATE_LANGUAGES.map((l): [string, string] => [l.code, l.name])} onChange={(translateTarget) => set({ translateTarget })} label="Translate into this language" />
          </Row>
          <Row label="Automatically translate these languages">
            <Button onClick={() => setAdding('always')}>Add languages</Button>
          </Row>
          {list(always, (code) => set({ translateAlwaysLanguages: always.filter((c) => c !== code) }), 'No languages added')}
          <Row label="Never offer to translate these languages">
            <Button onClick={() => setAdding('never')}>Add languages</Button>
          </Row>
          {list(never, (code) => set({ translateNeverLanguages: never.filter((c) => c !== code) }), 'No languages added')}
          <Row label="Never offer to translate these sites" />
          {list(sites, (host) => set({ translateNeverSites: sites.filter((h) => h !== host) }), 'No sites added', (host) => host)}
        </>
      )}
      {adding && (
        <AddLanguagesDialog
          codes={TRANSLATE_CODES}
          existing={adding === 'always' ? [...always, target] : never}
          extra={[]}
          label={translateLanguageName}
          onAdd={(codes) =>
            // A language is in one list or the other, as in Chrome.
            adding === 'always'
              ? set({ translateAlwaysLanguages: [...always, ...codes], translateNeverLanguages: never.filter((c) => !codes.includes(c)) })
              : set({ translateNeverLanguages: [...never, ...codes], translateAlwaysLanguages: always.filter((c) => !codes.includes(c)) })
          }
          onClose={() => setAdding(null)}
        />
      )}
    </Group>
  )
}

function SpellcheckLanguages({ available, selected, label }: { available: string[]; selected: string[]; label: (code: string) => string }): React.JSX.Element {
  const toggle = (code: string, on: boolean): void => {
    const next = on ? [...selected, code] : selected.filter((c) => c !== code)
    if (next.length) set({ spellcheckLanguages: next })
  }
  return (
    <div className={`grid max-h-[260px] grid-cols-2 gap-x-4 overflow-y-auto px-5 py-2 ${SEP}`}>
      {[...available]
        .sort((a, b) => label(a).localeCompare(label(b)))
        .map((code) => (
          <Checkbox key={code} label={label(code)} value={selected.includes(code)} disabled={selected.length === 1 && selected[0] === code} onChange={(v) => toggle(code, v)} />
        ))}
    </div>
  )
}

function AddLanguagesDialog({
  existing,
  extra,
  label,
  onAdd,
  onClose,
  codes = LANGUAGE_CODES
}: {
  existing: string[]
  extra: string[]
  label: (code: string) => string
  onAdd: (codes: string[]) => void
  onClose: () => void
  /** The languages on offer; the browser's own list when left out. */
  codes?: string[]
}): React.JSX.Element {
  const [filter, setFilter] = useState('')
  const [picked, setPicked] = useState<string[]>([])
  const f = filter.trim().toLowerCase()
  const all = [...new Set([...codes, ...extra])].filter((c) => !existing.includes(c)).sort((a, b) => label(a).localeCompare(label(b)))
  const shown = all.filter((c) => !f || label(c).toLowerCase().includes(f) || c.toLowerCase().includes(f))
  return (
    <Dialog
      title="Add languages"
      onClose={onClose}
      buttons={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button
            primary
            disabled={!picked.length}
            onClick={() => {
              onAdd(picked)
              onClose()
            }}
          >
            Add
          </Button>
        </>
      }
    >
      <TextField value={filter} onChange={setFilter} placeholder="Search languages" autoFocus label="Search languages" />
      <div className="mt-2 h-[300px] overflow-y-auto">
        {!shown.length && <p className="py-3" role="status">No languages found</p>}
        {shown.map((code) => (
          <Checkbox key={code} label={label(code)} value={picked.includes(code)} onChange={(v) => setPicked((p) => (v ? [...p, code] : p.filter((c) => c !== code)))} />
        ))}
      </div>
    </Dialog>
  )
}

// ---------------------------------------------------------------------------
// Downloads, Accessibility, System
// ---------------------------------------------------------------------------

export function DownloadsPage({ settings, info }: PageProps): React.JSX.Element {
  return (
    <Group title="Downloads">
      <Row label="Location" sub={<span className="select-text break-all">{settings.downloadPath ?? info?.downloads}</span>} keywords="Downloads folder">
        {settings.downloadPath && <Button onClick={() => set({ downloadPath: null })}>Reset</Button>}
        <Button onClick={() => invoke('settings.chooseDownloadPath')}>Change</Button>
      </Row>
      <ToggleRow label="Ask where to save each file before downloading" value={settings.askWhereToSave} onChange={(askWhereToSave) => set({ askWhereToSave })} />
      <Row label="Show downloads" sub="See the files you’ve downloaded" keywords="Download history" link="external" onClick={() => invoke('command.run', { id: 'library.downloads' })} />
    </Group>
  )
}

export function AccessibilityPage({ go }: PageProps): React.JSX.Element {
  const mac = useMac()
  return (
    <Group title="Accessibility">
      <Row label="Font size and page zoom" sub="Make text and pages bigger" keywords="Text size, Zoom" link="arrow" onClick={() => go('appearance')} />
      <Row
        label="Add accessibility features"
        sub="Open Chrome Web Store"
        keywords="Extensions, Screen reader"
        link="external"
        onClick={() => openTab('https://chromewebstore.google.com/category/extensions/make_chrome_yours/accessibility')}
      />
      {mac && <Row label="Open your computer’s accessibility settings" keywords="VoiceOver, Zoom, Display" link="external" onClick={() => invoke('browser.openSystem', { target: 'accessibility' })} />}
    </Group>
  )
}

const PROXY_MODES: [ProxySettings['mode'], string][] = [
  ['system', 'Your computer’s settings'],
  ['direct', 'No proxy'],
  ['manual', 'Manual']
]

export function SystemPage({ settings, info, onNetworkRetry }: PageProps): React.JSX.Element {
  const mac = useMac()
  const pending = !!info && settings.hardwareAcceleration !== info.hardwareAcceleration
  return (
    <Group title="System">
      <Row label="Use graphics acceleration when available" sub={pending ? 'Relaunch OpenArc to apply this change' : undefined} keywords="GPU, Hardware acceleration">
        {pending && (
          <Button primary onClick={() => invoke('browser.relaunch')}>
            Relaunch
          </Button>
        )}
        <Toggle value={settings.hardwareAcceleration} onChange={(hardwareAcceleration) => set({ hardwareAcceleration })} label="Use graphics acceleration when available" />
      </Row>
      {mac && <Row label="Open your computer’s proxy settings" keywords="Network" link="external" onClick={() => invoke('browser.openSystem', { target: 'proxy' })} />}
      <ProxyServerRow proxy={settings.proxy} info={info} onNetworkRetry={onNetworkRetry} />
      <ToggleRow label="Developer Mode for localhost sites" sub="Show the full address and developer tools on local servers by default" value={settings.developerModeOnLocalhost} onChange={(developerModeOnLocalhost) => set({ developerModeOnLocalhost })} />
      <ToggleRow label="Warn before quitting" sub="Ask before OpenArc quits when you press ⌘Q" value={settings.warnBeforeQuit} onChange={(warnBeforeQuit) => set({ warnBeforeQuit })} />
    </Group>
  )
}

function ProxyServerRow({ proxy, info, onNetworkRetry }: { proxy: ProxySettings } & Pick<PageProps, 'info' | 'onNetworkRetry'>): React.JSX.Element {
  const { save, saving, error, clear } = useNetworkEdit(onNetworkRetry)
  const [manual, setManual] = useState(proxy.mode === 'manual')
  const [server, setServer] = useState(proxy.server)
  useEffect(() => {
    setManual(proxy.mode === 'manual')
    setServer(proxy.server)
  }, [proxy.mode, proxy.server])
  const value = proxyServer(server)
  const changed = proxy.mode !== 'manual' || value !== proxy.server || info?.proxyFailed
  const invalid = !!server.trim() && !value
  const select = (mode: ProxySettings['mode']): void => {
    clear()
    if (mode === 'manual') {
      setManual(true)
    } else if (mode === proxy.mode && !info?.proxyFailed) {
      setManual(false)
      setServer(proxy.server)
    } else {
      void save({ proxy: { ...proxy, mode } })
    }
  }
  const apply = (): void => {
    if (changed && value) void save({ proxy: { mode: 'manual', server: value } })
  }
  const message = error || (invalid ? 'Enter a host and port. Supported protocols are HTTP, HTTPS, SOCKS4 and SOCKS5.' : info?.proxyFailed ? 'OpenArc couldn’t apply the saved proxy. Check the server or choose a different mode.' : '')
  return (
    <>
      <Row label="Proxy used by OpenArc" sub={info?.proxyControlled ? 'An extension controls the proxy in this profile. Your settings apply when it releases control.' : 'Use your computer’s proxy, connect directly, or set a proxy server just for OpenArc'} keywords="Proxy server">
        <Select value={manual ? 'manual' : proxy.mode} options={PROXY_MODES} onChange={select} label="Proxy" disabled={saving} />
      </Row>
      {manual && (
        <div className="px-5 py-3">
          <div className="break-all pb-1.5" style={{ color: 'var(--cr-text2)' }}>
            {proxy.mode === 'manual' && proxy.server ? 'Saved server · ' + proxy.server : 'Save a server to apply manual proxy settings.'}
          </div>
          <div className="flex items-center gap-3">
            <TextField
              value={server}
              onChange={v => {
                clear()
                setServer(v)
              }}
              onEnter={apply}
              placeholder="host:port"
              invalid={invalid}
              disabled={saving}
              label="Proxy server"
            />
            <Button disabled={saving || !value || !changed} onClick={apply}>Save</Button>
          </div>
        </div>
      )}
      {message && <p role="alert" className="px-5 pb-3" style={{ color: 'var(--cr-danger)' }}>{message}</p>}
    </>
  )
}

// ---------------------------------------------------------------------------
// Reset and About
// ---------------------------------------------------------------------------

export function ResetPage(): React.JSX.Element {
  const [open, setOpen] = useState(false)
  const [pending, setPending] = useState(false)
  const [failed, setFailed] = useState(false)
  const reset = async (): Promise<void> => {
    if (pending) return
    setPending(true)
    setFailed(false)
    try {
      await invoke('browser.resetSettings')
      setOpen(false)
    } catch {
      setFailed(true)
    } finally {
      setPending(false)
    }
  }
  return (
    <>
      <Group title="Reset settings">
        <Row label="Restore settings to their original defaults" keywords="Reset, Defaults" link="arrow" onClick={() => {
          setFailed(false)
          setOpen(true)
        }} />
      </Group>
      {open && (
        <Dialog
          title="Reset settings?"
          onClose={() => { if (!pending) setOpen(false) }}
          buttons={
            <>
              <Button disabled={pending} onClick={() => setOpen(false)}>Cancel</Button>
              <Button primary disabled={pending} onClick={() => void reset()}>
                {pending ? 'Resetting…' : 'Reset settings'}
              </Button>
            </>
          }
        >
          This will reset your search engine, startup, appearance, privacy and security, performance, language, download and system settings. Your Spaces, tabs, profiles, history, extensions,
          link routes, keyboard shortcuts and app icon won’t change.
          {failed && <span role="alert" className="mt-3 block text-red-600 dark:text-red-400">Couldn’t finish resetting settings. Check your network settings and try again.</span>}
        </Dialog>
      )}
    </>
  )
}

export function AboutPage({ settings, info, searching }: PageProps): React.JSX.Element {
  const updates = useStore((s) => s.app?.hasUpdateFeed || s.app?.selfUpdates)
  const v = info?.versions
  const versions: [string, string | undefined][] = [
    ['Chromium', v?.chrome],
    ['Electron', v?.electron],
    ['Node.js', v?.node],
    ['V8', v?.v8],
    ['Widevine DRM', info ? info.widevine ?? 'Not included in this build' : undefined]
  ]
  return (
    <>
      <Group title="About OpenArc">
        <div className="flex min-h-[72px] items-center gap-4 px-5 py-3">
          <AppIcon size={40} />
          <span className="text-[18px] leading-6">OpenArc</span>
        </div>
        <Row
          icon={updates && <CircleCheck size={20} className="shrink-0" style={{ color: 'var(--cr-accent)' }} />}
          label="OpenArc updates"
          sub={v && info ? `Version ${v.app}${updates ? ' (Release Build)' : info.packaged ? '' : ' (Development Build)'} (${info.arch})${HOMEPAGE && !updates ? ' · Manual updates' : ''}` : undefined}
          keywords="Version, Check for updates"
        >
          {updates || HOMEPAGE ? <Button onClick={() => invoke('app.checkForUpdates')}>Check for updates</Button> : <span style={{ color: 'var(--cr-text2)' }}>Manual updates only</span>}
        </Row>
        {updates && (
          <ToggleRow
            label="Automatically update OpenArc"
            sub="Download updates in the background and install them when OpenArc restarts"
            value={settings.autoUpdate}
            onChange={(autoUpdate) => set({ autoUpdate })}
          />
        )}
        {HOMEPAGE ? (
          <>
            <Row label="Get help with OpenArc" link="external" onClick={() => openTab(`${HOMEPAGE}#readme`)} />
            <Row label="Report an issue" keywords="Feedback, Bug" link="external" onClick={() => openTab(`${HOMEPAGE}/issues/new`)} />
          </>
        ) : (
          <Row label="Keyboard shortcuts" sub="Learn how to open a tab, search your Spaces and switch between pages." keywords="Help" link="external" onClick={() => invoke('settings.open', { section: 'shortcuts' })} />
        )}
        <Row label="Chrome URLs" sub="Built-in pages for troubleshooting, like chrome://gpu" keywords="chrome://" link="external" onClick={() => openTab('openarc://chrome-urls')} />
      </Group>
      <Group title="Versions">
        {versions.map(([label, value]) => (
          <Row key={label} label={label}>
            <span className="select-text tabular-nums" style={{ color: 'var(--cr-text2)' }}>
              {value}
            </span>
          </Row>
        ))}
        <Row label="Profile path" sub={<span className="select-text break-all">{info?.userData}</span>} keywords="User data folder" />
      </Group>
      {!searching && (
        <footer className="px-1 pt-6 text-[12px] leading-[18px]" style={{ color: 'var(--cr-text2)' }}>
          <div>OpenArc</div>
          <div>Copyright {new Date().getFullYear()} OpenArc contributors. OpenArc is open source under the MIT License.</div>
          <div>This build includes electron-chrome-extensions, so it is distributed under the GNU General Public License v3.</div>
          <div>OpenArc is made possible by the Chromium open source project, Electron, and other open source software.</div>
        </footer>
      )}
    </>
  )
}
