import type { WebContents } from 'electron'
import type { ActionMap } from '@shared/actions'

type Panel = NonNullable<ActionMap['site.devtools'][0]['panel']>
type Opening = { target: Panel | 'default' | 'closed' }
const opening = new WeakMap<WebContents, Opening>()
const latest = new WeakMap<WebContents, Promise<unknown>>()

function showPanel(wc: WebContents, panel: Panel, toggle: boolean): void {
  const tools = wc.devToolsWebContents
  if (!tools || tools.isDestroyed()) return
  // Read the frontend's selection so clicks inside DevTools count too.
  const script = `(async () => {
    const panel = ${JSON.stringify(panel)}
    if (${toggle} && panel !== 'elements') {
      const ui = await import('./ui/legacy/legacy.js').catch(() => null)
      if (ui?.InspectorView?.InspectorView?.instance()?.tabbedPane?.selectedTabId === panel) return true
      const actions = ui?.ActionRegistry?.ActionRegistry?.instance()
      const picker = 'elements.toggle-element-search'
      if (actions?.hasAction(picker) && actions.getAction(picker).toggled()) DevToolsAPI.enterInspectElementMode()
    }
    DevToolsAPI.showPanel(panel)
    if (panel === 'elements') DevToolsAPI.enterInspectElementMode()
    return false
  })()`
  const request = tools.executeJavaScript(script)
  latest.set(tools, request)
  void request.then((close) => {
    if (close === true && latest.get(tools) === request && !wc.isDestroyed() && wc.devToolsWebContents === tools) wc.closeDevTools()
  }).catch(() => undefined)
}

export function toggleDevTools(wc: WebContents, panel?: Panel): void {
  if (wc.isDestroyed() || wc.isCrashed() || (panel !== undefined && panel !== 'console' && panel !== 'network' && panel !== 'elements')) return
  // During startup isDevToolsOpened() can be true before the frontend exists.
  // Keep just one listener and apply the last requested state once it's ready.
  const pending = opening.get(wc)
  if (pending) {
    if (pending.target === 'closed') pending.target = panel ?? 'default'
    else if (!panel || (panel !== 'elements' && pending.target === panel)) pending.target = 'closed'
    else pending.target = panel
    return
  }
  if (wc.isDevToolsOpened() && wc.devToolsWebContents) {
    if (panel) showPanel(wc, panel, true)
    else wc.closeDevTools()
    return
  }
  const request: Opening = { target: panel ?? 'default' }
  const clear = (): void => {
    opening.delete(wc)
    wc.off('devtools-opened', ready)
    wc.off('devtools-closed', clear)
    wc.off('destroyed', clear)
  }
  const ready = (): void => {
    clear()
    if (wc.isDestroyed()) return
    if (request.target === 'closed') wc.closeDevTools()
    else if (request.target !== 'default') showPanel(wc, request.target, false)
  }
  opening.set(wc, request)
  wc.once('devtools-opened', ready)
  wc.once('devtools-closed', clear)
  wc.once('destroyed', clear)
  wc.openDevTools()
}
