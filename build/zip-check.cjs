const { createHash } = require('node:crypto')
const { constants } = require('node:fs')
const { crc32, createInflateRaw } = require('node:zlib')

const kinds = { directory: constants.S_IFDIR, file: constants.S_IFREG, symlink: constants.S_IFLNK }

async function compareContents(packed, method, crc, item) {
  const mismatch = new Error('ZIP contents differ from the verified OpenArc app')
  if (item.type === 'directory') {
    if (packed.length || method || crc) throw mismatch
    return
  }
  const hash = createHash('sha256')
  let size = 0
  let checksum = 0
  function consume(bytes) {
    size += bytes.length
    if (size > item.size) throw mismatch
    hash.update(bytes)
    checksum = crc32(bytes, checksum)
  }
  if (method === 0) consume(packed)
  else {
    const stream = createInflateRaw({ chunkSize: 256 * 1024 })
    stream.end(packed)
    try {
      for await (const chunk of stream) consume(chunk)
    } catch {
      throw mismatch
    }
    if (stream.bytesWritten !== packed.length) throw mismatch
  }
  if (size !== item.size || checksum !== crc || hash.digest('hex') !== item.digest) throw mismatch
}

// The pinned builder writes a single, seekable Info-ZIP archive with -y -X.
// Require contiguous, matching local and central records with no extras or comments.
async function compareZip(data, expected) {
  const invalid = new Error('Invalid release ZIP structure or metadata')
  const end = data.length - 22
  if (end < 0 || data.readUInt32LE(end) !== 0x06054b50 || data.readUInt32LE(end + 4) || data.readUInt16LE(end + 20)) throw invalid
  const count = data.readUInt16LE(end + 10)
  const start = data.readUInt32LE(end + 16)
  if (!count || count !== expected.size || count !== data.readUInt16LE(end + 8) || start + data.readUInt32LE(end + 12) !== end) throw invalid
  const remaining = new Map(expected)
  let local = 0
  let central = start
  while (central < end) {
    if (central + 46 > end || local + 30 > start || data.readUInt32LE(central) !== 0x02014b50 ||
        data.readUInt32LE(local) !== 0x04034b50 || data.readUInt32LE(central + 42) !== local) throw invalid
    const header = data.subarray(central, central + 46)
    const method = header.readUInt16LE(10)
    const length = header.readUInt16LE(28)
    if (header[5] !== 3 || (method !== 0 && method !== 8) || header.readUInt16LE(6) !== (method ? 20 : 10) ||
        (header.readUInt16LE(8) & ~0x806) || header.readUInt16LE(36) > 1 ||
        header.readUInt16LE(30) || header.readUInt16LE(32) || header.readUInt16LE(34) ||
        !header.subarray(6, 32).equals(data.subarray(local + 4, local + 30))) throw invalid
    const name = data.subarray(central + 46, central + 46 + length)
    const path = name.toString('utf8')
    if (!name.equals(Buffer.from(path)) || !name.equals(data.subarray(local + 30, local + 30 + length))) throw invalid
    const directory = path.endsWith('/')
    const key = directory ? path.slice(0, -1) : path
    const item = remaining.get(key)
    if (!item || directory !== (item.type === 'directory')) throw new Error('Unexpected or duplicate release ZIP entry')
    remaining.delete(key)
    const attributes = (directory ? 16 : 0) | (item.mode & 0o200 ? 0 : 1)
    if (header.readUInt16LE(38) !== attributes || header.readUInt16LE(40) !== (kinds[item.type] | item.mode) ||
        header.readUInt32LE(24) !== item.size) throw new Error('ZIP mode, type or size differs from the verified OpenArc app')
    const payload = local + 30 + length
    local = payload + header.readUInt32LE(20)
    central += 46 + length
    if (central > end || local > start) throw invalid
    await compareContents(data.subarray(payload, local), method, header.readUInt32LE(16), item)
  }
  if (local !== start || remaining.size) throw invalid
}

module.exports = { compareZip }
