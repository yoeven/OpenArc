import { randomUUID } from 'node:crypto'
import { app, type Certificate, type WebContents } from 'electron'
import { takeThreatWarning } from './threatNavigation'
import { takeHttpFallback } from './httpsFirst'

/**
 * Chrome's interstitial and network error pages, which Electron leaves out (it shows a blank page instead).
 * They're written into Chromium's committed error document, so the tab keeps the failed URL and Reload
 * retries it. Buttons report back through console messages tagged with a per-document token.
 */

const lastCertificate = new WeakMap<WebContents, { url: string; certificate: Certificate }>()
const errors = new WeakMap<WebContents, { token: string; url: string; certificate?: Certificate; proceed?: () => void }>()

export function clearErrorPage(wc: WebContents): void {
  errors.delete(wc)
  lastCertificate.delete(wc)
}

export function certificateForFailure(wc: WebContents): Certificate | undefined {
  const error = errors.get(wc)
  return error?.url === wc.getURL() ? error.certificate : undefined
}

export function isCertError(code: number): boolean {
  return code <= -200 && code > -300
}

export function setupCertificateErrors(): void {
  // Keep Chromium's default rejection. Accepting even once can reuse the connection in another tab.
  app.on('certificate-error', (_event, wc, url, _error, certificate, _callback, isMainFrame) => {
    if (wc && isMainFrame) lastCertificate.set(wc, { url, certificate })
  })
}

const escape = (s: string): string => s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!)

interface NetError {
  title: string
  message: string
  code: string
  tips?: string[]
}

const CONNECTION_TIPS = ['Checking the connection', 'Checking the proxy and the firewall']

function netError(code: number, description: string, host: string): NetError {
  const h = `<strong>${escape(host)}</strong>`
  switch (code) {
    case -105:
      // Electron doesn't run Chrome's DNS probe. A lookup failure does not prove NXDOMAIN.
      return { title: 'This site can’t be reached', message: `Check if there is a typo in ${h}.`, code: description }
    case -137:
    case -803:
    case -808:
      return { title: 'This site can’t be reached', message: `The DNS server couldn’t find an address for ${h}.`, code: description, tips: ['Checking the connection', 'Checking your DNS settings'] }
    case -106:
      return { title: 'No internet', message: 'Try:', code: 'ERR_INTERNET_DISCONNECTED', tips: ['Checking the network cables, modem, and router', 'Reconnecting to Wi-Fi'] }
    case -102:
      return { title: 'This site can’t be reached', message: `${h} refused to connect.`, code: description, tips: CONNECTION_TIPS }
    case -7:
    case -118:
      return { title: 'This site can’t be reached', message: `${h} took too long to respond.`, code: description, tips: CONNECTION_TIPS }
    case -101:
      return { title: 'This site can’t be reached', message: 'The connection was reset.', code: description, tips: CONNECTION_TIPS }
    case -100:
      return { title: 'This site can’t be reached', message: `${h} unexpectedly closed the connection.`, code: description, tips: CONNECTION_TIPS }
    case -109:
      return { title: 'This site can’t be reached', message: `${h} is unreachable.`, code: description, tips: CONNECTION_TIPS }
    case -21:
      return { title: 'Your connection was interrupted', message: 'A network change was detected.', code: description }
    case -107:
      return { title: 'This site can’t provide a secure connection', message: `${h} sent an invalid response.`, code: description }
    case -113:
      return { title: 'This site can’t provide a secure connection', message: `${h} uses an unsupported protocol.`, code: description }
    case -310:
      return { title: 'This page isn’t working', message: `${h} redirected you too many times.`, code: description, tips: ['Deleting your cookies'] }
    case -324:
      return { title: 'This page isn’t working', message: `${h} didn’t send any data.`, code: description }
    case -6:
      return { title: 'Your file couldn’t be accessed', message: 'It may have been moved, edited, or deleted.', code: description }
    case -20:
      return { title: 'This page has been blocked by an extension', message: 'Try disabling your extensions.', code: description }
    case -27:
      return { title: 'This site can’t be reached', message: `${h} refused to connect.`, code: description }
    default:
      return { title: 'This site can’t be reached', message: `The webpage at ${h} might be temporarily down or it may have moved permanently to a new web address.`, code: description }
  }
}

function httpError(status: number, host: string, url: string): NetError {
  const h = `<strong>${escape(host)}</strong>`
  const code = `HTTP ERROR ${status}`
  if (status === 403) return { title: `Access to ${escape(host)} was denied`, message: 'You don\'t have authorization to view this page.', code }
  if (status === 404) return { title: `This ${escape(host)} page can’t be found`, message: `No webpage was found for the web address: <strong>${escape(url)}</strong>`, code }
  if (status === 410) return { title: `This ${escape(host)} page can’t be found`, message: 'It may have been moved or deleted.', code }
  const message = status === 504 ? `${h} took too long to respond.` : status < 500 ? 'If the problem continues, contact the site owner.' : `${h} is currently unable to handle this request.`
  return { title: 'This page isn’t working', message, code }
}

function certExplanation(code: string, host: string, certificate?: Certificate): string {
  const h = `<strong>${escape(host)}</strong>`
  const tail = 'This may be caused by a misconfiguration or an attacker intercepting your connection.'
  if (code === 'ERR_CERT_COMMON_NAME_INVALID' && certificate?.subject.commonName) {
    return `This server could not prove that it is ${h}; its security certificate is from <strong>${escape(certificate.subject.commonName)}</strong>. ${tail}`
  }
  if (code === 'ERR_CERT_DATE_INVALID' && certificate) {
    const days = Math.floor((Date.now() / 1000 - certificate.validExpiry) / 86400)
    const when = days > 0 ? `expired ${days} day${days === 1 ? '' : 's'} ago` : days === 0 ? 'expired less than a day ago' : 'is not yet valid'
    return `This server could not prove that it is ${h}; its security certificate ${when}. ${tail} Your computer’s clock is currently set to ${escape(new Date().toLocaleDateString())}. Does that look right? If not, correct your system’s clock and then refresh this page.`
  }
  if (code === 'ERR_CERT_AUTHORITY_INVALID') {
    return `This server could not prove that it is ${h}; its security certificate is not trusted by your computer’s operating system. ${tail}`
  }
  return `This server could not prove that it is ${h}. ${tail}`
}

const STYLE = `
  :root { color-scheme: light dark; --bg: #fff; --text: #646464; --title: #202124; --link: #1a73e8; --primary: #1a73e8; --on-primary: #fff; --outline: #dadce0; --danger: #d93025; }
  @media (prefers-color-scheme: dark) { :root { --bg: #202124; --text: #9aa0a6; --title: #e8eaed; --link: #8ab4f8; --primary: #8ab4f8; --on-primary: #202124; --outline: #5f6368; --danger: #e2483a; } }
  html, body { margin: 0; background: var(--bg); }
  body { color: var(--text); font: 15px/1.6 system-ui, -apple-system, 'Segoe UI', Roboto, sans-serif; }
  .wrap { box-sizing: border-box; max-width: 600px; margin: 14vh auto 0; padding: 0 min(24px, 5vw) 40px; overflow-wrap: anywhere; }
  .icon { width: 72px; max-width: 100%; height: auto; margin-bottom: 40px; }
  h1 { color: var(--title); font-size: 1.6em; font-weight: 400; line-height: 1.25em; margin: 0 0 16px; }
  p { margin: 0 0 12px; }
  strong { color: var(--title); font-weight: 600; }
  ul { margin: 0 0 12px; padding-left: min(22px, 20vw); }
  .code { font-size: 0.8em; text-transform: uppercase; margin-top: 12px; }
  .link { color: var(--link); text-decoration: underline; border: 0; padding: 0; background: none; font: inherit; }
  .buttons { display: flex; flex-wrap: wrap; justify-content: space-between; align-items: center; margin-top: 56px; gap: 12px; }
  .buttons.end { justify-content: flex-end; }
  button { font: 500 14px system-ui, -apple-system, sans-serif; border-radius: 20px; padding: 9px min(22px, 5vw); cursor: pointer; max-width: 100%; overflow-wrap: anywhere; }
  .primary { background: var(--primary); color: var(--on-primary); border: 1px solid var(--primary); }
  .secondary { background: transparent; color: var(--link); border: 1px solid var(--outline); }
  .details { display: none; margin-top: 28px; }
  .details.open { display: block; }
`

const SAD_PAGE = `<svg class="icon" viewBox="0 0 72 72" fill="none" stroke="currentColor" stroke-width="3"><path d="M18 8h26l14 14v42H18z" stroke-linejoin="round"/><path d="M44 8v14h14" stroke-linejoin="round"/><circle cx="30" cy="38" r="1.6" fill="currentColor"/><circle cx="46" cy="38" r="1.6" fill="currentColor"/><path d="M29 52c4-5 14-5 18 0" stroke-linecap="round"/></svg>`
const WARNING = `<svg class="icon" viewBox="0 0 72 72"><path d="M36 6 70 66H2z" fill="var(--danger)"/><rect x="33" y="26" width="6" height="22" rx="1" fill="var(--bg)"/><rect x="33" y="53" width="6" height="6" rx="1" fill="var(--bg)"/></svg>`

function controls(token: string): string {
  return `const send = (action) => console.log(${JSON.stringify(token)} + ':' + action)
  document.addEventListener('click', (e) => {
    const el = e.target.closest('[data-action]')
    if (!e.isTrusted || !el) return
    e.preventDefault()
    if (el.dataset.action === 'advanced') {
      const expanded = document.querySelector('.details').classList.toggle('open')
      el.setAttribute('aria-expanded', String(expanded))
      el.textContent = expanded ? 'Hide advanced' : 'Advanced'
    } else send(el.dataset.action)
  })`
}

function page(token: string, title: string, body: string): string {
  return `<!doctype html><html><head><meta charset="utf-8"><title>${escape(title)}</title><style>${STYLE}</style></head><body><div class="wrap">${body}</div>
<script>
  ${controls(token)}
  if (document.querySelector('[data-action="reload"]')) addEventListener('online', () => send('reload'))
</script></body></html>`
}

function certPage(token: string, host: string, code: string, certificate?: Certificate): string {
  return page(
    token,
    'Privacy error',
    `${WARNING}
    <h1>Your connection is not private</h1>
    <p>Attackers might be trying to steal your information from <strong>${escape(host)}</strong> (for example, passwords, messages, or credit cards). <button class="link" data-action="learn">Learn more about this warning</button></p>
    <div class="code">NET::${escape(code)}</div>
    <div class="buttons">
      <button class="secondary" data-action="advanced" aria-controls="details" aria-expanded="false">Advanced</button>
      <button class="primary" data-action="back">Back to safety</button>
    </div>
    <div id="details" class="details">
      <p>${certExplanation(code, host, certificate)}</p>
    </div>`
  )
}

function threatPage(token: string, host: string, canContinue: boolean, google: boolean): string {
  const title = google ? 'This site may be dangerous' : 'Dangerous site'
  const summary = google
    ? `Google Safe Browsing reports that this address on <strong>${escape(host)}</strong> may be unsafe. Google cannot guarantee these warnings are accurate or complete.`
    : `<strong>${escape(host)}</strong> is on your local list of domains reported for threats such as phishing or malware.`
  return page(
    token,
    title,
    `${WARNING}
    <h1>${title}</h1>
    <p>${summary}</p>
    ${google ? '<p><button class="link" data-action="advisory">Advisory provided by Google</button></p>' : ''}
    <p>Attackers could trick you into sharing passwords, entering payment details or installing harmful software.</p>
    <div class="buttons">
      <button class="secondary" data-action="advanced" aria-controls="details" aria-expanded="false">Advanced</button>
      <button class="primary" data-action="back">Back to safety</button>
    </div>
    <div id="details" class="details">
      ${google ? '<p>Learn about <button class="link" data-action="phishing">phishing</button> and <button class="link" data-action="malware">malware</button>.</p>' : '<p>OpenArc matched this site against the HaGeZi threat list on your device. You can refresh the list in Security settings.</p>'}
      ${canContinue ? `<button class="link" data-action="continue">${google ? 'Visit this site once' : 'Visit this unsafe site once'}</button>` : '<p>OpenArc won’t resubmit this request.</p>'}
    </div>`
  )
}

function insecurePage(token: string, host: string): string {
  return page(
    token,
    'Insecure connection',
    `${WARNING}
    <h1>This site can’t provide a secure connection</h1>
    <p>OpenArc couldn’t connect to <strong>${escape(host)}</strong> using HTTPS.</p>
    <p>If you continue over HTTP, someone on your network could see or change the information you send and receive.</p>
    <div class="buttons">
      <button class="secondary" data-action="continue">Continue to site</button>
      <button class="primary" data-action="back">Back to safety</button>
    </div>`
  )
}

function networkPage(token: string, host: string, err: NetError, canReload = true): string {
  const tips = err.tips ? `<p>Try:</p><ul>${err.tips.map((t) => `<li>${escape(t)}</li>`).join('')}</ul>` : ''
  return page(
    token,
    host || err.title,
    `${SAD_PAGE}
    <h1>${err.title}</h1>
    <p>${err.message === 'Try:' ? '' : err.message}</p>
    ${tips}
    <div class="code">${escape(err.code)}</div>
    ${canReload ? '<div class="buttons end"><button class="primary" data-action="reload">Reload</button></div>' : ''}`
  )
}

interface ErrorPageHandlers {
  reload: () => void
  back: () => void
  learnMore: (url: string) => void
}

/** Shows Chrome's page for a failed main-frame load. Returns false for failures Chrome shows no page for. */
export function showErrorPage(wc: WebContents, code: number, description: string, url: string): boolean {
  if (code === -3 || !/^(https?|file):/.test(url) || wc.getURL() !== url) return false
  let host = url
  try {
    host = new URL(url).host || url
  } catch {
    // keep the raw URL
  }
  const failure = lastCertificate.get(wc)
  lastCertificate.delete(wc)
  const token = `__openarc_error_${randomUUID()}`
  const invalid = isCertError(code)
  const certificate = invalid && failure?.url === url ? failure.certificate : undefined
  const threat = code === -20 ? takeThreatWarning(wc, url) : undefined
  const fallback = invalid ? undefined : takeHttpFallback(wc, url, description)
  const proceed = threat ? threat.proceed : fallback
  const html = invalid ? certPage(token, host, description, certificate)
    : threat ? threatPage(token, host, !!threat.proceed, threat.google)
    : fallback ? insecurePage(token, host)
    : networkPage(token, host, netError(code, description, host))
  errors.set(wc, { token, url, certificate, proceed })
  wc.executeJavaScript(`if (location.href === 'chrome-error://chromewebdata/') { document.open(); document.write(${JSON.stringify(html)}); document.close(); }`).catch(() => undefined)
  return true
}

/**
 * Chrome's page for a 4xx or 5xx answer without a body. Any content of the site's own stays.
 * It is drawn in the committed document. The parser, style sheet and isolated world get past the response's CSP and Trusted Types.
 */
export async function showHttpErrorPage(wc: WebContents, status: number, canReload: boolean): Promise<boolean> {
  const url = wc.getURL()
  const target = /^https?:/.test(url) ? URL.parse(url) : null
  if (!target) return false
  target.username = target.password = ''
  const token = `__openarc_error_${randomUUID()}`
  // Video documents are ready before their data arrives and report no size, so the document must be empty too.
  const shown = await wc.executeJavaScriptInIsolatedWorld(1001, [{ code: `(() => {
  const response = performance.getEntriesByType('navigation')[0]
  if (!/^https?:$/.test(location.protocol) || response?.responseStatus !== ${status} || response.decodedBodySize || document.body?.hasChildNodes()) return false
  const next = Document.parseHTML(${JSON.stringify(networkPage(token, target.host, httpError(status, target.host, target.href), canReload))}, { sanitizer: {} })
  const inline = next.querySelector('style')
  const style = new CSSStyleSheet()
  style.replaceSync(inline.textContent)
  inline.remove()
  document.adoptedStyleSheets = [style]
  document.documentElement?.remove()
  document.append(document.adoptNode(next.documentElement))
  ${controls(token)}
  return true
})()` }]).catch(() => false)
  if (!shown || wc.isDestroyed() || wc.getURL() !== url) return false
  errors.set(wc, { token, url })
  return true
}

/** Handles a console message from an error page's buttons; true if it was one. */
export function handleErrorPageMessage(wc: WebContents, message: string, handlers: ErrorPageHandlers): boolean {
  const error = errors.get(wc)
  if (!error || !message.startsWith(`${error.token}:`) || error.url !== wc.getURL()) return false
  const action = message.slice(error.token.length + 1)
  if (action === 'reload') handlers.reload()
  else if (action === 'continue' && error.proceed) {
    const proceed = error.proceed
    error.proceed = undefined
    proceed()
  } else if (action === 'back') handlers.back()
  else if (action === 'advisory') handlers.learnMore('https://developers.google.com/safe-browsing/v4/advisory')
  else if (action === 'phishing') handlers.learnMore('https://developers.google.com/search/docs/monitor-debug/security/social-engineering')
  else if (action === 'malware') handlers.learnMore('https://developers.google.com/search/docs/monitor-debug/security/malware')
  else if (action === 'learn') handlers.learnMore('https://support.google.com/chrome/answer/6098869')
  return true
}
