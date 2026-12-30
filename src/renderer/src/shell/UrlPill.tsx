import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { ExtensionGlyph, usePinnedExtensions } from './PinnedExtensions'
import { Link, Search, ShieldAlert } from 'lucide-react'
import type { Tab } from '@shared/types'
import { addressText, displayUrl } from '@shared/urls'
import { invoke, on } from '../lib/api'
import { useStore } from '../lib/store'

function rectOf(el: HTMLElement | null): { x: number; y: number; width: number; height: number } | undefined {
  if (!el) return undefined
  const r = el.getBoundingClientRect()
  return { x: r.x, y: r.y, width: r.width, height: r.height }
}

/** Arc's Site Controls button: two sliders in a rounded square. */
function SiteControlsGlyph(): React.JSX.Element {
  return (
    <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeLinecap="round">
      <rect x="0.75" y="0.75" width="14.5" height="14.5" rx="4.25" strokeWidth="1.5" />
      <path d="M4 5.9h4.1M10.9 5.9H12M4 10.1h1.1M7.9 10.1H12" strokeWidth="1.2" />
      <circle cx="9.5" cy="5.9" r="1.4" strokeWidth="1.2" />
      <circle cx="6.5" cy="10.1" r="1.4" strokeWidth="1.2" />
    </svg>
  )
}

export function UrlPill({ tab, floating }: { tab: Tab | null; floating?: boolean }): React.JSX.Element | null {
  const ref = useRef<HTMLDivElement>(null)
  const showUrl = useStore((s) => s.app?.settings.showUrlInSidebar ?? true)
  const { pinned, badges } = usePinnedExtensions(tab, showUrl)
  const editUrl = (): void => {
    if (!tab) return void invoke('overlay.open', { kind: 'commandBar', mode: 'new', withSidebar: floating })
    const anchor = rectOf(ref.current)
    invoke('overlay.open', { kind: 'commandBar', mode: 'current', query: addressText(tab.url), tabId: tab.id, anchor, withSidebar: floating })
  }
  const editRef = useRef(editUrl)
  editRef.current = editUrl
  // ⌘L with the sidebar showing edits the URL here, as in Arc.
  useEffect(() => (floating ? undefined : on('command', ({ id }) => id === 'tab.openLocation' && editRef.current())), [floating])

  const url = tab?.url ?? ''
  const secure = (url.startsWith('https:') || url.startsWith('openarc:')) && !tab?.certError
  const text = url === 'about:blank' ? url : displayUrl(url)

  const address = useRef<HTMLButtonElement>(null)
  const [below, setBelow] = useState(false)
  const [clipped, setClipped] = useState(false)
  const warning = !!url && !secure && url !== 'about:blank'
  useLayoutEffect(() => {
    const pill = ref.current
    const label = address.current
    if (!pill || !label) return
    // Reserve the same address space for every host. The reference holds one icon in a 210 pt bar.
    const measure = (): void => {
      setBelow(pinned.length > 0 && pill.clientWidth < 210 + 28 * (pinned.length - 1))
      setClipped(label.scrollWidth > label.clientWidth)
    }
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(pill)
    observer.observe(label)
    return () => observer.disconnect()
  }, [pinned.length, showUrl, text, below, warning, tab?.translate?.state])

  if (!showUrl) return null

  // Page translation, as Arc shows it: a second line under the address, "Translation Available" and then "Translated", that opens the bubble. The pill keeps its height.
  const translate = tab?.translate
  const openTranslate = (e: React.MouseEvent<HTMLElement>): void => {
    e.stopPropagation()
    if (tab) invoke('overlay.open', { kind: 'translate', anchor: rectOf(e.currentTarget), tabId: tab.id, withSidebar: floating })
  }

  const openSiteControls = (e: React.MouseEvent<HTMLElement>): void => {
    e.stopPropagation()
    if (!tab) return
    const pill = rectOf(ref.current)
    const icon = e.currentTarget.getBoundingClientRect()
    const anchor = pill && { ...pill, x: icon.x, width: icon.width }
    invoke('overlay.open', { kind: 'siteControls', anchor, tabId: tab.id, withSidebar: floating })
  }

  const buttons = tab && pinned.map((ext) => {
    const badge = badges[ext.id]
    return (
      <button
        key={ext.id}
        className={below ? 'flex h-[28px] min-w-0 items-center justify-center rounded-[10px] bg-[var(--oa-pill)] hover:brightness-125' : 'oa-icon-btn oa-icon-btn-sm shrink-0'}
        title={badge?.title || ext.name}
        onContextMenu={(e) => {
          e.stopPropagation()
          invoke('extension.toolbarMenu', { tabId: tab.id, extensionId: ext.id })
        }}
        onClick={(e) => {
          e.stopPropagation()
          invoke('extension.activate', { tabId: tab.id, extensionId: ext.id, anchor: rectOf(e.currentTarget)! })
        }}
      >
        <ExtensionGlyph ext={ext} badge={badge} />
      </button>
    )
  })

  return (
    <>
      <div
        ref={ref}
        className="oa-sidebar-tile no-drag flex h-[36px] items-center gap-[6px] pl-[13px] pr-[7px] outline-(--oa-text) transition-colors has-[[data-address]:focus-visible]:outline-2"
        style={{ background: 'var(--oa-pill)' }}
        onClick={editUrl}
      >
        {!tab && <Search className="-ml-[2px] mr-[3px] shrink-0 text-[var(--oa-text-faint)]" size={14} strokeWidth={2.4} />}
        {warning && <ShieldAlert size={12} className="shrink-0 oa-faint" />}
        <span className="flex min-w-0 flex-1 flex-col justify-center overflow-hidden">
          <button ref={address} data-address aria-label={text ? `Edit address, ${text}` : undefined} className={`overflow-hidden whitespace-nowrap text-left text-[13px] font-medium tracking-[-0.15px] outline-none ${translate ? 'leading-[16px]' : ''}`} style={{ maskImage: clipped ? 'linear-gradient(to right, black calc(100% - 20px), transparent)' : undefined, color: text ? 'var(--oa-text-dim)' : 'var(--oa-text-faint)' }}>
            {text || 'Search or Enter URL…'}
          </button>
          {translate && (
            <button className="max-w-full self-start truncate text-left text-[12px] leading-[16px]" style={{ color: 'color-mix(in srgb, var(--oa-text) 80%, transparent)' }} onClick={openTranslate}>
              {translate.state === 'translated' ? 'Translated' : 'Translation Available'}
            </button>
          )}
        </span>
        {!below && buttons}
        {tab && url !== 'about:blank' && (
          <button
            className="oa-icon-btn oa-icon-btn-sm shrink-0"
            title="Copy URL"
            onClick={(e) => {
              e.stopPropagation()
              invoke('tab.copyUrl', { tabId: tab.id })
            }}
          >
            <Link size={15} strokeWidth={2.2} />
          </button>
        )}
        {tab && (
          <button className="oa-icon-btn oa-icon-btn-sm shrink-0" title="Site controls" onClick={openSiteControls}>
            <SiteControlsGlyph />
          </button>
        )}
      </div>
      {below && pinned.length > 0 && (
        <div className="no-drag mt-[8px] grid max-h-[100px] gap-[8px] overflow-y-auto" style={{ gridTemplateColumns: `repeat(${Math.min(4, pinned.length)}, minmax(0, 1fr))` }}>
          {buttons}
        </div>
      )}
    </>
  )
}
