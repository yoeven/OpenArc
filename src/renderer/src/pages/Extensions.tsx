import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { Puzzle, RotateCw, Search, ShoppingBag, X } from 'lucide-react'
import type { ActionResult, ExtensionSiteAccess } from '@shared/actions'
import type { ExtensionInfo } from '@shared/types'
import { invoke } from '../lib/api'
import { useStore } from '../lib/store'

const EMPTY: ExtensionInfo[] = []
const BUTTON = 'h-8 rounded-full border border-[var(--oa-divider)] px-3 text-[12px] hover:bg-[var(--oa-hover)] disabled:opacity-50'
const errorText = (error: unknown): string => (error instanceof Error ? error.message.replace(/^.*?Error: /, '') : 'Unable to update this extension.')
type Section = 'extensions' | 'shortcuts'

export function ExtensionsPage(): React.JSX.Element {
  const [profileId, setProfileId] = useState<string | null>()
  const profile = useStore(s => s.app?.profiles.find(p => p.id === profileId))
  const extensions = useStore(s => profileId ? s.app?.extensions[profileId] : undefined) ?? EMPTY
  const [filter, setFilter] = useState('')
  const [devMode, setDevMode] = useState(false)
  const [section, setSection] = useState<Section>(location.pathname === '/shortcuts' ? 'shortcuts' : 'extensions')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')

  useEffect(() => {
    let alive = true
    invoke('extension.list').then(id => {
      if (!alive) return
      setProfileId(id)
      if (id) {
        try { setDevMode(localStorage.getItem('developerMode') === 'true') } catch { /* Storage may be disabled. */ }
      }
    }).catch(err => { if (alive) setError(errorText(err)) })
    return () => { alive = false }
  }, [])

  const run = async (action: () => Promise<void>): Promise<void> => {
    if (busy) return
    setBusy(true)
    setError('')
    try {
      await action()
    } catch (err) {
      setError(errorText(err))
    } finally {
      setBusy(false)
    }
  }

  if (profileId === undefined && !error) return <p className="p-6 text-[13px] oa-dim" role="status">Loading…</p>
  if (!profileId) {
    return (
      <div className="flex h-full flex-col items-center justify-center gap-3 px-8 text-center">
        <Puzzle size={28} className="oa-dim" />
        <h1 className="text-[18px] font-semibold">Extensions</h1>
        <p role="status" className="text-[13px] oa-dim">{error || 'Open a regular window to manage extensions. Extensions are off in Incognito.'}</p>
      </div>
    )
  }
  const q = filter.trim().toLowerCase()
  const filtered = extensions.filter(ext => !q || [ext.name, ext.id, ext.description].some(text => text?.toLowerCase().includes(q)))

  return (
    <div className="flex min-h-full max-[720px]:flex-col">
      <nav className="flex w-[220px] shrink-0 flex-col gap-1 border-r px-3 py-5 max-[720px]:w-auto max-[720px]:flex-row max-[720px]:flex-wrap max-[720px]:border-r-0 max-[720px]:border-b max-[720px]:py-2" style={{ borderColor: 'var(--oa-divider)' }}>
        {(['extensions', 'shortcuts'] as const).map(key => (
          <button key={key} aria-current={section === key ? 'page' : undefined} className="rounded-[10px] px-3 py-2 text-left text-[13px] font-medium hover:bg-[var(--oa-hover)]"
            style={section === key ? { background: 'color-mix(in srgb, var(--oa-accent) 16%, transparent)', color: 'var(--oa-accent)' } : undefined}
            onClick={() => setSection(key)}>
            {key === 'extensions' ? 'My extensions' : 'Keyboard shortcuts'}
          </button>
        ))}
        <div className="flex-1" />
        <button className="flex items-start gap-2 rounded-[10px] px-2.5 py-2.5 text-left hover:bg-[var(--oa-hover)]" onClick={() => run(() => invoke('extension.openStore'))}>
          <ShoppingBag size={16} className="shrink-0 oa-dim" />
          <span className="text-[12px] leading-[16px] oa-dim">Chrome Web Store</span>
        </button>
      </nav>
      <main className="min-w-0 flex-1 px-6 pt-5 pb-10 max-[520px]:px-3">
        <div className="mb-4 flex flex-wrap items-center gap-3">
          <Puzzle size={20} className="oa-dim" />
          <h1 className="text-[18px] font-semibold">{section === 'extensions' ? 'Extensions' : 'Keyboard shortcuts'}</h1>
          {section === 'extensions' && <>
            <div className="flex h-9 min-w-0 flex-[1_1_200px] items-center gap-2 rounded-full px-3.5 focus-within:ring-2 focus-within:ring-[var(--oa-accent)] max-[720px]:order-last max-[720px]:basis-full" style={{ background: 'var(--oa-pill)', maxWidth: 420, margin: '0 auto' }}>
              <Search size={14} className="shrink-0 oa-dim" />
              <input value={filter} onChange={e => setFilter(e.target.value)} onKeyDown={e => { if (e.key === 'Escape' && !e.nativeEvent.isComposing) setFilter('') }}
                placeholder="Search extensions" aria-label="Search extensions" className="min-w-0 flex-1 bg-transparent text-[13px] outline-none placeholder:text-[var(--oa-text-faint)]" />
            </div>
            <label className="flex items-center gap-2 text-[12.5px] oa-dim">
              Developer mode
              <Switch name="Developer mode" checked={devMode} onClick={() => {
                setDevMode(!devMode)
                try { localStorage.setItem('developerMode', String(!devMode)) } catch { /* Session-only preference. */ }
              }} />
            </label>
          </>}
        </div>
        {error && <div role="alert" className="mb-4 text-[13px] text-red-500 [overflow-wrap:anywhere]">{error}</div>}
        {section === 'shortcuts' ? <ExtensionShortcuts profileId={profileId} extensions={extensions} /> : <>
          {devMode && <button disabled={busy} className={BUTTON + ' mb-4'} onClick={() => run(() => invoke('extension.loadUnpacked', { profileId }))}>Load unpacked</button>}
          <div className="mb-3 text-[13px] font-semibold">All Extensions <span className="ml-1 font-normal oa-dim">{profile?.name}</span></div>
          {filtered.length === 0 ? (
            <div role="status" className="flex flex-col items-center gap-3 py-16 text-center">
              <Puzzle size={28} className="oa-faint" />
              <div className="text-[13px] oa-dim [overflow-wrap:anywhere]">{q ? `No extensions match “${filter}”` : 'No extensions installed in this profile yet.'}</div>
            </div>
          ) : (
            <div className="grid grid-cols-[repeat(auto-fill,minmax(min(100%,280px),1fr))] gap-3">
              {filtered.map(ext => <ExtensionCard key={ext.id} ext={ext} profileId={profileId} developer={devMode} />)}
            </div>
          )}
        </>}
      </main>
    </div>
  )
}

function Switch({ name, checked, onClick, disabled }: { name: string; checked: boolean; onClick(): void; disabled?: boolean }): React.JSX.Element {
  return (
    <button role="switch" aria-label={name} aria-checked={checked} onClick={onClick} disabled={disabled}
      className="relative h-[18px] w-[32px] shrink-0 rounded-full transition-colors disabled:opacity-50 motion-reduce:transition-none"
      style={{ background: checked ? 'var(--oa-accent)' : 'var(--oa-divider)' }}>
      <span className="absolute left-[2px] top-[2px] h-[14px] w-[14px] rounded-full bg-white transition-transform motion-reduce:transition-none" style={{ transform: checked ? 'translateX(14px)' : undefined }} />
    </button>
  )
}

function SiteAccess({ choice, busy, change }: { choice: ExtensionSiteAccess; busy: boolean; change(access: ExtensionSiteAccess): void }): React.JSX.Element {
  const [adding, setAdding] = useState(false)
  const [site, setSite] = useState('')
  const mode = adding ? 'specific' : choice.mode
  const allow = (sites: string[]): void => change({ mode: sites.length ? 'specific' : 'click', sites })
  return (
    <fieldset disabled={busy} className="mt-4 min-w-0 rounded-xl border border-[var(--oa-divider)] p-3">
      <label className="flex flex-wrap items-center justify-between gap-2 font-semibold">
        Site access
        <select aria-label="Site access" className="h-8 max-w-full rounded-md bg-[var(--oa-pill)] px-2 font-normal" value={mode}
          onChange={e => {
            const next = e.target.value as ExtensionSiteAccess['mode']
            setAdding(next === 'specific' && choice.mode !== 'specific')
            if (next !== 'specific' && next !== choice.mode) change({ mode: next, sites: [] })
          }}>
          <option value="click">On click</option>
          <option value="specific">On specific sites</option>
          <option value="all">On all requested sites</option>
        </select>
      </label>
      {mode === 'specific' && <>
        {choice.sites.map(value => (
          <div key={value} className="mt-2 flex items-center justify-between gap-2">
            <span className="min-w-0">{value}</span>
            <button title="Remove site" aria-label={'Remove ' + value} className="shrink-0 rounded-full p-1.5 hover:bg-[var(--oa-hover)]" onClick={() => allow(choice.sites.filter(s => s !== value))}><X size={14} /></button>
          </div>
        ))}
        <form className="mt-2 flex items-center gap-2" onSubmit={e => { e.preventDefault(); if (site.trim()) allow([...choice.sites, site.trim()]) }}>
          <input autoFocus={adding} value={site} onChange={e => setSite(e.target.value)} aria-label="Site to allow" placeholder="https://example.com"
            className="h-8 min-w-0 flex-1 rounded-lg bg-[var(--oa-pill)] px-2 outline-none focus:ring-2 focus:ring-[var(--oa-accent)]" />
          <button type="submit" className={BUTTON} disabled={!site.trim()}>Add</button>
        </form>
        <p className="mt-2 text-[12px] oa-dim">{adding && 'Add the first site to apply this setting. '}Use HTTP or HTTPS. Each entry covers one host on all ports.</p>
      </>}
      <p className="mt-2 text-[12px] oa-dim">
        {mode === 'all' ? 'Allows automatic access to requested sites and approved optional sites.' :
          (mode === 'click' ? 'Click the extension to run it on a requested website in this tab.' : 'On other requested websites, click the extension to run it in that tab.') + ' Some scripts need automatic access to work.'}
      </p>
      <p className="mt-1 text-[12px] oa-dim">Changing access reloads the extension. Reload open pages to apply the change to existing scripts.</p>
    </fieldset>
  )
}

function ExtensionPermissions({ details, busy, change, revoke }: {
  details: ActionResult<'extension.details'>
  busy: boolean
  change(access: ExtensionSiteAccess): void
  revoke(origin: string): void
}): React.JSX.Element {
  const sites = (origins: string[]) => origins.map(site => <p key={site} className="oa-dim">{site === '<all_urls>' ? 'All sites' : site}</p>)
  const temporary = details.permissions.includes('activeTab')
  const optional = details.optionalPermissions.length + details.optionalOrigins.length
  const saved = details.grantedPermissions.length + details.grantedOrigins.length
  return (
    <>
      {details.siteAccess && <SiteAccess key={JSON.stringify(details.siteAccess)} choice={details.siteAccess} busy={busy} change={change} />}
      <h3 className="mt-4 mb-1 font-semibold">Required permissions</h3>
      <p className="oa-dim">{details.permissions.join(', ') || 'None'}</p>
      {temporary && <p className="mt-1 oa-dim">activeTab gives temporary access when you use this extension on a tab.</p>}
      <h3 className="mt-4 mb-1 font-semibold">Required sites and content scripts</h3>
      {details.origins.length ? sites(details.origins) : <p className="oa-dim">None</p>}
      {optional > 0 && <>
        <h3 className="mt-4 mb-1 font-semibold">Optional permissions it can request</h3>
        {!!details.optionalPermissions.length && <p className="oa-dim">{details.optionalPermissions.join(', ')}</p>}
        {sites(details.optionalOrigins)}
      </>}
      {(optional > 0 || saved > 0) && <>
        <h3 className="mt-4 mb-1 font-semibold">Optional access granted in this profile</h3>
        {!saved && <p className="oa-dim">None</p>}
        {!!details.grantedPermissions.length && <p className="oa-dim">{details.grantedPermissions.join(', ')}</p>}
        {details.grantedOrigins.map(origin => (
          <div key={origin} className="mt-1 flex items-center justify-between gap-2">
            <span className="min-w-0 oa-dim">{origin === '<all_urls>' ? 'All sites' : origin}</span>
            <button disabled={busy} className={BUTTON + ' shrink-0'} aria-label={'Revoke ' + origin} onClick={() => revoke(origin)}>Revoke</button>
          </div>
        ))}
      </>}
      {(temporary || !!details.optionalOrigins.length) && <p className="mt-4 text-[12px] oa-dim">Other sites can still allow ordinary cross-origin requests.</p>}
    </>
  )
}

function ExtensionCard({ ext, profileId, developer }: { ext: ExtensionInfo; profileId: string; developer: boolean }): React.JSX.Element {
  const dialog = useRef<HTMLDialogElement>(null)
  const [details, setDetails] = useState<ActionResult<'extension.details'> | null>()
  useLayoutEffect(() => {
    if (details !== undefined && !dialog.current?.open) dialog.current?.showModal()
  }, [details])
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const detailsVersion = useRef(ext.version)
  // The action can finish before the next extension list arrives. Only bridge that same row.
  const [acknowledged, setAcknowledged] = useState<{ row: ExtensionInfo; enabled: boolean }>()
  const enabled = acknowledged?.row === ext ? acknowledged.enabled : ext.enabled
  const showingDetails = !!details
  useEffect(() => {
    if (!showingDetails || busy) return
    let version = 0
    const refresh = (): void => {
      if (document.hidden) return
      const request = ++version
      invoke('extension.details', { profileId, id: ext.id }).then(next => {
        if (request === version && dialog.current?.open) {
          detailsVersion.current = ext.version
          setDetails(next)
        }
      }).catch(err => {
        if (request === version) setError(errorText(err))
      })
    }
    window.addEventListener('focus', refresh)
    document.addEventListener('visibilitychange', refresh)
    if (detailsVersion.current !== ext.version) refresh()
    return () => {
      version++
      window.removeEventListener('focus', refresh)
      document.removeEventListener('visibilitychange', refresh)
    }
  }, [showingDetails, busy, profileId, ext.id, ext.version])
  const target = { profileId, id: ext.id }
  const changeAccess = (action: () => Promise<void>): void => {
    void run(async () => {
      try {
        await action()
      } finally {
        const updated = await invoke('extension.details', target)
        if (dialog.current?.open) setDetails(updated)
      }
    })
  }
  const run = async (action: () => Promise<void>): Promise<void> => {
    if (busy) return
    setBusy(true)
    setError('')
    try {
      await action()
    } catch (err) {
      setError(errorText(err))
    } finally {
      setBusy(false)
    }
  }

  return (
    <article className="flex min-h-[156px] min-w-0 flex-col rounded-[12px] border border-[var(--oa-divider)] bg-[var(--oa-overlay-bg)] p-4">
      <div className="flex items-start gap-3" style={{ opacity: enabled ? 1 : 0.72 }}>
        {ext.icon ? <img src={ext.icon} alt="" className="h-10 w-10 rounded-[8px]" /> : <Puzzle size={36} className="shrink-0 oa-dim" />}
        <div className="min-w-0 flex-1">
          <h2 className="truncate text-[14px] font-semibold" title={ext.name}>{ext.name}</h2>
          <div className="mt-1 line-clamp-2 text-[12px] leading-[16px] oa-dim">{ext.description || (ext.version ? `Version ${ext.version}` : 'Extension files unavailable')}</div>
          {developer && <div className="mt-2 select-text text-[11px] oa-dim [overflow-wrap:anywhere]">{ext.id}</div>}
        </div>
      </div>
      <div className="flex-1" />
      {enabled && ext.updateVersion && (
        <div className="mt-3 flex flex-wrap items-center gap-2 text-[12px]">
          <span className="flex-1">Version {ext.updateVersion} needs additional permissions.</span>
          <button className={BUTTON} disabled={busy} onClick={() => run(() => invoke('extension.reviewUpdate', target))}>Review update</button>
        </div>
      )}
      {error && <div role="alert" className="mt-2 text-[12px] text-red-500 [overflow-wrap:anywhere]">{error}</div>}
      <div className="mt-3 flex flex-wrap items-center gap-2">
        <button className={BUTTON} disabled={busy} onClick={() => run(async () => {
          const next = await invoke('extension.details', target)
          detailsVersion.current = ext.version
          setDetails(next)
        })}>Details</button>
        <button className={BUTTON} disabled={busy} onClick={() => setDetails(null)}>Remove</button>
        <div className="flex-1" />
        {developer && enabled && <button disabled={busy} aria-label={`Reload ${ext.name}`} title="Reload" className="rounded-full p-1.5 oa-dim hover:bg-[var(--oa-hover)]" onClick={() => run(() => invoke('extension.reload', target))}><RotateCw size={15} /></button>}
        <Switch name={ext.name} checked={enabled} disabled={busy} onClick={() => run(async () => {
          await invoke('extension.toggle', { ...target, enabled: !enabled })
          setAcknowledged({ row: ext, enabled: !enabled })
        })} />
      </div>
      <dialog ref={dialog} onClose={event => {
        // A background tab can deliver the previous close event after the dialog has reopened.
        if (!event.currentTarget.open) setDetails(undefined)
      }} aria-labelledby={'title-' + ext.id} className="m-auto max-h-[85vh] w-[420px] max-w-[92vw] overflow-y-auto overscroll-contain rounded-[16px] border border-[var(--oa-divider)] bg-[var(--oa-overlay-bg)] p-5 text-[13px] text-[var(--oa-text)] [overflow-wrap:anywhere] backdrop:bg-black/35">
        <h2 id={'title-' + ext.id} className="mb-3 text-[16px] font-semibold">{details === null ? `Remove “${ext.name}”?` : ext.name}</h2>
        {details ? (
          <div className="select-text">
            {ext.description && <p className="mb-3 oa-dim">{ext.description}</p>}
            <p>{ext.unpacked ? 'Unpacked extension' : 'Extension'} {ext.version}</p>
            <p className="mt-1 text-[12px] oa-dim">{ext.id}</p>
            <ExtensionPermissions details={details} busy={busy}
              change={access => changeAccess(() => invoke('extension.setSiteAccess', { ...target, version: detailsVersion.current, previous: details.siteAccess!, access }))}
              revoke={origin => changeAccess(() => invoke('extension.removeSiteGrant', { ...target, origin }))} />
            {error && <div role="alert" className="mt-3 text-[12px] text-red-500">{error}</div>}
          </div>
        ) : details === null && <p className="oa-dim">This extension will be removed from this profile.{ext.unpacked ? ' Its source folder will be kept.' : ''}</p>}
        <div className="mt-5 flex justify-end gap-2">
          <button className={BUTTON} onClick={() => dialog.current?.close()}>{details === null ? 'Cancel' : 'Done'}</button>
          {details === null && <button className="h-8 rounded-full bg-[var(--oa-accent)] px-4 text-[var(--oa-accent-text)]" onClick={() => {
            dialog.current?.close()
            run(() => invoke('extension.remove', target))
          }}>Remove</button>}
        </div>
      </dialog>
    </article>
  )
}

function ExtensionShortcuts({ profileId, extensions }: { profileId: string; extensions: ExtensionInfo[] }): React.JSX.Element {
  const [commands, setCommands] = useState<ActionResult<'extension.commands'>>({})
  const [recording, setRecording] = useState('')
  const [error, setError] = useState('')
  const active = extensions.filter(ext => ext.enabled && commands[ext.id]?.length)
  const version = extensions.map(ext => `${ext.id}:${ext.enabled}:${ext.version}`).join()
  useEffect(() => {
    let alive = true
    invoke('extension.commands', { profileId }).then(next => { if (alive) setCommands(next) }).catch(err => { if (alive) setError(errorText(err)) })
    return () => {
      alive = false
      void invoke('extension.cancelShortcut')
    }
  }, [profileId, version])
  const change = async (id: string, name: string, clear = false): Promise<void> => {
    if (recording) return
    setError('')
    if (!clear) setRecording(id + name)
    try {
      await invoke('extension.recordShortcut', { profileId, id, name, clear })
      setCommands(await invoke('extension.commands', { profileId }))
    } catch (err) {
      setError(errorText(err))
    } finally {
      setRecording('')
    }
  }
  return (
    <div className="flex max-w-[680px] flex-col gap-3 text-[13px]">
      {error && <p role="alert" className="text-red-500">{error}</p>}
      {!active.length && <p className="oa-dim">No enabled extensions have keyboard shortcuts.</p>}
      {active.map(ext => (
        <section key={ext.id} className="rounded-[12px] border border-[var(--oa-divider)] bg-[var(--oa-overlay-bg)] p-4">
          <h2 className="mb-3 truncate text-[14px] font-semibold">{ext.name}</h2>
          {commands[ext.id].map(({ name, description, shortcut }) => {
            const title = description || (name.startsWith('_execute_') ? 'Activate the extension' : name)
            const listening = recording === ext.id + name
            return (
              <div key={name} className="flex flex-wrap items-center gap-2 py-1.5">
                <span className="min-w-0 flex-1 [overflow-wrap:anywhere]">{title}</span>
                <button className={BUTTON} aria-label={`${ext.name} — ${title}`} aria-pressed={listening} disabled={!!recording && !listening}
                  onBlur={() => { if (listening) void invoke('extension.cancelShortcut') }}
                  onClick={() => listening ? invoke('extension.cancelShortcut') : change(ext.id, name)}>
                  {listening ? 'Press a shortcut…' : shortcut || 'Set shortcut'}
                </button>
                <button disabled={!shortcut || !!recording} aria-label={`Clear shortcut for ${title}`} className="rounded-full p-1.5 hover:bg-[var(--oa-hover)] disabled:opacity-30" onClick={() => change(ext.id, name, true)}><X size={14} /></button>
              </div>
            )
          })}
        </section>
      ))}
    </div>
  )
}
