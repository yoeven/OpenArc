import { app, systemPreferences, type WebContents, type WebFrameMain } from 'electron'
import { createHash, createPrivateKey, generateKeyPairSync, randomBytes, sign as cryptoSign } from 'node:crypto'
import { existsSync, lstatSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { isRpSuffix } from '@shared/domains'
import type { ActionPayload } from '@shared/actions'
import type { PasskeyInfo, PasskeyPrompt } from '@shared/types'
import { KEYCHAIN_HELP } from './passwordVault'
import { store, uid } from './store'
import { tabs } from './tabs'
import { canEncrypt, decrypt, encrypt, oneAtATime } from './secrets'
import { isolatedTestVault } from './vaultIsolation'
import { windows, type BrowserWindowController } from './windows'

// ---------------------------------------------------------------------------
// Minimal canonical CBOR encoder (RFC 8949 / CTAP2 canonical key order)
// ---------------------------------------------------------------------------

type CborValue = number | string | Buffer | Uint8Array | CborValue[] | Map<number | string, CborValue> | { [key: string]: CborValue }

function cborHead(major: number, n: number): Buffer {
  const m = major << 5
  if (n < 24) return Buffer.from([m | n])
  if (n < 0x100) return Buffer.from([m | 24, n])
  if (n < 0x10000) {
    const b = Buffer.allocUnsafe(3)
    b[0] = m | 25
    b.writeUInt16BE(n, 1)
    return b
  }
  const b = Buffer.allocUnsafe(5)
  b[0] = m | 26
  b.writeUInt32BE(n, 1)
  return b
}

function encodeCbor(val: CborValue): Buffer {
  if (typeof val === 'number') {
    if (val >= 0) return cborHead(0, val)
    return cborHead(1, -1 - val)
  }
  if (typeof val === 'string') {
    const bytes = Buffer.from(val, 'utf8')
    return Buffer.concat([cborHead(3, bytes.length), bytes])
  }
  if (val instanceof Uint8Array) {
    const bytes = Buffer.from(val)
    return Buffer.concat([cborHead(2, bytes.length), bytes])
  }
  if (Array.isArray(val)) {
    return Buffer.concat([cborHead(4, val.length), ...val.map(encodeCbor)])
  }
  const entries: [Buffer, Buffer][] =
    val instanceof Map
      ? [...val.entries()].map(([k, v]) => [encodeCbor(k), encodeCbor(v)])
      : Object.entries(val).map(([k, v]) => [encodeCbor(k), encodeCbor(v)])
  // CTAP2 / RFC 8949 canonical ordering: shorter encoded key first, then bytewise lexicographic.
  entries.sort((a, b) => a[0].length - b[0].length || Buffer.compare(a[0], b[0]))
  return Buffer.concat([cborHead(5, entries.length), ...entries.flat()])
}

// ---------------------------------------------------------------------------
// Base64url helpers
// ---------------------------------------------------------------------------

const toB64u = (buf: Buffer | Uint8Array): string => Buffer.from(buf).toString('base64url')
const fromB64u = (s: string): Buffer => Buffer.from(s, 'base64url')
const sha256 = (data: Buffer | string): Buffer => createHash('sha256').update(data).digest()

function pad32(buf: Buffer): Buffer {
  if (buf.length === 32) return buf
  if (buf.length > 32) return buf.subarray(buf.length - 32)
  return Buffer.concat([Buffer.alloc(32 - buf.length), buf])
}

// ---------------------------------------------------------------------------
// Encrypted passkey vault (per-profile, private keys sealed with safeStorage)
// ---------------------------------------------------------------------------

interface StoredPasskey {
  id: string // base64url credentialId (32 random bytes)
  profileId: string
  rpId: string
  rpName: string
  userId: string // base64url
  userName: string
  userDisplayName: string
  alg: -7 | -8
  privateKey: string // Legacy unencrypted records are migrated on the next vault write.
  encrypted: boolean
  signCount: number
  createdAt: number
  lastUsedAt: number | null
}

let cache: StoredPasskey[] | null = null

const vaultPath = (): string => join(app.getPath('userData'), 'passkeys.json')

function loadVault(): StoredPasskey[] {
  if (cache) return cache
  const file = vaultPath()
  try {
    if (existsSync(file)) {
      const parsed = JSON.parse(readFileSync(file, 'utf8'))
      if (!Array.isArray(parsed)) throw new Error('Invalid passkey data')
      cache = parsed
      return cache
    }
  } catch {
    // Start empty, but keep the damaged file. The next save would replace it.
    try { renameSync(file, file + '.invalid-' + Date.now()) } catch {}
  }
  cache = []
  return cache
}

// Every change to the vault takes its turn, so none is based on data another is about to replace.
const inTurn = oneAtATime()

/** Only within a turn. False if the request was withdrawn while its data was being encrypted. */
async function saveVault(next: StoredPasskey[], wanted: () => boolean = () => true): Promise<boolean> {
  const entries = await Promise.all(next.map(async entry => entry.encrypted ? entry : { ...entry, ...await sealKey(entry.privateKey) }))
  if (!wanted()) return false
  const file = vaultPath()
  mkdirSync(dirname(file), { recursive: true })
  const tmp = `${file}.tmp`
  writeFileSync(tmp, JSON.stringify(entries, null, 2), { mode: 0o600 })
  renameSync(tmp, file)
  cache = entries
  return true
}

async function sealKey(pem: string): Promise<{ privateKey: string; encrypted: boolean }> {
  if (isolatedTestVault || !await canEncrypt()) throw new Error('Keychain unavailable')
  return { privateKey: (await encrypt(pem)).toString('base64'), encrypted: true }
}

async function unsealKey(entry: StoredPasskey): Promise<string> {
  if (isolatedTestVault || !entry.encrypted) throw new Error('Keychain unavailable')
  return decrypt(Buffer.from(entry.privateKey, 'base64'))
}

const toPublicInfo = (p: StoredPasskey): PasskeyInfo => ({
  id: p.id,
  profileId: p.profileId,
  rpId: p.rpId,
  rpName: p.rpName,
  userName: p.userName,
  userDisplayName: p.userDisplayName,
  userId: p.userId,
  createdAt: p.createdAt,
  lastUsedAt: p.lastUsedAt
})

/** An unreadable vault cannot be treated as an empty one when removing a profile. */
export function hasProfilePasskeys(profileId: string): boolean {
  if (cache?.some(p => p.profileId === profileId)) return true
  const file = vaultPath()
  const stat = lstatSync(file, { throwIfNoEntry: false })
  if (!stat) return false
  if (!stat.isFile()) throw new Error('Invalid passkey file')
  const entries = JSON.parse(readFileSync(file, 'utf8'))
  if (!Array.isArray(entries) || entries.some(p => typeof p?.profileId !== 'string')) throw new Error('Invalid passkey data')
  return entries.some(p => p.profileId === profileId)
}

export function cancelProfilePasskeys(profileId: string): void {
  for (const [id, request] of pending) if (request.profileId === profileId) finish(id, canceled())
}

export function listPasskeys(profileId?: string): PasskeyInfo[] {
  const list = loadVault()
  const filtered = profileId ? list.filter((p) => p.profileId === profileId) : list
  return filtered.map(toPublicInfo).sort((a, b) => (b.lastUsedAt ?? b.createdAt) - (a.lastUsedAt ?? a.createdAt))
}

export const deletePasskey = (id: string): Promise<void> => inTurn(async () => {
  const list = loadVault()
  const next = list.filter((p) => p.id !== id)
  if (next.length !== list.length) await saveVault(next)
})

// ---------------------------------------------------------------------------
// Origin & RP ID validation (W3C WebAuthn)
// ---------------------------------------------------------------------------

function validRpId(host: string, rpId: string): boolean {
  if (!host || !rpId || /^(?:\d+\.){3}\d+$/.test(host) || host.includes(':')) return false
  return host === rpId || isRpSuffix(host, rpId)
}

function frameContext(wc: WebContents, frame?: WebFrameMain | null): { origin: string; host: string; crossOrigin: boolean } | null {
  try {
    if (!frame || frame.detached || frame !== wc.mainFrame || tabs.tabForWebContents(wc)?.certError) return null
    const frameUrl = new URL(frame.url)
    const isLocal = frameUrl.hostname === 'localhost' || frameUrl.hostname.endsWith('.localhost')
    if (frameUrl.protocol !== 'https:' && !(isLocal && frameUrl.protocol === 'http:')) return null
    const crossOrigin = new URL(wc.getURL()).origin !== frameUrl.origin
    if (crossOrigin) return null
    return { origin: frameUrl.origin, host: frameUrl.hostname.toLowerCase(), crossOrigin }
  } catch {
    return null
  }
}

// ---------------------------------------------------------------------------
// Crypto operations (WebAuthn L2/L3 attestation & assertion)
// ---------------------------------------------------------------------------

function pickAlgorithm(params?: { type?: string; alg?: number }[]): -7 | -8 | null {
  if (!params || !params.length) return -7
  for (const p of params) {
    if (p.type !== 'public-key') continue
    if (p.alg === -7) return -7
    if (p.alg === -8) return -8
  }
  return null
}

async function buildCreateResponse(opts: {
  profileId: string
  rpId: string
  rpName: string
  origin: string
  crossOrigin: boolean
  challenge: string
  userId: string
  userName: string
  userDisplayName: string
  alg: -7 | -8
}, wanted: () => boolean): Promise<{
  id: string
  rawId: string
  clientDataJSON: string
  attestationObject: string
  authenticatorData: string
  publicKey: string
  publicKeyAlgorithm: number
} | undefined> {
  const credId = randomBytes(32)
  const credIdB64u = toB64u(credId)

  let privatePem: string
  let spkiDer: Buffer
  let coseKey: Buffer

  if (opts.alg === -8) {
    const { publicKey, privateKey } = generateKeyPairSync('ed25519')
    privatePem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString()
    spkiDer = publicKey.export({ type: 'spki', format: 'der' }) as Buffer
    const jwk = publicKey.export({ format: 'jwk' })
    const pub = pad32(fromB64u(jwk.x!))
    coseKey = encodeCbor(new Map<number, CborValue>([[1, 1], [3, -8], [-1, 6], [-2, pub]]))
  } else {
    const { publicKey, privateKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' })
    privatePem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString()
    spkiDer = publicKey.export({ type: 'spki', format: 'der' }) as Buffer
    const jwk = publicKey.export({ format: 'jwk' })
    const x = pad32(fromB64u(jwk.x!))
    const y = pad32(fromB64u(jwk.y!))
    coseKey = encodeCbor(new Map<number, CborValue>([[1, 2], [3, -7], [-1, 1], [-2, x], [-3, y]]))
  }

  const clientDataJSON = Buffer.from(
    JSON.stringify({
      type: 'webauthn.create',
      challenge: opts.challenge,
      origin: opts.origin,
      crossOrigin: opts.crossOrigin
    }),
    'utf8'
  )

  const rpIdHash = sha256(opts.rpId)
  // Flags: UP (0x01) | UV (0x04) | AT (0x40) = 0x45 (local device-bound, user verified)
  const flags = Buffer.from([0x45])
  const signCount = Buffer.alloc(4)
  const aaguid = Buffer.alloc(16)
  const credIdLen = Buffer.allocUnsafe(2)
  credIdLen.writeUInt16BE(credId.length, 0)
  const authData = Buffer.concat([rpIdHash, flags, signCount, aaguid, credIdLen, credId, coseKey])

  const attestationObject = encodeCbor({
    fmt: 'none',
    attStmt: {},
    authData
  })

  // Persist in vault (replace existing passkey for the same profile + rpId + userId per WebAuthn spec).
  const sealed = await sealKey(privatePem)
  const next: StoredPasskey = {
    id: credIdB64u,
    profileId: opts.profileId,
    rpId: opts.rpId,
    rpName: opts.rpName,
    userId: opts.userId,
    userName: opts.userName,
    userDisplayName: opts.userDisplayName,
    alg: opts.alg,
    privateKey: sealed.privateKey,
    encrypted: sealed.encrypted,
    signCount: 0,
    createdAt: Date.now(),
    lastUsedAt: null
  }
  const saved = await inTurn(() => saveVault([...loadVault().filter((p) => !(p.profileId === opts.profileId && p.rpId === opts.rpId && p.userId === opts.userId)), next], wanted))
  if (!saved) return

  return {
    id: credIdB64u,
    rawId: credIdB64u,
    clientDataJSON: toB64u(clientDataJSON),
    attestationObject: toB64u(attestationObject),
    authenticatorData: toB64u(authData),
    publicKey: toB64u(spkiDer),
    publicKeyAlgorithm: opts.alg
  }
}

/** Only within a turn, since the site expects each counter once. */
async function buildGetResponse(entry: StoredPasskey, origin: string, crossOrigin: boolean, challenge: string, incognito: boolean, wanted: () => boolean): Promise<{
  id: string
  rawId: string
  clientDataJSON: string
  authenticatorData: string
  signature: string
  userHandle: string
} | undefined> {
  const clientDataJSON = Buffer.from(
    JSON.stringify({
      type: 'webauthn.get',
      challenge,
      origin,
      crossOrigin
    }),
    'utf8'
  )
  const clientDataHash = sha256(clientDataJSON)
  // WebAuthn counters must advance across sessions. Keep private activity out of recent-use timestamps.
  const updated = { ...entry, signCount: entry.signCount + 1, lastUsedAt: incognito ? entry.lastUsedAt : Date.now() }

  const rpIdHash = sha256(entry.rpId)
  // Flags: UP (0x01) | UV (0x04) = 0x05
  const flags = Buffer.from([0x05])
  const signCount = Buffer.allocUnsafe(4)
  signCount.writeUInt32BE(updated.signCount, 0)
  const authData = Buffer.concat([rpIdHash, flags, signCount])

  const privateKey = createPrivateKey(await unsealKey(entry))
  const toSign = Buffer.concat([authData, clientDataHash])
  const signature = entry.alg === -8 ? cryptoSign(null, toSign, privateKey) : cryptoSign('sha256', toSign, privateKey)
  if (!await saveVault(loadVault().map(p => p === entry ? updated : p), wanted)) return

  return {
    id: entry.id,
    rawId: entry.id,
    clientDataJSON: toB64u(clientDataJSON),
    authenticatorData: toB64u(authData),
    signature: toB64u(signature),
    userHandle: entry.userId
  }
}

// ---------------------------------------------------------------------------
// Interactive request lifecycle + Touch ID prompt
// ---------------------------------------------------------------------------

interface PasskeyCreateInput {
  requestId?: string
  challenge: string
  rp: { id?: string; name?: string }
  user: { id: string; name: string; displayName?: string }
  pubKeyCredParams?: { type?: string; alg?: number }[]
  excludeCredentials?: { id: string; type?: string }[]
}

interface PasskeyGetInput {
  requestId?: string
  challenge: string
  rpId?: string
  mediation?: string
  allowCredentials?: { id: string; type?: string }[]
}

export type PasskeyIpcResult =
  | { ok: true; data: Record<string, unknown> }
  | { ok: false; name: string; message: string }

interface PendingPasskey {
  requestId: string
  clientRequestId?: string
  win: BrowserWindowController
  wc: WebContents
  frame: WebFrameMain
  tabId: string
  profileId: string
  prompt: PasskeyPrompt
  resolve: (res: PasskeyIpcResult) => void
  /** `wanted` is asked again right before the vault changes. */
  onApprove: (wanted: () => boolean, credentialId?: string) => Promise<PasskeyIpcResult>
  busy: boolean
}

const pending = new Map<string, PendingPasskey>()

const canTouchId = (): boolean => !isolatedTestVault && process.platform === 'darwin' && systemPreferences.canPromptTouchID()
export const vaultAvailable = async (): Promise<boolean> => store.state.settings.passkeysEnabled !== false && canTouchId() && await canEncrypt()

const canceled = (): PasskeyIpcResult => ({ ok: false, name: 'NotAllowedError', message: 'The passkey request was canceled.' })
const privateRequest = (win: BrowserWindowController, wc: WebContents): boolean => win.kind === 'incognito' || !wc.session.isPersistent()

function current(req: PendingPasskey): boolean {
  const { wc, frame, win, tabId, profileId, prompt } = req
  if (wc.isDestroyed() || frame.isDestroyed() || win.win.isDestroyed() || frameContext(wc, frame)?.origin !== prompt.origin || privateRequest(win, wc) !== prompt.incognito) return false
  const tab = tabs.tabForWebContents(wc)
  return tab?.id === tabId && tab.profileId === profileId && windows.forTab(tabId) === win && win.canPromptFor(tabId)
}

function showPrompt(req: PendingPasskey): void {
  if (!current(req)) return finish(req.requestId, canceled())
  req.win.openOverlay({ kind: 'passkey', tabId: req.tabId, passkey: { ...req.prompt } })
}

function finish(requestId: string, result: PasskeyIpcResult, closeUi = true): void {
  const req = pending.get(requestId)
  if (!req) return
  pending.delete(requestId)
  if (closeUi && req.win.showingRequest('passkey', requestId)) req.win.closeOverlay()
  req.resolve(result)
}

export async function handlePasskeyCreate(wc: WebContents, frame: WebFrameMain | null | undefined, input: PasskeyCreateInput): Promise<PasskeyIpcResult> {
  if (!await vaultAvailable()) {
    return { ok: false, name: 'NotAllowedError', message: 'Built-in passkeys require Touch ID, Keychain access and permission in OpenArc Settings.' }
  }
  const ctx = frameContext(wc, frame)
  if (!ctx) return { ok: false, name: 'SecurityError', message: 'Passkeys require a secure (HTTPS) origin.' }
  if (ctx.crossOrigin) return { ok: false, name: 'NotAllowedError', message: 'Creating a passkey is not allowed in a cross-origin frame.' }

  const rpId = (input.rp?.id || ctx.host).toLowerCase()
  if (!validRpId(ctx.host, rpId)) return { ok: false, name: 'SecurityError', message: `The relying party ID "${rpId}" is not valid for ${ctx.origin}.` }

  const alg = pickAlgorithm(input.pubKeyCredParams)
  if (!alg) return { ok: false, name: 'NotSupportedError', message: 'None of the requested public key algorithms are supported.' }

  const tab = tabs.tabForWebContents(wc)
  const win = tab && windows.forTab(tab.id)
  if (!tab || !win || !frame) return canceled()
  const profileId = tab.profileId

  // Respect excludeCredentials per W3C WebAuthn spec.
  if (input.excludeCredentials?.length) {
    const excluded = new Set(input.excludeCredentials.map((c) => c.id))
    const dup = loadVault().find((p) => p.profileId === profileId && p.rpId === rpId && excluded.has(p.id))
    if (dup) return { ok: false, name: 'InvalidStateError', message: 'A passkey for this account already exists on this device.' }
  }

  // Cancel any stale pending request on this tab.
  cancelPasskeyRequests(wc)

  const requestId = uid()
  const rpName = input.rp?.name?.trim() || rpId
  const userName = input.user?.name?.trim() || ''
  const userDisplayName = input.user?.displayName?.trim() || userName || 'Account'

  return new Promise<PasskeyIpcResult>((resolve) => {
    const req: PendingPasskey = {
      requestId,
      clientRequestId: input.requestId,
      win,
      wc,
      frame,
      tabId: tab.id,
      profileId,
      prompt: {
        requestId,
        mode: 'create',
        incognito: privateRequest(win, wc),
        rpId,
        rpName,
        origin: ctx.origin,
        userName,
        userDisplayName,
        touchIdAvailable: canTouchId()
      },
      resolve,
      busy: false,
      onApprove: async (wanted) => {
        const data = await buildCreateResponse({
          profileId,
          rpId,
          rpName,
          origin: ctx.origin,
          crossOrigin: ctx.crossOrigin,
          challenge: input.challenge,
          userId: input.user.id,
          userName,
          userDisplayName,
          alg
        }, wanted)
        return data ? { ok: true, data } : canceled()
      }
    }
    pending.set(requestId, req)
    showPrompt(req)
  })
}

export async function handlePasskeyGet(wc: WebContents, frame: WebFrameMain | null | undefined, input: PasskeyGetInput): Promise<PasskeyIpcResult> {
  if (!await vaultAvailable()) {
    return { ok: false, name: 'NotAllowedError', message: 'Built-in passkeys require Touch ID, Keychain access and permission in OpenArc Settings.' }
  }
  if (input.mediation === 'conditional') {
    return { ok: false, name: 'NotAllowedError', message: 'Conditional mediation is not supported.' }
  }
  const ctx = frameContext(wc, frame)
  if (!ctx) return { ok: false, name: 'SecurityError', message: 'Passkeys require a secure (HTTPS) origin.' }

  const rpId = (input.rpId || ctx.host).toLowerCase()
  if (!validRpId(ctx.host, rpId)) return { ok: false, name: 'SecurityError', message: `The relying party ID "${rpId}" is not valid for ${ctx.origin}.` }

  const tab = tabs.tabForWebContents(wc)
  const win = tab && windows.forTab(tab.id)
  if (!tab || !win || !frame) return canceled()
  const profileId = tab.profileId

  const allowSet = input.allowCredentials?.length ? new Set(input.allowCredentials.map((c) => c.id)) : null
  const matches = loadVault()
    .filter((p) => p.profileId === profileId && p.rpId === rpId && (!allowSet || allowSet.has(p.id)))
    .sort((a, b) => (b.lastUsedAt ?? b.createdAt) - (a.lastUsedAt ?? a.createdAt))

  // No matching passkeys saved in OpenArc: reject immediately so sites like Google fall back cleanly instead of hanging.
  if (!matches.length) {
    return { ok: false, name: 'NotAllowedError', message: 'No matching passkey is saved in OpenArc for this site.' }
  }

  cancelPasskeyRequests(wc)

  const requestId = uid()
  const rpName = matches[0].rpName || rpId

  return new Promise<PasskeyIpcResult>((resolve) => {
    const req: PendingPasskey = {
      requestId,
      clientRequestId: input.requestId,
      win,
      wc,
      frame,
      tabId: tab.id,
      profileId,
      prompt: {
        requestId,
        mode: 'get',
        incognito: privateRequest(win, wc),
        rpId,
        rpName,
        origin: ctx.origin,
        candidates: matches.map((m) => ({ id: m.id, userName: m.userName, userDisplayName: m.userDisplayName })),
        touchIdAvailable: canTouchId()
      },
      resolve,
      busy: false,
      onApprove: (wanted, credentialId) => inTurn(async () => {
        const chosen = loadVault().find((m) => m.id === credentialId && m.profileId === profileId && m.rpId === rpId)
        const data = chosen && await buildGetResponse(chosen, ctx.origin, ctx.crossOrigin, input.challenge, !!req.prompt.incognito, wanted)
        return data ? { ok: true, data } : canceled()
      })
    }
    pending.set(requestId, req)
    showPrompt(req)
  })
}

export async function respondToPasskey(win: BrowserWindowController, requestId: string, action: ActionPayload<'passkey.respond'>['action'], credentialId?: string): Promise<void> {
  const req = pending.get(requestId)
  if (!req || req.win !== win) return
  const expected = req.prompt.mode === 'create' && req.prompt.incognito ? 'saveInIncognito' : 'approve'
  if (action !== expected || !current(req)) return finish(requestId, canceled())
  if (req.busy) return
  if (req.prompt.mode === 'get' && !req.prompt.candidates?.some(c => c.id === credentialId)) return finish(requestId, canceled())
  req.busy = true
  req.prompt.verifying = true
  req.prompt.error = undefined
  showPrompt(req)
  let verified = false
  try {
    if (!await vaultAvailable()) return finish(requestId, { ok: false, name: 'NotAllowedError', message: 'Touch ID or Keychain unavailable.' })
    if (pending.get(requestId) !== req) return
    const verb = req.prompt.mode === 'create' ? `create a passkey for ${req.prompt.rpId}` : `sign in to ${req.prompt.rpId}`
    await systemPreferences.promptTouchID(verb)
    verified = true
    // Touch ID is asynchronous. The source page, account or owning dialog may be gone.
    if (pending.get(requestId) !== req) return
    const wanted = (): boolean => pending.get(requestId) === req && win.showingRequest('passkey', requestId) && current(req)
    if (!wanted() || !await vaultAvailable()) return finish(requestId, canceled())
    finish(requestId, await req.onApprove(wanted, credentialId))
  } catch (err) {
    if (pending.get(requestId) !== req) return
    if (!win.showingRequest('passkey', requestId)) return finish(requestId, canceled())
    req.busy = false
    req.prompt.verifying = false
    const msg = err instanceof Error ? err.message : String(err)
    req.prompt.error = verified ? `OpenArc couldn’t ${req.prompt.mode === 'create' ? 'save' : 'open'} this passkey. ${KEYCHAIN_HELP}`
      : /cancel/i.test(msg) ? 'Touch ID was canceled. Try again or cancel.' : 'Touch ID verification failed. Try again.'
    showPrompt(req)
  }
}

export function abortPasskeyRequest(wc: WebContents, clientRequestId?: string): void {
  for (const [requestId, req] of pending) {
    if (req.wc.id !== wc.id) continue
    if (clientRequestId && req.clientRequestId !== clientRequestId) continue
    finish(requestId, { ok: false, name: 'AbortError', message: 'The operation was aborted.' })
  }
}

export function passkeyDismissed(win: BrowserWindowController, requestId: string): void {
  if (pending.get(requestId)?.win === win) finish(requestId, canceled(), false)
}

export function cancelPasskeyRequests(wc: WebContents): void {
  for (const [requestId, req] of pending) {
    if (req.wc === wc) finish(requestId, canceled())
  }
}
