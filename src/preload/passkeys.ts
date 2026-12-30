import { contextBridge, ipcRenderer } from 'electron'
import { tabInit } from './tabInit'

/**
 * WebAuthn in pages: navigator.credentials.create/get and PublicKeyCredential's statics, as Chrome has them.
 *
 * Requests go to the browser over `webauthn-op`, where an extension attached with chrome.webAuthenticationProxy
 * answers them (src/main/extapi/webAuthnProxy.ts); with none attached they fall back to OpenArc's Touch ID vault
 * (src/main/passkeys.ts), and with the vault off to Electron's own WebAuthn. The page half below replicates Blink's
 * checks exactly — order, exception names, wording (bl_auth_container.cc, bl_type_converters.cc) — and leans on the
 * real Blink for what it can: calling the native method with an aborted signal runs Chromium's own WebIDL conversion
 * and raises its exact TypeErrors without ever starting a request.
 */
export function providePasskeys(): void {
  const isLocal = location.hostname === 'localhost' || location.hostname.endsWith('.localhost') || location.hostname === '127.0.0.1'
  if (location.protocol !== 'https:' && !isLocal) return

  const token = Math.random().toString(36).slice(2)
  const reqEv = `oa-pk-req-${token}`
  const replyEv = `oa-pk-res-${token}`
  const abortEv = `oa-pk-abort-${token}`

  window.addEventListener(reqEv, async (e) => {
    let id = ''
    let res: unknown
    try {
      const msg = JSON.parse(String((e as CustomEvent).detail)) as { id: string; op: string; payload: Record<string, unknown> }
      id = msg.id
      res = await ipcRenderer.invoke('webauthn-op', msg.op, { ...msg.payload, token: msg.id })
    } catch (err) {
      res = { ok: false, name: 'UnknownError', message: err instanceof Error ? err.message : String(err) }
    }
    window.dispatchEvent(new CustomEvent(replyEv, { detail: JSON.stringify({ id, res }) }))
  })

  window.addEventListener(abortEv, (e) => {
    try {
      const { id } = JSON.parse(String((e as CustomEvent).detail)) as { id?: string }
      ipcRenderer.send('webauthn-abort', id)
    } catch {
      /* ignore */
    }
  })

  contextBridge.executeInMainWorld({ func: installPasskeys, args: [reqEv, replyEv, abortEv, tabInit().passkeysEnabled] })
}

/** Runs in the page's main world; must be completely self-contained. */
function installPasskeys(reqEv: string, replyEv: string, abortEv: string, vaultEnabled: boolean): void {
  if (!navigator.credentials || typeof PublicKeyCredential === 'undefined') return
  /* eslint-disable @typescript-eslint/no-explicit-any */

  // --- helpers ---------------------------------------------------------------

  const bytes = (src: any): Uint8Array => (src instanceof ArrayBuffer ? new Uint8Array(src) : new Uint8Array(src.buffer, src.byteOffset, src.byteLength))
  const toB64u = (src: any): string => {
    const view = bytes(src)
    let bin = ''
    for (let i = 0; i < view.length; i++) bin += String.fromCharCode(view[i])
    return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
  }
  const fromB64u = (str: string): ArrayBuffer | null => {
    if (!/^[A-Za-z0-9_-]*$/.test(str) || str.length % 4 === 1) return null
    const pad = str.length % 4 === 0 ? '' : '='.repeat(4 - (str.length % 4))
    let bin: string
    try {
      bin = atob(str.replace(/-/g, '+').replace(/_/g, '/') + pad)
    } catch {
      return null
    }
    const out = new Uint8Array(bin.length)
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i)
    return out.buffer
  }
  const ab = (b64u: string): ArrayBuffer => fromB64u(b64u) ?? new ArrayBuffer(0)
  const dom = (name: string, message: string): DOMException => new DOMException(message, name)
  const toInt32 = (v: any): number => Number(v) | 0
  const toUint32 = (v: any): number => Number(v) >>> 0
  const allowsFeature = (feature: string): boolean => {
    try {
      return (document as any).featurePolicy.allowsFeature(feature)
    } catch {
      return true
    }
  }
  const validUrl = (v: string): boolean => {
    try {
      return !!new URL(v)
    } catch {
      return false
    }
  }

  // --- the line to the browser ----------------------------------------------

  let seq = 0
  const waiting = new Map<string, (res: any) => void>()
  window.addEventListener(replyEv, (e) => {
    let msg: { id: string; res: any }
    try {
      msg = JSON.parse(String((e as CustomEvent).detail))
    } catch {
      return
    }
    const give = waiting.get(msg.id)
    if (!give) return
    waiting.delete(msg.id)
    give(msg.res)
  })
  const callHost = (op: string, payload: Record<string, unknown>, token: string): Promise<any> =>
    new Promise((resolve) => {
      waiting.set(token, resolve)
      window.dispatchEvent(new CustomEvent(reqEv, { detail: JSON.stringify({ id: token, op, payload }) }))
    })
  const newToken = (): string => `pk-${++seq}-${Math.random().toString(36).slice(2, 8)}`

  // --- Blink's own argument conversion, borrowed through an aborted signal ----

  const origCreate = navigator.credentials.create.bind(navigator.credentials)
  const origGet = navigator.credentials.get.bind(navigator.credentials)
  const origUvpaa = (PublicKeyCredential as any).isUserVerifyingPlatformAuthenticatorAvailable?.bind(PublicKeyCredential)
  const origConditional = (PublicKeyCredential as any).isConditionalMediationAvailable?.bind(PublicKeyCredential)
  const origCaps = (PublicKeyCredential as any).getClientCapabilities?.bind(PublicKeyCredential)

  /** Runs Chromium's WebIDL conversion of the options and throws its exact TypeError; the aborted signal keeps Blink from going further. */
  const probe = async (kind: 'create' | 'get', options: any): Promise<void> => {
    const marker = dom('AbortError', 'oa-probe')
    try {
      await (kind === 'create' ? origCreate : origGet)({ ...(options ?? {}), signal: AbortSignal.abort(marker) } as any)
    } catch (err) {
      if (err !== marker) throw err
    }
  }

  // --- building what the page gets back ---------------------------------------

  const define = (target: any, members: Record<string, unknown>): void => {
    for (const [key, value] of Object.entries(members)) Object.defineProperty(target, key, { value, enumerable: true, configurable: true, writable: true })
  }

  const createExtOutputs = (ext: any, json: boolean): any => {
    const out: any = {}
    if ('hmacCreateSecret' in ext) out.hmacCreateSecret = ext.hmacCreateSecret
    if (ext.credProps) out.credProps = 'rk' in ext.credProps ? { rk: ext.credProps.rk } : {}
    if ('credBlob' in ext) out.credBlob = ext.credBlob
    if (ext.largeBlob) out.largeBlob = { supported: ext.largeBlob.supported }
    if (ext.prf) {
      out.prf = { enabled: ext.prf.enabled }
      if (ext.prf.results) out.prf.results = { first: json ? ext.prf.results.first : ab(ext.prf.results.first), ...('second' in ext.prf.results ? { second: json ? ext.prf.results.second : ab(ext.prf.results.second) } : {}) }
    }
    if (ext.cmtgKey) out.cmtgKey = { cmtgKey: json ? ext.cmtgKey.cmtgKey : ab(ext.cmtgKey.cmtgKey), signature: json ? ext.cmtgKey.signature : ab(ext.cmtgKey.signature) }
    return out
  }
  const getExtOutputs = (ext: any, json: boolean): any => {
    const out: any = {}
    if ('appid' in ext) out.appid = ext.appid
    if (ext.largeBlob) {
      out.largeBlob = {}
      if ('blob' in ext.largeBlob) out.largeBlob.blob = json ? ext.largeBlob.blob : ab(ext.largeBlob.blob)
      if ('written' in ext.largeBlob) out.largeBlob.written = ext.largeBlob.written
    }
    if ('getCredBlob' in ext) out.getCredBlob = json ? ext.getCredBlob : ab(ext.getCredBlob)
    if (ext.prf?.results) out.prf = { results: { first: json ? ext.prf.results.first : ab(ext.prf.results.first), ...('second' in ext.prf.results ? { second: json ? ext.prf.results.second : ab(ext.prf.results.second) } : {}) } }
    if (ext.cmtgKey) out.cmtgKey = { cmtgKey: json ? ext.cmtgKey.cmtgKey : ab(ext.cmtgKey.cmtgKey), signature: json ? ext.cmtgKey.signature : ab(ext.cmtgKey.signature) }
    return out
  }

  const buildCreateCredential = (data: any): any => {
    const rawId = ab(data.rawId)
    const clientDataJSON = ab(data.clientDataJSON)
    const attestationObject = ab(data.attestationObject)
    const authenticatorData = ab(data.authenticatorData)
    const publicKey = data.publicKey === null || data.publicKey === undefined ? null : ab(data.publicKey)
    const transports: string[] = (data.transports ?? []).slice()
    const ext = data.ext ?? {}
    const response = Object.create(typeof AuthenticatorAttestationResponse !== 'undefined' ? AuthenticatorAttestationResponse.prototype : Object.prototype)
    define(response, {
      clientDataJSON,
      attestationObject,
      getTransports: () => transports.slice(),
      getAuthenticatorData: () => authenticatorData.slice(0),
      getPublicKey: () => (publicKey ? publicKey.slice(0) : null),
      getPublicKeyAlgorithm: () => data.publicKeyAlgorithm
    })
    const cred = Object.create(PublicKeyCredential.prototype)
    define(cred, {
      id: data.id,
      rawId,
      type: 'public-key',
      authenticatorAttachment: data.attachment ?? null,
      response,
      getClientExtensionResults: () => createExtOutputs(ext, false),
      toJSON: () => ({
        id: data.id,
        rawId: data.rawId,
        response: {
          clientDataJSON: data.clientDataJSON,
          authenticatorData: data.authenticatorData,
          transports: transports.slice(),
          ...(data.publicKey !== null && data.publicKey !== undefined ? { publicKey: data.publicKey } : {}),
          publicKeyAlgorithm: data.publicKeyAlgorithm,
          attestationObject: data.attestationObject
        },
        ...(data.attachment ? { authenticatorAttachment: data.attachment } : {}),
        clientExtensionResults: createExtOutputs(ext, true),
        type: 'public-key'
      })
    })
    return cred
  }

  const buildGetCredential = (data: any): any => {
    const rawId = ab(data.rawId)
    const clientDataJSON = ab(data.clientDataJSON)
    const authenticatorData = ab(data.authenticatorData)
    const signature = ab(data.signature)
    const userHandle = data.userHandle ? ab(data.userHandle) : null
    const ext = data.ext ?? {}
    const response = Object.create(typeof AuthenticatorAssertionResponse !== 'undefined' ? AuthenticatorAssertionResponse.prototype : Object.prototype)
    define(response, { clientDataJSON, authenticatorData, signature, userHandle })
    const cred = Object.create(PublicKeyCredential.prototype)
    define(cred, {
      id: data.id,
      rawId,
      type: 'public-key',
      authenticatorAttachment: data.attachment ?? null,
      response,
      getClientExtensionResults: () => getExtOutputs(ext, false),
      toJSON: () => ({
        id: data.id,
        rawId: data.rawId,
        response: {
          clientDataJSON: data.clientDataJSON,
          authenticatorData: data.authenticatorData,
          signature: data.signature,
          ...(data.userHandle ? { userHandle: data.userHandle } : {})
        },
        ...(data.attachment ? { authenticatorAttachment: data.attachment } : {}),
        clientExtensionResults: getExtOutputs(ext, true),
        type: 'public-key'
      })
    })
    return cred
  }

  /** Sends the request, keeps the signal wired as Blink does (reject with its reason, tell the browser), builds the answer. */
  const finishRequest = (kind: 'create' | 'get', payload: Record<string, unknown>, signal: AbortSignal | undefined, options: any): Promise<any> => {
    const token = newToken()
    const run = (async () => {
      const res = await callHost(kind, payload, token)
      if (res?.native) return kind === 'create' ? origCreate(options) : origGet(options)
      if (!res || typeof res.ok !== 'boolean') throw dom('NotAllowedError', 'The operation failed.')
      if (!res.ok) throw dom(res.name, res.message)
      return kind === 'create' ? buildCreateCredential(res.data) : buildGetCredential(res.data)
    })()
    if (!signal) return run
    return new Promise((resolve, reject) => {
      let settled = false
      const onAbort = (): void => {
        if (settled) return
        settled = true
        window.dispatchEvent(new CustomEvent(abortEv, { detail: JSON.stringify({ id: token }) }))
        reject(signal.reason)
      }
      signal.addEventListener('abort', onAbort, { once: true })
      run.then(
        (value) => {
          if (settled) return
          settled = true
          signal.removeEventListener('abort', onAbort)
          resolve(value)
        },
        (err) => {
          if (settled) return
          settled = true
          signal.removeEventListener('abort', onAbort)
          reject(err)
        }
      )
    })
  }

  // --- conversion of what the page gave, as Blink's type converters do it -----

  const TRANSPORT_MAP: Record<string, string> = { usb: 'usb', nfc: 'nfc', ble: 'ble', cable: 'hybrid', hybrid: 'hybrid', internal: 'internal' }
  const DEFAULT_TRANSPORTS = ['usb', 'ble', 'nfc', 'hybrid', 'internal']
  const UV = ['required', 'preferred', 'discouraged']
  const descriptorsOut = (list: any[]): { id: string; transports: string[] }[] => {
    const out: { id: string; transports: string[] }[] = []
    for (const d of list) {
      if (String(d.type) !== 'public-key') continue
      const given: any[] | undefined = d.transports === undefined ? undefined : Array.from(d.transports)
      const mapped: string[] = []
      if (given) for (const t of given) if (TRANSPORT_MAP[String(t)]) mapped.push(TRANSPORT_MAP[String(t)])
      out.push({ id: toB64u(bytes(d.id)), transports: given && given.length ? mapped : DEFAULT_TRANSPORTS.slice() })
    }
    return out
  }
  const hintsOut = (hints: any): string[] => (hints === undefined ? [] : Array.from(hints as any[])).map(String).filter((h) => ['security-key', 'hybrid', 'client-device'].includes(h))
  const prfIn = (values: any): Record<string, unknown> => ({ first: toB64u(bytes(values.first)), ...(values.second !== undefined ? { second: toB64u(bytes(values.second)) } : {}) })

  // --- create ------------------------------------------------------------------

  const methods = {
    async create(options: any = undefined): Promise<any> {
      if (options !== undefined && options !== null && typeof options !== 'object' && typeof options !== 'function') return origCreate(options)
      await probe('create', options)
      const o = options ?? {}
      if (o.signal !== undefined && !(o.signal instanceof AbortSignal)) return origCreate({ signal: o.signal })
      if (o.signal?.aborted) throw o.signal.reason
      const has = (key: string): boolean => o[key] !== undefined
      if (has('publicKey') && !allowsFeature('publickey-credentials-create')) {
        throw dom('NotAllowedError', "The 'publickey-credentials-create' feature is not enabled in this document. Permissions Policy may be used to delegate Web Authentication capabilities to cross-origin child frames.")
      }
      const count = (has('password') ? 1 : 0) + (has('federated') ? 1 : 0) + (has('publicKey') ? 1 : 0)
      if (count !== 1) throw dom('NotSupportedError', "Only exactly one of 'password', 'federated', and 'publicKey' credential types are currently supported.")
      if (!has('publicKey')) return origCreate(options)
      const pk = o.publicKey
      const excludeList: any[] = pk.excludeCredentials ? Array.from(pk.excludeCredentials) : []
      if (excludeList.length > 64) throw dom('RangeError', 'The `excludeCredentials` attribute exceeds the maximum allowed size (64).')
      const ext = pk.extensions
      if (ext) {
        if (ext.appid !== undefined) {
          throw dom('NotSupportedError', "The 'appid' extension is only valid when requesting an assertion for a pre-existing credential that was registered using the legacy FIDO U2F API.")
        }
        if (ext.appidExclude !== undefined && ext.appidExclude !== '' && !validUrl(String(ext.appidExclude))) throw dom('SyntaxError', 'The `appidExclude` extension value is neither empty/null nor a valid URL.')
        if (ext.largeBlob) {
          if (ext.largeBlob.read !== undefined) throw dom('NotSupportedError', "The 'largeBlob' extension's 'read' parameter is only valid when requesting an assertion")
          if (ext.largeBlob.write !== undefined) throw dom('NotSupportedError', "The 'largeBlob' extension's 'write' parameter is only valid when requesting an assertion")
        }
        if (ext.prf?.evalByCredential !== undefined) throw dom('NotSupportedError', "The 'evalByCredential' field cannot be set when creating a credential.")
      }
      // The mojo conversion: what it refuses, defaults and drops.
      const policyValue = ext?.credentialProtectionPolicy
      if (policyValue !== undefined && !['userVerificationOptional', 'userVerificationOptionalWithCredentialIDList', 'userVerificationRequired'].includes(String(policyValue))) {
        throw dom('NotSupportedError', 'Required parameters missing in `options.publicKey`.')
      }
      const credParams: any[] = Array.from(pk.pubKeyCredParams)
      let params: { type: string; alg: number }[] = []
      if (!credParams.length) params = [{ type: 'public-key', alg: -7 }, { type: 'public-key', alg: -257 }]
      else for (const p of credParams) if (String(p.type) === 'public-key') params.push({ type: 'public-key', alg: toInt32(p.alg) })
      if (!params.length) throw dom('NotSupportedError', 'Required parameters missing in `options.publicKey`.')
      const userId = bytes(pk.user.id)
      if (userId.length > 64) throw new TypeError('User handle exceeds 64 bytes.')
      let selection: Record<string, unknown> | undefined
      if (pk.authenticatorSelection) {
        const s = pk.authenticatorSelection
        selection = {
          attachment: s.authenticatorAttachment === 'platform' || s.authenticatorAttachment === 'cross-platform' ? s.authenticatorAttachment : undefined,
          residentKey: ['discouraged', 'preferred', 'required'].includes(s.residentKey) ? s.residentKey : s.requireResidentKey ? 'required' : 'discouraged',
          userVerification: UV.includes(s.userVerification) ? s.userVerification : 'preferred'
        }
      }
      const mojoExt: Record<string, unknown> = {}
      if (ext) {
        if (ext.hmacCreateSecret !== undefined) mojoExt.hmacCreateSecret = !!ext.hmacCreateSecret
        if (policyValue !== undefined) {
          mojoExt.protectionPolicy = policyValue
          mojoExt.enforceProtectionPolicy = !!ext.enforceCredentialProtectionPolicy
        }
        if (ext.appidExclude !== undefined) mojoExt.appidExclude = String(ext.appidExclude)
        if (ext.credProps) mojoExt.credProps = true
        if (ext.largeBlob) mojoExt.largeBlobSupport = ['required', 'preferred'].includes(ext.largeBlob.support) ? ext.largeBlob.support : 'preferred'
        if (ext.credBlob !== undefined) mojoExt.credBlob = toB64u(bytes(ext.credBlob))
        if (ext.minPinLength) mojoExt.minPinLength = true
        if (ext.prf) {
          mojoExt.prfEnable = true
          if (ext.prf.eval) mojoExt.prfEval = prfIn(ext.prf.eval)
        }
        if (ext.cmtgKey) mojoExt.cmtgKey = true
        if (ext.payment?.isPayment) mojoExt.payment = true
      }
      const payload = {
        rp: { id: pk.rp.id !== undefined ? String(pk.rp.id) : location.hostname, name: String(pk.rp.name) },
        user: { id: toB64u(userId), name: String(pk.user.name), displayName: String(pk.user.displayName) },
        challenge: toB64u(bytes(pk.challenge)),
        params,
        excludeCredentials: descriptorsOut(excludeList),
        selection,
        hints: hintsOut(pk.hints),
        attestation: ['none', 'indirect', 'direct', 'enterprise'].includes(pk.attestation) ? pk.attestation : 'none',
        attestationFormats: (pk.attestationFormats === undefined ? [] : Array.from(pk.attestationFormats as any[])).map(String),
        timeout: pk.timeout !== undefined ? toUint32(pk.timeout) : undefined,
        mediation: o.mediation === 'conditional' ? 'conditional' : 'modal',
        ext: mojoExt
      }
      return finishRequest('create', payload, o.signal, options)
    },

    async get(options: any = undefined): Promise<any> {
      if (options !== undefined && options !== null && typeof options !== 'object' && typeof options !== 'function') return origGet(options)
      await probe('get', options)
      const o = options ?? {}
      if (o.signal !== undefined && !(o.signal instanceof AbortSignal)) return origGet({ signal: o.signal })
      if (o.signal?.aborted) throw o.signal.reason
      const has = (key: string): boolean => o[key] !== undefined
      const anyType = o.password === true || !!(o.federated && o.federated.providers && o.federated.providers.length) || has('publicKey') || has('otp') || has('identity')
      if (!anyType) throw dom('NotSupportedError', 'No credential type was specified in the request.')
      if (has('identity') || has('otp') || (has('federated') && !has('publicKey'))) return origGet(options)
      if (!has('publicKey')) {
        // Passwords: OpenArc stores none, so Chrome's silent answer.
        if (o.mediation === 'conditional') throw dom('NotSupportedError', 'Conditional mediation is not supported for this credential type')
        return null
      }
      if (!allowsFeature('publickey-credentials-get')) {
        throw dom('NotAllowedError', "The 'publickey-credentials-get' feature is not enabled in this document. Permissions Policy may be used to delegate Web Authentication capabilities to cross-origin child frames.")
      }
      const pk = o.publicKey
      const allowList: any[] = pk.allowCredentials ? Array.from(pk.allowCredentials) : []
      if (allowList.length > 64) throw dom('RangeError', 'The `allowCredentials` attribute exceeds the maximum allowed size (64).')
      const ext = pk.extensions
      if (ext) {
        if (ext.appid !== undefined && ext.appid !== '' && !validUrl(String(ext.appid))) throw dom('SyntaxError', 'The `appid` extension value is neither empty/null nor a valid URL')
        if (ext.credProps) throw dom('NotSupportedError', "The 'credProps' extension is only valid when creating a credential")
        if (ext.largeBlob) {
          if (ext.largeBlob.support !== undefined) throw dom('NotSupportedError', "The 'largeBlob' extension's 'support' parameter is only valid when creating a credential")
          if (ext.largeBlob.write !== undefined && bytes(ext.largeBlob.write).length > 2048) throw dom('NotSupportedError', "The 'largeBlob' extension's 'write' parameter exceeds the maximum allowed size (2kb)")
        }
        if (ext.prf) {
          if (ext.prf.evalByCredential !== undefined && !allowList.length) throw dom('NotSupportedError', "'prf' extension has 'evalByCredential' with an empty allow list")
          if (ext.prf.evalByCredential !== undefined) {
            const allowed = allowList.map((c) => toB64u(bytes(c.id)))
            for (const key of Object.keys(ext.prf.evalByCredential)) {
              const decoded = fromB64u(key)
              if (!decoded) throw dom('SyntaxError', "'prf' extension contains invalid base64url data in 'evalByCredential'")
              if (!decoded.byteLength) throw dom('SyntaxError', "'prf' extension contains an empty credential ID in 'evalByCredential'")
              if (!allowed.includes(toB64u(new Uint8Array(decoded)))) throw dom('SyntaxError', "'prf' extension contains 'evalByCredential' key that doesn't match any in allowedCredentials")
            }
          }
        }
      }
      const mojoExt: Record<string, unknown> = {}
      if (ext) {
        if (ext.appid !== undefined) mojoExt.appid = String(ext.appid)
        if (ext.getCredBlob) mojoExt.getCredBlob = true
        if (ext.largeBlob?.read === true) mojoExt.largeBlobRead = true
        if (ext.largeBlob?.write !== undefined) mojoExt.largeBlobWrite = toB64u(bytes(ext.largeBlob.write))
        if (ext.prf?.eval) mojoExt.prfEval = prfIn(ext.prf.eval)
        if (ext.prf?.evalByCredential !== undefined) {
          mojoExt.prfByCred = Object.entries(ext.prf.evalByCredential).map(([key, values]) => ({ id: toB64u(new Uint8Array(fromB64u(key)!)), ...prfIn(values) }))
        }
        if (ext.cmtgKey) mojoExt.cmtgKey = true
      }
      const payload = {
        rpId: pk.rpId !== undefined ? String(pk.rpId) : location.hostname,
        challenge: toB64u(bytes(pk.challenge)),
        allowCredentials: descriptorsOut(allowList),
        userVerification: UV.includes(pk.userVerification) ? pk.userVerification : 'preferred',
        hints: hintsOut(pk.hints),
        timeout: pk.timeout !== undefined ? toUint32(pk.timeout) : undefined,
        mediation: typeof o.mediation === 'string' ? o.mediation : 'optional',
        ext: mojoExt
      }
      return finishRequest('get', payload, o.signal, options)
    }
  }

  // --- the statics -------------------------------------------------------------

  const statics = {
    async isUserVerifyingPlatformAuthenticatorAvailable(): Promise<boolean> {
      const res = await callHost('uvpaa', {}, newToken())
      if (res && res.ok) return !!res.value
      if (res && res.proxied === false) return res.vault && vaultEnabled ? true : origUvpaa ? origUvpaa() : false
      return false
    },
    async isConditionalMediationAvailable(): Promise<boolean> {
      const res = await callHost('state', {}, newToken())
      if (res?.unavailable || res?.proxied) return false
      if (res?.vault && vaultEnabled) return false
      return origConditional ? origConditional() : false
    },
    async getClientCapabilities(): Promise<Record<string, boolean>> {
      const res = await callHost('uvpaa', {}, newToken())
      if (res?.unavailable) return {}
      if (res && res.ok) {
        return {
          conditionalCreate: true,
          conditionalGet: false,
          'extension:appid': true,
          'extension:appidExclude': true,
          'extension:cmtgKey': false,
          'extension:credBlob': true,
          'extension:credProps': true,
          'extension:credentialProtectionPolicy': true,
          'extension:crossDeviceFallbackUrl': false,
          'extension:enforceCredentialProtectionPolicy': true,
          'extension:getCredBlob': true,
          'extension:hmacCreateSecret': true,
          'extension:largeBlob': true,
          'extension:minPinLength': true,
          'extension:payment': true,
          'extension:prf': true,
          hybridTransport: true,
          immediateGet: true,
          passkeyPlatformAuthenticator: true,
          relatedOrigins: true,
          signalAllAcceptedCredentials: true,
          signalCurrentUserDetails: true,
          signalUnknownCredential: true,
          userVerifyingPlatformAuthenticator: !!res.value
        }
      }
      if (res && res.proxied === false && res.vault && vaultEnabled) {
        return {
          conditionalCreate: false,
          conditionalGet: false,
          hybridTransport: false,
          passkeyPlatformAuthenticator: true,
          userVerifyingPlatformAuthenticator: true,
          'extension:credProps': true
        }
      }
      return origCaps ? origCaps() : {}
    }
  }

  const credsProto = Object.getPrototypeOf(navigator.credentials)
  Object.defineProperty(credsProto, 'create', { configurable: true, writable: true, value: methods.create })
  Object.defineProperty(credsProto, 'get', { configurable: true, writable: true, value: methods.get })
  Object.defineProperty(PublicKeyCredential, 'isUserVerifyingPlatformAuthenticatorAvailable', { configurable: true, writable: true, value: statics.isUserVerifyingPlatformAuthenticatorAvailable })
  Object.defineProperty(PublicKeyCredential, 'isConditionalMediationAvailable', { configurable: true, writable: true, value: statics.isConditionalMediationAvailable })
  Object.defineProperty(PublicKeyCredential, 'getClientCapabilities', { configurable: true, writable: true, value: statics.getClientCapabilities })
  /* eslint-enable @typescript-eslint/no-explicit-any */
}
