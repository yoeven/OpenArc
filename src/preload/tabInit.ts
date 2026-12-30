import { ipcRenderer } from 'electron'
import type { PendingAppearance } from '@shared/siteAppearance'
import { applyAppearance } from './siteAppearance'

interface PageSettings {
  passwordOffers: boolean
  passwordSuggestions: boolean
  dragFromTop: boolean
  sharedQuotes: boolean
  routeLinks: boolean
  peekOnShift: boolean
  littleOnOptCmd: boolean
}

interface TabInit extends PageSettings {
  reportPaint: boolean
  swipeThreshold: number | null
  installingWidevine: boolean
  /** Null for pages that aren't http(s). */
  permissionStates: Record<string, 'granted' | 'denied' | 'prompt'> | null
  notificationClient?: { scope: string; token: string }
  siteAppearance?: PendingAppearance
  passkeysEnabled: boolean
  webShareBlocked: boolean
  contentPolicy: string | null
}

let init: TabInit | undefined
let listening = false

const policyKey = Symbol.for('openarc.page-content-policy')
type IsolatedWindow = Window & { [policyKey]?: string }

// Service workers can synthesize the document without a network response. Add the same
// restrictive policy before the HTML parser runs page scripts, leaving the site's CSP intact.
export function applyWorkerContentPolicy(): void {
  if (!window.top || !window.isSecureContext || !/^https?:$/.test(location.protocol) || document.contentType !== 'text/html') return
  const top = window.top as IsolatedWindow
  if (process.isMainFrame) {
    const policy = tabInit().contentPolicy
    if (!policy) return
    top[policyKey] = policy
  } else if (!location.ancestorOrigins.length || Array.from(location.ancestorOrigins).some(origin => origin !== window.origin)) return
  let policy: string | undefined
  try {
    policy = top[policyKey]
    if (!policy || !navigator.serviceWorker?.controller) return
  } catch {
    return
  }
  const meta = document.createElement('meta')
  meta.httpEquiv = 'Content-Security-Policy'
  meta.content = policy
  if (document.head) return document.head.prepend(meta)
  const observer = new MutationObserver(() => {
    if (!document.head) return
    observer.disconnect()
    document.head.prepend(meta)
  })
  observer.observe(document, { childList: true, subtree: true })
  document.addEventListener('DOMContentLoaded', () => observer.disconnect(), { once: true })
}

/** What the page bridges need before the page's own scripts run. One blocking call per document, shared by all of them. */
export function tabInit(): TabInit {
  if (!init) {
    init = ipcRenderer.sendSync('tab-init') as TabInit
    const appearance = init.siteAppearance
    if (appearance) {
      delete init.siteAppearance
      applyAppearance(appearance)
    }
    if (init.reportPaint) {
      const observer = new PerformanceObserver((entries) => {
        if (!entries.getEntriesByName('first-contentful-paint').length) return
        observer.disconnect()
        ipcRenderer.send('tab-painted')
      })
      observer.observe({ type: 'paint', buffered: true })
    }
    if (!listening) {
      listening = true
      ipcRenderer.on('page-settings', (_e, patch: Partial<PageSettings>) => {
        if (init && patch) Object.assign(init, patch)
      })
    }
  }
  return init
}
