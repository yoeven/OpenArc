const { createHash } = require('node:crypto')
const { crc32, inflateSync } = require('node:zlib')

const signature = Buffer.from('89504e470d0a1a0a', 'hex')
const sizes = new Map([['ic04', 16], ['ic05', 32], ['ic07', 128], ['ic08', 256], ['ic09', 512], ['ic10', 1024], ['ic11', 32], ['ic12', 64], ['ic13', 256], ['ic14', 512]])

function isIcon(name) {
  return /^(?:build\/icon(?:-classic)?\.png|build\/icon\.icns|Contents\/Resources\/(?:(?:OpenArc|icon)\.icns|icon\.png)|out\/renderer\/assets\/icon(?:-[\w-]+)?\.png)$/.test(name)
}

function approvedExif(bytes, size) {
  // AppKit and sips write one big-endian EXIF directory containing only sRGB and the two pixel dimensions.
  const dimension = size.toString(16).padStart(8, '0')
  return bytes.length === 68 && bytes.toString('hex') === '4d4d002a00000008000187690004000000010000001a00000000' +
    '0003a00100030000000100010000a002000400000001' + dimension + 'a003000400000001' + dimension + '00000000'
}

function approvedPixels(chunks, size) {
  // Each RGBA row starts with a filter byte. Decoders can silently ignore data after the zlib stream.
  const expected = (size * 4 + 1) * size
  const compressed = Buffer.concat(chunks)
  try {
    const { buffer, engine } = inflateSync(compressed, { info: true, maxOutputLength: expected })
    return buffer.length === expected && engine.bytesWritten === compressed.length
  } catch {
    return false
  }
}

function approvedPng(data, size) {
  if (!data.subarray(0, 8).equals(signature)) return false
  let offset = 8
  const pixels = []
  while (offset + 12 <= data.length) {
    const length = data.readUInt32BE(offset)
    const type = data.toString('latin1', offset + 4, offset + 8)
    const end = offset + 8 + length
    if (end + 4 > data.length || crc32(data.subarray(offset + 4, end)) !== data.readUInt32BE(end)) return false
    const bytes = data.subarray(offset + 8, end)
    if (offset === 8) {
      if (type !== 'IHDR' || length !== 13 || bytes.readUInt32BE() !== size || bytes.readUInt32BE(4) !== size || bytes.toString('hex', 8) !== '0806000000') return false
    } else if (type === 'IDAT') pixels.push(bytes)
    else if (type === 'IEND') return length === 0 && end + 4 === data.length && approvedPixels(pixels, size)
    else if (pixels.length) return false
    else if (type === 'sRGB') {
      if (length !== 1 || bytes[0] > 3) return false
    } else if (type === 'eXIf') {
      if (!approvedExif(bytes, size)) return false
    } else return false
    offset = end + 4
  }
  return false
}

function approvedArgb(bytes, size) {
  // iconutil uses run-length encoded channels for its two smallest icons. Reject trailing data.
  let offset = 4
  let remaining = size * size * 4
  while (offset < bytes.length && remaining > 0) {
    const run = bytes[offset++]
    offset += run < 128 ? run + 1 : 1
    remaining -= run < 128 ? run + 1 : run - 125
  }
  return offset === bytes.length && remaining === 0
}

function approvedIcns(data) {
  if (data.length < 8 || data.toString('latin1', 0, 4) !== 'icns' || data.readUInt32BE(4) !== data.length) return false
  let offset = 8
  const seen = new Set()
  while (offset + 8 <= data.length) {
    const type = data.toString('latin1', offset, offset + 4)
    const length = data.readUInt32BE(offset + 4)
    if (seen.has(type) || length < 8 || offset + length > data.length) return false
    seen.add(type)
    const bytes = data.subarray(offset + 8, offset + length)
    const size = sizes.get(type)
    if (type === 'info') {
      // Pin only iconutil's reviewed binary plist (name "icon", empty assetcatalog-reference).
      if (createHash('sha256').update(bytes).digest('hex') !== '2e2d6939137875b0cf88bac255cc5697633279a39629ae8f18e4c57940423345') return false
    } else if (!size) return false
    else if (size <= 32 && bytes.toString('latin1', 0, 4) === 'ARGB') {
      if (!approvedArgb(bytes, size)) return false
    } else if (!approvedPng(bytes, size)) return false
    offset += length
  }
  return offset === data.length && seen.has('ic10')
}

function checkIcon(data, name) {
  const approved = name.endsWith('.icns') ? approvedIcns(data) : approvedPng(data, 1024)
  if (!approved) throw new Error('Unexpected icon metadata or malformed icon. Regenerate with pnpm icon and review before distribution.')
}

module.exports = { checkIcon, isIcon }
