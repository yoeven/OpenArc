import { webFrameMain, type WebContents, type WebFrameMain } from 'electron'
import { chromeUrlFor } from '@shared/urls'
import { tabs } from '../tabs'
import type { ExtApi } from './core'
import type { TabsApi } from './tabs'

/**
 * chrome.webNavigation: Chrome's sequence of events for every frame of every tab (onBeforeNavigate, onCommitted,
 * onDOMContentLoaded, onCompleted, or onErrorOccurred), history and fragment changes, and tabs opened from a page.
 *
 * Frame ids are Chromium's own (0 for the top frame, the frame tree node id below it), the ones Electron's native
 * `tabs.sendMessage` and `scripting.executeScript` take. A `documentId` can't be had in the browser process; the
 * extension side adds it to `getFrame`/`getAllFrames` (src/preload/extension-compat.ts), and events carry none.
 */

type Json = Record<string, unknown>
const FRAME_BATCH = 32

interface TabState {
  /** Navigations that started and have not committed or failed, by frame tree node. */
  pending: Map<number, { redirected: boolean; fromPage: boolean }>
  /** The last URL each frame committed. */
  urls: Map<number, string>
  failed: Set<number>
  historyIndex: number
  historyLength: number
}

export function setupNavigation(api: ExtApi, tabsApi: TabsApi): void {
  api.own('webNavigation.')
  const send = (name: string, details: Json): void => api.send(undefined, `webNavigation.${name}`, details)
  const states = new WeakMap<WebContents, TabState>()

  /** A frame that went away throws on every property. */
  const attempt = <T>(read: () => T): T | undefined => {
    try {
      return read()
    } catch {
      return undefined
    }
  }
  const nodeOf = (frame: WebFrameMain): number => attempt(() => frame.frameTreeNodeId) ?? -1
  const isTop = (frame: WebFrameMain): boolean => attempt(() => frame.parent === null) ?? false
  const frameIdOf = (frame: WebFrameMain): number => (isTop(frame) ? 0 : nodeOf(frame))
  const where = (frame: WebFrameMain): Json => {
    const parent = attempt(() => frame.parent)
    return {
      frameId: frameIdOf(frame),
      parentFrameId: parent ? frameIdOf(parent) : -1,
      frameType: parent ? 'sub_frame' : 'outermost_frame',
      documentLifecycle: 'active',
      processId: attempt(() => frame.processId) ?? -1
    }
  }
  const frameFrom = (processId: number, routingId: number): WebFrameMain | undefined => attempt(() => webFrameMain.fromId(processId, routingId)) ?? undefined

  const observe = (wc: WebContents): void => {
    if (states.has(wc)) return
    const state: TabState = { pending: new Map(), urls: new Map(), failed: new Set(), historyIndex: -1, historyLength: 0 }
    states.set(wc, state)
    const base = (frame: WebFrameMain, url: string): Json => ({ tabId: wc.id, url: chromeUrlFor(url), timeStamp: Date.now(), ...where(frame) })

    // Electron has no frame-removed event. A renderer swap keeps the frame tree node ID.
    // Reconcile at load completion and on growth in pages that never stop loading.
    const size = (): number => state.pending.size + state.urls.size + state.failed.size
    let sweepAt = FRAME_BATCH
    const prune = (afterLoad = false): void => {
      if (size() < (afterLoad ? 1 : sweepAt)) return
      const live = new Set<number>()
      for (const frame of attempt(() => wc.mainFrame.framesInSubtree) ?? []) {
        const node = attempt(() => frame.isDestroyed() || frame.detached ? -1 : frame.frameTreeNodeId)
        if (node !== undefined && node >= 0) live.add(node)
      }
      if (!live.size) {
        sweepAt = size() + FRAME_BATCH
        return
      }
      for (const entries of [state.pending, state.urls, state.failed]) {
        for (const node of entries.keys()) if (!live.has(node)) entries.delete(node)
      }
      sweepAt = Math.max(FRAME_BATCH, size() * 2)
    }
    wc.on('did-stop-loading', () => prune(true))

    wc.on('did-start-navigation', (details) => {
      const { frame, url, isSameDocument } = details
      if (!frame || isSameDocument) return
      if (details.isMainFrame) {
        state.pending.clear()
        state.urls.clear()
        state.failed.clear()
        sweepAt = FRAME_BATCH
      }
      if (!api.listened('webNavigation.')) return
      prune()
      state.pending.set(nodeOf(frame), { redirected: false, fromPage: !!details.initiator })
      const { processId: _processId, ...rest } = base(frame, url)
      send('onBeforeNavigate', { ...rest, processId: -1 })
    })
    wc.on('did-redirect-navigation', (details) => {
      if (!api.listened('webNavigation.')) return
      const pending = details.frame && state.pending.get(nodeOf(details.frame))
      if (pending) pending.redirected = true
    })
    wc.on('did-frame-navigate', (_event, url, _code, _status, isMainFrame, processId, routingId) => {
      if (!api.listened('webNavigation.')) return
      const frame = frameFrom(processId, routingId)
      if (!frame) return
      const node = nodeOf(frame)
      const pending = state.pending.get(node)
      state.pending.delete(node)
      const qualifiers: string[] = []
      let type = 'link'
      if (!isMainFrame) type = state.urls.has(node) ? 'manual_subframe' : 'auto_subframe'
      else {
        const nav = wc.navigationHistory
        const [index, length] = [nav.getActiveIndex(), nav.length()]
        if (state.historyIndex >= 0 && length === state.historyLength && index !== state.historyIndex) qualifiers.push('forward_back')
        else if (pending && !pending.fromPage) {
          if (state.urls.get(node) === url && index === state.historyIndex) type = 'reload'
          else {
            type = 'typed'
            qualifiers.push('from_address_bar')
          }
        }
        state.historyIndex = index
        state.historyLength = length
      }
      if (pending?.redirected) qualifiers.push('server_redirect')
      prune()
      state.urls.set(node, url)
      state.failed.delete(node)
      send('onCommitted', { ...base(frame, url), transitionType: type, transitionQualifiers: qualifiers })
    })
    wc.on('did-navigate-in-page', (_event, url, isMainFrame, processId, routingId) => {
      if (!api.listened('webNavigation.')) return
      const frame = frameFrom(processId, routingId)
      if (!frame) return
      const node = nodeOf(frame)
      const before = state.urls.get(node) ?? ''
      prune()
      state.urls.set(node, url)
      if (isMainFrame) {
        state.historyIndex = wc.navigationHistory.getActiveIndex()
        state.historyLength = wc.navigationHistory.length()
      }
      const fragmentOnly = before.split('#')[0] === url.split('#')[0] && before !== url
      send(fragmentOnly ? 'onReferenceFragmentUpdated' : 'onHistoryStateUpdated', { ...base(frame, url), transitionType: 'link', transitionQualifiers: [] })
    })
    const domReady = (frame: WebFrameMain): void => {
      if (!api.listened('webNavigation.')) return
      const url = attempt(() => frame.url)
      if (url !== undefined) send('onDOMContentLoaded', base(frame, url))
    }
    wc.on('dom-ready', () => domReady(wc.mainFrame))
    wc.on('frame-created', (_event, { frame }) => {
      if (!frame || isTop(frame)) return
      frame.on('dom-ready', () => domReady(frame))
    })
    wc.on('did-frame-finish-load', (_event, _isMainFrame, processId, routingId) => {
      if (!api.listened('webNavigation.')) return
      const frame = frameFrom(processId, routingId)
      const url = frame && attempt(() => frame.url)
      if (frame && url !== undefined) send('onCompleted', base(frame, url))
    })
    wc.on('did-fail-provisional-load', (_event, _code, description, url, isMainFrame, processId, routingId) => {
      const frame = frameFrom(processId, routingId) ?? (isMainFrame ? wc.mainFrame : undefined)
      if (!frame) return
      const node = nodeOf(frame)
      state.pending.delete(node)
      prune()
      state.failed.add(node)
      if (!api.listened('webNavigation.')) return
      const { processId: _processId, ...rest } = base(frame, url)
      send('onErrorOccurred', { ...rest, processId: -1, error: description.startsWith('net::') ? description : `net::${description}` })
    })
  }
  api.internals.ctx.store.on('tab-added', observe)
  for (const wc of tabs.allWebContents()) if (wc.session === api.ses) observe(wc)

  // A tab a page opened (target=_blank, window.open).
  api.track(tabs.onOpenedFrom, (sourceTabId, tabId, url) => {
    const source = tabs.view(sourceTabId)?.webContents as WebContents | undefined
    const created = tabs.view(tabId)?.webContents as WebContents | undefined
    if (!source || !created || source.isDestroyed() || created.isDestroyed() || source.session !== api.ses || created.session !== api.ses) return
    send('onCreatedNavigationTarget', { sourceTabId: source.id, sourceFrameId: 0, sourceProcessId: attempt(() => source.mainFrame.processId) ?? -1, tabId: created.id, timeStamp: Date.now(), url })
  })

  const describe = (wc: WebContents, frame: WebFrameMain): Json | null => {
    const url = attempt(() => frame.url)
    if (url === undefined) return null
    return { url: chromeUrlFor(url), errorOccurred: !!states.get(wc)?.failed.has(nodeOf(frame)), ...where(frame) }
  }
  api.handle('webNavigation.getAllFrames', (_event, details: { tabId?: number } = {}) => {
    const wc = typeof details.tabId === 'number' ? tabsApi.contents(details.tabId) : undefined
    if (!wc) return null
    return (attempt(() => wc.mainFrame.framesInSubtree) ?? []).map((frame) => describe(wc, frame)).filter(Boolean)
  })
  api.handle('webNavigation.getFrame', (_event, details: { tabId?: number; frameId?: number } = {}) => {
    const wc = typeof details.tabId === 'number' ? tabsApi.contents(details.tabId) : undefined
    if (!wc) return null
    const frame = (attempt(() => wc.mainFrame.framesInSubtree) ?? []).find((f) => frameIdOf(f) === (details.frameId ?? 0))
    return frame ? describe(wc, frame) : null
  })
}
