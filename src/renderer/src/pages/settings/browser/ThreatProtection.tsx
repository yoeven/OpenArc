import { useEffect, useRef, useState } from 'react'
import type { ThreatListAction, ThreatListStatus } from '@shared/types'
import { invoke, on } from '../../../lib/api'
import { Button, CardHeading, Note, Row, ToggleRow } from './kit'

export function ThreatProtection({ canEdit }: { canEdit: boolean }): React.JSX.Element {
  const [status, setStatus] = useState<ThreatListStatus>()
  const [pending, setPending] = useState<Exclude<ThreatListAction, 'status'>>()
  const [error, setError] = useState('')
  const revision = useRef(0)
  useEffect(() => {
    if (pending) return
    const read = (): void => {
      const id = ++revision.current
      void invoke('browser.threatList', 'status').then(value => {
        if (id !== revision.current) return
        if (value.pending) setError('')
        setStatus(value)
      }).catch(() => {
        if (id === revision.current) setError('Couldn’t read the domain list. Reopen these settings to retry.')
      })
    }
    const off = on('threatListChanged', read)
    read()
    window.addEventListener('focus', read)
    return () => {
      ++revision.current
      off()
      window.removeEventListener('focus', read)
    }
  }, [pending])

  const update = async (action: Exclude<ThreatListAction, 'status'>): Promise<void> => {
    ++revision.current
    setError('')
    setPending(action)
    try {
      setStatus(await invoke('browser.threatList', action))
    } catch {
      setError(action === 'refresh' ? 'Couldn’t download a valid list. Check your connection and try again.' : 'Couldn’t change protection settings. Try again.')
    } finally {
      setPending(undefined)
    }
  }
  const busy = pending ?? status?.pending
  const installed = !!status?.domains
  const stale = installed && Date.now() - status.published > 86400000
  const summary = !status ? 'Checking the list…' : status.unreadable ? 'Off · The saved list is unreadable' : installed
    ? 'On · ' + status.domains.toLocaleString() + ' domains · Published ' + new Date(status.published).toLocaleString()
    : 'Off · No list downloaded'
  return (
    <>
      <CardHeading title="Phishing and malware warnings" />
      <Row className="max-[520px]:flex-col max-[520px]:items-start max-[520px]:gap-3" label="Check sites against a local domain list" sub={<span role="status">{summary}</span>}>
        {canEdit && status && (
          <>
            {(installed || status.unreadable) && <Button disabled={!!busy} onClick={() => update('remove')}>{busy === 'remove' ? 'Removing…' : 'Remove'}</Button>}
            <Button primary disabled={!!busy} onClick={() => update('refresh')}>{busy === 'refresh' ? 'Downloading…' : installed ? 'Refresh list' : 'Download list'}</Button>
          </>
        )}
      </Row>
      {error && <Note><span role="alert">{error}</span></Note>}
      {stale && <Note>This list is more than a day old. Refresh it to include newer reports.</Note>}
      {status?.listFailed && <Note>Automatic download failed. OpenArc will retry in 30 minutes and keep using any previously downloaded list.</Note>}
      {canEdit && status?.automaticAvailable && (
        <ToggleRow label="Update the list automatically" sub="Check GitHub every eight hours for HaGeZi’s phishing and malware list. Removing the list also stops automatic updates."
          disabled={!!busy} value={!!status.automatic} onChange={on => update(on ? 'auto' : 'manual')} />
      )}
      <Note>OpenArc checks sites and download addresses on this Mac in all profiles, including Incognito. This list check never sends your browsing activity to GitHub. It can miss threats or flag safe sites. OpenArc doesn’t scan file contents.{!canEdit && ' Use a regular window to manage protection.'}</Note>
      {canEdit && status?.googleAvailable && (
        <ToggleRow label="Use Google Safe Browsing" sub="Send short address hash prefixes to Google for public sites and download links outside Incognito. Google may infer the site from these prefixes. Google can miss threats or flag safe sites. Advisory provided by Google."
          disabled={!!busy} value={!!status.googleEnabled} onChange={on => update(on ? 'googleOn' : 'googleOff')} />
      )}
      {canEdit && status?.googleEnabled && status.googleFailed && <Note>Google Safe Browsing is temporarily unavailable. OpenArc will retry on a later visit.</Note>}
    </>
  )
}
