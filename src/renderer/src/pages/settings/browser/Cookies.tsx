import { useCallback, useEffect, useRef, useState } from 'react'
import {
  Ban, CheckCircle2, ChevronDown, Cookie, EyeOff, Fingerprint, Info, Megaphone, MonitorOff, Pencil, Trash2, type LucideIcon
} from 'lucide-react'
import { cookiePattern } from '@shared/cookiePatterns'
import type { CookieSettingsChange, CookieSettingsInfo, Settings } from '@shared/types'
import { invoke, on } from '../../../lib/api'
import { Modal } from '../Modal'
import { CookiePage } from './CookiePage'
import { Button, Checkbox, Dialog, Empty, IconButton, Note, RadioDot, Row, Switch, set, type PageProps } from './kit'

type Exception = CookieSettingsInfo['exceptions'][number]
type Mode = Settings['thirdPartyCookies']
const TRACKING = 'Send a "Do Not Track" request with your browsing traffic'
const muted = { color: 'var(--cr-text2)' }

export function cookieProtection(settings: Settings, info: PageProps['info']) {
  const native = !!info?.nativeCookieBlocking
  const pending = !!info && native !== (settings.thirdPartyCookies === 'block')
  const controlled = info?.cookieExtension !== undefined && !native && settings.thirdPartyCookies !== 'block'
  const mode: Mode = controlled ? (info?.cookieExtension ? 'allow' : 'filter') : settings.thirdPartyCookies
  const privateBlocking = info?.profileId === null && mode !== 'allow'
  const summary = pending ? 'Relaunch to finish changing cookie protection'
    : native || privateBlocking ? 'Third-party cookies are blocked'
    : mode === 'filter' ? 'Third-party cookies are filtered on the network'
    : mode === 'incognito' ? 'Third-party cookies are blocked in Incognito'
    : 'Third-party cookies are allowed'
  return { native, pending, controlled, mode, summary: controlled ? summary + ' by an extension' : summary }
}

function Detail({ icon: Icon, children }: { icon: LucideIcon; children: React.ReactNode }): React.JSX.Element {
  return (
    <li className="flex min-h-12 items-start gap-4 py-[14px]" style={muted}>
      <Icon size={20} strokeWidth={1.7} className="shrink-0" />
      <span>{children}</span>
    </li>
  )
}

function CookieRadio({ label, selected, choose, disabled, children }: {
  label: string; selected: boolean; choose: () => void; disabled: boolean; children: React.ReactNode
}): React.JSX.Element {
  const [expanded, setExpanded] = useState(selected)
  useEffect(() => { setExpanded(selected) }, [selected])
  return (
    <div>
      <div className="flex min-h-12 items-center gap-2 pl-5 pr-3">
        <button
          role="radio"
          aria-label={label}
          aria-checked={selected}
          tabIndex={selected ? 0 : -1}
          className="flex min-h-12 min-w-0 flex-1 items-center gap-5 text-left disabled:opacity-60"
          disabled={disabled}
          onClick={() => {
            setExpanded(true)
            if (!selected) choose()
          }}
        >
          <RadioDot on={selected} />
          {label}
        </button>
        <div className="h-8 border-l border-[var(--cr-divider)]" />
        <button
          aria-expanded={expanded}
          aria-label={'More about the ' + label + ' option'}
          className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full hover:bg-[var(--cr-hover)]"
          style={muted}
          onClick={() => setExpanded(value => !value)}
        >
          <ChevronDown size={18} className={`transition-transform duration-150 motion-reduce:transition-none ${expanded ? 'rotate-180' : ''}`} />
        </button>
      </div>
      <div aria-hidden={!expanded} className={`grid transition-[grid-template-rows] duration-150 motion-reduce:transition-none ${expanded ? 'grid-rows-[1fr]' : 'grid-rows-[0fr]'}`}>
        <ul className="min-h-0 overflow-hidden pl-14 pr-5">{children}</ul>
      </div>
    </div>
  )
}

function ExceptionDialog({ info, original, regularBlocked, close, save }: {
  info: CookieSettingsInfo
  original?: Exception
  regularBlocked: boolean
  close: () => void
  save: (change: CookieSettingsChange) => Promise<void>
}): React.JSX.Element {
  const [draft, setDraft] = useState(original?.pattern ?? '')
  const [temporary, setTemporary] = useState(original?.privateOnly ?? (info.private || (regularBlocked && info.incognitoOpen)))
  const [sessionId, setSessionId] = useState(info.sessionId)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState(false)
  const pattern = cookiePattern(draft.trim())
  const expired = temporary && (!sessionId || sessionId !== info.sessionId)
  const duplicate = info.exceptions.some(item => item.privateOnly === temporary && item.pattern === pattern && item.pattern !== original?.pattern)
  const invalid = expired ? 'This Incognito session has ended. Close this dialog and try again.'
    : regularBlocked && !temporary ? 'An extension is blocking third-party cookies in regular windows.'
    : duplicate ? 'This site has already been added.' : draft.trim() && !pattern ? 'Enter a valid site address.' : ''
  const disabled = !pattern || !!invalid || busy || pattern === original?.pattern
  const checkbox = !original && !info.private && info.incognitoOpen
  const title = original ? 'Edit site' : 'Add a site'
  const submit = async (): Promise<void> => {
    if (!pattern || disabled) return
    setBusy(true)
    setError(false)
    try {
      await save({ action: original ? 'edit' : 'add', pattern, previous: original?.pattern, privateOnly: temporary, sessionId: temporary ? sessionId : undefined })
      close()
    } catch {
      setBusy(false)
      setError(true)
    }
  }
  return (
    <Modal
      title={title}
      onClose={() => !busy && close()}
      className="inset-0 m-auto max-h-[calc(100%_-_2rem)] w-[calc(100%_-_2rem)] max-w-[512px] flex-col overflow-hidden rounded-lg p-0 open:flex backdrop:bg-[var(--cr-scrim)]"
      style={{ background: 'var(--cr-card)', color: 'var(--cr-text)', boxShadow: '0 4px 12px #0003' }}
    >
      <h3 className="shrink-0 px-5 pb-3 pt-5 text-[15px] font-medium leading-5">{title}</h3>
      <div className="min-h-0 overflow-y-auto overscroll-contain px-5">
        <label className="block">
          <span className="mb-[7px] block text-[11px] font-medium leading-4 text-[var(--cr-text2)]">Site</span>
          <input
            data-initial-focus
            value={draft}
            dir="ltr"
            spellCheck={false}
            autoComplete="off"
            disabled={busy}
            placeholder="[*.]example.com"
            aria-invalid={!!invalid}
            className="h-9 w-full rounded-t-lg border-b-2 border-transparent bg-[color-mix(in_srgb,var(--cr-text)_14%,var(--cr-card))] px-3 outline-none focus:border-[var(--cr-accent)] aria-invalid:border-[var(--cr-danger)]"
            onChange={event => { setError(false); setDraft(event.currentTarget.value) }}
            onKeyDown={event => { if (event.key === 'Enter' && !event.nativeEvent.isComposing && !event.repeat) void submit() }}
          />
        </label>
        {checkbox && <div className="pt-1">
          <Checkbox label="Current Incognito session only" disabled={busy || expired || (regularBlocked && temporary)} value={temporary} onChange={value => { setTemporary(value); setSessionId(info.sessionId) }} />
        </div>}
        {(invalid || error) && <div role="alert" className="mt-1 text-[12px] leading-5" style={{ color: 'var(--cr-danger)' }}>{invalid || 'Couldn’t save this exception. Review your cookie settings and try again.'}</div>}
      </div>
      <div className={`flex shrink-0 justify-end gap-2 px-4 pb-4 ${checkbox ? 'pt-[25px]' : 'pt-[35px]'}`}>
        <Button className="min-h-9" disabled={busy} onClick={close}>Cancel</Button>
        <Button className="min-h-9" primary disabled={disabled} onClick={submit}>{original ? 'Save' : 'Add'}</Button>
      </div>
    </Modal>
  )
}

function Cookies({ settings, info, go, prefs, save }: PageProps & {
  prefs: CookieSettingsInfo
  save: (change: CookieSettingsChange) => Promise<void>
}): React.JSX.Element {
  const [filter, setFilter] = useState('')
  const [editing, setEditing] = useState<{ original?: Exception }>()
  const [confirm, setConfirm] = useState<'tracking' | 'filter'>()
  const [failure, setFailure] = useState(false)
  const { native, controlled, mode, pending } = cookieProtection(settings, info)
  const blocked = mode === 'block' || mode === 'filter'
  const paused = native || mode === 'block'
  const regularBlocked = info?.cookieExtension === false
  const editable = !!info && !prefs.private && !controlled
  const canAdd = mode === 'block' ? editable : !native && (!regularBlocked || prefs.incognitoOpen)
  const trackingDisabled = prefs.trackingControlled || prefs.private
  const change = async (action: CookieSettingsChange) => {
    setFailure(false)
    try { await save(action) } catch { setFailure(true) }
  }
  const query = filter.trim().toLowerCase()
  const canonical = cookiePattern(query)
  const shown = prefs.exceptions.filter(item => item.pattern.includes(query) || (canonical && item.pattern.includes(canonical)))
  const add = () => {
    if (mode === 'block') setConfirm('filter')
    else setEditing({})
  }
  return (
    <CookiePage
      title="Third-party cookies"
      back={() => go('privacy', true)}
      filter={filter}
      setFilter={setFilter}
      help={<>Third-party cookies can keep you signed in to embedded services. Allowing a site here applies while it is in the address bar. To review individual requests from embedded sites, open <button className="text-[var(--cr-accent)]" onClick={() => go('privacy/content/storageAccess')}>Embedded content</button>.</>}
    >
      <div className="px-5 pb-[10px] pt-4" style={muted}>A site you visit can embed content from other sites, for example images, ads, and text. Cookies set by these other sites are called third-party cookies.</div>
      <div
        role="radiogroup"
        aria-label="Third-party cookies"
        onKeyDown={event => {
          if (!editable || event.ctrlKey || event.altKey || event.metaKey || !['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight'].includes(event.key)) return
          if ((event.target as HTMLElement).getAttribute('role') !== 'radio') return
          event.preventDefault()
          const other = event.currentTarget.querySelector<HTMLButtonElement>('[role=radio][aria-checked=false]')
          other?.focus()
          other?.click()
        }}
      >
        <CookieRadio label="Allow third-party cookies" disabled={!editable} selected={!blocked} choose={() => set({ thirdPartyCookies: 'incognito' })}>
          <Detail icon={Megaphone}>Sites can use third-party cookies to personalize content and ads and learn about your activity on other sites.</Detail>
          <Detail icon={CheckCircle2}>Features on sites that rely on third-party cookies can work as expected.</Detail>
          <Detail icon={EyeOff}>{settings.thirdPartyCookies === 'allow' ? 'Your saved setting also allows third-party cookies in Incognito.' : 'Third-party cookies are blocked in Incognito by default.'}</Detail>
        </CookieRadio>
        <div className="ml-14 border-t border-[var(--cr-divider)]" />
        <CookieRadio label="Block third-party cookies" disabled={!editable} selected={blocked} choose={() => set({ thirdPartyCookies: 'block' })}>
          <Detail icon={Ban}>{blocked && !native && !prefs.private ? 'In regular windows, OpenArc filters third-party cookie headers. Embedded scripts can still read and write cookies.' : 'Sites can’t use unpartitioned third-party cookies to personalize your experience across sites.'}</Detail>
          <Detail icon={Cookie}>Sites can still use their own cookies.</Detail>
          <Detail icon={MonitorOff}>Some embedded features and sign-ins may stop working.</Detail>
        </CookieRadio>
      </div>
      {prefs.private && <Note>Use a regular window to change browser defaults. New exceptions here last only for this Incognito session.</Note>}
      {controlled && <Note>An extension controls third-party cookies in this profile.</Note>}
      {mode === 'allow' && editable && <Row label="Block third-party cookies in Incognito"><Button onClick={() => set({ thirdPartyCookies: 'incognito' })}>Enable</Button></Row>}
      {pending && <Row label="Relaunch to finish changing cookie protection" sub={native ? 'Chromium still blocks third-party cookies in every window. Relaunching closes your Incognito windows.' : 'Relaunch to block access by embedded scripts in regular windows. This closes your Incognito windows.'}>
        {editable && <Button primary onClick={() => invoke('browser.relaunch')}>Relaunch</Button>}
      </Row>}
      {mode === 'filter' && !prefs.private && <Row label="Network filtering" sub="Regular windows filter third-party cookie headers, including partitioned cookies. Embedded scripts can still read and write cookies.">
        {editable && <Button onClick={() => set({ thirdPartyCookies: 'block' })}>Use Chromium blocking</Button>}
      </Row>}
      <h4 className="flex min-h-12 items-center px-5 font-semibold">Advanced</h4>
      <button
        role="switch"
        aria-label={TRACKING}
        aria-checked={prefs.doNotTrack}
        disabled={trackingDisabled}
        className="flex min-h-[72px] w-full items-start gap-5 px-5 py-4 text-left hover:bg-[var(--cr-hover)]"
        onClick={() => prefs.doNotTrack ? void change({ action: 'tracking', enabled: false }) : setConfirm('tracking')}
      >
        <Fingerprint size={20} className="shrink-0" style={muted} />
        <span className="min-w-0 flex-1">
          <span className="block">{TRACKING}</span>
          <span className="block" style={muted}>{prefs.trackingControlled ? 'An extension controls this setting.' : 'Sites use their discretion when responding to this request'}</span>
        </span>
        <span className="flex h-5 items-center"><Switch on={prefs.doNotTrack} disabled={trackingDisabled} /></span>
      </button>
      <div className="border-t border-[var(--cr-divider)]">
        <Row label="See all site data and permissions" link="arrow" onClick={() => go('privacy/content/all')} />
      </div>
      <div className="px-5 pb-2 pt-3">
        <h4 className="font-semibold">Sites allowed to use third-party cookies</h4>
        <div className="mt-1 flex flex-wrap items-center gap-3">
          <div className="min-w-0 flex-[1_0_min(100%,210px)]" style={muted}>When you visit these sites, third-party cookies are allowed. Use <bdi>[*.]example.com</bdi> to include the site and all its subdomains.</div>
          <button aria-label="Add site to allowed list" className="h-9 min-w-[67px] rounded-full border border-[var(--cr-outline)] px-4 font-medium text-[var(--cr-accent)] hover:bg-[var(--cr-hover)] disabled:opacity-40" disabled={!info || !canAdd} onClick={add}>Add</button>
        </div>
      </div>
      {(paused || regularBlocked) && <div className="flex items-start gap-2 px-5 py-2" style={muted}>
        <Info size={16} className="mt-0.5 shrink-0" />
        <span>{paused ? 'Chromium blocking pauses all exceptions. Using exceptions requires network filtering instead.' : 'An extension is blocking third-party cookies in regular windows.'}</span>
      </div>}
      {!shown.length && <Empty>{prefs.exceptions.length ? 'No matching sites' : 'No sites added'}</Empty>}
      {shown.map(item => {
        const canChange = !prefs.private || item.privateOnly
        const label = item.pattern + (item.privateOnly ? ' in Incognito' : '')
        return (
          <Row key={String(item.privateOnly) + item.pattern} label={<bdi dir="ltr">{item.pattern}</bdi>} sub={item.privateOnly ? 'Current Incognito session only' : undefined}>
            {canChange && <>
              <IconButton disabled={paused || (regularBlocked && !item.privateOnly)} title={'Edit ' + label} onClick={() => setEditing({ original: item })}><Pencil size={16} /></IconButton>
              <IconButton title={'Remove ' + label} onClick={() => void change({ action: 'remove', ...item, sessionId: prefs.sessionId })}><Trash2 size={18} /></IconButton>
            </>}
          </Row>
        )
      })}
      {failure && <div role="alert" className="px-5 py-2 text-[var(--cr-danger)]">Couldn’t save this change. Review the current settings and try again.</div>}
      {editing && <ExceptionDialog info={prefs} original={editing.original} regularBlocked={regularBlocked} close={() => setEditing(undefined)} save={save} />}
      {confirm && <Dialog
        title={confirm === 'tracking' ? 'Do Not Track' : 'Use network filtering to allow exceptions?'}
        onClose={() => setConfirm(undefined)}
        buttons={<>
          <Button onClick={() => setConfirm(undefined)}>Cancel</Button>
          <Button primary disabled={confirm === 'filter' ? !editable : trackingDisabled} onClick={() => {
            if (confirm === 'tracking') void change({ action: 'tracking', enabled: true })
            else {
              set({ thirdPartyCookies: 'filter' })
              if (!native) setEditing({})
            }
            setConfirm(undefined)
          }}>{confirm === 'tracking' ? 'Confirm' : 'Use network filtering'}</Button>
        </>}
      >
        {confirm === 'tracking' ? 'OpenArc will send a Do Not Track header with your browsing requests. Sites can choose to ignore it. This won’t prevent tracking on its own.'
          : 'In regular windows across all profiles, OpenArc will filter third-party cookie headers, including partitioned cookies. Embedded scripts can still read and write cookies. Incognito will continue blocking unpartitioned third-party cookies by default. If Chromium blocking is active, relaunch OpenArc before adding a site.'}
      </Dialog>}
    </CookiePage>
  )
}

export function CookiesSubpage(props: PageProps): React.JSX.Element {
  const [prefs, setPrefs] = useState<CookieSettingsInfo>()
  const [error, setError] = useState(false)
  const revision = useRef(0)
  const save = useCallback(async (change: CookieSettingsChange) => {
    const current = ++revision.current
    const next = await invoke('browser.cookieSettings', change)
    if (current === revision.current) {
      setPrefs(next)
      setError(false)
    }
  }, [])
  useEffect(() => {
    const read = () => { void save({ action: 'list' }).catch(() => setError(true)) }
    const off = on('cookieSettingsChanged', read)
    read()
    return () => {
      revision.current++
      off()
    }
  }, [save])
  if (error) return <Row label="Couldn’t load cookie settings"><Button onClick={() => save({ action: 'list' }).catch(() => setError(true))}>Retry</Button></Row>
  if (!prefs) return <Empty>Loading…</Empty>
  return <Cookies {...props} prefs={prefs} save={save} />
}
