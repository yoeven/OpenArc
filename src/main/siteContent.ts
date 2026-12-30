import type { Session, WebContents, WebFrameMain } from 'electron'
import { requestHub } from './requestHub'

export type SiteContent = 'javascript' | 'images'
interface Rules {
  javascript: boolean
  images: boolean
  setting: (kind: SiteContent, page: string) => string | undefined
}

type Policy = { site?: Rules; extension?: Rules }
const policies = new WeakMap<Session, Policy>()
const pageUrls = ['http://*/*', 'https://*/*', 'file:///*']

// A third-party frame or resource follows the top-level site, even when loaded from another origin.
function pageOf(details: { resourceType: string; url: string; frame?: WebFrameMain | null; webContents?: WebContents }): string {
  if (details.resourceType === 'mainFrame') return details.url
  try {
    return details.frame?.top?.url || details.webContents?.getURL() || ''
  } catch {
    return ''
  }
}

function active(policy: Policy, kind: SiteContent): boolean {
  return !!(policy.site?.[kind] || policy.extension?.[kind])
}

function blocked(policy: Policy, kind: SiteContent, page: string): boolean {
  return active(policy, kind) && /^(?:https?|file):/.test(page) && (policy.extension?.setting(kind, page) ?? policy.site?.setting(kind, page)) === 'block'
}

export function pageContentPolicy(ses: Session, page: string): string | null {
  const policy = policies.get(ses)
  if (!policy) return null
  const scripts = blocked(policy, 'javascript', page)
  const images = blocked(policy, 'images', page)
  if (!scripts && !images) return null
  const directives: string[] = []
  if (scripts) directives.push("script-src 'none'", "worker-src 'none'")
  if (images) directives.push("img-src 'none'")
  return directives.join('; ')
}

export function setContentRules(ses: Session, source: keyof Policy, rules: Rules): void {
  const policy = policies.get(ses) ?? {}
  const hadImages = active(policy, 'images')
  const hadFrames = hadImages || active(policy, 'javascript')
  policy[source] = rules
  policies.set(ses, policy)

  // Leave both hooks uninstalled until a block exists. Rules can change without replacing active listeners.
  const images = active(policy, 'images')
  const frames = images || active(policy, 'javascript')
  if (hadFrames !== frames) {
    requestHub(ses).set('headersReceived', 'site-content', frames ? details => {
      if (details.resourceType !== 'mainFrame' && details.resourceType !== 'subFrame') return
      if (!/^(?:https?|file):/.test(details.url)) return
      const restriction = pageContentPolicy(ses, pageOf(details))
      if (!restriction) return
      // An additional policy intersects with every existing CSP, including those from extensions.
      const responseHeaders = { ...(details.responseHeaders ?? {}) }
      const key = Object.keys(responseHeaders).find(name => name.toLowerCase() === 'content-security-policy') ?? 'Content-Security-Policy'
      responseHeaders[key] = [...(responseHeaders[key] ?? []), restriction]
      return { responseHeaders }
    } : null, pageUrls, ['mainFrame', 'subFrame'])
  }
  if (hadImages !== images) {
    requestHub(ses).set('beforeRequest', 'site-content', images ? details => {
      if (details.resourceType === 'image' && blocked(policy, 'images', pageOf(details))) return { cancel: true }
    } : null, pageUrls, ['image'])
  }
}

export function releaseContentRules(ses: Session): void {
  policies.delete(ses)
}
