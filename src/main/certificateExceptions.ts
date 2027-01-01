import { net, type Certificate, type Session, type WebContents } from 'electron'
import { createHash, randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { isIP } from 'node:net'
import { dirname } from 'node:path'
import { requestHub } from './requestHub'

/**
 * Chrome's "Proceed to site (unsafe)". Electron has no SSL host state, so this follows StatefulSSLHostStateDelegate:
 * an exception covers one host, certificate chain and error in one profile for a week. Private windows keep it in memory.
 */

const WEEK = 7 * 24 * 60 * 60 * 1000
interface HostException { expires: number; keys: string[] }
interface Exceptions {
  hosts: Map<string, HostException>
  /** The certificate last accepted for a host, for the certificate sheet. */
  shown: Map<string, Certificate>
  file?: string
  onUse?: (wc: WebContents) => void
}
const sessions = new WeakMap<Session, Exceptions>()

// Everything else (revoked, malformed or pinned certificates) is fatal in Chromium's ssl_error_options_mask.cc.
const OVERRIDABLE = new Set([
  'ERR_CERT_COMMON_NAME_INVALID', 'ERR_CERT_DATE_INVALID', 'ERR_CERT_AUTHORITY_INVALID', 'ERR_CERT_NO_REVOCATION_MECHANISM',
  'ERR_CERT_UNABLE_TO_CHECK_REVOCATION', 'ERR_CERT_WEAK_SIGNATURE_ALGORITHM', 'ERR_CERT_NON_UNIQUE_NAME', 'ERR_CERT_WEAK_KEY',
  'ERR_CERT_NAME_CONSTRAINT_VIOLATION', 'ERR_CERT_VALIDITY_TOO_LONG', 'ERR_CERTIFICATE_TRANSPARENCY_REQUIRED',
  'ERR_CERT_KNOWN_INTERCEPTION_BLOCKED', 'ERR_CERT_SELF_SIGNED_LOCAL_NETWORK'
])
export const isOverridable = (error: string): boolean => OVERRIDABLE.has(error)

const bare = (host: string): string => host.replace(/^\[|\]$/g, '').toLowerCase()
const hostOf = (url: string): string => bare(URL.parse(url)?.hostname ?? '')

function exceptionKey(certificate: Certificate, error: string): string {
  const hash = createHash('sha256')
  const seen = new Set<string>()
  for (let cert = certificate; cert?.data && !seen.has(cert.data); cert = cert.issuerCert) {
    seen.add(cert.data)
    hash.update(cert.data)
  }
  return `${error}:${hash.digest('base64')}`
}

function stateFor(ses: Session): Exceptions {
  let state = sessions.get(ses)
  if (!state) sessions.set(ses, state = { hosts: new Map(), shown: new Map() })
  return state
}

/** Without a file, as in private windows, exceptions end with the session. */
export function setupCertificateExceptions(ses: Session, onUse: (wc: WebContents) => void, file?: string): void {
  const state = stateFor(ses)
  state.onUse = onUse
  state.file = file
  if (file && existsSync(file)) {
    try {
      for (const [host, entry] of Object.entries(JSON.parse(readFileSync(file, 'utf8')) as Record<string, HostException>)) {
        if (entry.expires > Date.now() && entry.expires <= Date.now() + WEEK && Array.isArray(entry.keys)) state.hosts.set(host, { expires: entry.expires, keys: entry.keys })
      }
    } catch {
      // Warnings return for every site.
      state.hosts.clear()
    }
  }
  watchUse(ses, state)
}

export function releaseCertificateExceptions(ses: Session): void {
  sessions.delete(ses)
}

// A pooled connection or an embedded resource raises no certificate error, so the requests to these hosts mark the page.
function watchUse(ses: Session, state: Exceptions): void {
  const urls = [...state.hosts.keys()].flatMap(host => isIP(host) === 6 ? ['https://*/*', 'wss://*/*'] : [`https://${host}/*`, `wss://${host}/*`])
  requestHub(ses).set('responseStarted', 'certificate-exceptions', urls.length ? (details) => {
    const wc = details.webContents
    if (wc && !wc.isDestroyed() && details.resourceType !== 'mainFrame' && hasCertificateException(ses, details.url)) state.onUse?.(wc)
  } : null, [...new Set(urls)])
}

function save(ses: Session, state: Exceptions): void {
  watchUse(ses, state)
  if (!state.file) return
  const temp = `${state.file}.${randomUUID()}`
  try {
    mkdirSync(dirname(state.file), { recursive: true })
    writeFileSync(temp, JSON.stringify(Object.fromEntries(state.hosts), null, 2), { mode: 0o600, flag: 'wx' })
    renameSync(temp, state.file)
  } catch (error) {
    rmSync(temp, { force: true })
    console.warn('Unable to save certificate exceptions', error)
  }
}

function current(ses: Session, host: string): HostException | undefined {
  const entry = sessions.get(ses)?.hosts.get(host)
  return entry && entry.expires > Date.now() ? entry : undefined
}

export function allowCertificate(ses: Session, url: string, certificate: Certificate, error: string): void {
  const host = hostOf(url)
  if (!host || !isOverridable(error)) return
  const state = stateFor(ses)
  // Chrome keeps the host's first expiry when another certificate is added.
  const entry = current(ses, host) ?? { expires: Date.now() + WEEK, keys: [] }
  const key = exceptionKey(certificate, error)
  state.hosts.set(host, { expires: entry.expires, keys: [...new Set([...entry.keys, key])] })
  save(ses, state)
}

export function certificateAllowed(ses: Session, url: string, certificate: Certificate, error: string): boolean {
  const host = hostOf(url)
  if (!isOverridable(error) || !current(ses, host)?.keys.includes(exceptionKey(certificate, error))) return false
  stateFor(ses).shown.set(host, certificate)
  return true
}

export function hasCertificateException(ses: Session, url: string): boolean {
  return /^(https|wss):/.test(url) && !!current(ses, hostOf(url))
}

export function acceptedCertificate(ses: Session, url: string): Certificate | undefined {
  return hasCertificateException(ses, url) ? sessions.get(ses)?.shown.get(hostOf(url)) : undefined
}

export function forgetCertificateExceptions(ses: Session, matches: (host: string) => boolean = () => true): void {
  const state = sessions.get(ses)
  if (!state) return
  const hosts = [...state.hosts.keys()].filter(matches)
  if (!hosts.length) return
  for (const host of hosts) {
    state.hosts.delete(host)
    state.shown.delete(host)
  }
  save(ses, state)
}

/** Chrome drops a host's exceptions once it presents a good certificate. */
export function noteValidCertificate(ses: Session, hostname: string): void {
  const host = bare(hostname)
  if (sessions.get(ses)?.hosts.has(host)) forgetCertificateExceptions(ses, (name) => name === host)
}

/** Open connections skip the certificate check, so they have to close for the warning to come back. */
export async function turnOnCertificateWarnings(ses: Session, url: string): Promise<void> {
  const host = hostOf(url)
  forgetCertificateExceptions(ses, (name) => name === host)
  await ses.closeAllConnections()
}

/**
 * Whether the site uses HSTS, where Chrome offers no way past the warning. Electron leaves that out of `certificate-error`.
 * Chromium upgrades an HSTS host's http address by itself before any traffic. For other hosts the request is cancelled before it is sent.
 * Undefined means the question couldn't be answered.
 */
export function usesHsts(ses: Session, url: string): Promise<boolean | undefined> {
  const host = hostOf(url)
  if (!host) return Promise.resolve(undefined)
  if (isIP(host) || host === 'localhost' || host.endsWith('.localhost')) return Promise.resolve(false)
  const name = `hsts-${randomUUID()}`
  const probe = `http://${host}/${name}`
  const hub = requestHub(ses)
  return new Promise<boolean | undefined>((resolve) => {
    let unprotected = false
    const timer = setTimeout(() => finish(undefined), 1500)
    hub.set('beforeSendHeaders', name, (details) => {
      if (details.url !== probe) return
      unprotected = true
      return { cancel: true }
    }, [probe])
    const request = net.request({ url: probe, session: ses, redirect: 'manual', credentials: 'omit' })
    const finish = (result: boolean | undefined): void => {
      clearTimeout(timer)
      hub.set('beforeSendHeaders', name, null)
      resolve(result)
      request.abort()
    }
    request.on('redirect', (status, _method, target) => finish(status === 307 && target.startsWith('https:') ? true : undefined))
    request.on('response', () => finish(undefined))
    request.on('error', () => finish(unprotected ? false : undefined))
    request.end()
  })
}
