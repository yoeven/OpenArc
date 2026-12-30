import { useEffect, useRef, useState } from 'react'
import { X, ZoomIn } from 'lucide-react'
import type { ActionResult } from '@shared/actions'
import { Favicon } from '../../../components/Favicon'
import { invoke, on } from '../../../lib/api'
import { Empty, IconButton, Row, Subpage, type PageProps } from './kit'

type Props = Pick<PageProps, 'go'>

export function ZoomLevelsRow({ go }: Props): React.JSX.Element {
  return (
    <Row
      label="Zoom levels"
      keywords="Page zoom, Site zoom"
      icon={<ZoomIn size={20} strokeWidth={1.75} className="shrink-0" style={{ color: 'var(--cr-text2)' }} />}
      link="arrow"
      onClick={() => go('privacy/content/zoomLevels')}
    />
  )
}

export function ZoomLevels({ go }: Props): React.JSX.Element {
  const [levels, setLevels] = useState<ActionResult<'browser.zoomLevels'>>()
  const [error, setError] = useState('')
  const list = useRef<HTMLDivElement>(null)
  useEffect(() => {
    let version = 0
    const refresh = async (): Promise<void> => {
      const current = ++version
      try {
        const next = await invoke('browser.zoomLevels')
        if (current !== version) return
        setLevels(next)
        setError('')
      } catch {
        if (current === version) setError('Couldn’t load zoom levels')
      }
    }
    const off = on('zoomLevelsChanged', refresh)
    void refresh()
    return () => {
      version++
      off()
    }
  }, [])

  const remove = (host: string, index: number): void => {
    const buttons = list.current?.querySelectorAll('button')
    if (buttons && document.activeElement === buttons[index]) {
      const next = buttons[index + 1] ?? buttons[index - 1] ?? list.current
      next?.focus()
    }
    invoke('browser.resetZoom', { host }).catch(() => setError('Couldn’t reset zoom level'))
  }

  return (
    <Subpage section="Privacy and security" title="Zoom levels" onBack={() => go('privacy/content', true)}>
      <div className="px-5 pb-4 leading-5" style={{ color: 'var(--cr-text2)' }}>You can set how much you zoom in or out on certain websites</div>
      {error && <p role="alert" className="px-5 pb-3" style={{ color: 'var(--cr-danger)' }}>{error}</p>}
      <div ref={list} tabIndex={-1} role="group" aria-label="Zoom levels">
        {levels?.length === 0 && <Empty>No sites have been zoomed in or out</Empty>}
        {levels?.map(({ host, zoom }, index) => (
          <Row key={host} icon={<Favicon size={16} />} label={<bdi dir="ltr">{host}</bdi>} className="!py-2">
            <span style={{ color: 'var(--cr-text2)' }}>{Math.round(zoom * 100)}%</span>
            <IconButton title={`Remove zoom level for ${host}`} onClick={() => remove(host, index)}>
              <X size={18} />
            </IconButton>
          </Row>
        ))}
      </div>
    </Subpage>
  )
}
