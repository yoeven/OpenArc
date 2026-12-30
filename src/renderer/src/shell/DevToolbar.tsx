import { useEffect, useLayoutEffect, useMemo, useRef } from 'react'
import { LockKeyhole, ShieldAlert } from 'lucide-react'
import type { Rect, Settings, Tab } from '@shared/types'
import { addressText, isDevModeSite } from '@shared/urls'
import { invoke, on } from '../lib/api'
import { useStore } from '../lib/store'
import { ExtensionGlyph, usePinnedExtensions } from './PinnedExtensions'

const rectOf = (el: Element): Rect => {
  const r = el.getBoundingClientRect()
  return { x: r.x, y: r.y, width: r.width, height: r.height }
}

export function useDevMode(tab: Tab | null | undefined): boolean {
  const url = tab?.url
  // Each mounted tab row receives every store patch, including other tabs' redirects.
  const select = useMemo(() => {
    let cached: { settings: Settings; overrides?: Record<string, boolean>; enabled: boolean } | undefined
    return (s: ReturnType<typeof useStore.getState>) => {
      if (!url || !s.app) return false
      const { settings } = s.app
      const overrides = s.app.windows[s.windowId]?.privateDevMode
      if (cached?.settings !== settings || cached.overrides !== overrides) {
        cached = { settings, overrides, enabled: isDevModeSite(url, settings, overrides) }
      }
      return cached.enabled
    }
  }, [url])
  return useStore(select)
}

function ToolButton({ title, onClick, onContextMenu, children }: { title: string; onClick: React.MouseEventHandler<HTMLButtonElement>; onContextMenu?: React.MouseEventHandler<HTMLButtonElement>; children: React.ReactNode }): React.JSX.Element {
  return (
    <button className="no-drag relative flex size-[28px] shrink-0 items-center justify-center rounded-[6px] transition-colors hover:bg-white/10 active:bg-white/20" title={title} aria-label={title} onClick={onClick} onContextMenu={onContextMenu}>
      {children}
    </button>
  )
}

function Glyph({ children }: { children: React.ReactNode }): React.JSX.Element {
  return <svg width="20" height="20" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">{children}</svg>
}

const Divider = ({ wide = false }: { wide?: boolean }): React.JSX.Element => <div className={`flex h-[20px] shrink-0 justify-center ${wide ? 'w-[28px]' : 'w-[16.5px]'}`}><div className="w-px bg-white/20" /></div>

function Tools({ tab }: { tab: Tab }): React.JSX.Element {
  const incognito = useStore((s) => s.app?.windows[s.windowId]?.kind === 'incognito')
  const { pinned, badges } = usePinnedExtensions(tab, !incognito)
  const pins = useRef<HTMLSpanElement>(null)
  useLayoutEffect(() => {
    const strip = pins.current
    if (!strip || !pinned.length) return
    // Clipping alone lets Tab scroll offscreen actions into the visible slots.
    const sync = (): void => {
      const width = strip.clientWidth
      strip.querySelectorAll('button').forEach((button, i) => { button.inert = (i + 1) * 28 > width })
    }
    sync()
    const observer = new ResizeObserver(sync)
    observer.observe(strip)
    return () => observer.disconnect()
  }, [pinned, incognito])
  const tabId = tab.id
  const errors = tab.devErrors ?? 0
  return (
    <>
      <ToolButton title="Copy Link" onClick={() => invoke('tab.copyUrl', { tabId })}>
        <Glyph><path d="m8.6 6.8 3.2-3.2a3.4 3.4 0 0 1 4.8 4.8l-2.1 2.1M11.4 13.2l-3.2 3.2a3.4 3.4 0 0 1-4.8-4.8l2.1-2.1M11.2 8a3.4 3.4 0 0 1 .2 5.2M8.8 12a3.4 3.4 0 0 1-.2-5.2" /></Glyph>
      </ToolButton>
      <span className="oa-dev-captures flex items-center">
        <Divider wide />
        <ToolButton title="Capture" onClick={() => invoke('overlay.open', { kind: 'captureArea', tabId })}>
          <Glyph><path d="M4 6h2l1.6-1.7h4.8L14 6h2q1.8 0 1.8 1.8v6.8q0 1.9-1.8 1.9H4q-1.8 0-1.8-1.9V7.8Q2.2 6 4 6Z" /><circle cx="10" cy="11" r="3.2" /><circle cx="15.3" cy="8.3" r=".8" fill="currentColor" stroke="none" /></Glyph>
        </ToolButton>
      </span>
      <span className="oa-dev-panels flex items-center">
        <Divider />
        <ToolButton title="Toggle Console" onClick={() => invoke('site.devtools', { tabId, panel: 'console' })}>
          <Glyph><rect x="2.5" y="4.3" width="15" height="11.6" rx="1.5" /><path d="m5.4 7 2.2 1.5L5.4 10m4 0h2" strokeWidth=".9" /></Glyph>
          {errors > 0 && <span className="absolute -right-0.5 bottom-0 rounded-full bg-[#ff5f57] px-1 text-[10px] font-semibold leading-[14px] text-white" title={String(errors)}>{errors > 99 ? '99+' : errors}</span>}
        </ToolButton>
        <ToolButton title="Toggle Network Panel" onClick={() => invoke('site.devtools', { tabId, panel: 'network' })}>
          <Glyph><g strokeWidth=".9" transform="rotate(-24 10 10)"><circle cx="10" cy="10" r="6.6" /><ellipse cx="10" cy="10" rx="3.4" ry="6.6" /><path d="M10 3.4v13.2M3.4 10h13.2M5 5.8q5 2.8 10 0M5 14.2q5-2.8 10 0" /></g></Glyph>
        </ToolButton>
        <ToolButton title="Inspect Element" onClick={() => invoke('site.devtools', { tabId, panel: 'elements' })}>
          <Glyph><circle cx="10" cy="10" r="6.3" /><path d="M2.2 10h4m7.6 0h4M10 2.2v4m0 7.6v4" /></Glyph>
        </ToolButton>
      </span>
      <Divider />
      {!incognito && <>
        <ToolButton title="Extensions Menu" onClick={(e) => invoke('overlay.open', { kind: 'toolbarExtensions', tabId, anchor: rectOf(e.currentTarget) })}>
          <Glyph><path d="M4 7.6V6q0-2 2-2h2a2.4 2.4 0 1 0 4 0h2q2 0 2 2v1.6a2.5 2.5 0 1 1 0 4.8V14q0 2-2 2h-2a2.4 2.4 0 1 0-4 0H6q-2 0-2-2v-1.6a2.5 2.5 0 1 1 0-4.8Z" /></Glyph>
        </ToolButton>
        <span ref={pins} className="oa-dev-pins flex overflow-clip">
          {pinned.map((ext) => (
            <ToolButton key={ext.id} title={badges[ext.id]?.title || ext.name} onClick={(e) => invoke('extension.activate', { tabId, extensionId: ext.id, anchor: rectOf(e.currentTarget) })} onContextMenu={() => invoke('extension.toolbarMenu', { tabId, extensionId: ext.id })}>
              <ExtensionGlyph ext={ext} badge={badges[ext.id]} />
            </ToolButton>
          ))}
        </span>
      </>}
      <ToolButton title="Split View Menu" onClick={() => invoke('split.toolbarMenu', { tabId })}>
        <Glyph><rect x="4.2" y="4.3" width="11.6" height="11.4" rx="1.7" /><path d="M10 4.5v11" /></Glyph>
      </ToolButton>
    </>
  )
}

/** The editor lives in the overlay so its results can cover native page views. Keep the field in place as the list expands. */
export function DevToolbar({ tab, editor, expanded = false }: { tab: Tab; editor?: React.ReactNode; expanded?: boolean }): React.JSX.Element {
  const ref = useRef<HTMLDivElement>(null)
  const secure = tab.url.startsWith('https:') && !tab.certError
  const address = addressText(tab.url, 'dev')
  const edit = (source: 'click' | 'shortcut'): void => {
    if (!ref.current) return
    // ArcMod keeps a bare root slash in the selection on ⌘L, but omits it from the strip.
    const query = source === 'shortcut' ? addressText(tab.url) : address
    invoke('overlay.open', { kind: 'commandBar', developerAddress: source, mode: 'current', tabId: tab.id, query, anchor: rectOf(ref.current) })
  }
  useEffect(() => {
    if (!editor) return on('command', ({ id }) => {
      if (id === 'dev.editLocation') edit('shortcut')
    })
  }, [tab.id, tab.url, !!editor])

  return (
    <div ref={ref} className="oa-dev-toolbar flex h-[40px] shrink-0 items-center pl-[8px] pr-[5px]" data-editing={!!editor} data-expanded={expanded}>
      <button
        title="Site Settings"
        className="no-drag flex size-[28px] shrink-0 items-center justify-center rounded-[6px] hover:bg-white/10"
        onClick={(e) => invoke('overlay.open', { kind: 'siteControls', tabId: tab.id, anchor: rectOf(e.currentTarget) })}
      >
        {tab.certError ? <ShieldAlert size={15} /> : secure ? <LockKeyhole size={13} /> : <Glyph><circle cx="10" cy="4.5" r="1.25" fill="currentColor" stroke="none" /><path d="M7.5 9h2.7v7M7.4 16h5.2" strokeWidth="1.75" /></Glyph>}
      </button>
      <div className="oa-dev-address no-drag ml-[5px] mr-[7px] flex h-full min-w-0 flex-1 items-center">
        {editor ?? (
          <button className="h-full w-full cursor-text truncate text-left" aria-label="Edit URL" title={address} onClick={() => edit('click')}>
            {address}
          </button>
        )}
      </div>
      {!expanded && (
        <div className="flex shrink-0 items-center" onClickCapture={editor ? () => invoke('overlay.close') : undefined}>
          <Tools tab={tab} />
        </div>
      )}
    </div>
  )
}
