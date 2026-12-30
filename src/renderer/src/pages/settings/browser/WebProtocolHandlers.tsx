import { useCallback, useEffect, useRef, useState } from 'react'
import { Link2, Trash2 } from 'lucide-react'
import type { ActionPayload, ActionResult } from '@shared/actions'
import { invoke } from '../../../lib/api'
import { CardHeading, Empty, IconButton, Note, RadioGroup, Row, Subpage, type PageProps } from './kit'

const ask = 'Sites can ask to handle protocols'
const block = 'Don’t allow sites to handle protocols'
const unavailable = 'Protocol handlers are unavailable in Incognito'
type Props = Pick<PageProps, 'go'>

export function useWebProtocols() {
  const [data, setData] = useState<ActionResult<'browser.webProtocols'>>()
  const [error, setError] = useState('')
  const version = useRef(0)
  const update = useCallback(async (change: ActionPayload<'browser.webProtocols'>) => {
    const id = ++version.current
    try {
      const next = await invoke('browser.webProtocols', change)
      if (id !== version.current) return
      setData(next)
      setError('')
    } catch {
      if (id === version.current) setError('Couldn’t update protocol handler settings')
    }
  }, [])
  useEffect(() => {
    const refresh = (): void => { if (!document.hidden) void update({ action: 'list' }) }
    refresh()
    document.addEventListener('visibilitychange', refresh)
    window.addEventListener('focus', refresh)
    return () => {
      version.current++
      document.removeEventListener('visibilitychange', refresh)
      window.removeEventListener('focus', refresh)
    }
  }, [update])
  return { data, error, update }
}

export function ProtocolHandlerRow({ go }: Props): React.JSX.Element {
  const { data, error } = useWebProtocols()
  const sub = data === null ? unavailable : data ? data.enabled ? ask : block : error
  return <Row label="Protocol handlers" sub={sub} icon={<Link2 size={20} />} keywords="email, mailto, web links" link="arrow" onClick={() => go('privacy/content/handlers')} />
}

export function WebProtocolHandlers({ go }: Props): React.JSX.Element {
  const { data, error, update } = useWebProtocols()
  return (
    <Subpage section="Privacy and security" title="Protocol handlers" onBack={() => go('privacy/content', true)}>
      {error && <p role="alert" className="px-5 pb-3" style={{ color: 'var(--cr-danger)' }}>{error}</p>}
      {data === null && <Note>{unavailable}</Note>}
      {data && (
        <>
          <Note>Sites can open links for you. For example, a webmail site can open email links.</Note>
          <CardHeading title="Default behavior" />
          <RadioGroup
            sep={false}
            value={data.enabled ? 'ask' : 'block'}
            onChange={value => update({ action: 'toggle', enabled: value === 'ask' })}
            options={[{ value: 'ask', label: ask }, { value: 'block', label: block }]}
          />
          {[false, true].map(blocked => {
            const entries = data.entries.filter(entry => entry.blocked === blocked)
            return (
              <div key={String(blocked)}>
                <CardHeading title={blocked ? 'Not allowed to handle protocols' : 'Registered handlers'} sub={!data.enabled && !blocked ? 'Inactive while protocol handlers are turned off' : undefined} />
                {!entries.length && <Empty>No sites added</Empty>}
                {entries.map(entry => (
                  <Row key={entry.scheme + ':' + entry.origin} label={entry.origin} sub={entry.scheme}>
                    <IconButton title={`Remove ${entry.origin} for ${entry.scheme}`} onClick={() => update({ action: 'remove', ...entry })}>
                      <Trash2 size={18} />
                    </IconButton>
                  </Row>
                ))}
              </div>
            )
          })}
        </>
      )}
    </Subpage>
  )
}
