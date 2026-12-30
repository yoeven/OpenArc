// Chromium 156, google_apis/gcm/protocol/mcs.proto. One post-login tag 8
// DataMessageStanza. This adapter has no network, enrollment or login code.
const { default: Pbf } = require('pbf')
const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })

function readFields(bytes, fields, entries) {
  const reader = new Pbf(bytes)
  const values = new Map()
  reader.readFields(tag => {
    if (tag <= 0) throw Error('Invalid field')
    const more = tag === 7 && entries
    if (!more && !fields.includes(tag)) return
    if (reader.type !== 2 || values.has(tag)) throw Error('Invalid or duplicate field')
    const value = reader.readBytes()
    if (more) {
      const pair = readFields(value, [1, 2])
      const key = pair.get(1)
      if (!key || !pair.has(2) || entries.has(key)) throw Error('Invalid or duplicate app data')
      entries.set(key, pair.get(2))
    } else {
      values.set(tag, tag === 21 ? value : utf8.decode(value))
    }
  }, values)
  if (reader.pos !== bytes.length) throw Error('Truncated protobuf')
  return values
}

function decode(frame, product, registrations) {
  if (!(frame instanceof Uint8Array) || frame.length > 16384 || frame[0] !== 8 || !product) return
  try {
    const wire = new Pbf(frame)
    wire.pos = 1
    const body = wire.readBytes()
    if (wire.pos !== frame.length || !body.length) return
    const app = new Map()
    const fields = readFields(body, [3, 5, 9, 21], app)
    // Only the category registered with subtypes can route by subtype.
    // Resolve an exact, pre-existing profile registration, never a URL from the frame.
    if (fields.get(5) !== product || (app.get('message_type') ?? 'gcm') !== 'gcm') return
    const subtype = app.get('subtype')
    if (!subtype?.startsWith('wp:')) return
    const registration = registrations.get(subtype)
    const version = fields.get(9)
    if (!registration?.channelID || !fields.get(3) || registration.sender !== fields.get(3) || !version || version.length > 1024) return
    const headers = {}
    const message = { messageType: 'notification', channelID: registration.channelID, version, headers }
    const encoding = app.get('content-encoding')
    const data = fields.get(21)
    if (!data?.length && !encoding && !app.has('encryption') && !app.has('crypto-key') && !app.has('_googRawData')) return message
    if (!data?.length || app.has('_googRawData')) return
    if (encoding === 'aes128gcm') headers.encoding = encoding
    else if ((!encoding || encoding === 'aesgcm') && app.get('encryption') && app.get('crypto-key')) {
      headers.encoding = 'aesgcm'
      headers.encryption = app.get('encryption')
      headers.crypto_key = app.get('crypto-key')
    } else return
    message.data = Buffer.from(data).toString('base64url')
    return message
  } catch {
    return undefined
  }
}

module.exports = { decode }
