import { app } from 'electron'
import { createDecipheriv, createHash, pbkdf2Sync } from 'node:crypto'
import { copyFileSync, lstatSync, mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import type { PasswordEntry } from './passwordVault'

const IV = Buffer.alloc(16, 0x20)
const EPOCH_OFFSET_SEC = 11_644_473_600n

function regularFile(path: string): boolean {
  try {
    return !!lstatSync(path, { throwIfNoEntry: false })?.isFile()
  } catch {
    return false
  }
}

export function deriveChromiumKey(password: string): Buffer {
  return pbkdf2Sync(Buffer.from(password, 'utf8'), 'saltysalt', 1003, 16, 'sha1')
}

export function decryptChromiumValue(encrypted: Uint8Array, key: Buffer): Buffer | null {
  const buf = Buffer.from(encrypted)
  if (buf.length < 3) return null
  const prefix = buf.subarray(0, 3).toString('ascii')
  if (prefix !== 'v10' && prefix !== 'v11') return null
  const ciphertext = buf.subarray(3)
  if (!ciphertext.length || ciphertext.length % 16 !== 0) return null
  try {
    const decipher = createDecipheriv('aes-128-cbc', key, IV)
    return Buffer.concat([decipher.update(ciphertext), decipher.final()])
  } catch {
    return null
  }
}

export function decryptCookieValue(
  row: { host_key: string; value?: string | null; encrypted_value?: Uint8Array | null },
  key: Buffer | null,
  metaVersion: number
): string | null {
  if (typeof row.value === 'string' && row.value.length > 0) return row.value
  const enc = row.encrypted_value
  if (!enc || enc.byteLength === 0) return typeof row.value === 'string' ? row.value : ''
  if (!key) return null
  const plain = decryptChromiumValue(enc, key)
  if (!plain) return null
  // Chromium 130+ (Cookies DB meta.version >= 24) prepends SHA-256(host_key) to the cookie value before encryption.
  if (metaVersion >= 24) {
    if (plain.length < 32) return null
    const expected = createHash('sha256').update(row.host_key, 'utf8').digest()
    if (!plain.subarray(0, 32).equals(expected)) return null
    return plain.subarray(32).toString('utf8')
  }
  return plain.toString('utf8')
}

export function withSqliteSnapshot<T>(file: string, read: (db: DatabaseSync) => T): T {
  const dir = mkdtempSync(join(app.getPath('temp'), 'openarc-import-'))
  const tmp = join(dir, 'snapshot.sqlite')
  try {
    if (!regularFile(file)) throw new Error('Unavailable browser data')
    copyFileSync(file, tmp)
    try {
      if (!lstatSync(file + '-wal').isFile()) throw new Error('Unavailable browser data')
      copyFileSync(file + '-wal', tmp + '-wal')
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err
    }
    const db = new DatabaseSync(tmp, { readOnly: true })
    try {
      return read(db)
    } finally {
      db.close()
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

export function chromiumCookieFile(profileDir: string): string | null {
  for (const rel of ['Network/Cookies', 'Cookies']) {
    const file = join(profileDir, rel)
    if (regularFile(file)) return file
  }
  return null
}

function tableColumns(db: DatabaseSync, table: string): Set<string> {
  const rows = db.prepare(`PRAGMA table_info(${table})`).all() as { name?: string }[]
  return new Set(rows.map(r => r.name).filter((n): n is string => typeof n === 'string'))
}

function chromeExpiresToEpochSec(expiresUtc: number | bigint): number {
  const value = typeof expiresUtc === 'bigint' ? expiresUtc : BigInt(Math.trunc(expiresUtc))
  if (value <= 0n) return 0
  const sec = value / 1_000_000n - EPOCH_OFFSET_SEC
  return sec > 0n ? Number(sec) : -1
}

function cookieSameSite(value: unknown, secure: boolean): Electron.CookiesSetDetails['sameSite'] {
  if (value === 0) return secure ? 'no_restriction' : 'unspecified'
  if (value === 1) return 'lax'
  if (value === 2) return 'strict'
  return 'unspecified'
}

export function countChromiumCookies(profileDir: string): number {
  const file = chromiumCookieFile(profileDir)
  if (!file) return 0
  try {
    return withSqliteSnapshot(file, db => {
      const cols = tableColumns(db, 'cookies')
      if (!cols.has('host_key') || !cols.has('name')) return 0
      const nowChrome = (BigInt(Math.floor(Date.now() / 1000)) + EPOCH_OFFSET_SEC) * 1_000_000n
      const where = ['(expires_utc = 0 OR expires_utc > ?)']
      if (cols.has('top_frame_site_key')) where.push("(top_frame_site_key IS NULL OR top_frame_site_key = '')")
      const row = db.prepare(`SELECT COUNT(*) AS count FROM cookies WHERE ${where.join(' AND ')}`).get(nowChrome) as { count?: number } | undefined
      return Number(row?.count ?? 0)
    })
  } catch {
    return 0
  }
}

interface RawCookieRow {
  host_key: string
  name: string
  value: string | null
  encrypted_value: Uint8Array | null
  path: string | null
  expires_utc: number | bigint
  is_secure: number
  is_httponly: number
  samesite?: number
  has_expires?: number
  top_frame_site_key?: string | null
}

export function readChromiumCookies(profileDir: string, key: Buffer | null): {
  cookies: Electron.CookiesSetDetails[]
  sessionCookies: Electron.CookiesSetDetails[]
  total: number
  undecryptable: number
} {
  const file = chromiumCookieFile(profileDir)
  if (!file) return { cookies: [], sessionCookies: [], total: 0, undecryptable: 0 }
  return withSqliteSnapshot(file, db => {
    let metaVersion = 0
    try {
      const meta = db.prepare("SELECT value FROM meta WHERE key = 'version'").get() as { value?: string | number } | undefined
      metaVersion = Number(meta?.value ?? 0) || 0
    } catch {
      metaVersion = 0
    }
    const cols = tableColumns(db, 'cookies')
    if (!cols.has('host_key') || !cols.has('name')) return { cookies: [], sessionCookies: [], total: 0, undecryptable: 0 }
    const select = [
      'host_key', 'name', 'value', 'encrypted_value', 'path', 'expires_utc', 'is_secure', 'is_httponly',
      cols.has('samesite') ? 'samesite' : '-1 AS samesite',
      cols.has('has_expires') ? 'has_expires' : '1 AS has_expires',
      cols.has('top_frame_site_key') ? 'top_frame_site_key' : "'' AS top_frame_site_key"
    ].join(', ')
    const nowSec = Math.floor(Date.now() / 1000)
    const cookies: Electron.CookiesSetDetails[] = []
    const sessionCookies: Electron.CookiesSetDetails[] = []
    let total = 0
    let undecryptable = 0
    const stmt = db.prepare(`SELECT ${select} FROM cookies`)
    stmt.setReadBigInts(true)
    for (const raw of stmt.iterate()) {
      const row = raw as unknown as RawCookieRow
      if (!row.host_key || !row.name) continue
      if (row.top_frame_site_key) continue
      const hasExpires = Number(row.has_expires ?? 1) !== 0 && BigInt(row.expires_utc ?? 0n) > 0n
      const expirationDate = hasExpires ? chromeExpiresToEpochSec(row.expires_utc) : undefined
      if (hasExpires && (!expirationDate || expirationDate <= nowSec)) continue
      total++
      const value = decryptCookieValue(row, key, metaVersion)
      if (value === null) {
        undecryptable++
        continue
      }
      const isDomain = row.host_key.startsWith('.')
      const host = isDomain ? row.host_key.slice(1) : row.host_key
      if (!host || /[\s/\\]/.test(host)) continue
      const secure = Number(row.is_secure) !== 0
      const path = typeof row.path === 'string' && row.path.startsWith('/') ? row.path : '/'
      const url = `${secure ? 'https' : 'http'}://${host}${path}`
      if (!URL.canParse(url)) continue
      const details: Electron.CookiesSetDetails = {
        url,
        name: row.name,
        value,
        path,
        secure,
        httpOnly: Number(row.is_httponly) !== 0,
        sameSite: cookieSameSite(Number(row.samesite ?? -1), secure),
        // Electron treats any non-empty `domain` as a domain cookie (.example.com). Omit it for host-only cookies.
        ...(isDomain ? { domain: row.host_key } : {}),
        ...(expirationDate !== undefined ? { expirationDate } : {})
      }
      cookies.push(details)
      if (expirationDate === undefined) sessionCookies.push(details)
    }
    return { cookies, sessionCookies, total, undecryptable }
  })
}

function httpsOrigin(raw: unknown): string | null {
  if (typeof raw !== 'string' || !raw.startsWith('https://')) return null
  const parsed = URL.parse(raw)
  if (!parsed || parsed.protocol !== 'https:' || parsed.username || parsed.password || !parsed.hostname) return null
  return parsed.origin
}

// Logins saved to a signed-in Chrome account come first. The import keeps the first copy of a login.
const LOGIN_FILES = ['Login Data For Account', 'Login Data']

export function countChromiumPasswords(profileDir: string): number {
  let total = 0
  for (const name of LOGIN_FILES) {
    const file = join(profileDir, name)
    if (!regularFile(file)) continue
    try {
      total += withSqliteSnapshot(file, db => {
        const cols = tableColumns(db, 'logins')
        if (!cols.has('origin_url') || !cols.has('password_value')) return 0
        const row = db.prepare("SELECT COUNT(*) AS count FROM logins WHERE blacklisted_by_user = 0 AND origin_url LIKE 'https://%'").get() as { count?: number } | undefined
        return Number(row?.count ?? 0)
      })
    } catch {}
  }
  return total
}

export function readChromiumPasswords(profileDir: string, key: Buffer | null): { entries: PasswordEntry[]; undecryptable: number; failed: boolean } {
  const all = { entries: [] as PasswordEntry[], undecryptable: 0, failed: false }
  for (const name of LOGIN_FILES) {
    const file = join(profileDir, name)
    if (!regularFile(file)) continue
    try {
      const { entries, undecryptable } = readLogins(file, key)
      all.entries = all.entries.concat(entries)
      all.undecryptable += undecryptable
    } catch {
      all.failed = true
    }
  }
  return all
}

function readLogins(file: string, key: Buffer | null): { entries: PasswordEntry[]; undecryptable: number } {
  return withSqliteSnapshot(file, db => {
    const cols = tableColumns(db, 'logins')
    if (!cols.has('origin_url') || !cols.has('username_value') || !cols.has('password_value')) return { entries: [], undecryptable: 0 }
    const entries: PasswordEntry[] = []
    let undecryptable = 0
    const stmt = db.prepare('SELECT origin_url, username_value, password_value FROM logins WHERE blacklisted_by_user = 0')
    for (const raw of stmt.iterate()) {
      const row = raw as { origin_url?: string; username_value?: string; password_value?: Uint8Array }
      const origin = httpsOrigin(row.origin_url)
      if (!origin) continue
      const username = typeof row.username_value === 'string' ? row.username_value : ''
      const enc = row.password_value
      if (!enc || enc.byteLength === 0) continue
      let password: string | null = null
      if (enc.byteLength >= 3 && (Buffer.from(enc.subarray(0, 3)).toString('ascii') === 'v10' || Buffer.from(enc.subarray(0, 3)).toString('ascii') === 'v11')) {
        if (!key) {
          undecryptable++
          continue
        }
        const plain = decryptChromiumValue(enc, key)
        if (!plain) {
          undecryptable++
          continue
        }
        password = plain.toString('utf8')
      } else {
        password = Buffer.from(enc).toString('utf8')
      }
      if (!password || password.includes('\0') || username.includes('\0')) continue
      entries.push({ origin, username, password })
    }
    return { entries, undecryptable }
  })
}
