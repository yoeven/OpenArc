import { createHash } from 'node:crypto'
import { isIP } from 'node:net'
import { parse } from 'tldts'

const endpoint = 'https://safebrowsing.googleapis.com/v5/hashes:search'
const threats = new Set(['MALWARE', 'SOCIAL_ENGINEERING', 'UNWANTED_SOFTWARE', 'POTENTIALLY_HARMFUL_APPLICATION'])
const maxResponse = 256 * 1024

// Decode bytes, not Unicode strings. Bound nested escapes to keep work off the navigation hot path.
function decode(value: string): string | undefined {
  for (let depth = 0; depth < 32; depth++) {
    const next = value.replace(/%([a-f\d]{2})/gi, (_, hex) => String.fromCharCode(parseInt(hex, 16)))
    if (value === next) return value.replace(/[\x00-\x20#%\x7f-\xff]/g, c => '%' + c.charCodeAt(0).toString(16).padStart(2, '0').toUpperCase())
    value = next
  }
}

// https://developers.google.com/safe-browsing/reference/URLs.and.Hashing
export function threatExpressions(address: string): string[] {
  if (address.length > 16384) return []
  const url = URL.parse(address)
  if (!url || !/^https?:$/.test(url.protocol) || url.username || url.password) return []
  const host = url.hostname.replace(/^\.+|\.+$/g, '').replace(/\.{2,}/g, '.')
  // Exclude IP literals, single-label names, local suffixes and private intranets from remote checks.
  if (!host || host.startsWith('[') || isIP(host)) return []
  const { domain, isIcann } = parse(host, { extractHostname: false, allowPrivateDomains: true })
  if (!isIcann || !domain) return []
  const hosts = new Set([host])
  const labels = host.slice(0, -domain.length).split('.').filter(Boolean)
  let suffix = domain
  for (let i = 0; i < 4; i++) {
    hosts.add(suffix)
    const label = labels.pop()
    if (!label) break
    suffix = label + '.' + suffix
  }
  const decoded = decode(url.pathname)
  const search = decode(url.search)
  if (!decoded || search === undefined) return []
  const parts: string[] = []
  for (const part of decoded.split('/')) {
    if (part === '..') parts.pop()
    else if (part && part !== '.') parts.push(part)
  }
  const path = '/' + parts.join('/') + (parts.length && /\/(?:\.{1,2})?$/.test(decoded) ? '/' : '')
  const paths = new Set([path + search, path, '/'])
  for (let i = 1; i <= 3; i++) {
    const dir = '/' + parts.slice(0, i).join('/') + '/'
    if (!path.startsWith(dir)) break
    paths.add(dir)
  }
  return [...hosts].flatMap(name => [...paths].map(path => name + path))
}

interface Verdict { expires: number; matches: Set<string> }
interface Detail { threatType: string; attributes?: string[] }
type Fetch = (url: string, options: RequestInit) => Promise<Response>

async function readVerdict(response: Response): Promise<Verdict> {
  if (response.status !== 200 || response.redirected || (response.url && response.url.split('?', 1)[0] !== endpoint) || !response.body || Number(response.headers.get('content-length')) > maxResponse) throw Error('Lookup failed')
  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  let size = 0
  while (true) {
    const { value, done } = await reader.read()
    if (done) break
    size += value.length
    if (size > maxResponse) {
      await reader.cancel()
      throw Error('Response too large')
    }
    chunks.push(value)
  }
  const body = JSON.parse(Buffer.concat(chunks).toString('utf8'))
  if (!/^\d+(?:\.\d{1,9})?s$/.test(body.cacheDuration) || (body.fullHashes !== undefined && !Array.isArray(body.fullHashes))) throw Error('Invalid response')
  const matches = new Set<string>()
  for (const row of body.fullHashes ?? []) {
    if (!/^[a-zA-Z0-9+/]{43}=$/.test(row.fullHash) || !Array.isArray(row.fullHashDetails)) throw Error('Invalid hash')
    // CANARY, FRAME_ONLY and unknown attributes must never block a top-level navigation.
    if (row.fullHashDetails.some((d: Detail) => threats.has(d.threatType) && (d.attributes === undefined || (Array.isArray(d.attributes) && !d.attributes.length)))) matches.add(row.fullHash)
  }
  return { matches, expires: Date.now() + Math.min(30 * 60_000, Number(body.cacheDuration.slice(0, -1)) * 1000) }
}

export class SafeBrowsingClient {
  private cache = new Map<string, Verdict>()
  private pending = new Map<string, Promise<Verdict>>()
  private retryAfter = 0
  private failures = 0
  private controller = new AbortController()

  constructor(private readonly request: Fetch, private readonly key: string, private readonly onError: (failed: boolean) => void) {}

  close(): void {
    this.controller.abort()
    this.cache.clear()
    this.pending.clear()
  }

  private async lookup(prefixes: string[]): Promise<Verdict> {
    const url = new URL(endpoint)
    for (const prefix of prefixes) url.searchParams.append('hashPrefixes', prefix)
    const signal = AbortSignal.any([this.controller.signal, AbortSignal.timeout(1800)])
    try {
      // Proxy configuration and Chromium body reads may outlive a cancelled fetch.
      const deadline = new Promise<never>((_, reject) => signal.addEventListener('abort', () => reject(Error('Lookup cancelled')), { once: true }))
      const verdict = await Promise.race([deadline, this.request(url.href, {
        headers: { 'X-Goog-Api-Key': this.key }, credentials: 'omit', cache: 'no-store',
        redirect: 'error', referrerPolicy: 'no-referrer', signal
      }).then(readVerdict)])
      if (!signal.aborted) {
        this.retryAfter = this.failures = 0
        this.onError(false)
        for (const prefix of prefixes) {
          if (this.cache.size >= 8192) this.cache.delete(this.cache.keys().next().value!)
          this.cache.set(prefix, verdict)
        }
        return verdict
      }
    } catch {
      if (!this.controller.signal.aborted) {
        this.retryAfter = Date.now() + Math.min(60 * 60_000, 60_000 * 2 ** Math.min(6, this.failures++))
        this.onError(true)
      }
    }
    return { matches: new Set(), expires: 0 }
  }

  async unsafe(address: string): Promise<boolean> {
    const digests = threatExpressions(address).map(value => createHash('sha256').update(value).digest())
    if (!digests.length || this.controller.signal.aborted) return false
    const now = Date.now()
    const prefixes = [...new Set(digests.map(hash => hash.subarray(0, 4).toString('base64')))]
    const missing = prefixes.filter(prefix => !this.pending.has(prefix) && (this.cache.get(prefix)?.expires ?? 0) <= now)
    if (missing.length && now >= this.retryAfter && this.pending.size < 512) {
      const task = this.lookup(missing).finally(() => missing.forEach(prefix => this.pending.delete(prefix)))
      for (const prefix of missing) this.pending.set(prefix, task)
    }
    const verdicts = await Promise.all(prefixes.map(prefix => this.pending.get(prefix) ?? this.cache.get(prefix)))
    if (this.controller.signal.aborted) return false
    return digests.some(hash => {
      const verdict = verdicts[prefixes.indexOf(hash.subarray(0, 4).toString('base64'))]
      return verdict && verdict.expires > Date.now() && verdict.matches.has(hash.toString('base64'))
    })
  }
}
