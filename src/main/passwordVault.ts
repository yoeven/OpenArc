import { app, safeStorage } from 'electron'
import { randomUUID } from 'node:crypto'
import { closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { canEncrypt, decrypt, encrypt, oneAtATime } from './secrets'
import { isolatedTestVault } from './vaultIsolation'

export interface PasswordEntry {
  origin: string
  username: string
  password: string
}

interface StoredPassword extends PasswordEntry {
  id: string
}

const maxRows = 10000
const maxVaultBytes = 32 * 1024 * 1024
export const KEYCHAIN_HELP = 'Quit and reopen OpenArc, then choose Always Allow for “OpenArc Safe Storage”.'
export const KEYCHAIN_LOCKED = 'OpenArc couldn’t open its Keychain item. Quit and reopen OpenArc, then choose Always Allow.'
const unavailable = 'OpenArc could not open the saved passwords for this profile. ' + KEYCHAIN_HELP

export function siteOrigin(value: string): string | undefined {
  if (typeof value !== 'string' || value.length > 8192 || /[\x00-\x20\x7f\\]/.test(value)) return
  const authority = /^https:\/\/([^/?#]+)/i.exec(value)?.[1]
  if (!authority || /[@%*]/.test(authority) || authority.endsWith(':')) return
  try {
    const url = new URL(value)
    if (url.protocol !== 'https:' || url.username || url.password || !url.hostname) return
    if (!url.hostname.startsWith('[') && !url.hostname.replace(/\.$/, '').split('.').every(label => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label))) return
    return url.origin
  } catch {
    return
  }
}

function validEntry(entry: PasswordEntry): boolean {
  return !!entry && typeof entry.origin === 'string' && siteOrigin(entry.origin) === entry.origin &&
    typeof entry.username === 'string' && entry.username.length <= 2048 && !entry.username.includes('\0') &&
    typeof entry.password === 'string' && entry.password.length > 0 && entry.password.length <= 16384 && !entry.password.includes('\0')
}

function vaultPath(profileId: string, create = false): string {
  if (typeof profileId !== 'string' || !/^[a-z0-9_-]{1,255}$/i.test(profileId) || Object.hasOwn(Object.prototype, profileId)) throw new Error(unavailable)
  const root = app.getPath('userData')
  const profiles = join(root, 'Profiles')
  const profile = join(profiles, profileId)
  const folder = join(profile, 'Passwords')
  for (const path of [root, profiles, profile, folder]) {
    const stat = lstatSync(path, { throwIfNoEntry: false })
    if (!stat) {
      if (create) mkdirSync(path, { mode: 0o700 })
      continue
    }
    if (!stat.isDirectory() || (path === folder && (stat.mode & 0o077))) throw new Error(unavailable)
  }
  return join(folder, 'passwords.bin')
}

async function requireEncryption(): Promise<void> {
  if (isolatedTestVault || !await canEncrypt()) throw new Error(unavailable)
  if (process.platform === 'linux' && ['unknown', 'basic_text'].includes(safeStorage.getSelectedStorageBackend())) throw new Error(unavailable)
}

const accountKey = (entry: PasswordEntry): string => entry.origin + '\0' + entry.username

// Two windows cannot interleave updates: each reads and commits in turn. Reading waits too, or it could find the file being replaced.
const inTurn = oneAtATime()
const readInTurn = (profileId: string): Promise<StoredPassword[]> => inTurn(() => readVault(profileId))

/** Only within a turn. */
async function readVault(profileId: string): Promise<StoredPassword[]> {
  try {
    const file = vaultPath(profileId)
    const stat = lstatSync(file, { throwIfNoEntry: false })
    if (!stat) return []
    if (!stat.isFile() || stat.nlink !== 1 || (stat.mode & 0o077) || !stat.size || stat.size > maxVaultBytes) throw new Error(unavailable)
    await requireEncryption()
    // Keychain access can display a prompt. Check that the file is still the one we inspected.
    const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    let bytes: Buffer
    try {
      const current = fstatSync(fd)
      if (current.dev !== stat.dev || current.ino !== stat.ino || current.size !== stat.size || current.nlink !== 1 || current.mode !== stat.mode) throw new Error(unavailable)
      bytes = readFileSync(fd)
    } finally {
      closeSync(fd)
    }
    const data = JSON.parse(await decrypt(bytes))
    if (data.version !== 1 || data.profileId !== profileId || Object.keys(data).length !== 3 || !Array.isArray(data.entries) || !data.entries.length || data.entries.length > maxRows) throw new Error(unavailable)
    const ids = new Set<string>()
    const accounts = new Set<string>()
    for (const entry of data.entries) {
      if (!validEntry(entry) || Object.keys(entry).length !== 4 || typeof entry.id !== 'string' || !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(entry.id) ||
        ids.has(entry.id) || accounts.has(accountKey(entry))) throw new Error(unavailable)
      ids.add(entry.id)
      accounts.add(accountKey(entry))
    }
    return data.entries
  } catch {
    throw new Error(unavailable)
  }
}

/** False if the request was withdrawn while the data was being encrypted. */
async function writeVault(profileId: string, entries: StoredPassword[], wanted: () => boolean): Promise<boolean> {
  try {
    await requireEncryption()
    if (!entries.length) {
      if (!wanted()) return false
      unlinkSync(vaultPath(profileId))
      return true
    }
    const data = JSON.stringify({ version: 1, profileId, entries })
    if (Buffer.byteLength(data) > maxVaultBytes) throw new Error()
    const bytes = await encrypt(data)
    if (!Buffer.isBuffer(bytes) || !bytes.length || bytes.length > maxVaultBytes) throw new Error()
    if (!wanted()) return false
    const file = vaultPath(profileId, true)
    const tmp = file + '.' + randomUUID() + '.tmp'
    const fd = openSync(tmp, 'wx', 0o600)
    try {
      try {
        writeFileSync(fd, bytes, { flush: true })
      } finally {
        closeSync(fd)
      }
      renameSync(tmp, file)
    } catch (error) {
      unlinkSync(tmp)
      throw error
    }
    return true
  } catch {
    throw new Error('OpenArc could not update the saved passwords. Check free disk space. ' + KEYCHAIN_HELP)
  }
}

type Wanted = () => boolean
const always: Wanted = () => true

/** `wanted` is asked again right before the file changes. */
export function importPasswords(profileId: string, entries: PasswordEntry[], wanted = always): Promise<{ added: number; skipped: number }> {
  return inTurn(async () => {
    if (!Array.isArray(entries) || entries.length > maxRows) throw new Error('Invalid password entries or more than 10,000 logins.')
    const saved = await readVault(profileId)
    const known = new Set(saved.map(accountKey))
    let added = 0
    for (const entry of entries) {
      if (!validEntry(entry) || known.has(accountKey(entry))) continue
      if (saved.length >= maxRows) throw new Error('This profile can save up to 10,000 passwords.')
      known.add(accountKey(entry))
      saved.push({ id: randomUUID(), origin: entry.origin, username: entry.username, password: entry.password })
      added++
    }
    if (added && !await writeVault(profileId, saved, wanted)) added = 0
    return { added, skipped: entries.length - added }
  })
}

// Suppress a redundant save prompt without disclosing any saved value to the caller.
export async function compareLogin(profileId: string, draft: PasswordEntry): Promise<{ replacing?: string } | undefined> {
  if (!validEntry(draft)) return
  const match = (await readInTurn(profileId)).find(row => accountKey(row) === accountKey(draft))
  if (match?.password === draft.password) return
  return { replacing: match?.id }
}

// Rotate the ID so a stale sheet or account menu cannot act on a replacement.
export function savePassword(profileId: string, entry: PasswordEntry, replacing?: string, wanted = always): Promise<Omit<StoredPassword, 'password'> | undefined> {
  return inTurn(async () => {
    if (!validEntry(entry)) throw Error(unavailable)
    const saved = await readVault(profileId)
    const index = replacing === undefined ? saved.length : saved.findIndex(item => item.id === replacing && item.origin === entry.origin)
    if (index < 0 || index >= maxRows || saved.some((item, i) => i !== index && accountKey(item) === accountKey(entry))) throw Error(unavailable)
    const item = { id: randomUUID(), origin: entry.origin, username: entry.username }
    saved[index] = { ...item, password: entry.password }
    if (await writeVault(profileId, saved, wanted)) return item
  })
}

export async function listPasswords(profileId: string, origin?: string): Promise<Omit<StoredPassword, 'password'>[]> {
  if (origin !== undefined && siteOrigin(origin) !== origin) return []
  return (await readInTurn(profileId)).filter(entry => origin === undefined || entry.origin === origin).map(({ id, origin, username }) => ({ id, origin, username }))
}

// Never prompt for Keychain access just to construct a context menu.
export function hasPasswordVault(profileId: string): boolean {
  try {
    return !!lstatSync(vaultPath(profileId), { throwIfNoEntry: false })?.isFile()
  } catch {
    return false
  }
}

/** Main process only, after owner verification and explicit account selection. `fill` has to check that the page is still the same. */
export async function fillSelectedPassword(profileId: string, id: string, origin: string, fill: (value: string) => void): Promise<void> {
  const selected = (await readInTurn(profileId)).find(item => item.id === id && item.origin === origin)
  if (selected) fill(selected.password)
}

export function removePassword(profileId: string, id: string, wanted = always): Promise<boolean> {
  return inTurn(async () => {
    const saved = await readVault(profileId)
    const index = saved.findIndex(entry => entry.id === id)
    if (index < 0) return false
    saved.splice(index, 1)
    return writeVault(profileId, saved, wanted)
  })
}

export function removeProfilePasswords(profileId: string): Promise<void> {
  return inTurn(async () => {
    if ((await readVault(profileId)).length) await writeVault(profileId, [], always)
  })
}
