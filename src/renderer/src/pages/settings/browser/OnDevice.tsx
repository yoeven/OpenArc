import { useCallback, useEffect, useRef, useState } from 'react'
import { Pencil, Trash2 } from 'lucide-react'
import { cookieDomain } from '@shared/domains'
import type { CookieSettingsInfo, SiteDataPolicy } from '@shared/types'
import { invoke, on } from '../../../lib/api'
import { Button, CardHeading, Dialog, Empty, IconButton, Note, RadioGroup, Row, TextField, plural } from './kit'
import { CookiePage } from './CookiePage'

type Edit = { kind: 'mode' } | { kind: 'site'; previous?: string } | { kind: 'remove'; previous: string }
type Save = (policy: SiteDataPolicy) => Promise<void>

function scope(domain: string): string {
  return domain === 'localhost' || domain.startsWith('[') || /^[\d.]+$/.test(domain) ? domain : domain + ' and all its subdomains'
}

function EditPolicy({ policy, edit, save, close }: { policy: SiteDataPolicy; edit: Edit; save: Save; close: () => void }): React.JSX.Element {
  const { mode, domains } = policy
  const previous = edit.kind === 'mode' ? undefined : edit.previous
  const [input, setInput] = useState(previous ?? '')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState(false)
  const domain = edit.kind === 'site' && !input.includes('/') ? cookieDomain(input) : null
  const duplicate = !!domain && previous !== domain && domains.includes(domain)
  const invalid = edit.kind === 'site' && (!domain || domain === previous || duplicate)
  const deleting = mode === 'allow' ? edit.kind !== 'remove' : !!previous
  const title = edit.kind === 'mode' ? (deleting ? 'Delete site data when you quit OpenArc?' : 'Keep site data when you quit OpenArc?')
    : edit.kind === 'remove' ? 'Remove this site?' : previous ? 'Edit site' : 'Add a site'
  const action = deleting ? 'Delete on quit' : edit.kind === 'mode' ? 'Keep data' : edit.kind === 'remove' ? 'Remove' : previous ? 'Save' : 'Add'

  const submit = async (): Promise<void> => {
    if (invalid || busy) return
    setBusy(true)
    setError(false)
    try {
      if (edit.kind === 'mode') {
        await save({ mode: mode === 'allow' ? 'clear' : 'allow', domains: [] })
      } else {
        const next = domains.filter(site => site !== previous)
        if (domain) next.push(domain)
        await save({ mode, domains: next })
      }
      close()
    } catch {
      setError(true)
      setBusy(false)
    }
  }

  return (
    <Dialog
      title={title}
      onClose={() => !busy && close()}
      buttons={<>
        <Button disabled={busy} onClick={close}>Cancel</Button>
        <Button primary disabled={busy || invalid} onClick={submit}>{busy ? 'Saving…' : action}</Button>
      </>}
    >
      {edit.kind === 'mode' && (
        <>
          <p>{deleting
            ? 'Each time you quit normally, OpenArc will delete cookies, cached files and indexed HTTP and HTTPS storage for all sites and subdomains in this profile. Unindexed data can remain.'
            : 'OpenArc will stop deleting site data for this profile when you quit.'}</p>
          {!!domains.length && <p className="mt-2">Changing the default removes {plural(domains.length, 'saved exception')}. The new default will apply to every site.</p>}
        </>
      )}
      {edit.kind === 'site' && (
        <>
          <TextField autoFocus label="Site" placeholder="example.com" value={input} onChange={setInput} disabled={busy} invalid={!!input && (!domain || duplicate)} onEnter={deleting ? undefined : submit} />
          <div aria-live="polite" className="mt-2" style={{ color: 'var(--cr-text2)' }}>
            {duplicate ? 'This domain is already on the list.' : domain
              ? `OpenArc will ${mode === 'allow' ? 'delete' : 'keep'} data for ${scope(domain)} when you quit.`
              : 'Enter a domain such as example.com. The setting applies to the whole domain and all its subdomains.'}
          </div>
        </>
      )}
      {previous && (edit.kind === 'remove' || !invalid) && (
        <p className={edit.kind === 'site' ? 'mt-2' : ''}>OpenArc will {mode === 'clear' ? 'delete' : 'keep'} data for {scope(previous)} when you quit.</p>
      )}
      {deleting && !invalid && <p className="mt-2">Deleting site data can sign you out and erase saved preferences.</p>}
      {error && <p role="alert" className="mt-2" style={{ color: 'var(--cr-danger)' }}>Couldn’t save this setting. Try again.</p>}
    </Dialog>
  )
}

function Behaviors({ info, filter, save }: { info: CookieSettingsInfo; filter: string; save: Save }): React.JSX.Element {
  const [edit, setEdit] = useState<Edit>()
  const { mode, domains } = info.onExit
  const query = filter.trim().toLowerCase()
  const canonical = cookieDomain(query)
  const shown = domains.filter(domain => domain.includes(query) || domain === canonical).sort()
  return (
    <>
      <CardHeading title="Default behavior" sub="Sites automatically follow this setting when you visit them" />
      <RadioGroup
        sep={false}
        value={mode}
        options={[
          { value: 'allow', label: 'Allow sites to save data on your device' },
          { value: 'clear', label: 'Delete data sites have saved to your device when you quit OpenArc', sub: 'You may be signed out and lose saved preferences.' }
        ]}
        onChange={next => { if (next !== mode) setEdit({ kind: 'mode' }) }}
      />
      <CardHeading title="Customized behaviors" sub="Each setting applies to the whole domain, including all subdomains." />
      <div className="flex items-center justify-between gap-2 px-5 pb-2 pt-3 font-medium leading-5">
        {mode === 'allow' ? 'Sites whose data OpenArc deletes on quit' : 'Sites whose data OpenArc keeps on quit'}
        <Button onClick={() => setEdit({ kind: 'site' })}>Add</Button>
      </div>
      {!shown.length && <Empty>{domains.length ? 'No matching sites' : 'No sites added'}</Empty>}
      {shown.map(domain => (
        <Row key={domain} label={<bdi dir="ltr">{domain}</bdi>} className="!py-2">
          <IconButton title={'Edit ' + domain} onClick={() => setEdit({ kind: 'site', previous: domain })}><Pencil size={16} /></IconButton>
          <IconButton title={'Remove ' + domain} onClick={() => setEdit({ kind: 'remove', previous: domain })}><Trash2 size={18} /></IconButton>
        </Row>
      ))}
      {edit && <EditPolicy policy={info.onExit} edit={edit} save={save} close={() => setEdit(undefined)} />}
    </>
  )
}

export function OnDevice({ back }: { back: () => void }): React.JSX.Element {
  const [filter, setFilter] = useState('')
  const [info, setInfo] = useState<CookieSettingsInfo>()
  const [failed, setFailed] = useState(false)
  const [changed, setChanged] = useState(false)
  const revision = useRef(0)
  const read = useCallback(async (): Promise<void> => {
    const id = ++revision.current
    try {
      const current = await invoke('browser.cookieSettings', { action: 'list' })
      if (id !== revision.current) return
      setInfo(current)
      setFailed(false)
    } catch {
      if (id === revision.current) setFailed(true)
    }
  }, [])
  useEffect(() => {
    const off = on('cookieSettingsChanged', read)
    void read()
    return () => {
      ++revision.current
      off()
    }
  }, [read])

  const save: Save = async policy => {
    if (!info || info.private) return
    setChanged(false)
    const id = ++revision.current
    try {
      const next = await invoke('browser.cookieSettings', { action: 'exit', ...policy, previous: info.onExit })
      if (id === revision.current) setInfo(next)
    } catch (error) {
      setChanged(error instanceof Error && error.message.includes('Site data settings changed'))
      void read()
      throw error
    }
  }

  if (info?.private) return (
    <CookiePage title="On-device site data" back={back}>
      <Note>OpenArc clears Incognito site data when you close the last Incognito window for this profile. Open a regular window to manage data saved there.</Note>
    </CookiePage>
  )

  return (
    <CookiePage title="On-device site data" back={back} filter={filter} setFilter={setFilter}>
      <div className="px-5 py-4 leading-5" style={{ color: 'var(--cr-text2)' }}>
        Sites can save data to keep you signed in and remember your preferences. Deletion runs only when you quit OpenArc normally. It covers this profile’s cookies, cached files and indexed HTTP and HTTPS site storage. Unindexed data can remain.
      </div>
      {changed && <Note><span role="status">These settings changed elsewhere. Review them before trying again.</span></Note>}
      {failed ? <Row label={<span role="alert">Couldn’t load site data settings.</span>}><Button onClick={read}>Retry</Button></Row>
        : info ? <Behaviors key={JSON.stringify(info.onExit)} info={info} filter={filter} save={save} /> : <Empty>Loading…</Empty>}
    </CookiePage>
  )
}
