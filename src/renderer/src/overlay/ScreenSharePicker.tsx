import { useEffect, useRef, useState } from 'react'
import { ConsentDialog } from './ConsentDialog'
import { Monitor, Volume2 } from 'lucide-react'
import type { ActionResult, ScreenAccessIssue } from '@shared/actions'
import type { OverlayState } from '@shared/types'
import { Favicon } from '../components/Favicon'
import { invoke } from '../lib/api'
import { eases } from '../shell/motion'
import './ScreenSharePicker.css'

type Category = 'tab' | 'window' | 'screen'
type Source = NonNullable<OverlayState['screenSources']>[number]
type Result = ActionResult<'screenShare.sources'>
const labels = { tab: 'OpenArc Tab', window: 'Window', screen: 'Entire Screen' }
const categories: Category[] = ['tab', 'window', 'screen']

function ignorePickerKey(e: React.KeyboardEvent<HTMLButtonElement>): boolean {
  return e.defaultPrevented || e.metaKey || e.altKey || e.ctrlKey || e.nativeEvent.isComposing || e.keyCode === 229
}

function TabPreview({ requestId, selected }: { requestId: string; selected?: Source }): React.JSX.Element {
  const [preview, setPreview] = useState<string | null>()
  const sourceId = selected?.id
  useEffect(() => {
    if (!sourceId) return
    let active = true
    invoke('screenShare.preview', { requestId, sourceId })
      .then(image => { if (active) setPreview(image) })
      .catch(() => { if (active) setPreview(null) })
    return () => { active = false }
  }, [requestId, sourceId])
  return (
    <div className="share-preview">
      {preview ? <img src={preview} alt="Selected tab preview" /> : !selected ? 'Select a tab to share' : preview === null ? 'Preview unavailable' : 'Loading preview…'}
    </div>
  )
}

function SourceList({ type, sources, selected, choose, share }: {
  type: Category
  sources: Source[]
  selected?: Source
  choose: (id: string) => void
  share: (id: string) => void
}): React.JSX.Element {
  return (
    <div className="share-sources" role="group" aria-label={labels[type]}>
      {sources.map((source, index) => (
        <button
          key={source.id}
          title={source.name}
          aria-pressed={source === selected}
          tabIndex={(selected ? selected === source : index === 0) ? 0 : -1}
          onClick={() => choose(source.id)}
          onDoubleClick={() => share(source.id)}
          onKeyDown={e => {
            if (ignorePickerKey(e)) return
            if (e.key === 'Enter' && source === selected) {
              e.preventDefault()
              if (!e.repeat) share(source.id)
              return
            }
            const list = e.currentTarget.parentElement!
            const vertical = e.key === 'ArrowUp' || e.key === 'ArrowDown'
            const columns = vertical && type !== 'tab' ? getComputedStyle(list).gridTemplateColumns.split(' ').length : 1
            const offsets: Record<string, number> = { ArrowDown: columns, ArrowUp: -columns, ArrowRight: 1, ArrowLeft: -1, Home: -index, End: sources.length - 1 - index }
            if (!(e.key in offsets)) return
            e.preventDefault()
            const target = index + offsets[e.key]
            if (sources[target]) {
              choose(sources[target].id)
              const button = list.children[target] as HTMLButtonElement
              button.focus()
            }
          }}
        >
          {type !== 'tab' && <span className="share-thumbnail">{source.thumbnail ? <img alt="" src={source.thumbnail} draggable={false} /> : <Monitor size={32} />}</span>}
          <span className="share-name">
            {type !== 'screen' && <Favicon src={source.icon} size={type === 'tab' ? 16 : 12} />}
            <bdi className="truncate">{source.name}</bdi>
          </span>
        </button>
      ))}
    </div>
  )
}

function AccessHelp({ status, requestId, retry, recovery }: { status: Result['status']; requestId: string; retry: () => void; recovery: boolean }): React.JSX.Element {
  const [error, setError] = useState('')
  const accessProblem = status === 'denied' || status === 'unknown'
  const heading = status === 'denied' ? 'Allow screen recording for OpenArc'
    : status === 'unknown' ? 'OpenArc couldn’t verify screen recording access'
    : status === 'timeout' ? 'Loading the list timed out' : 'The list is still unavailable'
  const openSettings = async (): Promise<void> => {
    const opened = await invoke('screenShare.settings', { requestId }).catch(() => false)
    setError(opened ? '' : 'Open System Settings manually to continue.')
  }
  return (
    <div className="share-access">
      {accessProblem || recovery ? (
        <>
          <strong>{heading}</strong>
          <p>In System Settings, go to Privacy &amp; Security → Screen &amp; System Audio Recording. {status === 'denied' ? 'Turn on OpenArc, then retry.' : 'Check that OpenArc has access, then retry.'}</p>
          <p>{accessProblem ? 'If macOS asks you to restart OpenArc, save your work first.' : 'If the list still won’t load, save your work before restarting OpenArc.'} Restarting ends calls and closes Incognito windows. You’ll need to start sharing again.</p>
          <button className="share-action primary" onClick={openSettings}>Open System Settings</button>
          <button className="share-action" onClick={() => invoke('browser.relaunch').catch(() => setError('Quit and reopen OpenArc to restart.'))}>Restart OpenArc</button>
        </>
      ) : status === 'restricted' ? (
        <p>Screen recording is restricted on this Mac. Contact your administrator for access.</p>
      ) : <p>No sources available. Check that a screen or window is available to share.</p>}
      <button className="share-action" onClick={retry}>Retry</button>
      {error && <p role="alert">{error}</p>}
    </div>
  )
}

function SourcePanel({ state, type, requestId, allowPrompt }: { state: OverlayState; type: Category; requestId: string; allowPrompt: boolean }): React.JSX.Element {
  const panel = useRef<HTMLDivElement>(null)
  const [desktop, setDesktop] = useState<Result>()
  const [attempt, setAttempt] = useState(0)
  const [choice, setChoice] = useState<string>()
  const [audio, setAudio] = useState(type === 'tab')
  const [sending, setSending] = useState(false)
  const provided = state.screenSources
  const lazy = type !== 'tab' && !!state.screenTypes && !provided?.some(source => !source.isTab)
  useEffect(() => {
    if (!lazy) return
    let active = true
    invoke('screenShare.sources', { requestId, type, request: allowPrompt || attempt > 0 })
      .then(result => { if (active) setDesktop(result) })
      .catch(() => { if (active) setDesktop({ status: 'unavailable', sources: [] }) })
    return () => { active = false }
  }, [lazy, type, requestId, allowPrompt, attempt])

  const sources = lazy ? desktop?.sources ?? [] : (provided ?? []).filter(s => (s.isTab ? 'tab' : s.isScreen ? 'screen' : 'window') === type)
  const selected = type === 'screen' && sources.length === 1 ? sources[0] : sources.find(s => s.id === choice)
  const status = lazy ? desktop?.status : 'ready'
  const ready = status === 'ready' && !!sources.length
  const recovery = status === 'timeout' || (status === 'unavailable' && attempt > 0)
  const canShareAudio = ready && (type === 'screen' ? state.canShareSystemAudio : type === 'tab' && state.canShareTabAudio)
  const shareAudio = !!canShareAudio && audio
  const announcement = !status ? 'Loading…'
    : status === 'denied' ? 'Allow screen recording for OpenArc in System Settings, then retry.'
    : status === 'unknown' ? 'OpenArc couldn’t verify screen recording access. Check System Settings or retry.'
    : status === 'restricted' ? 'Screen recording is restricted on this Mac. Contact your administrator for access.'
    : recovery ? 'The list could not load. Check screen recording access in System Settings or retry.'
    : !ready ? type === 'tab' ? 'No tabs available to share' : 'No sources available. Choose Retry to check again.'
    : sources.length === 1 ? 'One source available.' : sources.length + ' sources available.'
  const resetDesktop = (blocked?: ScreenAccessIssue | 'unavailable'): void => {
    // Retry and Share can both remove the focused control. Keep focus inside this request.
    if (!panel.current) return
    document.getElementById('share-category-' + type)?.focus()
    setChoice(undefined)
    setAudio(false)
    setSending(false)
    setDesktop(blocked ? { status: blocked, sources: [] } : undefined)
    if (!blocked) setAttempt(n => n + 1)
  }
  const respond = (sourceId: string | null): void => {
    if (sending || (sourceId !== null && (!ready || selected?.id !== sourceId))) return
    setSending(true)
    invoke('screenShare.respond', { requestId, sourceId, shareAudio: !!sourceId && shareAudio })
      .then(blocked => { if (blocked) resetDesktop(blocked) })
      .catch(() => setSending(false))
  }

  return (
    <>
      <div ref={panel} id="share-panel" className="share-panel" role="tabpanel" aria-labelledby={'share-category-' + type} data-type={type}>
        <span className="sr-only" role="status" aria-live="polite">{announcement}</span>
        {!status ? <p className="share-message">Loading…</p>
          : !ready ? type === 'tab' ? <p className="share-message">No tabs available to share</p> : <AccessHelp requestId={requestId} status={status} recovery={recovery} retry={() => resetDesktop()} />
          : (
            <>
              <div className="share-content">
                <SourceList type={type} sources={sources} selected={selected} choose={setChoice} share={respond} />
                {type === 'tab' && <TabPreview key={selected?.id} selected={selected} requestId={requestId} />}
              </div>
              {canShareAudio && (
                <div className="share-audio">
                  <label>
                    <Volume2 size={17} aria-hidden="true" />
                    Share with {type === 'tab' ? 'tab' : 'system'} audio
                    <input type="checkbox" title={type === 'tab' ? 'Share with tab audio' : 'Share with system audio'} checked={audio} onChange={e => setAudio(e.target.checked)} />
                  </label>
                </div>
              )}
            </>
            )}
      </div>
      <div className="share-buttons">
        <button className="share-action" onClick={() => respond(null)}>Cancel</button>
        <button className="share-action primary" disabled={!selected || !ready || sending} onClick={() => selected && respond(selected.id)}>{shareAudio ? 'Share with Audio' : 'Share'}</button>
      </div>
    </>
  )
}

export function ScreenSharePicker({ state }: { state: OverlayState }): React.JSX.Element | null {
  const types = categories.filter(type => state.screenTypes ? state.screenTypes.includes(type) : type !== 'tab')
  const [type, setType] = useState<Category>(!state.screenTypes && state.screenSources?.every(source => source.isScreen) ? 'screen' : types[0])
  const interacted = useRef(false)
  const p = state.permission
  if (!p) return null
  return (
    <div className="share-backdrop">
      <ConsentDialog
        aria-labelledby="share-heading"
        aria-describedby="share-notice"
        initial={{ opacity: 0, scale: 0.97 }}
        animate={{ opacity: 1, scale: 1 }}
        exit={{ opacity: 0 }}
        transition={eases.popover}
        className="share-dialog"
      >
        <h2 id="share-heading">Choose what to share with <bdi>{p.origin.replace(/\/$/, '')}</bdi></h2>
        <p id="share-notice">The site will be able to see the contents of your screen</p>
        <div role="tablist" aria-label="Choose a source">
          {types.map((item, index) => (
            <button
              key={item}
              id={'share-category-' + item}
              role="tab"
              aria-controls="share-panel"
              autoFocus={type === item}
              aria-selected={type === item}
              tabIndex={type === item ? 0 : -1}
              onClick={() => {
                interacted.current = true
                if (item === 'tab' && type !== item) void invoke('screenShare.clearDesktop', { requestId: p.requestId })
                setType(item)
              }}
              onKeyDown={e => {
                if (ignorePickerKey(e) || (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight')) return
                e.preventDefault()
                const next = (index + types.length + (e.key === 'ArrowRight' ? 1 : -1)) % types.length
                const tab = e.currentTarget.parentElement!.children[next] as HTMLButtonElement
                tab.focus()
                tab.click()
              }}
            >{labels[item]}</button>
          ))}
        </div>
        <SourcePanel key={type} state={state} type={type} requestId={p.requestId} allowPrompt={interacted.current} />
      </ConsentDialog>
    </div>
  )
}
