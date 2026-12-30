// Synthetic Chromium session files. Layout from components/sessions/core, checked against Chrome 159 in a throwaway profile.
const fs = require('node:fs')
const { join } = require('node:path')
const { createCipheriv, pbkdf2Sync } = require('node:crypto')

const ints = (...values) => {
  const out = Buffer.alloc(values.length * 4)
  values.forEach((value, i) => out.writeInt32LE(value, i * 4))
  return out
}
const padded = data => Buffer.concat([data, Buffer.alloc((4 - data.length % 4) % 4)])
const record = (id, body = Buffer.alloc(0)) => Buffer.concat([Buffer.from([id]), body])
const page = (tab, index, url, title = '') => {
  const body = Buffer.concat([ints(tab, index), ints(Buffer.byteLength(url)), padded(Buffer.from(url)), ints(title.length), padded(Buffer.from(title, 'utf16le')), ints(0, 0, 0)])
  return record(6, Buffer.concat([ints(body.length), body]))
}
const make = {
  record, ints, page,
  window: (id, type = 0) => record(9, ints(id, type)),
  complete: record(255)
}

/** Windows of tabs: { type, tabs: [{ urls: [[url, title]], current, pinned }] } */
make.windows = windows => {
  let id = 1
  return windows.flatMap(({ type = 0, tabs }) => {
    const window = id++
    return [make.window(window, type), ...tabs.flatMap(({ pages, current = pages.length - 1, pinned }, index) => {
      const tab = id++
      return [record(0, ints(window, tab)), record(2, ints(tab, index)), ...(pinned ? [record(12, Buffer.from([...ints(tab), 1, 0, 0, 0]))] : []),
        ...pages.map(([url, title], i) => page(tab, i, url, title)), record(7, ints(tab, current))]
    })]
  }).concat(make.complete)
}

make.key = password => pbkdf2Sync(password, 'saltysalt', 1003, 16, 'sha1')
make.write = (profileDir, records, { time = Date.now(), password, version = password ? 5 : 3, tail = Buffer.alloc(0) } = {}) => {
  const dir = join(profileDir, password ? 'Sessions_Encrypted' : 'Sessions')
  fs.mkdirSync(dir, { recursive: true })
  const chunks = records.map(data => {
    if (password) {
      const cipher = createCipheriv('aes-128-cbc', make.key(password), Buffer.alloc(16, 0x20))
      data = Buffer.concat([Buffer.from('v10'), cipher.update(data), cipher.final()])
    }
    const size = Buffer.alloc(password ? 4 : 2)
    if (password) size.writeUInt32LE(data.length)
    else size.writeUInt16LE(data.length)
    return Buffer.concat([size, data])
  })
  // Chromium names the file in microseconds since 1601.
  const file = join(dir, 'Session_' + (BigInt(time) + 11644473600000n) * 1000n)
  fs.writeFileSync(file, Buffer.concat([Buffer.from('SNSS'), ints(version), ...chunks, tail]))
  return file
}
module.exports = make
