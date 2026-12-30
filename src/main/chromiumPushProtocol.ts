// Chromium 156 wire formats under google_apis/gcm/protocol. Keep uint64 values
// lossless and never expose browser registration state to a page or extension.
import { randomBytes } from 'node:crypto'

export const product = 'com.openarc.browser'
export const checkinURL = 'https://android.clients.google.com/checkin'
export const registerURL = 'https://android.clients.google.com/c2dm/register3'
export const messagingHost = 'mtalk.google.com'
const endpointPrefix = 'https://fcm.googleapis.com/wp/'
const validToken = /^[a-zA-Z0-9:_-]{1,2048}$/
export const messageLimit = 64 * 1024
const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })

function numberBytes(n: bigint | number): Buffer {
  let value = BigInt(n)
  if (value < 0n || value > 0xffffffffffffffffn) throw Error('Invalid protobuf number')
  const bytes: number[] = []
  while (value > 127n) {
    bytes.push(Number(value & 127n) | 128)
    value >>= 7n
  }
  bytes.push(Number(value))
  return Buffer.from(bytes)
}

function field(tag: number, value: Buffer | string | number | bigint): Buffer {
  if (typeof value === 'number' || typeof value === 'bigint') return Buffer.concat([numberBytes(tag * 8), numberBytes(value)])
  const bytes = typeof value === 'string' ? Buffer.from(value) : value
  return Buffer.concat([numberBytes(tag * 8 + 2), numberBytes(bytes.length), bytes])
}

function fixed64(tag: number, value: bigint) {
  const bytes = Buffer.alloc(8)
  bytes.writeBigUInt64LE(value)
  return Buffer.concat([numberBytes(tag * 8 + 1), bytes])
}

type Fields = Map<number, (bigint | Buffer)[]>

function fields(input: Buffer): Fields {
  if (input.length > messageLimit) throw Error('Oversized push data')
  let offset = 0
  const read = () => {
    let value = 0n
    for (let shift = 0n; shift <= 63n && offset < input.length; shift += 7n) {
      const byte = input[offset++]
      if (shift === 63n && byte > 1) break
      value |= BigInt(byte & 127) << shift
      if (!(byte & 128)) return value
    }
    throw Error('Invalid push integer')
  }
  const result: Fields = new Map()
  let count = 0
  while (offset < input.length) {
    const key = read()
    if (++count > 2048 || key < 8n || key >= 0x100000000n) throw Error('Invalid push field')
    const tag = Number(key >> 3n)
    const type = Number(key & 7n)
    let value: bigint | Buffer
    if (type === 0) value = read()
    else {
      const size = type === 1 ? 8 : type === 2 ? Number(read()) : type === 5 ? 4 : -1
      if (size < 0 || size > input.length - offset) throw Error('Invalid push field size')
      value = type === 1 ? input.readBigUInt64LE(offset) : type === 5 ? BigInt(input.readUInt32LE(offset)) : input.subarray(offset, offset + size)
      offset += size
    }
    const list = result.get(tag)
    if (list) list.push(value)
    else result.set(tag, [value])
  }
  return result
}

function one(data: Fields, tag: number) {
  const list = data.get(tag)
  if (list && list.length !== 1) throw Error('Duplicate push field')
  return list?.[0]
}

function binary(data: Fields, tag: number) {
  const value = one(data, tag)
  if (typeof value === 'bigint') throw Error('Expected push bytes')
  return value
}

function text(data: Fields, tag: number) {
  const value = binary(data, tag)
  return value && decoder.decode(value)
}

function device(identity: string) {
  const bytes = Buffer.from(identity, 'base64url')
  if (bytes.length !== 16 || bytes.toString('base64url') !== identity) throw Error('Invalid browser registration')
  const id = bytes.readBigUInt64LE()
  const token = bytes.readBigUInt64LE(8)
  if (!id || !token) throw Error('Empty browser registration')
  return { id, token }
}

// Chromium's custom-build channel is 5. No account, device identifiers or cookies.
export function checkin(version: string, identity?: string): Buffer {
  const { id, token } = identity ? device(identity) : { id: 0n, token: 0n }
  const build = Buffer.concat([field(1, 2), field(2, version), field(3, 5)])
  return Buffer.concat([field(2, id), field(4, Buffer.concat([field(12, 3), field(13, build)])), fixed64(13, token), field(14, 3), field(22, 0)])
}

export function readCheckin(response: Buffer): string {
  const values = fields(response)
  const id = one(values, 7)
  const token = one(values, 8)
  if (typeof id !== 'bigint' || !id || typeof token !== 'bigint' || !token) throw Error('Missing browser registration')
  const bytes = Buffer.alloc(16)
  bytes.writeBigUInt64LE(id)
  bytes.writeBigUInt64LE(token, 8)
  return bytes.toString('base64url')
}

export function instanceID(): string {
  const bytes = randomBytes(8)
  bytes[0] = 0x70 | (bytes[0] & 15)
  return bytes.toString('base64url')
}

export function validInstance(value: unknown): value is string {
  if (typeof value !== 'string' || value.length !== 11) return false
  const bytes = Buffer.from(value, 'base64url')
  return bytes.length === 8 && bytes[0] >> 4 === 7 && bytes.toString('base64url') === value
}

export function subtype(origin: string, channel: string) {
  return 'wp:' + origin + '/#' + channel.toUpperCase().slice(0, -3) + '-V2'
}

export interface Binding {
  channel: string
  origin: string
  key: string
  instance: string
}

export function registration(identity: string, version: string, binding: Binding, remove: boolean) {
  const { id, token } = device(identity)
  const form = new URLSearchParams({
    app: product, 'X-subtype': subtype(binding.origin, binding.channel), device: id.toString(),
    scope: 'GCM', 'X-scope': 'GCM', gmsv: version.split('.')[0], appid: binding.instance, sender: binding.key
  })
  if (remove) form.set('delete', 'true')
  return { body: Buffer.from(form.toString()), authorization: 'AidLogin ' + id + ':' + token }
}

export function validEndpoint(value: string): boolean {
  return value.startsWith(endpointPrefix) && validToken.test(value.slice(endpointPrefix.length))
}

export function readRegistration(response: Buffer) {
  const result = decoder.decode(response).trim()
  if (!result.startsWith('token=') || !validToken.test(result.slice(6))) throw Error('Push registration rejected')
  return endpointPrefix + result.slice(6)
}

function frame(tag: number, parts: Buffer[]) {
  const message = Buffer.concat(parts)
  return Buffer.concat([Buffer.from([tag]), numberBytes(message.length), message])
}

export function login(identity: string, version: string, received: string[]) {
  const { id, token } = device(identity)
  const setting = Buffer.concat([field(1, 'new_vc'), field(2, '1')])
  const body = frame(2, [
    field(1, 'OpenArc-' + version), field(2, 'mcs.android.com'), field(3, id.toString()), field(4, id.toString()),
    field(5, token.toString()), field(6, 'android-' + id.toString(16)), field(8, setting),
    ...received.map(value => field(10, value)), field(12, 0), field(14, 1), field(16, 2), field(17, 1)
  ])
  return Buffer.concat([Buffer.from([41]), body])
}

export function heartbeat(stream: number, reply: boolean) {
  return frame(reply ? 1 : 0, [field(2, stream)])
}

export function acknowledge(stream: number) {
  return frame(7, [field(2, 1), field(3, ''), field(7, Buffer.concat([field(1, 13), field(2, '')])), field(10, stream)])
}

export function readLogin(body: Buffer) {
  const data = fields(body)
  if (text(data, 1) === undefined || data.has(3)) throw Error('Browser messaging login refused')
  const interval = binary(data, 7)
  const ms = interval && one(fields(interval), 3)
  return typeof ms === 'bigint' && ms >= 60000n && ms <= 1800000n ? Number(ms) : 15 * 60 * 1000
}

// Lengths, tags and the initial version may each span separate TLS reads.
export class Frames {
  private buffer = Buffer.alloc(0)
  private version = true

  read(chunk: Buffer) {
    const result: { tag: number; body: Buffer }[] = []
    if (chunk.length > 1024 * 1024) throw Error('Oversized push packet')
    const bytes = this.buffer.length ? Buffer.concat([this.buffer, chunk]) : chunk
    let i = 0
    if (this.version && bytes.length) {
      if (bytes[0] !== 38 && bytes[0] < 41) throw Error('Unsupported push version')
      this.version = false
      i++
    }
    while (i + 2 <= bytes.length) {
      let length = 0
      let offset = i + 1
      for (let n = 0; n < 3; n++) {
        if (offset === bytes.length) break
        const byte = bytes[offset++]
        length |= (byte & 127) << (7 * n)
        if (length > messageLimit || (n === 2 && byte >= 128)) throw Error('Oversized push frame')
        if (!(byte & 128)) break
      }
      if (bytes[offset - 1] >= 128 || offset + length > bytes.length) break
      result.push({ tag: bytes[i], body: bytes.subarray(offset, offset + length) })
      i = offset + length
    }
    this.buffer = Buffer.from(bytes.subarray(i))
    return result
  }
}

export function notification(body: Buffer, bindings: ReadonlyMap<string, Binding>) {
  const data = fields(body)
  if (text(data, 5) !== product || (one(data, 16) ?? 0n) !== 0n) return
  const app = new Map<string, string>()
  for (const item of data.get(7) ?? []) {
    if (typeof item === 'bigint') return
    const pair = fields(item)
    const key = text(pair, 1)
    const value = text(pair, 2)
    if (!key || value === undefined || app.has(key)) return
    app.set(key, value)
  }
  const binding = bindings.get(app.get('subtype') ?? '')
  const id = text(data, 9)
  if (!binding || !id || id.length > 1024 || text(data, 3) !== binding.key || (app.get('message_type') ?? 'gcm') !== 'gcm') return

  const payload = binary(data, 21)
  const encoding = app.get('content-encoding')
  const headers: Record<string, string> = {}
  if (app.has('_googRawData')) return
  if (!payload?.length) {
    if (app.has('content-encoding') || app.has('encryption') || app.has('crypto-key')) return
  } else if (payload.length > 12288) return
  else if (encoding === 'aes128gcm') headers.encoding = encoding
  else if ((!encoding || encoding === 'aesgcm') && app.get('encryption') && app.get('crypto-key')) {
    headers.encoding = 'aesgcm'
    headers.encryption = app.get('encryption')!
    headers.crypto_key = app.get('crypto-key')!
  } else return
  return { binding, id, data: payload?.length ? payload.toString('base64url') : undefined, headers }
}

export function validIdentity(value: string) {
  try {
    device(value)
    return true
  } catch {
    return false
  }
}

export function removalConfirmed(response: Buffer) {
  // For Instance ID deletion, Google acknowledges with a token field. Its
  // value need not be a usable registration and must never become an endpoint.
  const result = decoder.decode(response).trim()
  return result.startsWith('token=') && !result.includes('Error=')
}
