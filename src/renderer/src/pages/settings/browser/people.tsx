import { useEffect, useRef, useState } from 'react'
import { CircleCheck, CreditCard, Fingerprint, KeyRound, Lock, MapPin, Pencil, Trash2, type LucideIcon } from 'lucide-react'
import { useShallow } from 'zustand/react/shallow'
import type { PasskeyInfo, Profile } from '@shared/types'
import type { ActionResult, ImportSource } from '@shared/actions'
import { invoke } from '../../../lib/api'
import { useStore } from '../../../lib/store'
import { SpaceIcon } from '../../../components/SpaceIcon'
import { IMPORT_NAMES, IMPORT_SOURCES, importPlaces, SPACE_MERGE, ImportConfirmPanel, StorageFailures, ImportPrivateData, ImportProfileField, isArcSource, supportsPrivateImport, useImportProfiles, type ImportKind } from '../../../components/ImportProfiles'
import { AddressesSubpage, PaymentsSubpage } from './autofill'
import { Button, CardHeading, Checkbox, Dialog, Empty, Group, Hl, IconButton, openTab, plural, RemoveItem, Row, Select, SEP, Subpage, TextField, ToggleRow, type PageProps } from './kit'

const AVATAR_COLORS = ['#1a73e8', '#d93025', '#188038', '#e37400', '#9334e6', '#c5221f', '#007b83', '#b06000']

function Avatar({ name, size = 40 }: { name: string; size?: number }): React.JSX.Element {
  const [graphemes] = useState(() => new Intl.Segmenter(undefined, { granularity: 'grapheme' }))
  const color = AVATAR_COLORS[[...name].reduce((h, c) => h + c.charCodeAt(0), 0) % AVATAR_COLORS.length]
  return (
    <span className="flex shrink-0 items-center justify-center rounded-full font-medium text-white" style={{ width: size, height: size, background: color, fontSize: size * 0.45 }}>
      {graphemes.segment(name.trim()).containing(0)?.segment.toUpperCase() ?? '?'}
    </span>
  )
}

export function PeoplePage({ info, sub, go }: PageProps): React.JSX.Element {
  const profiles = useStore(useShallow((s) => s.app?.profiles ?? []))
  const spaces = useStore(useShallow((s) => s.app?.spaces ?? []))
  const profile = profiles.find((p) => p.id === info?.profileId)
  const spaceCount = spaces.filter((s) => s.profileId === profile?.id && !s.draft).length
  const name = profile?.name ?? (info ? 'Incognito' : '')

  if (sub === 'manageProfile' && profile) return <ProfileSubpage key={profile.id} profileId={profile.id} name={profile.name} go={go} />
  return (
    <>
      <Group title="You and Google">
        <div className="flex min-h-[72px] items-center gap-4 px-5 py-3">
          <Avatar name={name || ' '} />
          <div className="min-w-0 flex-1">
            <div className="truncate text-[15px] leading-6">
              <Hl text={name} />
            </div>
            <div className="leading-5" style={{ color: 'var(--cr-text2)' }}>
              {profile ? `OpenArc profile · ${plural(spaceCount, 'Space')}` : info ? 'Incognito window' : ''}
            </div>
          </div>
          <Button onClick={() => invoke('settings.open', { section: 'profiles' })}>Manage profiles</Button>
        </div>
        <Row
          label="Sync"
          sub="Sync isn’t available in OpenArc. Your Spaces, tabs, history and settings stay on this device, and you can still sign in to Google sites."
          keywords="Google Account, Sign in, Turn on sync, Back up"
        >
          <Button disabled={!profile} onClick={() => invoke('app.exportData')}>Export data</Button>
        </Row>
        <Row label="Customize your OpenArc profile" sub="Name your profile" keywords="Rename profile" link="arrow" disabled={!profile} onClick={() => go('people/manageProfile')} />
        <Row label="Import bookmarks and settings" disabled={!profile} sub={info?.profileId === null ? 'Import and export are available in a regular window.' : undefined} keywords="Arc, ArcMod, Chrome, Safari, Brave, Edge, Browsing history, Active logins, Cookies, Website data, Saved passwords, Site display settings, Site settings, Local storage, Session storage, IndexedDB, Theme cookie" link="arrow" onClick={() => go('people/importData')} />
      </Group>
      {sub === 'importData' && profile && <ImportDialog key={profile.id} profile={profile} onClose={() => go('people', true)} />}
    </>
  )
}

function ProfileSubpage({ profileId, name, go }: { profileId: string; name: string; go: PageProps['go'] }): React.JSX.Element {
  const [draft, setDraft] = useState<{ base: string; value: string; submitted?: boolean }>()
  const value = draft?.value ?? name
  const spaces = useStore(useShallow((s) => (s.app?.spaces ?? []).filter((sp) => sp.profileId === profileId && !sp.draft)))
  useEffect(() => {
    setDraft(current => current?.submitted || current?.value === name ? undefined : current)
  }, [name])
  const save = (explicit: boolean): void => {
    if (!draft || draft.submitted) return
    const next = value.trim()
    // A blur must not undo a rename in another Settings window.
    if (!next || next === name || (!explicit && draft.base !== name)) return setDraft(undefined)
    const pending = { base: next, value: next, submitted: true }
    setDraft(pending)
    const reset = (): void => setDraft(current => current === pending ? undefined : current)
    invoke('profile.rename', { profileId, name: next, previousName: name }).then(result => {
      if (result === false) reset()
    }, reset)
  }
  return (
    <Subpage section="You and Google" title="Customize profile" onBack={() => go('people', true)}>
      <div className="flex items-center gap-5 px-5 pb-5">
        <Avatar name={value || name} size={56} />
        <div className="min-w-0 flex-1" onBlur={() => save(false)}>
          <div className="pb-1.5" style={{ color: 'var(--cr-text2)' }}>
            Name your OpenArc profile
          </div>
          <TextField value={value} onChange={value => setDraft({ base: draft?.base ?? name, value })} onEnter={() => save(true)} label="Profile name" />
        </div>
      </div>
      <CardHeading title="Spaces in this profile" />
      {spaces.map((sp) => (
        <div key={sp.id} className="flex min-h-[40px] items-center gap-4 pl-10 pr-5">
          <span className="flex w-5 shrink-0 justify-center"><SpaceIcon icon={sp.icon} size={15} /></span>
          <span className="min-w-0 flex-1 truncate">{sp.name}</span>
        </div>
      ))}
      <Row label="Manage all profiles" sub="Create, rename and delete profiles in OpenArc Settings" link="external" onClick={() => invoke('settings.open', { section: 'profiles' })} />
    </Subpage>
  )
}

const browserName = (source: ImportSource): string => source === 'chrome' ? 'Google Chrome' : IMPORT_NAMES[source]

function ImportDialog({ profile, onClose }: { profile: Profile; onClose: () => void }): React.JSX.Element {
  const [sources, setSources] = useState<ImportSource[] | null>(null)
  const [selected, setSelected] = useState<ImportSource>()
  const source = selected ?? sources?.[0]
  const arc = isArcSource(source)
  const privateSupported = supportsPrivateImport(source)
  const [history, setHistory] = useState(true)
  const [bookmarks, setBookmarks] = useState(true)
  const [openTabs, setOpenTabs] = useState(true)
  const [arcSettings, setArcSettings] = useState(true)
  const [archive, setArchive] = useState(false)
  const [extensions, setExtensions] = useState(false)
  const [cookies, setCookies] = useState(true)
  const [siteData, setSiteData] = useState(true)
  const [passwords, setPasswords] = useState(true)
  const [importing, setImporting] = useState(false)
  const picker = useImportProfiles(importing)
  const { busy } = picker
  const [result, setResult] = useState<string | null>(null)
  useEffect(() => {
    let active = true
    void invoke('app.importSources').then(list => {
      if (active) setSources(list)
    }, () => {
      if (active) setResult('OpenArc couldn’t check for browsers. Close this dialog and try again.')
    })
    return () => { active = false }
  }, [])
  const what: ImportKind[] = [
    ...(bookmarks ? (['bookmarks'] as const) : []),
    ...(privateSupported && !arc && openTabs ? (['tabs'] as const) : []),
    ...(history ? (['history'] as const) : []),
    ...(arc && arcSettings ? (['settings'] as const) : []),
    ...(arc && archive ? (['archive'] as const) : []),
    ...(arc && extensions ? (['extensions'] as const) : []),
    ...(privateSupported && cookies ? (['cookies'] as const) : []),
    ...(privateSupported && siteData ? (['siteData'] as const) : []),
    ...(privateSupported && passwords ? (['passwords'] as const) : [])
  ]

  const run = async (): Promise<void> => {
    if (busy || !source) return
    setImporting(true)
    try {
      const response = await picker.run(source, browserName(source), what)
      if (response) setResult(response.summary)
    } catch (e) {
      setResult(String((e as Error)?.message ?? e))
    } finally {
      setImporting(false)
    }
  }

  const runConfirmed = async (quitFirst = false): Promise<void> => {
    if (busy || !picker.confirm) return
    setImporting(true)
    try {
      const response = await picker.confirmImport(quitFirst)
      if (response) setResult(response.summary)
    } catch (e) {
      setResult(String((e as Error)?.message ?? e))
    } finally {
      setImporting(false)
    }
  }

  return (
    <Dialog
      title="Import bookmarks and settings"
      onClose={() => !busy && (picker.choice || picker.confirm ? picker.cancel() : onClose())}
      buttons={
        result ? (
          <>
            {picker.restartNeeded && (
              <Button primary disabled={busy} onClick={picker.relaunch}>
                Restart OpenArc to Finish
              </Button>
            )}
            <Button primary={!picker.restartNeeded} disabled={busy} onClick={onClose}>
              Done
            </Button>
          </>
        ) : picker.confirm ? (
          <>
            <Button disabled={busy} onClick={picker.cancel}>Back</Button>
            {picker.confirm.preview.sourceRunning && picker.confirm.what.includes('siteData') ? (
              <>
                <Button disabled={picker.disabled} onClick={() => runConfirmed(false)}>
                  {importing && !picker.quittingSource ? 'Importing…' : 'Import Anyway'}
                </Button>
                <Button primary disabled={picker.disabled} onClick={() => runConfirmed(true)}>
                  {picker.quittingSource ? `Closing ${IMPORT_NAMES[picker.confirm.source]}…` : importing ? 'Importing…' : `Quit ${IMPORT_NAMES[picker.confirm.source]} & Import`}
                </Button>
              </>
            ) : (
              <Button primary disabled={picker.disabled} onClick={() => runConfirmed(false)}>
                {importing ? 'Importing…' : 'Import'}
              </Button>
            )}
          </>
        ) : (
          <>
            <Button disabled={busy} onClick={picker.choice ? picker.cancel : onClose}>{picker.choice ? 'Back' : 'Cancel'}</Button>
            <Button primary disabled={picker.disabled || !source || !what.length} onClick={run}>
              {picker.inspecting ? 'Checking…' : importing ? 'Importing…' : 'Import'}
            </Button>
          </>
        )
      }
    >
      {result ? (
        <>
          <p role="status" className="[overflow-wrap:anywhere]">{result}</p>
          <StorageFailures picker={picker} />
        </>
      ) : !sources ? (
        <p role="status">Checking for browsers…</p>
      ) : picker.confirm ? (
        <ImportConfirmPanel picker={picker} />
      ) : source ? (
        <fieldset disabled={busy} className="min-w-0">
          <div className="pb-4 [@media(max-height:480px)]:pb-1">
            {picker.choice ? <ImportProfileField picker={picker} /> : <Select value={source} options={sources.map((s) => [s, browserName(s)])} onChange={setSelected} width={464} label="Browser" />}
          </div>
          <div className="pb-1 [@media(max-height:480px)]:hidden" style={{ color: 'var(--cr-text2)' }}>
            Select items to import
          </div>
          <Checkbox label="Browsing history" value={history} onChange={setHistory} />
          <Checkbox label={arc ? 'Spaces, tabs and favorites' : 'Favorites/Bookmarks'} value={bookmarks} onChange={setBookmarks} />
          {privateSupported && !arc && <Checkbox label="Open tabs" value={openTabs} onChange={setOpenTabs} />}
          {arc && <Checkbox label="Settings" value={arcSettings} onChange={setArcSettings} />}
          {arc && <Checkbox label="Archived tabs" value={archive} onChange={setArchive} />}
          {arc && <Checkbox label="Extensions from the Chrome Web Store" value={extensions} onChange={setExtensions} />}
          {privateSupported && <Checkbox label="Active logins and cookies" value={cookies} onChange={setCookies} />}
          {privateSupported && <Checkbox label="Website data" value={siteData} onChange={setSiteData} />}
          {privateSupported && <Checkbox label="Saved passwords" value={passwords} onChange={setPasswords} />}
          <p className="pt-2 text-[12px] leading-[18px]" style={{ color: 'var(--cr-text2)' }}>
            {arc ? `${SPACE_MERGE} Settings include shortcuts.` : importPlaces(source)}
            {source === 'safari' && ' Safari needs Full Disk Access.'}
          </p>
        </fieldset>
      ) : (
        <p style={{ color: 'var(--cr-text2)' }}>No supported browsers were found on this Mac. OpenArc can import from {new Intl.ListFormat('en').format(IMPORT_SOURCES.map(browserName))}.</p>
      )}
      {!picker.choice && !picker.confirm && (sources || result) && (
        <div className="mt-3">
          <ImportPrivateData picker={picker} profile={profile} onResult={setResult} />
        </div>
      )}
    </Dialog>
  )
}

const PASSWORD_MANAGERS: { name: string; match: RegExp; url: string }[] = [
  { name: '1Password', match: /1password/i, url: 'https://chromewebstore.google.com/detail/aeblfdkhhhdcdjpifhhbdiojplfjncoa' },
  { name: 'Bitwarden', match: /bitwarden/i, url: 'https://chromewebstore.google.com/detail/nngceckbapebfimnlniiiahkandclblb' }
]

const icon = (Icon: LucideIcon): React.ReactNode => <Icon size={20} strokeWidth={1.75} className="shrink-0" style={{ color: 'var(--cr-text2)' }} />

function SavedPasswords({ profileId }: { profileId: string }): React.JSX.Element {
  const [list, setList] = useState<ActionResult<'passwords.list'> | 'loading' | null>(null)
  const [busy, setBusy] = useState(false)
  const [limit, setLimit] = useState(100)
  const [query, setQuery] = useState('')
  const [website, setWebsite] = useState<string | null>(null)
  const request = useRef(0)
  const close = (): void => {
    request.current++
    setList(null)
    setWebsite(null)
    setQuery('')
    setLimit(100)
    setBusy(false)
  }
  const open = list !== null
  const loading = list === 'loading'
  useEffect(() => {
    if (!open) return
    const hide = (): void => { if (document.hidden) close() }
    document.addEventListener('visibilitychange', hide)
    window.addEventListener('pagehide', close)
    const timeout = !loading && !busy ? window.setTimeout(close, 120000) : undefined
    if (!loading && !busy) window.addEventListener('blur', close)
    return () => {
      window.clearTimeout(timeout)
      document.removeEventListener('visibilitychange', hide)
      window.removeEventListener('pagehide', close)
      window.removeEventListener('blur', close)
    }
  }, [open, loading, busy])

  const manage = async (): Promise<void> => {
    if (open) return
    const current = ++request.current
    setList('loading')
    try {
      const result = await invoke('passwords.list', { profileId })
      if (current !== request.current) return
      if (result.canceled) close()
      else setList(result)
    } catch {
      if (current === request.current) setList({ items: [], error: 'Couldn’t open saved passwords. Try again.' })
    }
  }
  const change = async (task: 'add' | 'edit' | 'remove', id = ''): Promise<void> => {
    if (!list || loading || busy) return
    const current = request.current
    setBusy(true)
    setList({ items: list.items })
    try {
      if (task === 'remove') {
        const removed = await invoke('passwords.remove', { profileId, id })
        if (removed && current === request.current) setList({ items: list.items.filter(item => item.id !== id) })
      } else {
        const result = await invoke('passwords.edit', task === 'edit' ? { profileId, id } : { profileId, origin: website?.trim() ?? '' })
        if (current !== request.current) return
        if (result.item) {
          setList({ items: [result.item, ...list.items.filter(item => item.id !== id)] })
          setWebsite(null)
          setQuery('')
        } else if (result.error) setList({ items: list.items, error: result.error })
      }
    } catch {
      if (current === request.current) setList({ items: list.items, error: 'Couldn’t complete this request. Try again.' })
    } finally {
      if (current === request.current) setBusy(false)
    }
  }
  const search = query.trim().toLowerCase()
  const matches = list && !loading ? list.items.filter(item => item.origin.toLowerCase().includes(search) || item.username.toLowerCase().includes(search)) : []
  const adding = website !== null
  return (
    <>
      <Row
        className="max-[520px]:flex-wrap max-[520px]:[&>span:last-child]:w-full"
        icon={icon(KeyRound)}
        label="OpenArc Password Manager"
        sub="Encrypted on this Mac with a Keychain-protected key. Right-click a password field on an HTTPS site to save or fill a login."
        keywords="Manage saved passwords, Imported passwords, Search"
      >
        <Button onClick={manage}>Manage saved passwords</Button>
      </Row>
      {open && (
        <Dialog title={adding ? 'Add a password' : 'Saved passwords'} onClose={close} buttons={adding ? (
          <>
            <Button disabled={busy} onClick={() => { setWebsite(null); if (list && !loading) setList({ items: list.items }) }}>Back</Button>
            <Button primary disabled={busy || !website.trim()} onClick={() => change('add')}>Continue</Button>
          </>
        ) : <Button primary onClick={close}>{loading ? 'Cancel' : 'Done'}</Button>}>
          {loading ? <p role="status">Waiting for authentication…</p> : (
            <>
              {list.error && <p role="alert" className="mb-3" style={{ color: 'var(--cr-danger)' }}>{list.error}</p>}
              {adding ? (
                <>
                  <p className="mb-3">Enter the HTTPS site, then add your login in the secure Mac window. On macOS 15 or later, choose “Open Apple Passwords” there to look up a login and enter it manually.</p>
                  <TextField autoFocus label="Website" placeholder="https://example.com" disabled={busy} value={website} onChange={setWebsite} onEnter={() => website.trim() && change('add')} />
                </>
              ) : (
                <>
                  <div className="sticky top-0 z-10 flex items-center gap-3 pb-3" style={{ background: 'var(--cr-dialog)' }}>
                    <TextField autoFocus label="Search passwords" placeholder="Search sites or usernames" disabled={busy} value={query} onChange={value => { setQuery(value); setLimit(100) }} />
                    <Button disabled={busy} onClick={() => setWebsite('')}>Add</Button>
                  </div>
                  {!list.error && !matches.length && <p role="status">{list.items.length ? 'No matching logins.' : 'No saved passwords in this profile.'}</p>}
                  {matches.slice(0, limit).map(item => (
                    <div key={item.id} className={`flex items-center gap-1 py-2 ${SEP}`}>
                      <div className="min-w-0 flex-1 [overflow-wrap:anywhere]">
                        <bdi className="block font-medium" dir="ltr">{item.origin}</bdi>
                        <bdi className="block" style={{ color: 'var(--cr-text2)' }}>{item.username || 'No username'}</bdi>
                      </div>
                      <IconButton title={'Edit password for ' + item.origin} disabled={busy} onClick={() => change('edit', item.id)}><Pencil size={16} /></IconButton>
                      <IconButton title={'Remove password for ' + item.origin} disabled={busy} onClick={() => change('remove', item.id)}><Trash2 size={16} /></IconButton>
                    </div>
                  ))}
                  {matches.length > limit && <Button onClick={() => setLimit(limit + 100)}>Show more ({matches.length - limit} left)</Button>}
                </>
              )}
            </>
          )}
        </Dialog>
      )}
    </>
  )
}

export function AutofillPage(props: PageProps): React.JSX.Element {
  if (!props.info) return <></>
  if (!props.info.profileId) {
    return (
      <Group title="Autofill and passwords">
        <Row icon={icon(Lock)} label="Open a regular window to manage passwords, passkeys, addresses and payment methods." />
      </Group>
    )
  }
  if (props.sub === 'payments') return <PaymentsSubpage {...props} />
  if (props.sub === 'addresses') return <AddressesSubpage {...props} />
  return <AutofillHome {...props} />
}

function AutofillHome({ info, go }: PageProps): React.JSX.Element {
  const extensions = useStore(useShallow((s) => (info?.profileId ? s.app?.extensions[info.profileId] ?? [] : [])))
  const passwordOffers = useStore(s => s.app?.settings.passwordOffers === true)
  const passwordSuggestions = useStore(s => s.app?.settings.passwordSuggestions === true)
  const passkeysEnabled = useStore((s) => s.app?.settings.passkeysEnabled ?? true)
  const mac = useStore((s) => s.app?.platform) === 'darwin'
  const [passkeys, setPasskeys] = useState<PasskeyInfo[]>([])

  const refreshPasskeys = (): void => {
    invoke('passkey.list', { profileId: info?.profileId ?? undefined }).then(setPasskeys).catch(() => {})
  }
  useEffect(() => {
    refreshPasskeys()
  }, [info?.profileId])

  const removePasskey = async (id: string): Promise<void> => {
    await invoke('passkey.delete', { id })
    setPasskeys((prev) => prev.filter((p) => p.id !== id))
  }

  return (
    <>
      <Group title="Autofill and passwords">
        {info?.profileId && <SavedPasswords key={info.profileId} profileId={info.profileId} />}
        <ToggleRow
          icon={icon(KeyRound)}
          label="Offer to save and update passwords"
          sub="Ask after you submit a login on an HTTPS site."
          value={passwordOffers}
          onChange={passwordOffers => invoke('settings.update', { passwordOffers })}
        />
        <ToggleRow
          icon={icon(Lock)}
          label="Suggest saved passwords"
          sub="Authenticate on this Mac and choose an account to fill a login."
          value={passwordSuggestions}
          onChange={passwordSuggestions => invoke('settings.update', { passwordSuggestions })}
        />
        <ToggleRow
          icon={icon(Fingerprint)}
          label="OpenArc Touch ID Passkeys"
          sub="Use Touch ID for passkeys saved in this profile on this Mac. To add a new passkey, open the site’s security settings."
          keywords="Passkeys, WebAuthn, Touch ID, Biometrics, Register a passkey, Create a passkey"
          value={passkeysEnabled}
          onChange={(v) => invoke('settings.update', { passkeysEnabled: v })}
        />
        <Row className="max-[520px]:flex-wrap max-[520px]:[&>span:last-child]:w-full" icon={icon(KeyRound)} label="Password manager extensions" sub="OpenArc can’t import passkeys. If your provider offers a compatible extension, install it to use the passkeys you already have." keywords="Passwords, Passkeys, Import passkeys, Passkey providers, 1Password, Bitwarden">
          {PASSWORD_MANAGERS.map((pm) =>
            extensions.some((e) => pm.match.test(e.name)) ? (
              <span key={pm.name} className="flex items-center gap-1.5" style={{ color: 'var(--cr-text2)' }}>
                <CircleCheck size={16} style={{ color: 'var(--cr-accent)' }} /> {pm.name}
              </span>
            ) : (
              <Button key={pm.name} onClick={() => openTab(pm.url)}>
                Get {pm.name}
              </Button>
            )
          )}
        </Row>
        {mac && <Row icon={icon(Lock)} label="Passwords app" sub="Open Apple Passwords to search logins saved separately in macOS." keywords="Keychain" link="external" onClick={() => invoke('browser.openSystem', { target: 'passwords' })} />}
        <Row icon={icon(CreditCard)} label="Payment methods" sub="Save and fill payment cards" keywords="Credit cards, Autofill" link="arrow" onClick={() => go('autofill/payments')} />
        <Row icon={icon(MapPin)} label="Addresses and more" sub="Save and fill addresses, phone numbers and emails" keywords="Phone numbers, Emails, Autofill" link="arrow" onClick={() => go('autofill/addresses')} />
        <div className={`px-5 py-3 ${SEP}`}>
          <Button onClick={() => invoke('command.run', { id: 'extensions.manage' })}>Manage extensions</Button>
        </div>
      </Group>

      <Group title="Saved passkeys">
        {passkeys.length === 0 ? (
          <div className="pt-4"><Empty>No passkeys saved in OpenArc for this profile yet. Your provider manages any passkeys you use through its extension.</Empty></div>
        ) : (
          passkeys.map((p) => (
            <Row
              key={p.id}
              icon={icon(KeyRound)}
              label={p.rpId}
              sub={`${p.userDisplayName || p.userName || 'Account'}${p.userName && p.userName !== p.userDisplayName ? ` · ${p.userName}` : ''} · ${p.lastUsedAt ? `Used ${new Date(p.lastUsedAt).toLocaleDateString()}` : `Added ${new Date(p.createdAt).toLocaleDateString()}`}`}
              keywords={`Passkeys ${p.rpId} ${p.userName}`}
            >
              <RemoveItem title={'Remove passkey for ' + p.rpId} onRemove={() => removePasskey(p.id)}>
                This removes the passkey for {p.userName || p.userDisplayName || 'this account'} from this profile. Make sure you have another way to sign in.
              </RemoveItem>
            </Row>
          ))
        )}
      </Group>
    </>
  )
}
