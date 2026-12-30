import { app, ipcMain, type WebContents, type WebFrameMain } from 'electron'
import { randomInt } from 'node:crypto'
import { mkdirSync, watch, type FSWatcher } from 'node:fs'
import { join } from 'node:path'
import { isRpSuffix, registrableDomain } from '@shared/domains'
import { abortPasskeyRequest, handlePasskeyCreate, handlePasskeyGet, vaultAvailable, type PasskeyIpcResult } from '../passkeys'
import { isolatedTestVault } from '../vaultIsolation'
import type { ExtApi } from './core'

/**
 * chrome.webAuthenticationProxy: one extension per profile takes over the WebAuthn requests of every web page.
 *
 * The page half is src/preload/passkeys.ts, which replicates Blink's own checks and sends what is left over the
 * `webauthn-op` channel. This side holds Chromium's service state machine (an attached extension, pending requests by
 * random id, one request per frame), its request JSON (base::DictValue sorts keys; timeouts clamped to [3 min, 20 h]),
 * and its answer checking (wap_value_conversions.cc: strict canonical CBOR, the COSE key re-derived and compared).
 * With no extension attached a request falls back to OpenArc's Touch ID vault, or to Electron's own WebAuthn.
 */

type Json = Record<string, unknown>

// ---------------------------------------------------------------------------
// What the page sends (already through Blink's checks and mojo conversion in the preload)
// ---------------------------------------------------------------------------

interface Descriptor {
  id: string
  transports: string[]
}
interface PrfValues {
  first: string
  second?: string
}
interface PageCreate {
  token: string
  rp: { id: string; name: string }
  user: { id: string; name: string; displayName: string }
  challenge: string
  params: { type: 'public-key'; alg: number }[]
  excludeCredentials: Descriptor[]
  selection?: { attachment?: string; residentKey: string; userVerification: string }
  hints: string[]
  attestation: string
  attestationFormats: string[]
  timeout?: number
  mediation: string
  ext: {
    hmacCreateSecret?: boolean
    protectionPolicy?: string
    enforceProtectionPolicy?: boolean
    appidExclude?: string
    credProps?: boolean
    largeBlobSupport?: string
    credBlob?: string
    minPinLength?: boolean
    prfEnable?: boolean
    prfEval?: PrfValues
    cmtgKey?: boolean
    payment?: boolean
  }
}
interface PageGet {
  token: string
  rpId: string
  challenge: string
  allowCredentials: Descriptor[]
  userVerification: string
  hints: string[]
  timeout?: number
  mediation: string
  ext: {
    appid?: string
    getCredBlob?: boolean
    largeBlobRead?: boolean
    largeBlobWrite?: string
    prfEval?: PrfValues
    prfByCred?: { id: string; first: string; second?: string }[]
    cmtgKey?: boolean
  }
}

type PageAnswer = { ok: true; data: Json } | { ok: true; value: boolean } | { ok: false; name: string; message: string } | { proxied: false; vault: boolean } | { native: true }

interface Pending {
  kind: 'create' | 'get'
  frameKey: string
  token: string
  validation: AbortController
  requestId?: number
  resolve: ((answer: PageAnswer) => void) | null
}
interface ProxyState {
  api: ExtApi
  attached: string | null
  active: Map<string, Pending>
  pending: Map<number, Pending>
  uvpaa: Map<number, { resolve: ((answer: PageAnswer) => void) | null; frameKey: string }>
}

const states = new Map<Electron.Session, ProxyState>()

// ---------------------------------------------------------------------------
// Base64url (unpadded, as base::Base64UrlDecode with DISALLOW_PADDING)
// ---------------------------------------------------------------------------

const B64U = /^[A-Za-z0-9_-]*$/
const fromB64u = (s: unknown): Buffer | null => (typeof s === 'string' && B64U.test(s) && s.length % 4 !== 1 ? Buffer.from(s, 'base64url') : null)
const toB64u = (b: Buffer): string => b.toString('base64url')

// ---------------------------------------------------------------------------
// Strict canonical CBOR (components/cbor/reader.cc: minimal encodings, ordered unique map keys, no floats or tags)
// ---------------------------------------------------------------------------

interface CborMapEntry {
  key: { t: string; v: unknown }
  value: CborValue
}
interface CborValue {
  t: 'int' | 'bytes' | 'text' | 'array' | 'map' | 'bool' | 'null' | 'undefined'
  v: unknown
}

class CborError extends Error {}

function readCbor(buf: Buffer, start: number, depth: number): { value: CborValue; end: number } {
  if (depth < 0) throw new CborError('too much nesting')
  if (start >= buf.length) throw new CborError('incomplete')
  const initial = buf[start]
  const major = initial >> 5
  const ai = initial & 31
  let at = start + 1
  let arg = BigInt(ai)
  if (ai > 27) throw new CborError('unknown additional info')
  if (ai >= 24) {
    const extra = 1 << (ai - 24)
    if (at + extra > buf.length) throw new CborError('incomplete')
    arg = 0n
    for (let i = 0; i < extra; i++) arg = (arg << 8n) | BigInt(buf[at + i])
    at += extra
    // Minimal encoding, except for floats (which are refused below anyway).
    if (major !== 7) {
      const floor = extra === 1 ? 24n : 1n << BigInt(8 * (extra >> 1))
      if (arg < floor) throw new CborError('non-minimal encoding')
    }
  }
  const length = (): number => {
    if (arg > BigInt(buf.length)) throw new CborError('incomplete')
    return Number(arg)
  }
  switch (major) {
    case 0: {
      if (arg > 0x7fffffffffffffffn) throw new CborError('integer out of range')
      return { value: { t: 'int', v: Number(arg) }, end: at }
    }
    case 1: {
      const v = -1n - arg
      if (v < -0x8000000000000000n) throw new CborError('integer out of range')
      return { value: { t: 'int', v: Number(v) }, end: at }
    }
    case 2: {
      const n = length()
      if (at + n > buf.length) throw new CborError('incomplete')
      return { value: { t: 'bytes', v: buf.subarray(at, at + n) }, end: at + n }
    }
    case 3: {
      const n = length()
      if (at + n > buf.length) throw new CborError('incomplete')
      let text: string
      try {
        text = new TextDecoder('utf-8', { fatal: true }).decode(buf.subarray(at, at + n))
      } catch {
        throw new CborError('invalid UTF-8')
      }
      return { value: { t: 'text', v: text }, end: at + n }
    }
    case 4: {
      const n = length()
      const items: CborValue[] = []
      for (let i = 0; i < n; i++) {
        const item = readCbor(buf, at, depth - 1)
        items.push(item.value)
        at = item.end
      }
      return { value: { t: 'array', v: items }, end: at }
    }
    case 5: {
      const n = length()
      const entries: CborMapEntry[] = []
      let prevKey: Buffer | null = null
      for (let i = 0; i < n; i++) {
        const keyStart = at
        const key = readCbor(buf, at, depth - 1)
        at = key.end
        if (key.value.t !== 'int' && key.value.t !== 'text' && key.value.t !== 'bytes') throw new CborError('bad map key type')
        // Canonical: keys strictly increasing by encoded byte length, then byte-wise.
        const keyBytes = buf.subarray(keyStart, key.end)
        if (prevKey) {
          const order = prevKey.length !== keyBytes.length ? prevKey.length - keyBytes.length : Buffer.compare(prevKey, keyBytes)
          if (order >= 0) throw new CborError(order === 0 ? 'duplicate map key' : 'map keys out of order')
        }
        prevKey = Buffer.from(keyBytes)
        const value = readCbor(buf, at, depth - 1)
        at = value.end
        entries.push({ key: key.value as { t: string; v: unknown }, value: value.value })
      }
      return { value: { t: 'map', v: entries }, end: at }
    }
    case 7: {
      if (ai === 20) return { value: { t: 'bool', v: false }, end: at }
      if (ai === 21) return { value: { t: 'bool', v: true }, end: at }
      if (ai === 22) return { value: { t: 'null', v: null }, end: at }
      if (ai === 23) return { value: { t: 'undefined', v: undefined }, end: at }
      throw new CborError('unsupported simple or float value')
    }
    default:
      throw new CborError('unsupported major type')
  }
}

const mapGet = (map: CborValue, key: number | string): CborValue | undefined =>
  (map.v as CborMapEntry[]).find((e) => (typeof key === 'number' ? e.key.t === 'int' && e.key.v === key : e.key.t === 'text' && e.key.v === key))?.value

// ---------------------------------------------------------------------------
// COSE keys (device/fido/attested_credential_data.cc and the p256/ed25519/rsa key files)
// ---------------------------------------------------------------------------

const P256_P = 2n ** 256n - 2n ** 224n + 2n ** 192n + 2n ** 96n - 1n
const P256_B = 0x5ac635d8aa3a93e7b3ebbd55769886bc651d06b0cc53b0f63bce3c3e27d2604bn
const P256_SPKI_PREFIX = Buffer.from('MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAE', 'base64url')
const ED25519_SPKI_PREFIX = Buffer.from('302a300506032b6570032100', 'hex')

const bytesToBigInt = (b: Buffer): bigint => BigInt(`0x0${b.toString('hex') || '0'}`)
const mod = (a: bigint, m: bigint): bigint => ((a % m) + m) % m

function derLength(n: number): Buffer {
  if (n < 0x80) return Buffer.from([n])
  if (n < 0x100) return Buffer.from([0x81, n])
  return Buffer.from([0x82, n >> 8, n & 0xff])
}
function derInteger(raw: Buffer): Buffer {
  let b = raw
  while (b.length > 1 && b[0] === 0) b = b.subarray(1)
  if (b.length === 0 || (b.length === 1 && b[0] === 0)) b = Buffer.from([0])
  if (b[0] & 0x80) b = Buffer.concat([Buffer.from([0]), b])
  return Buffer.concat([Buffer.from([0x02]), derLength(b.length), b])
}
function derSequence(...parts: Buffer[]): Buffer {
  const body = Buffer.concat(parts)
  return Buffer.concat([Buffer.from([0x30]), derLength(body.length), body])
}
function rsaSpki(n: Buffer, e: Buffer): Buffer {
  const key = derSequence(derInteger(n), derInteger(e))
  const bits = Buffer.concat([Buffer.from([0x03]), derLength(key.length + 1), Buffer.from([0]), key])
  return derSequence(Buffer.from('300d06092a864886f70d0101010500', 'hex'), bits)
}

interface ParsedKey {
  algorithm: number
  der: Buffer | null
}

/** The COSE key as Chromium reads it out of attested credential data; null when Chromium would refuse it. */
function parseCoseKey(map: CborValue): ParsedKey | null {
  const algValue = mapGet(map, 3)
  const ktyValue = mapGet(map, 1)
  if (!algValue || algValue.t !== 'int' || !ktyValue || ktyValue.t !== 'int') return null
  const alg = algValue.v as number
  if (!Number.isInteger(alg) || alg > 0x7fffffff || alg < -0x80000000) return null
  const kty = ktyValue.v as number
  const bytesAt = (key: number): Buffer | null => {
    const v = mapGet(map, key)
    return v && v.t === 'bytes' ? (v.v as Buffer) : null
  }
  if (kty === 2 || kty === 1) {
    const crv = mapGet(map, -1)
    if (!crv || crv.t !== 'int') return null
    if (kty === 2 && crv.v === 1) {
      const x = bytesAt(-2)
      const y = bytesAt(-3)
      if (!x || !y || x.length !== 32 || y.length !== 32) return null
      const xi = bytesToBigInt(x)
      const yi = bytesToBigInt(y)
      if (xi >= P256_P || yi >= P256_P) return null
      if (mod(yi * yi - (xi * xi * xi - 3n * xi + P256_B), P256_P) !== 0n) return null
      return { algorithm: alg, der: Buffer.concat([P256_SPKI_PREFIX, x, y]) }
    }
    if (kty === 1 && crv.v === 6) {
      const x = bytesAt(-2)
      if (!x || x.length !== 32) return null
      return { algorithm: alg, der: Buffer.concat([ED25519_SPKI_PREFIX, x]) }
    }
    return { algorithm: alg, der: null }
  }
  if (kty === 3) {
    const n = bytesAt(-1)
    const e = bytesAt(-2)
    if (!n || !e) return null
    return { algorithm: alg, der: rsaSpki(n, e) }
  }
  return { algorithm: alg, der: null }
}

interface AttestationFields {
  authData: Buffer
  key: ParsedKey
}

/** device::AttestationObject::ParseForResponseFields: strict CBOR, a credential present, its key sound. */
function parseAttestation(bytes: Buffer): AttestationFields | null {
  let outer: { value: CborValue; end: number }
  try {
    outer = readCbor(bytes, 0, 16)
  } catch {
    return null
  }
  if (outer.end !== bytes.length || outer.value.t !== 'map') return null
  const fmt = mapGet(outer.value, 'fmt')
  const attStmt = mapGet(outer.value, 'attStmt')
  const authDataValue = mapGet(outer.value, 'authData')
  if (!fmt || fmt.t !== 'text' || !attStmt || !authDataValue || authDataValue.t !== 'bytes') return null
  const authData = authDataValue.v as Buffer
  if (authData.length < 37) return null
  const flags = authData[32]
  if (!(flags & 0x40)) return null
  let at = 37
  if (authData.length < at + 18) return null
  const credIdLength = (authData[at + 16] << 8) | authData[at + 17]
  at += 18
  if (authData.length < at + credIdLength) return null
  at += credIdLength
  let cose: { value: CborValue; end: number }
  try {
    cose = readCbor(authData, at, 16)
  } catch {
    return null
  }
  if (cose.value.t !== 'map') return null
  const key = parseCoseKey(cose.value)
  if (!key) return null
  at = cose.end
  if (flags & 0x80) {
    let extensions: { value: CborValue; end: number }
    try {
      extensions = readCbor(authData, at, 16)
    } catch {
      return null
    }
    if (extensions.end !== authData.length || extensions.value.t !== 'map') return null
  } else if (at !== authData.length) return null
  return { authData, key }
}

// ---------------------------------------------------------------------------
// Answers from the extension (webauthn/json/value_conversions.cc, in its exact order and wording)
// ---------------------------------------------------------------------------

const bad = (field: string): never => {
  throw new Error(`Invalid responseJson: field missing or invalid: ${field}`)
}
const isDict = (v: unknown): v is Json => !!v && typeof v === 'object' && !Array.isArray(v)
const findString = (dict: Json, key: string): string | undefined => (typeof dict[key] === 'string' ? (dict[key] as string) : undefined)
const findBool = (dict: Json, key: string): boolean | undefined => (typeof dict[key] === 'boolean' ? (dict[key] as boolean) : undefined)
const findInt = (dict: Json, key: string): number | undefined => (typeof dict[key] === 'number' && Number.isInteger(dict[key]) && Math.abs(dict[key] as number) <= 0x7fffffff ? (dict[key] as number) : undefined)
const findDict = (dict: Json, key: string): Json | undefined => (isDict(dict[key]) ? (dict[key] as Json) : undefined)
const decodeKey = (dict: Json, key: string): Buffer | null => (typeof dict[key] === 'string' ? fromB64u(dict[key]) : null)
/** Chromium's Base64UrlDecodeOptionalStringKey: absent is fine, null or junk is not. */
const decodeOptionalKey = (dict: Json, key: string): { ok: boolean; value?: Buffer } => {
  if (!(key in dict) || dict[key] === undefined) return { ok: true }
  const value = decodeKey(dict, key)
  return value ? { ok: true, value } : { ok: false }
}

const RESPONSE_TRANSPORTS = ['usb', 'nfc', 'ble', 'hybrid', 'internal']

interface CommonChecked {
  id: string
  rawId: Buffer
  attachment: string | null
  response: Json
}
function checkCommon(parsed: unknown, forCreate: boolean): CommonChecked {
  if (!isDict(parsed)) throw new Error('Invalid responseJson: value is not a dict')
  if (findString(parsed, 'type') !== 'public-key') bad('type')
  const id = findString(parsed, 'id')
  if (id === undefined) bad('id')
  const rawId = decodeKey(parsed, 'rawId')
  if (!rawId) bad('rawId')
  let attachment: string | null = null
  if ('authenticatorAttachment' in parsed && parsed.authenticatorAttachment !== undefined) {
    const a = parsed.authenticatorAttachment
    if (a !== 'platform' && a !== 'cross-platform') bad('authenticatorAttachment')
    attachment = a as string
  }
  const response = findDict(parsed, 'response')
  if (!response) bad('response')
  void forCreate
  return { id: id!, rawId: rawId!, attachment, response: response! }
}

function parsePrfResults(results: Json): { first: Buffer; second?: Buffer } | null {
  const first = decodeKey(results, 'first')
  if (!first || first.length !== 32) return null
  const second = decodeOptionalKey(results, 'second')
  if (!second.ok || (second.value && second.value.length !== 32)) return null
  return { first, ...(second.value ? { second: second.value } : {}) }
}
function checkCmtgKey(results: Json): { cmtgKey: string; signature: string } | undefined {
  const cmtg = findDict(results, 'cmtgKey')
  if (!cmtg) return undefined
  const key = decodeKey(cmtg, 'cmtgKey')
  if (!key) bad('cmtgKey.cmtgKey')
  const signature = decodeKey(cmtg, 'signature')
  if (!signature) bad('cmtgKey.signature')
  return { cmtgKey: toB64u(key!), signature: toB64u(signature!) }
}

function validateCreateResponse(parsed: unknown): Json {
  const { id, rawId, attachment, response } = checkCommon(parsed, true)
  const attestationBytes = decodeKey(response, 'attestationObject')
  if (!attestationBytes) bad('attestationObject')
  const fields = parseAttestation(attestationBytes!)
  if (!fields) bad('attestationObject')
  const algorithm = findInt(response, 'publicKeyAlgorithm')
  if (algorithm === undefined || algorithm !== fields!.key.algorithm) bad('publicKeyAlgorithm')
  const authenticatorData = decodeKey(response, 'authenticatorData')
  if (!authenticatorData || !authenticatorData.equals(fields!.authData)) bad('authenticatorData')
  const publicKey = decodeOptionalKey(response, 'publicKey')
  if (!publicKey.ok) bad('publicKey')
  if ((algorithm === -7 || algorithm === -8) && !publicKey.value) bad('publicKey')
  if (fields!.key.der && publicKey.value && !publicKey.value.equals(fields!.key.der)) bad('publicKey')
  const clientData = decodeKey(response, 'clientDataJSON')
  const transportsList = Array.isArray(response.transports) ? (response.transports as unknown[]) : null
  if (!transportsList) bad('transports')
  const transports = [...new Set(transportsList!.filter((t): t is string => typeof t === 'string' && RESPONSE_TRANSPORTS.includes(t)))].sort()
  const results = findDict(parsed as Json, 'clientExtensionResults')
  if (!results) bad('clientExtensionResults')
  const ext: Json = {}
  const credBlob = findBool(results!, 'credBlob')
  if (credBlob !== undefined) ext.credBlob = credBlob
  const credProps = findDict(results!, 'credProps')
  if (credProps) {
    const rk = findBool(credProps, 'rk')
    ext.credProps = rk === undefined ? {} : { rk }
  }
  const hmac = findBool(results!, 'hmacCreateSecret')
  if (hmac !== undefined) ext.hmacCreateSecret = hmac
  const largeBlob = findDict(results!, 'largeBlob')
  if (largeBlob) {
    const supported = findBool(largeBlob, 'supported')
    if (supported === undefined) bad('largeBlob')
    ext.largeBlob = { supported }
  }
  const prf = findDict(results!, 'prf')
  if (prf) {
    const enabled = findBool(prf, 'enabled')
    if (enabled === undefined) bad('prf')
    const out: Json = { enabled }
    const prfResults = findDict(prf, 'results')
    if (prfResults) {
      const values = parsePrfResults(prfResults)
      if (!values) bad('prf')
      out.results = { first: toB64u(values!.first), ...(values!.second ? { second: toB64u(values!.second) } : {}) }
    }
    ext.prf = out
  }
  const cmtg = checkCmtgKey(results!)
  if (cmtg) ext.cmtgKey = cmtg
  return {
    id,
    rawId: toB64u(rawId),
    attachment,
    clientDataJSON: clientData ? toB64u(clientData) : '',
    attestationObject: toB64u(attestationBytes!),
    authenticatorData: toB64u(fields!.authData),
    publicKey: publicKey.value !== undefined ? toB64u(publicKey.value) : null,
    publicKeyAlgorithm: algorithm,
    transports,
    ext
  }
}

function validateGetResponse(parsed: unknown): Json {
  const { id, rawId, attachment, response } = checkCommon(parsed, false)
  const clientData = decodeKey(response, 'clientDataJSON')
  const authenticatorData = decodeKey(response, 'authenticatorData')
  if (!authenticatorData) bad('authenticatorData')
  const signature = decodeKey(response, 'signature')
  if (!signature) bad('signature')
  const userHandle = decodeOptionalKey(response, 'userHandle')
  if (!userHandle.ok) bad('userHandle')
  const results = findDict(parsed as Json, 'clientExtensionResults')
  if (!results) bad('clientExtensionResults')
  const ext: Json = {}
  const appid = findBool(results!, 'appid')
  if (appid !== undefined) ext.appid = appid
  if ('getCredBlob' in results! && results!.getCredBlob !== undefined) {
    const blob = decodeKey(results!, 'getCredBlob')
    if (!blob) bad('credBlob')
    ext.getCredBlob = toB64u(blob!)
  }
  const largeBlob = findDict(results!, 'largeBlob')
  if (largeBlob) {
    const out: Json = {}
    if ('blob' in largeBlob && largeBlob.blob !== undefined) {
      const blob = decodeKey(largeBlob, 'blob')
      if (!blob) bad('largeBlob')
      out.blob = toB64u(blob!)
    }
    const written = findBool(largeBlob, 'written')
    if (written !== undefined) out.written = written
    ext.largeBlob = out
  }
  const prf = findDict(results!, 'prf')
  if (prf) {
    const prfResults = findDict(prf, 'results')
    if (prfResults) {
      const values = parsePrfResults(prfResults)
      if (!values) bad('prf')
      ext.prf = { results: { first: toB64u(values!.first), ...(values!.second ? { second: toB64u(values!.second) } : {}) } }
    }
  }
  const cmtg = checkCmtgKey(results!)
  if (cmtg) ext.cmtgKey = cmtg
  return {
    id,
    rawId: toB64u(rawId),
    attachment,
    clientDataJSON: clientData ? toB64u(clientData) : '',
    authenticatorData: toB64u(authenticatorData!),
    signature: toB64u(signature!),
    userHandle: userHandle.value && userHandle.value.length ? toB64u(userHandle.value) : null,
    ext
  }
}

// ---------------------------------------------------------------------------
// RP ID validation (webauthn security_utils.cc + remote_validation.cc), with Blink's wording for each outcome
// ---------------------------------------------------------------------------

const RP_BASE = 'The relying party ID is not a registrable domain suffix of, nor equal to the current domain.'
const securityError = (message: string): { ok: false; name: string; message: string } => ({ ok: false, name: 'SecurityError', message })

const isIpHost = (host: string): boolean => /^(\d{1,3}\.){3}\d{1,3}$/.test(host) || host.startsWith('[')
const isLocalHost = (host: string): boolean => host === 'localhost' || host.endsWith('.localhost') || host === '127.0.0.1' || host === '[::1]'

async function validateRpId(ses: Electron.Session, origin: URL, rpId: string, signal: AbortSignal): Promise<{ ok: false; name: string; message: string } | null> {
  if (origin.protocol !== 'https:' && origin.protocol !== 'http:') {
    return securityError(
      "Public-key credentials are only available to HTTPS origins with valid certificates, HTTP origins that fall under 'localhost', or pages served from an extension. See https://chromium.googlesource.com/chromium/src/+/main/content/browser/webauth/origins.md for details"
    )
  }
  const host = origin.hostname
  if (isIpHost(host) || (origin.protocol === 'http:' && !isLocalHost(host))) return securityError('This is an invalid domain.')
  if (rpId && host === rpId) return null
  if (rpId && host.endsWith(`.${rpId}`)) return isRpSuffix(host, rpId) ? null : securityError(RP_BASE)
  // Not a suffix: Chromium fetches https://<rpId>/.well-known/webauthn and takes a listed matching origin.
  if (!/^[A-Za-z0-9._-]+$/.test(rpId)) return securityError(RP_BASE)
  let target: string
  try {
    const parsed = new URL(`https://${rpId}/`)
    target = parsed.hostname
    if (isIpHost(target) || parsed.port) return securityError(RP_BASE)
  } catch {
    return securityError(RP_BASE)
  }
  const failed = securityError(`${RP_BASE} Subsequently, an attempt to fetch the .well-known/webauthn resource of the claimed RP ID failed.`)
  const parseError = securityError(`${RP_BASE} Subsequently, fetching the .well-known/webauthn resource of the claimed RP ID resulted in a JSON parse error.`)
  try {
    const response = await ses.fetch(`https://${target}/.well-known/webauthn`, { credentials: 'omit', cache: 'no-store', signal: AbortSignal.any([signal, AbortSignal.timeout(10000)]) })
    if (!response.ok) return failed
    const mime = (response.headers.get('content-type') ?? '').split(';')[0].trim().toLowerCase()
    if (mime !== 'application/json') {
      return securityError(`${RP_BASE} Subsequently, the .well-known/webauthn resource of the claimed RP ID had the wrong content-type. (It should be application/json.)`)
    }
    const body = await response.text()
    if (body.length > 1 << 18) return failed
    let json: unknown
    try {
      json = JSON.parse(body)
    } catch {
      return parseError
    }
    if (!isDict(json) || !Array.isArray(json.origins)) return parseError
    const labels = new Set<string>()
    let hitLimits = false
    for (const entry of json.origins) {
      if (typeof entry !== 'string') return parseError
      let listed: URL
      try {
        listed = new URL(entry)
      } catch {
        continue
      }
      const domain = registrableDomain(listed.href)
      if (!domain || !domain.includes('.')) continue
      const label = domain.split('.')[0]
      if (!labels.has(label)) {
        if (labels.size >= 5) {
          hitLimits = true
          continue
        }
        labels.add(label)
      }
      if (listed.origin === origin.origin) return null
    }
    return securityError(
      `${RP_BASE} Subsequently, fetching the .well-known/webauthn resource of the claimed RP ID was successful, but no listed origin matched the caller.${hitLimits ? ' Note that a match may have been found but the limit on the number of eTLD+1 labels was reached, causing some entries to be ignored.' : ''}`
    )
  } catch {
    return failed
  }
}

/** ValidateAppIdExtension: the `appid`/`appidExclude` URL as Chrome takes one, or null for "This is an invalid domain.". */
function validateAppId(appid: string, origin: URL): string | null {
  if (appid === '') appid = origin.origin
  let url: URL
  try {
    url = new URL(appid)
  } catch {
    return null
  }
  if (url.protocol !== 'https:' || origin.protocol !== 'https:') return null
  if (url.hostname === origin.hostname) return appid
  if (registrableDomain(url.href) === registrableDomain(origin.href)) return appid
  if ((origin.hostname === 'google.com' || origin.hostname.endsWith('.google.com')) && !url.hash && /^https:\/\/(www\.gstatic\.com|static\.corp\.gstatic\.com)\/securitykey\/(a\/google\.com\/)?origins\.json$/.test(url.href)) return appid
  return null
}

// ---------------------------------------------------------------------------
// The request as Chromium writes it for the extension (value_conversions.cc ToValue: sorted keys, clamped timeout)
// ---------------------------------------------------------------------------

const TRANSPORT_ORDER = ['usb', 'nfc', 'ble', 'hybrid', 'internal']
const clampTimeout = (ms: number): number => Math.max(180000, Math.min(72000000, Math.trunc(ms)))

const sortDeep = (v: unknown): unknown =>
  Array.isArray(v) ? v.map(sortDeep) : v && typeof v === 'object' ? Object.fromEntries(Object.keys(v as Json).sort().map((k) => [k, sortDeep((v as Json)[k])])) : v

/** The browser-side dedupe: by id bytes, transports merged only when both sides name some. */
function dedupeDescriptors(list: Descriptor[]): Descriptor[] {
  const byId = new Map<string, Descriptor>()
  for (const d of list) {
    const known = byId.get(d.id)
    if (!known) byId.set(d.id, { id: d.id, transports: [...d.transports] })
    else known.transports = known.transports.length && d.transports.length ? TRANSPORT_ORDER.filter((t) => known.transports.includes(t) || d.transports.includes(t)) : []
  }
  return [...byId.values()].sort((a, b) => Buffer.compare(Buffer.from(a.id, 'base64url'), Buffer.from(b.id, 'base64url')))
}
const descriptorValue = (d: Descriptor): Json => ({ type: 'public-key', id: d.id, ...(d.transports.length ? { transports: TRANSPORT_ORDER.filter((t) => d.transports.includes(t)) } : {}) })
const prfValue = (v: PrfValues): Json => ({ first: v.first, ...(v.second !== undefined ? { second: v.second } : {}) })

function createRequestValue(p: PageCreate, origin: URL, appidExclude: string | undefined): Json {
  const value: Json = {
    rp: { id: p.rp.id, name: p.rp.name },
    user: { id: p.user.id, name: p.user.name, displayName: p.user.displayName },
    challenge: p.challenge,
    pubKeyCredParams: p.params,
    excludeCredentials: dedupeDescriptors(p.excludeCredentials).map(descriptorValue),
    attestation: p.attestation
  }
  if (p.selection) {
    value.authenticatorSelection = {
      ...(p.selection.attachment ? { authenticatorAttachment: p.selection.attachment } : {}),
      residentKey: p.selection.residentKey,
      userVerification: p.selection.userVerification
    }
  }
  if (p.hints.length) value.hints = p.hints
  // Chrome 152 does not forward attestationFormats to the proxy.
  if (p.timeout !== undefined) value.timeout = clampTimeout(p.timeout)
  const extensions: Json = {}
  if (p.ext.hmacCreateSecret) extensions.hmacCreateSecret = true
  if (p.ext.protectionPolicy) {
    extensions.credentialProtectionPolicy = p.ext.protectionPolicy
    extensions.enforceCredentialProtectionPolicy = !!p.ext.enforceProtectionPolicy
  }
  if (appidExclude !== undefined) extensions.appIdExclude = appidExclude
  if (p.ext.credProps) extensions.credProps = true
  if (p.ext.largeBlobSupport) extensions.largeBlob = { support: p.ext.largeBlobSupport }
  if (p.ext.credBlob !== undefined) extensions.credBlob = p.ext.credBlob
  if (p.ext.minPinLength) extensions.minPinLength = true
  extensions.remoteDesktopClientOverride = { origin: origin.origin, sameOriginWithAncestors: true }
  if (p.ext.prfEnable) extensions.prf = p.ext.prfEval ? { eval: prfValue(p.ext.prfEval) } : {}
  if (p.ext.cmtgKey) extensions.cmtgKey = true
  if (p.ext.payment) extensions.payment = { isPayment: true }
  value.extensions = extensions
  return value
}

function getRequestValue(p: PageGet, origin: URL, appid: string | undefined): Json {
  const value: Json = {
    challenge: p.challenge,
    rpId: p.rpId,
    allowCredentials: dedupeDescriptors(p.allowCredentials).map(descriptorValue),
    userVerification: p.userVerification
  }
  if (p.hints.length) value.hints = p.hints
  if (p.timeout !== undefined) value.timeout = clampTimeout(p.timeout)
  const extensions: Json = {}
  if (appid !== undefined) extensions.appid = appid
  if (p.ext.getCredBlob) extensions.getCredBlob = true
  if (p.ext.largeBlobRead || p.ext.largeBlobWrite !== undefined) {
    extensions.largeBlob = { ...(p.ext.largeBlobRead ? { read: true } : {}), ...(p.ext.largeBlobWrite !== undefined ? { write: p.ext.largeBlobWrite } : {}) }
  }
  extensions.remoteDesktopClientOverride = { origin: origin.origin, sameOriginWithAncestors: true }
  if (p.ext.prfEval || p.ext.prfByCred?.length) {
    const prf: Json = {}
    if (p.ext.prfEval) prf.eval = prfValue(p.ext.prfEval)
    if (p.ext.prfByCred?.length) prf.evalByCredential = Object.fromEntries(p.ext.prfByCred.map((e) => [e.id, prfValue(e)]))
    extensions.prf = prf
  }
  if (p.ext.cmtgKey) extensions.cmtgKey = true
  value.extensions = extensions
  return value
}

// ---------------------------------------------------------------------------
// The service itself
// ---------------------------------------------------------------------------

const NOT_ALLOWED = 'The operation either timed out or was not allowed. See: https://www.w3.org/TR/webauthn-2/#sctn-privacy-considerations-client.'
const ABORTED: PageAnswer = { ok: false, name: 'AbortError', message: 'The operation was aborted.' }

const frameKeyOf = (wc: WebContents, frame: WebFrameMain | null | undefined): string => `${wc.id}:${frame?.routingId ?? 0}`

function release(state: ProxyState, pending: Pending, answer: PageAnswer): void {
  if (state.active.get(pending.frameKey) !== pending) return
  state.active.delete(pending.frameKey)
  if (pending.requestId === undefined) pending.validation.abort()
  pending.resolve?.(answer)
  pending.resolve = null
}

function finish(state: ProxyState, pending: Pending, answer: PageAnswer): void {
  if (pending.requestId !== undefined) state.pending.delete(pending.requestId)
  release(state, pending, answer)
}

/** Chrome still accepts the extension's reply after navigation, but only for an already dispatched request. */
const watched = new WeakSet<WebContents>()
function watchFrames(wc: WebContents): void {
  if (watched.has(wc)) return
  watched.add(wc)
  const { id, session } = wc
  const orphan = (routingId?: number): void => {
    const state = states.get(session)
    if (!state) return
    // Only the main frame can create or get credentials. A commit can replace its routing ID.
    if (routingId === undefined) {
      for (const p of state.active.values()) if (p.frameKey.startsWith(`${id}:`)) release(state, p, ABORTED)
    }
    const match = (frameKey: string): boolean => (routingId === undefined ? frameKey.startsWith(`${id}:`) : frameKey === `${id}:${routingId}`)
    for (const p of state.uvpaa.values()) if (p.resolve && match(p.frameKey)) p.resolve = null
  }
  wc.on('did-frame-navigate', (_e, _url, _code, _status, isMain, _pid, routingId) => orphan(isMain ? undefined : routingId))
  wc.on('render-process-gone', () => orphan())
  wc.once('destroyed', () => orphan())
}

async function proxyRequest(state: ProxyState, event: Electron.IpcMainInvokeEvent, kind: 'create' | 'get', payload: PageCreate | PageGet): Promise<PageAnswer> {
  const wc = event.sender
  const frame = event.senderFrame
  const frameKey = frameKeyOf(wc, frame)
  if (state.active.has(frameKey)) return { ok: false, name: 'OperationError', message: 'A request is already pending.' }
  let origin: URL
  try {
    origin = new URL(frame?.url || wc.getURL())
  } catch {
    return securityError('This is an invalid domain.')
  }
  // A related-origin lookup can still be in flight when the page aborts and immediately retries.
  watchFrames(wc)
  return new Promise<PageAnswer>((resolve) => {
    const pending: Pending = { kind, frameKey, token: payload.token, validation: new AbortController(), resolve }
    state.active.set(frameKey, pending)
    dispatchRequest(state, pending, origin, payload).catch(() => finish(state, pending, ABORTED))
  })
}

async function dispatchRequest(state: ProxyState, pending: Pending, origin: URL, payload: PageCreate | PageGet): Promise<void> {
  const { kind } = pending
  const rpId = kind === 'create' ? (payload as PageCreate).rp.id : (payload as PageGet).rpId
  const rpError = await validateRpId(state.api.ses, origin, rpId, pending.validation.signal)
  if (state.active.get(pending.frameKey) !== pending || !state.attached) return
  if (rpError) return finish(state, pending, rpError)
  // The appid extensions are checked after the RP ID, before the request reaches the extension.
  let appid: string | undefined
  const asked = kind === 'create' ? (payload as PageCreate).ext.appidExclude : (payload as PageGet).ext.appid
  if (asked !== undefined) {
    const valid = validateAppId(asked, origin)
    if (valid === null) return finish(state, pending, securityError('This is an invalid domain.'))
    appid = valid
  }
  if (kind === 'get' && payload.mediation === 'conditional') return finish(state, pending, { ok: false, name: 'NotAllowedError', message: NOT_ALLOWED })
  const requestId = randomInt(1, 2147483647)
  const value = kind === 'create' ? createRequestValue(payload as PageCreate, origin, appid) : getRequestValue(payload as PageGet, origin, appid)
  const requestDetailsJson = JSON.stringify(sortDeep(value))
  pending.requestId = requestId
  state.pending.set(requestId, pending)
  state.api.send(state.attached, kind === 'create' ? 'webAuthenticationProxy.onCreateRequest' : 'webAuthenticationProxy.onGetRequest', { requestId, requestDetailsJson })
}

function proxyUvpaa(state: ProxyState, event: Electron.IpcMainInvokeEvent): Promise<PageAnswer> {
  const requestId = randomInt(1, 2147483647)
  watchFrames(event.sender)
  return new Promise<PageAnswer>((resolve) => {
    state.uvpaa.set(requestId, { resolve, frameKey: frameKeyOf(event.sender, event.senderFrame) })
    state.api.send(state.attached!, 'webAuthenticationProxy.onIsUvpaaRequest', { requestId })
  })
}

/** The vault's answer reshaped to the one form the page builds a credential from. */
function vaultData(kind: 'create' | 'get', result: PasskeyIpcResult, credProps: boolean): PageAnswer {
  if (!result.ok) return result
  const data = result.data as Json
  if (kind === 'create') return { ok: true, data: { ...data, attachment: 'platform', transports: ['internal'], ext: credProps ? { credProps: { rk: true } } : {} } }
  return { ok: true, data: { ...data, attachment: 'platform', userHandle: (data.userHandle as string) || null, ext: {} } }
}

async function handleOp(event: Electron.IpcMainInvokeEvent, op: string, payload: Json): Promise<PageAnswer | Json> {
  const state = states.get(event.sender.session)
  const vault = !isolatedTestVault && await vaultAvailable()
  const attached = !!state?.attached
  if (isolatedTestVault && !attached && (op === 'state' || op === 'uvpaa')) return { unavailable: true }
  if (op === 'state') return { proxied: attached, vault }
  if (op === 'uvpaa') return attached ? proxyUvpaa(state!, event) : { proxied: false, vault }
  if (op !== 'create' && op !== 'get') throw new Error(`Unknown WebAuthn op: ${op}`)
  if (!event.senderFrame || event.senderFrame.detached || event.senderFrame !== event.sender.mainFrame) return securityError('This is an invalid frame.')
  if (attached) return proxyRequest(state!, event, op, payload as unknown as PageCreate | PageGet)
  // The native fallback can still prompt for a real authenticator when the test vault is off.
  if (isolatedTestVault) return { ok: false, name: 'NotAllowedError', message: NOT_ALLOWED }
  if (!vault) return { native: true }
  const p = payload as unknown as PageCreate & PageGet
  if (op === 'create') {
    const result = await handlePasskeyCreate(event.sender, event.senderFrame, {
      requestId: p.token,
      challenge: p.challenge,
      rp: { id: p.rp.id, name: p.rp.name },
      user: p.user,
      pubKeyCredParams: p.params,
      excludeCredentials: p.excludeCredentials.map((d) => ({ id: d.id, type: 'public-key' }))
    })
    return vaultData('create', result, !!p.ext.credProps)
  }
  const result = await handlePasskeyGet(event.sender, event.senderFrame, {
    requestId: p.token,
    challenge: p.challenge,
    rpId: p.rpId,
    mediation: p.mediation,
    allowCredentials: p.allowCredentials.map((d) => ({ id: d.id, type: 'public-key' }))
  })
  return vaultData('get', result, false)
}

function handleAbort(event: Electron.IpcMainEvent, token: unknown): void {
  if (typeof token !== 'string' || !token || !event.senderFrame || event.senderFrame !== event.sender.mainFrame) return
  const state = states.get(event.sender.session)
  const pending = state?.active.get(frameKeyOf(event.sender, event.senderFrame))
  if (state && pending?.token === token) {
    finish(state, pending, ABORTED)
    if (state.attached && pending.requestId !== undefined) state.api.send(state.attached, 'webAuthenticationProxy.onRequestCanceled', pending.requestId)
    return
  }
  abortPasskeyRequest(event.sender, token)
}

let ipcReady = false
function setupIpc(): void {
  if (ipcReady) return
  ipcReady = true
  ipcMain.handle('webauthn-op', (event, op: string, payload: Json) => handleOp(event, op, payload ?? {}))
  ipcMain.on('webauthn-abort', (event, token: unknown) => handleAbort(event, token))
}

// ---------------------------------------------------------------------------
// The extension's half
// ---------------------------------------------------------------------------

export function setupWebAuthnProxy(api: ExtApi): void {
  setupIpc()
  const state: ProxyState = { api, attached: null, active: new Map(), pending: new Map(), uvpaa: new Map() }
  states.set(api.ses, state)

  const detach = (): void => {
    state.attached = null
    for (const pending of state.active.values()) release(state, pending, ABORTED)
    state.pending.clear()
    for (const [requestId, waiting] of [...state.uvpaa]) {
      state.uvpaa.delete(requestId)
      waiting.resolve?.({ ok: true, value: false })
    }
  }

  api.handle('webAuthenticationProxy.attach', ({ extension }) => {
    if (state.attached && state.attached !== extension.id) throw new Error('Another extension is already attached')
    state.attached = extension.id
  })
  api.handle('webAuthenticationProxy.detach', ({ extension }) => {
    if (state.attached === extension.id) detach()
  })
  const unloaded = (_e: Electron.Event, extension: Electron.Extension): void => {
    if (state.attached === extension.id) detach()
  }
  api.ses.extensions.on('extension-unloaded', unloaded)

  const complete = (extensionId: string, kind: 'create' | 'get', details: { requestId?: unknown; responseJson?: unknown; error?: { name?: unknown; message?: unknown } }): void => {
    if (state.attached !== extensionId) throw new Error('Invalid sender')
    const pending = typeof details?.requestId === 'number' ? state.pending.get(details.requestId) : undefined
    if (!pending || pending.kind !== kind) throw new Error('Invalid requestId')
    if (details.error) {
      finish(state, pending, { ok: false, name: String(details.error.name), message: String(details.error.message) })
      return
    }
    // A bad answer leaves the request pending, as Chromium's service does.
    if (typeof details.responseJson !== 'string') throw new Error(`Missing ${kind === 'create' ? 'CreateResponseDetails' : 'GetResponseDetails'}.responseJson`)
    let parsed: unknown
    try {
      parsed = JSON.parse(details.responseJson)
    } catch (err) {
      throw new Error(`Parsing responseJson failed: ${(err as Error).message}`)
    }
    const data = kind === 'create' ? validateCreateResponse(parsed) : validateGetResponse(parsed)
    finish(state, pending, { ok: true, data })
  }
  api.handle('webAuthenticationProxy.completeCreateRequest', ({ extension }, details) => complete(extension.id, 'create', details))
  api.handle('webAuthenticationProxy.completeGetRequest', ({ extension }, details) => complete(extension.id, 'get', details))
  api.handle('webAuthenticationProxy.completeIsUvpaaRequest', ({ extension }, details: { requestId?: unknown; isUvpaa?: unknown }) => {
    if (state.attached !== extension.id) throw new Error('Invalid sender')
    const waiting = typeof details?.requestId === 'number' ? state.uvpaa.get(details.requestId) : undefined
    if (!waiting) throw new Error('Invalid request id')
    state.uvpaa.delete(details.requestId as number)
    waiting.resolve?.({ ok: true, value: details.isUvpaa === true })
  })

  // A native app says a remote session began or ended by touching a file named after the extension, in a folder of
  // the user data directory Chromium watches once someone listens.
  let watcher: FSWatcher | null = null
  api.onDispose(() => {
    detach()
    api.ses.extensions.off('extension-unloaded', unloaded)
    if (states.get(api.ses) === state) states.delete(api.ses)
    watcher?.close()
  })
  const recent = new Map<string, number>()
  api.onListen('webAuthenticationProxy.onRemoteSessionStateChange', () => {
    if (watcher) return
    const dir = join(app.getPath('userData'), 'WebAuthenticationProxyRemoteSessionStateChange')
    try {
      mkdirSync(dir, { recursive: true })
      watcher = watch(dir, (_eventType, filename) => {
        if (!filename || !/^[a-p]{32}$/.test(filename) || !api.extension(filename)) return
        const now = Date.now()
        if (now - (recent.get(filename) ?? 0) < 300) return
        recent.set(filename, now)
        api.send(filename, 'webAuthenticationProxy.onRemoteSessionStateChange')
      })
    } catch (err) {
      console.warn(`WebAuthn remote session watcher not started: ${(err as Error).message}`)
    }
  })
}
