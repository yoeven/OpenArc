import { useId, useState } from 'react'
import type { Tab } from '@shared/types'
import { invoke } from '../lib/api'
import { useWin } from '../lib/store'
import { Favicon } from './Favicon'

const button = 'min-h-[32px] max-w-full rounded-full px-[min(16px,7%)] py-1 text-[13px] font-medium hover:brightness-95 active:brightness-90'
const primary = button + ' bg-[light-dark(#0b57d0,#a8c7fa)] text-[light-dark(#fff,#062e6f)]'
const secondary = button + ' bg-[light-dark(#d3e3fd,#173e7e)] text-[light-dark(#041e49,#d3e3fd)]'

function CrashDetails({ tab, reload }: { tab: Tab; reload: () => void }): React.JSX.Element {
  const incognito = useWin(w => w.kind === 'incognito')
  const [expanded, setExpanded] = useState(false)
  const tipsId = useId()
  const { kind = 'crashed', code, repeated } = tab.failure ?? {}
  const message = kind === 'oom' ? 'OpenArc ran out of memory while displaying this page. Close unused tabs or apps to free up memory.'
    : kind === 'launch-failed' ? 'OpenArc couldn’t start the process for this page.'
    : kind === 'integrity-failure' ? 'OpenArc couldn’t verify the process for this page.'
    : repeated ? 'Try these steps to open the page again.'
    : 'Something went wrong while displaying this webpage.'
  return (
    <>
      <p>{message}</p>
      {(repeated || expanded) && (
        <ul id={tipsId} className="mt-2 list-disc space-y-1 pl-5">
          {kind !== 'oom' && <li>Close unused tabs or apps.</li>}
          {!incognito && <li>Try the page in a new Incognito window (⇧⌘N).</li>}
          <li>Restart OpenArc.</li>
          <li>Restart your Mac.</li>
        </ul>
      )}
      <p className="mt-[13px] mb-[16px] cursor-text select-text text-[11px]">Error code: {code ?? kind.toUpperCase().replaceAll('-', '_')}</p>
      <div className="flex flex-wrap items-center justify-end gap-3">
        {!repeated && (
          <button type="button" className="mr-auto text-[light-dark(#0b57d0,#a8c7fa)] hover:underline" aria-expanded={expanded} aria-controls={expanded ? tipsId : undefined} onClick={() => setExpanded(!expanded)}>
            {expanded ? 'Show less' : 'Learn more'}
          </button>
        )}
        <button type="button" className={primary} data-recovery-action="reload" onClick={reload}>Reload</button>
      </div>
    </>
  )
}

export function PageRecovery({ tab }: { tab: Tab }): React.JSX.Element | null {
  const heading = useId()
  const failure = tab.failure
  if (!failure && !tab.crashed) return null
  const hung = failure?.kind === 'unresponsive'
  const recover = (action: 'wait' | 'exit' | 'reload'): void => {
    if (failure) void invoke('tab.recover', { tabId: tab.id, failureId: failure.id, action })
    else if (action === 'reload') void invoke('tab.reload', { tabId: tab.id })
  }
  const title = (tab.customTitle || tab.title || URL.parse(tab.url)?.host || 'Untitled').slice(0, 512)

  return (
    <div
      data-page-failure={failure?.kind ?? 'crashed'}
      className="no-drag pointer-events-auto absolute inset-0 flex flex-col items-center overflow-y-auto overscroll-contain p-[min(20px,5%)] text-[13px] leading-[18px] text-[light-dark(#444746,#c4c7c5)] [overflow-wrap:anywhere] [&_button:focus-visible]:outline-2 [&_button:focus-visible]:outline-offset-2 [&_button:focus-visible]:outline-[light-dark(#0b57d0,#a8c7fa)]"
      style={{ background: hung ? 'light-dark(#e8eaed, #1b1b1b)' : 'light-dark(#fff, #202124)' }}
    >
      {hung ? (
        <section
          role="dialog"
          aria-labelledby={heading}
          aria-describedby={heading + '-message'}
          className="w-[340px] max-w-full shrink-0 rounded-[12px] bg-[light-dark(#fff,#292929)] p-[min(20px,6%)] shadow-[0_5px_18px_rgb(0_0_0/22%)]"
          onKeyDown={event => {
            if (event.key !== 'Escape' || event.nativeEvent.isComposing || event.repeat) return
            event.preventDefault()
            event.stopPropagation()
            recover('wait')
          }}
        >
          <h2 id={heading} aria-live="polite" className="text-[16px] leading-[24px] font-medium text-[light-dark(#1f1f1f,#e8eaed)]">Page Unresponsive</h2>
          <p id={heading + '-message'} className="mt-2">You can wait for it to become responsive or exit the page.</p>
          <div className="my-[16px] h-[80px] overflow-hidden rounded-[4px] border border-[light-dark(#c4c7c5,#717171)]">
            <div className="flex min-w-0 items-center gap-2 p-2">
              <span aria-hidden="true" className="flex shrink-0"><Favicon src={tab.favicon} url={tab.url} /></span>
              <bdi className="truncate" title={title}>{title}</bdi>
            </div>
          </div>
          <div className="flex flex-row-reverse flex-wrap gap-2">
            <button type="button" className={primary} data-recovery-action="wait" onClick={() => recover('wait')}>Wait</button>
            <button type="button" className={secondary} data-recovery-action="exit" onClick={() => recover('exit')}>Exit Page</button>
          </div>
        </section>
      ) : (
        <>
          <div className="flex-1" />
          <section role="dialog" aria-labelledby={heading} className="w-fit max-w-[min(600px,100%)] shrink-0">
            <svg aria-hidden="true" className="mb-[16px] max-w-full" width="48" height="48" viewBox="0 0 48 48" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinejoin="round" strokeLinecap="round">
              <path d="M9 3h19l11 11v31H9zM28 3v11h11M18 23v1m12-1v1M18 36q6-7 12 0" />
            </svg>
            <h2 id={heading} aria-live="polite" className="mb-[13px] text-[20px] leading-[26px] font-medium text-[light-dark(#1f1f1f,#e8eaed)]">{failure?.repeated ? 'Can’t open this page' : 'Aw, Snap!'}</h2>
            <CrashDetails key={failure?.id} tab={tab} reload={() => recover('reload')} />
          </section>
          <div className="flex-[2]" />
        </>
      )}
    </div>
  )
}
