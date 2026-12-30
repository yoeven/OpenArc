import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import type { ActionPayload, ActionResult } from '@shared/actions'
import type { Profile } from '@shared/types'
import { invoke } from '../lib/api'

type Request = ActionPayload<'app.import'>
type Source = Request['source']
export type ImportKind = Request['what'][number]
type Profiles = ActionResult<'app.importProfiles'>
type ImportResult = ActionResult<'app.import'>
type ImportPreview = ActionResult<'app.importPreview'>
type Destination = Pick<Profile, 'id' | 'name'>

export const IMPORT_NAMES: Record<Source, string> = { arc: 'Arc', arcmod: 'ArcMod', chrome: 'Chrome', safari: 'Safari', brave: 'Brave', edge: 'Microsoft Edge' }
export const IMPORT_SOURCES = Object.keys(IMPORT_NAMES) as Source[]
export const isArcSource = (source: string | undefined): boolean => source === 'arc' || source === 'arcmod'
export const supportsPrivateImport = (source: string | undefined): boolean => !!source && source !== 'safari'
/** Everything a source offers without choosing first. */
export const defaultKinds = (source: Source): ImportKind[] => source === 'safari'
  ? ['bookmarks', 'history']
  : ['bookmarks', isArcSource(source) ? 'settings' : 'tabs', 'history', 'cookies', 'siteData', 'passwords']
/** Where a single browser profile's data goes. Arc and ArcMod bring their own Spaces. */
export const importPlaces = (source: Source | undefined): string => source === 'safari'
  ? 'Bookmarks become pinned tabs in your current Space.'
  : 'Bookmarks become pinned tabs in your current Space, and open tabs go into Today.'
export const hasPrivateKinds = (what: readonly ImportKind[]): boolean => what.some(k => k === 'cookies' || k === 'siteData' || k === 'passwords')
export const SPACE_MERGE = 'Matching Spaces merge without replacing your edits.'
export const IMPORT_LIMITS = 'Nothing in your other browser is changed. Passkeys stay with your password manager or macOS.'

export function importSummary(source: Source, name: string, what: readonly ImportKind[], res: ImportResult): string {
  const anyImported = !!(res.spaces || res.mergedSpaces || res.bookmarks || res.tabs || res.history || res.settings || res.shortcuts || res.cookies || res.passwords || res.siteDataProfiles || res.archivedTabs || res.extensions)
  if (res.error && !anyImported && !res.passwordsSkipped) return res.error
  const count = (n = 0, one: string, many = one + 's'): string => `${n} ${n === 1 ? one : many}`
  const arc = isArcSource(source)
  const items: string[] = []
  if (what.includes('bookmarks')) {
    if (arc) {
      items.push(count(res.spaces, 'new Space'), count(res.mergedSpaces, 'merged Space'), count(res.bookmarks, 'pinned tab or favorite', 'pinned tabs and favorites'), count(res.tabs, 'Today tab'))
    } else items.push(count(res.bookmarks, 'bookmark'))
  }
  if (!arc && what.includes('tabs')) items.push(count(res.tabs, 'open tab'))
  if (what.includes('history')) items.push(count(res.history, 'history entry', 'history entries'))
  if (arc && what.includes('archive')) items.push(count(res.archivedTabs, 'archived tab'))
  if (arc && what.includes('extensions')) items.push(count(res.extensions, 'extension'))
  if (arc && what.includes('settings')) items.push(count(res.settings, 'setting'), count(res.shortcuts, 'keyboard shortcut'))
  if (what.includes('cookies') && !res.keychainDenied) items.push(count(res.cookies, 'active login cookie'))
  if (what.includes('passwords') && !res.keychainDenied) items.push(count(res.passwords, 'saved password'))
  const reported = res.storageFailures?.length ? items.filter(item => !item.startsWith('0 ')) : items
  const summary = reported.length ? `Imported ${new Intl.ListFormat('en').format(reported)} from ${name}.` : res.siteDataProfiles ? '' : `Finished checking ${name}.`
  const restart = res.restartRequired ? `Restart OpenArc to apply website data for ${count(res.siteDataProfiles, 'profile')}.` : ''
  const skipped = what.includes('passwords') && res.passwordsSkipped ? `Skipped ${count(res.passwordsSkipped, 'password')}. Existing logins stay unchanged.` : ''
  const archive = res.archiveSkipped ? `Skipped ${count(res.archiveSkipped, 'archive entry', 'archive entries')} outside the archive limits or without a usable link and profile.` : ''
  const extensions = res.extensionsSkipped ? `Skipped ${count(res.extensionsSkipped, 'extension')} already present or not approved.` : ''
  const failed = res.extensionsFailed ? `Couldn’t reinstall ${count(res.extensionsFailed, 'extension')}. Retry the import or check the Chrome Web Store.` : ''
  return [summary, skipped, archive, extensions, failed, restart, res.error].filter(Boolean).join(' ')
}

interface Choice {
  source: Source
  name: string
  profiles: Profiles
  id: string
  what: ImportKind[]
}

export interface ImportConfirmation {
  source: Source
  name: string
  key: string
  sourceProfile?: string
  what: ImportKind[]
  preview: ImportPreview
}

export interface ImportRunResponse {
  key: string
  result: ImportResult
  summary: string
}

/** Shared by onboarding, Preferences and the browser settings dialog. Read names only after the user chooses a browser. */
export function useImportProfiles(importing: boolean, completed: string[] = [], alwaysPreview = false) {
  const [choice, setChoice] = useState<Choice | null>(null)
  const [confirm, setConfirm] = useState<ImportConfirmation | null>(null)
  const [inspecting, setInspecting] = useState(false)
  const [quittingSource, setQuittingSource] = useState(false)
  const [failures, setFailures] = useState<NonNullable<ImportResult['storageFailures']>>([])
  const [retrying, setRetrying] = useState<string>()
  const [retried, setRetried] = useState(false)
  const [restartNeeded, setRestartNeeded] = useState(false)
  const [backupPath, setBackupPath] = useState<string | null>(null)
  const [importingAppearance, setImportingAppearance] = useState(false)
  const busy = importing || inspecting || quittingSource || importingAppearance || !!retrying
  const previous = useRef<HTMLElement | null>(null)
  const done = (source: Source, id: string): boolean => completed.includes(`${source}:${id}`) || (id === 'Default' && completed.includes(source))

  useEffect(() => {
    let active = true
    void invoke('app.importBackup').then(res => {
      if (active) setBackupPath(res?.path ?? null)
    }, () => {})
    return () => { active = false }
  }, [])

  useLayoutEffect(() => {
    if (busy || choice || confirm || !previous.current) return
    const target = previous.current
    previous.current = null
    const failuresPanel = document.querySelector<HTMLElement>('dialog[open] [data-storage-failures]')
    if (failuresPanel) {
      failuresPanel.focus({ preventScroll: true })
      failuresPanel.scrollIntoView({ block: 'nearest' })
    } else if (target.isConnected && !target.matches(':disabled')) target.focus()
    else document.querySelector<HTMLElement>('dialog[open] button:not(:disabled):not([data-site-import])')?.focus()
  }, [busy, choice, confirm])

  const execute = async (source: Source, name: string, key: string, what: ImportKind[], sourceProfile?: string): Promise<ImportRunResponse> => {
    const result = await invoke('app.import', { source, sourceProfile, what })
    if (result.restartRequired) setRestartNeeded(true)
    setFailures(result.storageFailures ?? [])
    setRetried(false)
    return { key, result, summary: importSummary(source, name, what, result) }
  }

  const run = async (source: Source, name: string, what: ImportKind[]): Promise<ImportRunResponse | undefined> => {
    if (!choice && !confirm && document.activeElement instanceof HTMLElement) previous.current = document.activeElement
    let key: string = source
    const report = (result: ImportResult): ImportRunResponse => ({ key, result, summary: importSummary(source, name, what, result) })
    let sourceProfile: string | undefined
    if (choice) {
      const selected = choice.profiles.find(p => p.id === choice.id)
      if (source !== choice.source || !selected || done(source, selected.id)) return
      sourceProfile = selected.id
      key = `${source}:${selected.id}`
      name = `${choice.name} · ${selected.name}`
    } else if (source === 'chrome' || source === 'edge' || source === 'brave') {
      const access = await invoke('app.importAccess', { source })
      if (!access.granted) return report({ bookmarks: 0, history: 0, error: access.error ?? `OpenArc couldn’t read ${name}’s data.` })
      const profiles = await invoke('app.importProfiles', { source })
      if (!profiles.length) return report({ bookmarks: 0, history: 0, error: `No local bookmarks or history were found for ${name}.` })
      if (profiles.length > 1 || profiles[0].id !== 'Default' || done(source, 'Default')) {
        const profile = profiles.find(p => !done(source, p.id))
        setChoice({ source, name, profiles, id: profile?.id ?? profiles[0].id, what })
        return
      }
      sourceProfile = 'Default'
    }

    const filteredWhat = supportsPrivateImport(source) ? what : what.filter(k => k === 'bookmarks' || k === 'history')
    if (alwaysPreview || filteredWhat.includes('extensions') || filteredWhat.includes('archive') || (supportsPrivateImport(source) && hasPrivateKinds(filteredWhat))) {
      setInspecting(true)
      try {
        const preview = await invoke('app.importPreview', { source, sourceProfile })
        if (!preview.found) {
          setChoice(null)
          return report({ bookmarks: 0, history: 0, error: preview.error ?? `No local data was found for ${name}.` })
        }
        setChoice(null)
        // A repeat import would replace newer sign-ins, so they need a new choice unless nothing else was selected.
        const others = filteredWhat.filter(k => k !== 'cookies' && k !== 'siteData')
        setConfirm({ source, name, key, sourceProfile, what: preview.signInsImported && others.length ? others : filteredWhat, preview })
        return
      } finally {
        setInspecting(false)
      }
    }

    try {
      return await execute(source, name, key, filteredWhat, sourceProfile)
    } finally {
      setChoice(null)
    }
  }

  const confirmImport = async (quitFirst = false): Promise<ImportRunResponse | undefined> => {
    if (!confirm || !confirm.what.length) return
    const current = confirm
    if (quitFirst && current.preview.sourceRunning) {
      setQuittingSource(true)
      try {
        const quit = await invoke('app.importQuitSource', { source: current.source })
        if (!quit.closed) {
          setConfirm(state => state ? { ...state, preview: { ...state.preview, sourceRunning: true, error: `${IMPORT_NAMES[current.source]} is still open. Quit it if it asked to confirm, then try again — or choose Import Anyway.` } } : null)
          return
        }
        setConfirm(state => state ? { ...state, preview: { ...state.preview, sourceRunning: false, error: undefined } } : null)
      } finally {
        setQuittingSource(false)
      }
    }
    try {
      return await execute(current.source, current.name, current.key, current.what, current.sourceProfile)
    } finally {
      setConfirm(null)
    }
  }

  const retryStorage = async (token: string): Promise<void> => {
    if (busy) return
    setRetrying(token)
    try {
      const result = await invoke('app.retryStorageImport', { token })
      if (result.staged) {
        setFailures(items => items.filter(item => item.token !== token))
        setRestartNeeded(true)
        setRetried(true)
      } else {
        setFailures(items => items.map(item => item.token === token ? { ...item, reason: result.error ?? 'Retry failed' } : item))
      }
    } catch {
      setFailures(items => items.map(item => item.token === token ? { ...item, reason: 'Retry failed' } : item))
    } finally {
      setRetrying(undefined)
    }
  }

  const toggleConfirmKind = (kind: ImportKind): void => {
    setConfirm(current => {
      if (!current) return null
      const exists = current.what.includes(kind)
      const next = exists ? current.what.filter(k => k !== kind) : [...current.what, kind]
      return { ...current, what: next }
    })
  }

  const importAppearance = async (profile: Destination): Promise<string | undefined> => {
    if (busy || choice || confirm) return
    if (document.activeElement instanceof HTMLElement) previous.current = document.activeElement
    setImportingAppearance(true)
    try {
      const { added, tabOnly, exported, error } = await invoke('app.importAppearance', { profileId: profile.id })
      if (error) return error
      if (exported) return 'In ArcMod or Chrome, open Extensions, enable Developer mode and choose Load unpacked. Select the saved folder. On the site, open the exporter and choose Download JSON, then import that file here.'
      if (added === 0) return 'These settings are already waiting for the next visit. Open or reload the matching pages to apply them.'
      if (added) {
        const summary = `Added ${added} site ${added === 1 ? 'setting' : 'settings'} to ${profile.name}.`
        if (tabOnly) return `${summary} Open or reload each matching page before quitting OpenArc. ${tabOnly} ${tabOnly === 1 ? 'setting stays' : 'settings stay'} in memory for the first matching tab only.`
        return `${summary} Open or reload each matching page to apply missing preferences.`
      }
    } catch {
      return 'Couldn’t import site settings. Check the selected files and try again.'
    } finally {
      setImportingAppearance(false)
    }
  }

  return {
    run, choice, confirm, confirmImport, toggleConfirmKind, busy, inspecting, quittingSource, done, importAppearance, importingAppearance,
    restartNeeded, backupPath, failures, retrying, retryStorage, retried,
    relaunch: () => void invoke('app.importRelaunch'),
    showBackup: () => void invoke('app.importShowBackup').then(shown => { if (!shown) setBackupPath(null) }),
    cancel: () => {
      setChoice(null)
      setConfirm(null)
    },
    select: (id: string) => setChoice(current => current && { ...current, id }),
    disabled: busy || !!(choice && done(choice.source, choice.id)) || !!(confirm && !confirm.what.length)
  }
}

export function StorageFailures({ picker }: { picker: ReturnType<typeof useImportProfiles> }): React.JSX.Element | null {
  const { failures, retried, retrying, retryStorage, busy, choice, confirm } = picker
  const panel = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    panel.current?.scrollIntoView({ block: 'nearest' })
  }, [failures.length, choice, confirm, retried])
  if (choice || confirm || (!failures.length && !retried)) return null
  return (
    <div ref={panel} data-storage-failures tabIndex={-1} className="mt-2 w-full text-left text-[12px] leading-[17px] outline-none">
      {failures.length > 0 && (
        <>
          <p className="font-medium">Skipped website data ({failures.length})</p>
          <p className="mb-1 opacity-75">Close the source browser and check free disk space before retrying.</p>
          <ul className="max-h-32 overflow-y-auto pr-4">
            {failures.map(({ label, profile, token, reason }, index) => (
              <li key={token ?? index} className="flex items-center justify-between gap-3 border-t border-current/10 py-1.5">
                <span className="min-w-0 [overflow-wrap:anywhere]">{label}<br /><span className="opacity-70">{profile} · {reason}</span></span>
                {token && <button type="button" className="shrink-0 rounded-md bg-current/10 px-2 py-1 font-medium disabled:opacity-50" aria-label={`Retry ${label} in ${profile}`} disabled={busy} onClick={() => retryStorage(token)}>{retrying === token ? 'Retrying…' : 'Retry'}</button>}
              </li>
            ))}
          </ul>
        </>
      )}
      {retried && <p role="status">Restart OpenArc to apply the retried data.</p>}
    </div>
  )
}

export function ImportConfirmPanel({ picker, hideHeading, flat }: { picker: ReturnType<typeof useImportProfiles>; hideHeading?: boolean; flat?: boolean }): React.JSX.Element | null {
  const { confirm, toggleConfirmKind, busy, quittingSource } = picker
  if (!confirm) return null
  const { source, name, what, preview } = confirm
  const arc = isArcSource(source)
  const chromium = supportsPrivateImport(source)
  const wantCookies = chromium && what.includes('cookies')
  const wantPasswords = chromium && what.includes('passwords')
  const wantSiteData = chromium && what.includes('siteData')
  const count = (n = 0, one: string, many = one + 's'): string => `${n} ${n === 1 ? one : many}`
  const repeated = preview.signInsImported ? ' You imported these before.' : ''
  const rows: { kind: ImportKind; label: string; detail: string; available: boolean }[] = [
    {
      kind: 'bookmarks',
      label: arc ? 'Spaces, folders and tabs' : 'Bookmarks',
      detail: arc
        ? `${count(preview.spaces, 'Space')}, ${count(preview.bookmarks, 'pinned tab or favorite', 'pinned tabs and favorites')}, ${count(preview.tabs, 'Today tab')}`
        : source === 'safari'
          ? (preview.bookmarks ? 'Added as pinned tabs and folders. Reading List is not included.' : 'No Safari bookmarks found')
          : preview.bookmarks ? `${count(preview.bookmarks, 'bookmark')}, added as pinned tabs and folders` : 'No bookmarks found',
      available: !!(preview.spaces || preview.bookmarks || (arc && preview.tabs))
    },
    ...(chromium && !arc ? [{
      kind: 'tabs' as const,
      label: 'Open tabs',
      detail: preview.tabsLocked
        ? `Added to Today. macOS asks for “${preview.keychainLabel ?? name}” in Keychain to read them.`
        : preview.tabs ? `${count(preview.tabs, 'tab')}, added to Today. Pinned ones stay pinned.` : 'No open tabs found',
      available: !!(preview.tabs || preview.tabsLocked)
    }] : []),
    {
      kind: 'history',
      label: 'Browsing history',
      detail: preview.hasHistory ? (arc ? 'Visits merge into each matching profile' : 'Visits merge into this Space’s profile') : 'No history found',
      available: !!preview.hasHistory
    },
    ...(arc ? [{
      kind: 'settings' as const,
      label: 'Settings and shortcuts',
      detail: preview.hasSettings ? 'Preferences, search engine and custom key bindings' : 'No custom settings found',
      available: !!preview.hasSettings
    }] : []),
    ...(arc && (preview.archivedTabs || what.includes('archive')) ? [{
      kind: 'archive' as const,
      label: 'Archived tabs',
      detail: `${count(preview.archivedTabs, 'tab')} from the last 90 days. Existing entries stay in place.`,
      available: !!preview.archivedTabs
    }] : []),
    ...(arc && (preview.extensions || what.includes('extensions')) ? [{
      kind: 'extensions' as const,
      label: 'Extensions',
      detail: `Review permissions before reinstalling ${count(preview.extensions, 'extension')} from the Chrome Web Store. Disabled extensions stay off. Settings stay behind.`,
      available: !!preview.extensions
    }] : []),
    ...(chromium ? [
      {
        kind: 'cookies' as const,
        label: 'Active logins and cookies',
        detail: preview.cookies
          ? `${count(preview.cookies, 'active cookie')}. Replaces sign-ins OpenArc already has for the same sites.${repeated} macOS asks once for “${preview.keychainLabel ?? name}” in Keychain.`
          : 'No active cookies found',
        available: !!preview.cookies
      },
      {
        kind: 'siteData' as const,
        label: 'Website data',
        detail: preview.hasSiteData
          ? `Local Storage, IndexedDB, Cache Storage, OPFS and storage buckets. Replaces matching data on restart and keeps the previous copy in case you need it back.${repeated}`
          : 'No website storage found',
        available: !!preview.hasSiteData
      },
      {
        kind: 'passwords' as const,
        label: 'Saved passwords',
        detail: preview.passwords
          ? `${count(preview.passwords, 'HTTPS login')} for OpenArc Password Manager. Existing logins stay unchanged.`
          : 'No saved HTTPS passwords found',
        available: !!preview.passwords
      }
    ] : [])
  ]

  return (
    <div className="flex w-full min-w-0 flex-col gap-2.5 text-left text-[12.5px] leading-[17px]">
      {!hideHeading ? (
        <div>
          <h2 className="text-[14.5px] font-semibold">Bring your {name} to OpenArc</h2>
          <p className="mt-0.5 text-[12px] opacity-70">Nothing in {IMPORT_NAMES[source]} is changed — your data is only copied.</p>
        </div>
      ) : (
        <p className="-mt-1 text-[12px] opacity-70">Nothing in {IMPORT_NAMES[source]} is changed — your data is only copied.</p>
      )}
      {arc && preview.profileMatches && preview.profileMatches.length > 0 && (
        <div
          className="rounded-[10px] px-3 py-2 text-[11.5px] leading-[16px]"
          style={{ background: 'color-mix(in srgb, currentColor 5%, transparent)', border: '1px solid color-mix(in srgb, currentColor 10%, transparent)' }}
        >
          <div className="mb-1.5 font-medium opacity-80">
            {preview.profileMatches.length === 1 ? '1 profile matched' : `${preview.profileMatches.length} profiles — each imports into its own OpenArc profile`}
          </div>
          <div className="flex flex-wrap gap-1.5">
            {preview.profileMatches.map((entry, idx) => (
              <span
                key={`${entry.sourceName}-${idx}`}
                className="inline-flex items-center gap-1 rounded-[6px] px-2 py-0.5 text-[11.5px]"
                style={{ background: 'color-mix(in srgb, currentColor 8%, transparent)' }}
              >
                <span className="font-medium">{entry.sourceName}</span>
                {entry.targetName !== entry.sourceName && <span className="opacity-70">→ {entry.targetName}</span>}
                {entry.isNew && <span className="opacity-60">new</span>}
              </span>
            ))}
          </div>
        </div>
      )}
      <div className={flat ? 'flex flex-col gap-1.5' : 'flex max-h-[38vh] flex-col gap-1.5 overflow-y-auto pr-0.5'}>
        {rows.map(row => {
          const checked = what.includes(row.kind)
          return (
            <label
              key={row.kind}
              className="flex cursor-pointer items-start gap-2.5 rounded-[10px] px-3 py-2 transition-colors"
              style={{
                opacity: row.available ? 1 : 0.55,
                background: checked ? 'color-mix(in srgb, currentColor 6%, transparent)' : 'color-mix(in srgb, currentColor 2.5%, transparent)',
                border: '1px solid color-mix(in srgb, currentColor 11%, transparent)'
              }}
            >
              <input
                type="checkbox"
                checked={checked}
                disabled={busy}
                onChange={() => toggleConfirmKind(row.kind)}
                className="mt-0.5 shrink-0"
              />
              <span className="min-w-0 flex-1">
                <span className="block text-[13px] font-medium leading-[17px]">{row.label}</span>
                <span className="mt-0.5 block text-[11.5px] leading-[15px] opacity-70">{row.detail}</span>
              </span>
            </label>
          )
        })}
      </div>
      {preview.sourceRunning && wantSiteData && (
        <p
          className="rounded-[10px] px-3 py-2 text-[12px] leading-[16px]"
          style={{ background: 'color-mix(in srgb, #f59e0b 12%, transparent)', border: '1px solid color-mix(in srgb, #f59e0b 32%, transparent)' }}
        >
          <strong>{IMPORT_NAMES[source]} is open.</strong> {quittingSource ? `Waiting for ${IMPORT_NAMES[source]} to close… If it asks whether to quit, say yes.` : `Closing ${IMPORT_NAMES[source]} first gives the cleanest copy of website data.`}
        </p>
      )}
      {(wantCookies || wantPasswords || (preview.tabsLocked && what.includes('tabs'))) && preview.keychainLabel && !preview.sourceRunning && (
        <p className="text-[11.5px] leading-[15px] opacity-70">
          Keychain prompt: choose Allow or Always Allow for “{preview.keychainLabel}” to unlock your data.
        </p>
      )}
      {preview.error && (
        <p role="alert" className="text-[12px] leading-[16px]" style={{ color: 'var(--cr-danger, #ff453a)' }}>
          {preview.error}
        </p>
      )}
    </div>
  )
}

export function ImportPrivateData({ picker, profile, destinations, onResult }: {
  picker: ReturnType<typeof useImportProfiles>
  profile: Destination
  destinations?: Destination[]
  onResult: (message: string) => void
}): React.JSX.Element | null {
  const [selected, setSelected] = useState<string>()
  if (picker.choice || picker.confirm) return null
  const target = destinations && selected ? destinations.find(p => p.id === selected) : profile
  const run = async (): Promise<void> => {
    if (!target) return
    const message = await picker.importAppearance(target)
    if (message) onResult(message)
  }
  return (
    <div
      className="mt-2.5 w-full min-w-0 rounded-[10px] px-3 py-2 text-left text-[12px] leading-4"
      style={{ background: 'color-mix(in srgb, currentColor 4%, transparent)', border: '1px solid color-mix(in srgb, currentColor 10%, transparent)' }}
    >
      <div className="mb-1.5 flex items-center justify-between gap-2">
        <span className="text-[11.5px] font-medium opacity-75">Site settings import</span>
        {destinations ? (
          <label className="flex min-w-0 max-w-[60%] items-center gap-1.5">
            <span className="shrink-0 text-[11.5px] opacity-65">Into</span>
            <select
              aria-label="Import destination" title="Destination profile for site settings"
              value={target?.id ?? ''}
              onChange={event => setSelected(event.target.value)}
              disabled={picker.busy}
              className="h-6 min-w-0 flex-1 truncate rounded-[6px] px-2 text-[12px] disabled:opacity-50"
              style={{ background: 'var(--set-control)', boxShadow: 'var(--set-control-shadow)' }}
            >
              {!target && <option disabled value="">Choose a profile</option>}
              {destinations.map(p => <option key={p.id} value={p.id}>{p.name}</option>)}
            </select>
          </label>
        ) : <span className="min-w-0 max-w-[60%] truncate text-[11.5px] opacity-65" title={profile.name}>Into {profile.name}</span>}
      </div>
      <div className="flex flex-wrap items-center gap-x-4 gap-y-1">
        <button
          type="button"
          data-site-import
          title="Get the exporter or import display settings from local storage, a single tab or supported site databases. If you select Site theme cookie, only light, dark or system transfers."
          aria-label="Import site settings…"
          disabled={picker.busy || !target}
          onClick={run}
          className="min-h-6 text-[12px] font-medium hover:underline disabled:opacity-50"
          style={{ color: 'var(--cr-accent, var(--set-accent, currentColor))' }}
        >
          {picker.importingAppearance ? 'Importing site settings…' : 'Site settings…'}
        </button>
        {picker.backupPath && (
          <button
            type="button"
            data-import-backup
            title="Show the website data your last import replaced, in case you need it back. The next import removes older copies of the same data."
            disabled={picker.busy}
            onClick={picker.showBackup}
            className="min-h-6 text-[12px] font-medium hover:underline disabled:opacity-50"
            style={{ color: 'var(--cr-accent, var(--set-accent, currentColor))' }}
          >
            Show previous backup…
          </button>
        )}
      </div>
      <p className="mt-1.5 text-[11.5px] leading-[15px] opacity-65">{IMPORT_LIMITS}</p>
    </div>
  )
}

export function ImportProfileField({ picker }: { picker: ReturnType<typeof useImportProfiles> }): React.JSX.Element | null {
  const field = useRef<HTMLSelectElement>(null)
  const { choice, done, select, busy } = picker
  useLayoutEffect(() => {
    if (!busy) field.current?.focus()
  }, [busy, choice?.source])
  if (!choice) return null
  return (
    <label className="flex w-full min-w-0 flex-col gap-2 text-left text-[13px]">
      <span className="font-medium">{choice.name} profile</span>
      <select
        ref={field}
        aria-label={`${choice.name} profile`}
        value={choice.id}
        disabled={busy}
        onChange={event => select(event.target.value)}
        className="h-9 w-full min-w-0 truncate rounded-[8px] border px-2 text-[13px] focus-visible:outline-offset-2"
        style={{ borderColor: 'var(--cr-outline, currentColor)', background: 'var(--cr-field, var(--set-control, color-mix(in srgb, currentColor 8%, transparent)))' }}
      >
        {choice.profiles.map(p => {
          const imported = done(choice.source, p.id)
          return <option key={p.id} value={p.id} disabled={imported}>{p.name}{imported ? ' · Imported' : ''}</option>
        })}
      </select>
    </label>
  )
}
