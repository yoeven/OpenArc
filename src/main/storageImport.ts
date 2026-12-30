import { app, type Session } from 'electron'
import { randomUUID } from 'node:crypto'
import { lstatSync, mkdirSync, promises, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { basename, dirname, join, sep } from 'node:path'
import { canEncrypt, decrypt, encrypt, finishBeforeQuit } from './secrets'
import { isolatedTestVault } from './vaultIsolation'

export const STORAGE_DIRS = ['Local Storage', 'IndexedDB', 'WebStorage', 'File System', 'Service Worker', 'Session Storage'] as const
export type StorageDir = (typeof STORAGE_DIRS)[number]

const STORAGE_ROOT_FILES = ['SharedStorage', 'SharedStorage-wal', 'SharedStorage-journal'] as const

const MAX_COPY_DEPTH = 16
const MAX_COPY_BYTES = 8 * 1024 * 1024 * 1024 // 8 GB safety cap per profile
const MAX_ORIGIN_SCAN_BYTES = 32 * 1024 * 1024
const VALID_PROFILE_ID = /^[a-z0-9_-]{1,255}$/i

interface StagedUnit {
  key: string
  id: string
  stage: string
  files: number
  bytes: number
}

interface Replacement {
  stage?: string
  id: string
  name: string
  incoming: boolean
  existing: boolean
}

interface Journal {
  backup: string
  replacements: Replacement[]
}

function stat(path: string) {
  return lstatSync(path, { throwIfNoEntry: false })
}

function ensureDirectory(path: string): void {
  let info = stat(path)
  if (!info) {
    mkdirSync(path, { recursive: true, mode: 0o700 })
    info = stat(path)
  }
  if (!info?.isDirectory()) throw new Error('Invalid storage directory')
}

function discard(path: string): void {
  try {
    rmSync(path, { recursive: true, force: true })
  } catch {
    // Only unreferenced staging files can be left for cleanup.
  }
}

async function discardAsync(path: string): Promise<void> {
  await promises.rm(path, { recursive: true, force: true }).catch(() => {})
}

function isRealDir(path: string): boolean {
  try {
    return !!lstatSync(path, { throwIfNoEntry: false })?.isDirectory()
  } catch {
    return false
  }
}

function isRealFile(path: string): boolean {
  try {
    return !!lstatSync(path, { throwIfNoEntry: false })?.isFile()
  } catch {
    return false
  }
}

function pendingRoot(): string {
  return join(app.getPath('userData'), 'pending-import')
}

function manifestPath(): string {
  return join(pendingRoot(), 'manifest.json')
}

function sessionCookiesPath(applied = false): string {
  return applied ? join(app.getPath('userData'), 'pending-session-cookies.bin') : join(pendingRoot(), 'session-cookies.bin')
}

function lastBackupMetaPath(): string {
  return join(app.getPath('userData'), 'last-import-backup.json')
}

export function hasChromiumSiteStorage(profileDir: string): boolean {
  if (!isRealDir(profileDir)) return false
  for (const dir of STORAGE_DIRS) {
    const full = join(profileDir, dir)
    if (!isRealDir(full)) continue
    try {
      const entries = readdirSync(full)
      if (dir === 'Local Storage') {
        const leveldb = join(full, 'leveldb')
        if (isRealDir(leveldb) && readdirSync(leveldb).some(name => name !== 'LOCK' && !name.startsWith('.'))) return true
        if (entries.some(name => name !== 'leveldb' && name !== 'LOCK' && name !== 'openarc-origins.json' && !name.startsWith('.'))) return true
      } else if (entries.some(name => name !== 'LOCK' && !name.startsWith('.'))) {
        return true
      }
    } catch {
      // Ignore unreadable directories during preview.
    }
  }
  return STORAGE_ROOT_FILES.some(name => isRealFile(join(profileDir, name)))
}

function skipStorageEntry(name: string): boolean {
  return name === 'LOCK' || name === 'openarc-origins.json' || name.endsWith('-shm') || name.endsWith('.lock')
}

type CopyBudget = Pick<StagedUnit, 'key' | 'bytes' | 'files'>
type Copies = Generator<{ src: string; dest: string }, void>

// Yields each copy so staging can await it. Without a destination it only counts, which launch does synchronously.
function* visitFiles(src: string, budget: CopyBudget, dest: string | undefined, depth: number, limit: number, info = lstatSync(src)): Copies {
  if (depth > MAX_COPY_DEPTH) throw new Error('Website data exceeds the directory depth limit')
  if (info.isSymbolicLink() && dest && !budget.key.endsWith('.indexeddb')) return
  if (info.isDirectory()) {
    if (dest) mkdirSync(dest, { mode: 0o700 })
    for (const name of readdirSync(src)) {
      if (dest && skipStorageEntry(name)) continue
      yield* visitFiles(join(src, name), budget, dest && join(dest, name), depth + 1, limit)
    }
    if (dest && lstatSync(src).mtimeMs !== info.mtimeMs) throw new Error('Website data changed while copying')
    return
  }
  if (!info.isFile()) throw new Error('Unsupported storage entry')
  if (budget.bytes + info.size > limit) throw new RangeError('Website data exceeds 8 GB')
  if (dest) {
    yield { src, dest }
    if (lstatSync(dest).size !== info.size || lstatSync(src).mtimeMs !== info.mtimeMs) throw new Error('Incomplete storage copy')
  }
  budget.bytes += info.size
  budget.files++
}

const sharedStores = [...STORAGE_DIRS.filter(dir => dir !== 'IndexedDB'), 'SharedStorage'] as readonly string[]
const dbSuffixes = ['.leveldb', '.blob', '.sqlite', '.sqlite-wal', '.sqlite-journal', '.sqlite-shm']

function dbKey(name: string): string {
  const suffix = dbSuffixes.find(s => name.endsWith('.indexeddb' + s))
  return suffix ? name.slice(0, -suffix.length) : 'IndexedDB'
}

function validKey(key: string): boolean {
  return sharedStores.includes(key) || key === 'IndexedDB' || /^[^/\0]+\.indexeddb$/.test(key)
}

function unitLabel(key: string): string {
  const match = /^(https?)_(.+)_(\d+)\.indexeddb$/.exec(key)
  if (match) {
    const origin = URL.parse(match[1] + '://' + match[2] + (match[3] === '0' ? '' : ':' + match[3]))
    if (origin) return origin.origin
  }
  return key.endsWith('.indexeddb') ? 'IndexedDB site' : key + ' (shared)'
}

function readManifest(recovering = false): StagedUnit[] {
  const file = manifestPath()
  const info = stat(file)
  if (!info) return []
  if (!info.isFile()) throw new Error('Invalid storage manifest')
  const parsed = JSON.parse(readFileSync(file, 'utf8'))
  // Old stages have no per-site integrity records. Only use them to undo an interrupted swap.
  const legacy = recovering && parsed.version === 2
  if ((!legacy && parsed.version !== 3) || !Array.isArray(parsed.profiles) || !parsed.profiles.length) throw new Error('Unverified storage import')
  const ids = new Set<string>()
  const stages = new Set<string>()
  for (const unit of parsed.profiles) {
    if (typeof unit.id !== 'string' || !VALID_PROFILE_ID.test(unit.id) || (!legacy && (typeof unit.key !== 'string' || !validKey(unit.key))) ||
        typeof unit.stage !== 'string' || !/^[a-f0-9-]{36}$/.test(unit.stage) || stages.has(unit.stage) ||
        !Number.isSafeInteger(unit.files) || unit.files < 1 || !Number.isSafeInteger(unit.bytes) || unit.bytes < 0) {
      throw new Error('Invalid staged storage')
    }
    const key = unit.id.toLowerCase() + '/' + unit.key
    if (ids.has(key)) throw new Error('Duplicate staged storage')
    ids.add(key)
    stages.add(unit.stage)
  }
  return parsed.profiles
}

function writeJsonAtomic(path: string, data: unknown): void {
  const tmp = path + '.' + randomUUID() + '.tmp'
  try {
    writeFileSync(tmp, JSON.stringify(data), { flag: 'wx', mode: 0o600 })
    renameSync(tmp, path)
  } catch (error) {
    discard(tmp)
    throw error
  }
}

const storageNames = [...STORAGE_DIRS, ...STORAGE_ROOT_FILES] as readonly string[]

interface StorageTarget {
  sourceDir: string
  profileId: string
}

interface StorageFailure {
  profileId: string
  key: string
  label: string
  reason: string
}

function indexedGroups(dir: string): Map<string, string[]> {
  const groups = new Map<string, string[]>()
  const info = stat(dir)
  if (!info) return groups
  if (!info.isDirectory()) throw new Error('Invalid IndexedDB directory')
  for (const entry of readdirSync(dir)) {
    const key = dbKey(entry)
    const group = groups.get(key) ?? []
    group.push(entry)
    groups.set(key, group)
  }
  return groups
}

function* visitUnit(sourceDir: string, unit: CopyBudget, names: Iterable<string>, dest?: string, remaining = MAX_COPY_BYTES): Copies {
  const { key } = unit
  const indexed = !sharedStores.includes(key)
  const dir = indexed ? join(sourceDir, 'IndexedDB') : sourceDir
  const output = dest && (indexed ? join(dest, 'IndexedDB') : dest)
  let hasDatabase = false
  let created = false
  for (const name of names) {
    if (dest && skipStorageEntry(name)) continue
    const expected = indexed ? dbKey(name) === key : key === 'SharedStorage' ? (STORAGE_ROOT_FILES as readonly string[]).includes(name) : name === key
    if (!expected) throw new Error('Unexpected storage entry')
    const src = join(dir, name)
    const info = stat(src)
    if (!info && dest && !indexed) continue
    if (!info || info.isSymbolicLink()) throw new Error('Invalid storage entry')
    if (!indexed && (key === 'SharedStorage' ? !info.isFile() : !info.isDirectory())) throw new Error('Invalid shared store')
    if ((name === key + '.leveldb' || name === key + '.blob') && !info.isDirectory()) throw new Error('Invalid IndexedDB directory')
    if (output && !created) {
      ensureDirectory(output)
      created = true
    }
    const before = unit.bytes
    yield* visitFiles(src, unit, output && join(output, name), 0, remaining, info)
    // Blob or journal bytes alone cannot establish that the primary database survived the copy.
    if (unit.bytes > before && (name === 'SharedStorage' || name === key + '.leveldb' || name === key + '.sqlite')) hasDatabase = true
  }
  if (!hasDatabase && (key.endsWith('.indexeddb') || (key === 'SharedStorage' && unit.files))) throw new Error('Missing storage database')
}

interface StageResult {
  count: number
  ids: Set<string>
  failures: StorageFailure[]
}

let staging: Promise<unknown> = Promise.resolve()

/** One at a time, because each run reads the manifest first and replaces it last. */
export function stageStorageImports(targets: StorageTarget[], only?: string): Promise<StageResult> {
  const run = staging.then(() => stageUnits(targets, only))
  staging = run.catch(() => {})
  return run
}

/** Only the manifest publishes copied files. A retry replaces just the selected unit. */
async function stageUnits(targets: StorageTarget[], only?: string): Promise<StageResult> {
  const root = pendingRoot()
  const existing = stat(root)
  if (existing && !existing.isDirectory()) throw new Error('Invalid staging directory')
  const previous = readManifest()
  if (!previous.length) {
    if (existing) await promises.rm(root, { recursive: true, force: true })
    ensureDirectory(root)
  }
  const staged: StagedUnit[] = []
  const failures: StorageFailure[] = []
  try {
    for (const { sourceDir, profileId: id } of targets) {
      if (!VALID_PROFILE_ID.test(id) || Object.hasOwn(Object.prototype, id)) throw new Error('Invalid storage destination')
      const fail = (key: string, error?: unknown) => failures.push({
        profileId: id, key, label: unitLabel(key),
        reason: error instanceof RangeError ? '8 GB profile limit' : (error as NodeJS.ErrnoException)?.code === 'ENOSPC' ? 'Disk full' : 'Could not copy'
      })
      if (!isRealDir(sourceDir)) {
        fail(only ?? 'Profile')
        continue
      }
      let remaining = MAX_COPY_BYTES
      if (only) for (const prior of previous) if (prior.id === id && prior.key !== only) remaining -= prior.bytes
      const stage = async (key: string, names: readonly string[]): Promise<void> => {
        if (only && key !== only) return
        const unit = { id, key, stage: randomUUID(), files: 0, bytes: 0 }
        const dest = join(root, unit.stage)
        try {
          for (const copy of visitUnit(sourceDir, unit, names, dest, remaining)) await promises.copyFile(copy.src, copy.dest)
          if (unit.files) {
            staged.push(unit)
            remaining -= unit.bytes
          } else await discardAsync(dest)
        } catch (error) {
          await discardAsync(dest)
          fail(key, error)
        }
      }
      for (const key of sharedStores) await stage(key, key === 'SharedStorage' ? STORAGE_ROOT_FILES : [key])
      if (!only || !sharedStores.includes(only)) {
        try {
          for (const [key, entries] of indexedGroups(join(sourceDir, 'IndexedDB'))) await stage(key, entries)
        } catch (error) {
          fail(only ?? 'IndexedDB', error)
        }
      }
    }
    const ids = new Set(staged.map(unit => unit.id))
    if (staged.length) {
      const replace = (unit: StagedUnit) => ids.has(unit.id) && (!only || unit.key === only)
      const profiles = [...previous.filter(unit => !replace(unit)), ...staged]
      writeJsonAtomic(manifestPath(), { version: 3, profiles })
      for (const old of previous) if (replace(old)) await discardAsync(join(root, old.stage))
    }
    return { count: ids.size, ids, failures }
  } catch (error) {
    for (const unit of staged) await discardAsync(join(root, unit.stage))
    throw error
  }
}

/** Preserves session-only cookies across the one-time restart needed to apply staged website storage, encrypted with safeStorage. */
export function savePendingSessionCookies(byProfile: Record<string, Electron.CookiesSetDetails[]>): Promise<void> {
  const run = staging.then(() => writeSessionCookies(byProfile))
  staging = run.catch(() => {})
  return finishBeforeQuit(run)
}

async function writeSessionCookies(byProfile: Record<string, Electron.CookiesSetDetails[]>): Promise<void> {
  if (isolatedTestVault || !await canEncrypt()) return
  const filtered: Record<string, Electron.CookiesSetDetails[]> = {}
  for (const [id, list] of Object.entries(byProfile)) {
    if (VALID_PROFILE_ID.test(id) && list.length) filtered[id] = list
  }
  if (!Object.keys(filtered).length) return
  const encrypted = await encrypt(JSON.stringify({ version: 1, byProfile: filtered }))
  mkdirSync(pendingRoot(), { recursive: true, mode: 0o700 })
  const file = sessionCookiesPath(false)
  const tmp = file + '.' + randomUUID() + '.tmp'
  writeFileSync(tmp, encrypted, { flag: 'wx', mode: 0o600 })
  renameSync(tmp, file)
}

function localStorageOrigins(localStorageDir: string): string[] {
  const origins = new Set<string>()
  const leveldb = join(localStorageDir, 'leveldb')
  if (!isRealDir(leveldb)) return []
  let scanned = 0
  const pattern = /META:(https?:\/\/[a-z0-9.-]+(?::\d+)?)/gi
  for (const name of readdirSync(leveldb)) {
    if (!/\.(?:ldb|log)$/i.test(name)) continue
    const file = join(leveldb, name)
    const stat = lstatSync(file, { throwIfNoEntry: false })
    if (!stat?.isFile() || stat.size > 16 * 1024 * 1024 || scanned + stat.size > MAX_ORIGIN_SCAN_BYTES) continue
    scanned += stat.size
    try {
      const text = readFileSync(file, 'latin1')
      for (const match of text.matchAll(pattern)) {
        const url = URL.parse(match[1])
        if (url && (url.protocol === 'http:' || url.protocol === 'https:')) origins.add(url.origin)
      }
    } catch {
      // Ignore unreadable LevelDB segments during origin indexing.
    }
  }
  return [...origins]
}

function timestampSlug(now = new Date()): string {
  const pad = (n: number): string => String(n).padStart(2, '0')
  return `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`
}

const originIndex = 'Local Storage/openarc-origins.json'

function partition(id: string): string {
  return join(app.getPath('sessionData'), 'Partitions', 'profile-' + id)
}

// Every file name a store can use. A replaced store must not keep a journal or blob folder from the previous one.
function siblingNames(key: string): string[] {
  if (key === 'SharedStorage') return [...STORAGE_ROOT_FILES, 'SharedStorage-shm']
  return key.endsWith('.indexeddb') ? dbSuffixes.map(suffix => key + suffix) : []
}

function planUnit(unit: StagedUnit): Replacement[] {
  const { id, key, stage, files, bytes } = unit
  const staged = join(pendingRoot(), stage)
  const target = partition(id)
  const budget = { key, files: 0, bytes: 0 }
  if (!lstatSync(staged).isDirectory()) throw new Error('Invalid staged directory')
  const indexed = !sharedStores.includes(key)
  const dir = indexed ? join(staged, 'IndexedDB') : staged
  if (indexed && !lstatSync(dir).isDirectory()) throw new Error('Invalid staged store')
  const names = new Set(readdirSync(dir))
  for (const _ of visitUnit(staged, budget, names));
  if (budget.files !== files || budget.bytes !== bytes) throw new Error('Incomplete staged store')
  ensureDirectory(target)
  if (indexed) ensureDirectory(join(target, 'IndexedDB'))
  const replacements: Replacement[] = []
  for (const item of new Set([...siblingNames(key), ...names])) {
    const name = indexed ? join('IndexedDB', item) : item
    const existing = !!stat(join(target, name))
    const incoming = names.has(item)
    if (existing || incoming) replacements.push({ id, stage, name, existing, incoming })
  }
  return replacements
}

// The index is a derived cache. Include only successfully installed origins.
function updateOriginIndex(id: string, keys: string[], backupDir?: string): void {
  const local = join(partition(id), 'Local Storage')
  if (!isRealDir(local)) return
  const origins = new Set<string>()
  const previous = keys.includes('Local Storage') && backupDir ? join(backupDir, 'Partitions', 'profile-' + id) : partition(id)
  const index = join(previous, originIndex)
  if (isRealFile(index)) {
    const parsed = JSON.parse(readFileSync(index, 'utf8'))
    if (Array.isArray(parsed)) for (const origin of parsed) if (typeof origin === 'string') origins.add(origin)
  }
  for (const key of keys) {
    if (key === 'Local Storage') for (const origin of localStorageOrigins(local)) origins.add(origin)
    const origin = unitLabel(key)
    if (origin.startsWith('https://') || origin.startsWith('http://')) origins.add(origin)
  }
  if (origins.size) writeJsonAtomic(join(partition(id), originIndex), [...origins].sort())
}

type StageMap = Map<string, StagedUnit>

function pathsFor(journal: Journal, profiles: StageMap, entry: Replacement) {
  const { id, name } = entry
  const profile = profiles.get(entry.stage ?? id)
  if (!profile || profile.id !== id || typeof name !== 'string' || typeof entry.incoming !== 'boolean' || typeof entry.existing !== 'boolean' ||
      (!storageNames.includes(name) && name !== 'SharedStorage-shm' && name !== originIndex &&
        !(name.startsWith('IndexedDB/') && name === join('IndexedDB', basename(name)) && !['.', '..'].includes(basename(name))))) {
    throw new Error('Invalid storage recovery entry')
  }
  return {
    staged: join(pendingRoot(), profile.stage, name),
    target: join(partition(id), name),
    saved: join(app.getPath('userData'), journal.backup, 'Partitions', 'profile-' + id, name)
  }
}

const BACKUP_NAME = /^pre-import-\d{8}-\d{6}-[a-f0-9-]{36}$/

// Each store keeps its newest backup. An older folder can still hold the only copy of a store this import did not replace.
async function trimBackups(latest: string, stores: { id: string; name: string }[]): Promise<void> {
  const root = app.getPath('userData')
  for (const folder of await promises.readdir(root)) {
    const partitions = join(root, folder, 'Partitions')
    if (folder === latest || !BACKUP_NAME.test(folder) || !isRealDir(join(root, folder)) || !isRealDir(partitions)) continue
    for (const { id, name } of stores) {
      const file = join(partitions, 'profile-' + id, name)
      if (isRealDir(join(partitions, 'profile-' + id)) && isRealDir(dirname(file))) await discardAsync(file)
    }
    // rmdir only removes empty folders, so anything still needed stays.
    const profiles = [...new Set(stores.map(({ id }) => join(partitions, 'profile-' + id)))]
    for (const empty of [...profiles.map(dir => join(dir, 'IndexedDB')), ...profiles, partitions, join(root, folder)]) await promises.rmdir(empty).catch(() => {})
  }
}

/** Website data set aside by imports still holds sign-ins, so it goes with the profile's site data. A copy that stays is an error. */
export async function dropImportBackups(profileId: string): Promise<void> {
  if (!VALID_PROFILE_ID.test(profileId)) throw new Error('Invalid storage destination')
  const root = app.getPath('userData')
  let failed = false
  for (const folder of await promises.readdir(root)) {
    const partitions = join(root, folder, 'Partitions')
    const saved = join(partitions, 'profile-' + profileId)
    if (!BACKUP_NAME.test(folder)) continue
    try {
      if (![join(root, folder), partitions, saved].every(path => stat(path)?.isDirectory())) continue
      await promises.rm(saved, { recursive: true, force: true })
    } catch {
      failed = true
    }
    for (const empty of [partitions, join(root, folder)]) await promises.rmdir(empty).catch(() => {})
  }
  if (failed) throw new Error('Could not remove website data set aside by an import')
}

/** An import that waits for a restart would bring the sign-ins back at the next launch. */
async function dropPendingImport(profileId: string): Promise<void> {
  const root = pendingRoot()
  if (!isRealDir(root)) return
  let units: StagedUnit[] = []
  try {
    units = readManifest()
  } catch {
    // Launch discards an unreadable stage too.
  }
  const kept = units.filter(unit => unit.id !== profileId)
  if (!kept.length) return promises.rm(root, { recursive: true, force: true, maxRetries: 2 })
  const cookies = sessionCookiesPath()
  if (isRealFile(cookies)) {
    let byProfile: Record<string, Electron.CookiesSetDetails[]> = {}
    try {
      byProfile = JSON.parse(await decrypt(readFileSync(cookies))).byProfile
      delete byProfile[profileId]
    } catch {
      // Unreadable cookies cannot be restored either.
    }
    await promises.rm(cookies, { force: true })
    await writeSessionCookies(byProfile)
  }
  if (kept.length === units.length) return
  writeJsonAtomic(manifestPath(), { version: 3, profiles: kept })
  for (const unit of units) if (unit.id === profileId) await promises.rm(join(root, unit.stage), { recursive: true, force: true })
}

/** Clearing a profile's site data covers what an import staged for the next launch and what earlier imports set aside. */
export async function dropImportedStorage(profileId: string): Promise<void> {
  const run = staging.then(() => dropPendingImport(profileId))
  staging = run.catch(() => {})
  const results = await Promise.allSettled([run, dropImportBackups(profileId)])
  for (const result of results) if (result.status === 'rejected') throw result.reason
}

// A rename either happened or left its source in place. Reversing in this order is safe to resume after interruption.
function rollback(journal: Journal, profiles: StageMap): void {
  if (!BACKUP_NAME.test(journal.backup) || !Array.isArray(journal.replacements)) throw new Error('Invalid storage recovery journal')
  for (const entry of [...journal.replacements].reverse()) {
    const { staged, target, saved } = pathsFor(journal, profiles, entry)
    if (entry.existing && !stat(saved)) {
      if (!stat(target)) throw new Error('Missing original website data')
      continue
    }
    if (entry.incoming && !stat(staged)) renameSync(target, staged)
    if (entry.existing) {
      if (stat(target)) throw new Error('Storage recovery destination is occupied')
      renameSync(saved, target)
    }
  }
}

interface ApplyResult {
  applied: number
  backupDir?: string
  error?: string
  recoveryRequired?: boolean
}

/** Run before Chromium opens any profile. Never fall back to copying and deleting a live store. */
export function applyPendingStorageImports(activeProfiles?: Set<string>): ApplyResult {
  const root = pendingRoot()
  const journalFile = join(root, 'rollback.json')
  const installed = new Map<string, string[]>()
  const skipped = new Set<string>()
  const replaced: { id: string; name: string }[] = []
  let applied = 0
  let backupDir: string | undefined
  try {
    if (!stat(root)) return { applied: 0 }
    if (!lstatSync(root).isDirectory()) throw new Error('Invalid staging directory')
    if (!stat(manifestPath())) {
      discard(root)
      return { applied: 0 }
    }
    const units = readManifest()
    const profiles = new Map(units.map(unit => [unit.stage, unit]))
    if (stat(journalFile)) throw new Error('Interrupted storage import')
    ensureDirectory(join(app.getPath('sessionData'), 'Partitions'))
    const journal: Journal = { backup: 'pre-import-' + timestampSlug() + '-' + randomUUID(), replacements: [] }
    const plans = new Map<StagedUnit, Replacement[]>()
    for (const unit of units) {
      try {
        if (activeProfiles && !activeProfiles.has(unit.id)) throw new Error('Profile was removed')
        const entries = planUnit(unit)
        journal.replacements.push(...entries)
        plans.set(unit, entries)
      } catch {
        skipped.add(unitLabel(unit.key))
      }
    }
    writeJsonAtomic(journalFile, journal)
    for (const [unit, entries] of plans) {
      try {
        for (const entry of entries) {
          const { staged, target, saved } = pathsFor(journal, profiles, entry)
          if (entry.existing !== !!stat(target)) throw new Error('Website data changed during import')
          if (entry.existing) {
            ensureDirectory(dirname(saved))
            renameSync(target, saved)
          }
          if (entry.incoming) renameSync(staged, target)
        }
      } catch {
        rollback({ ...journal, replacements: entries }, profiles)
        skipped.add(unitLabel(unit.key))
        continue
      }
      if (entries.some(entry => entry.existing)) {
        backupDir ??= join(app.getPath('userData'), journal.backup)
        const folder = sharedStores.includes(unit.key) ? '' : 'IndexedDB'
        for (const name of new Set([...siblingNames(unit.key).map(item => join(folder, item)), ...entries.map(entry => entry.name)])) replaced.push({ id: unit.id, name })
      }
      const keys = installed.get(unit.id) ?? []
      keys.push(unit.key)
      installed.set(unit.id, keys)
      applied++
    }
    // Removing the manifest commits the batch. Cleanup must never replay it.
    rmSync(manifestPath())
  } catch {
    try {
      if (!lstatSync(root).isDirectory()) throw new Error('Invalid staging directory')
      if (stat(journalFile)) {
        if (!lstatSync(journalFile).isFile()) throw new Error('Invalid recovery journal')
        const units = readManifest(true)
        rollback(JSON.parse(readFileSync(journalFile, 'utf8')), new Map(units.map(unit => [unit.key ? unit.stage : unit.id, unit])))
      }
      rmSync(manifestPath(), { force: true })
      discard(root)
      return { applied: 0, error: 'OpenArc kept your previous website data. Check available disk space, close the source browser and import website data again in Settings.' }
    } catch {
      return { applied: 0, recoveryRequired: true, error: 'OpenArc needs to restore your previous website data before opening your profiles. Check disk space and file permissions, then reopen OpenArc to retry recovery.' }
    }
  }

  const result: ApplyResult = { applied, backupDir }
  if (skipped.size) {
    const names = [...skipped].slice(0, 8).join(', ') + (skipped.size > 8 ? ` and ${skipped.size - 8} more` : '')
    result.error = `OpenArc kept your previous data for ${names}. Check disk space and import the skipped data again in Settings.`
  }
  if (!applied) {
    discard(root)
    return result
  }
  for (const [id, keys] of installed) {
    try {
      updateOriginIndex(id, keys, backupDir)
    } catch {
      // The site data remains usable even if the derived Settings index could not be refreshed.
    }
  }
  try {
    if (backupDir) {
      writeJsonAtomic(lastBackupMetaPath(), { backupDir, appliedAt: Date.now() })
      void trimBackups(basename(backupDir), replaced).catch(() => {})
    }
  } catch {
    result.error = [result.error, 'You can find your previous data in ' + backupDir].filter(Boolean).join(' ')
  }
  try {
    if (stat(sessionCookiesPath())?.isFile()) renameSync(sessionCookiesPath(), sessionCookiesPath(true))
  } catch {
    result.error = [result.error, 'OpenArc could not restore temporary login cookies. Some sites may ask you to sign in again.'].filter(Boolean).join(' ')
  }
  discard(root)
  return result
}

export function hasPendingSessionCookies(): boolean {
  return isRealFile(sessionCookiesPath(true))
}

/** Restores session-only cookies preserved across the restart triggered by website storage import. */
export async function restorePendingSessionCookies(sessionFor: (profileId: string) => Session | null): Promise<number> {
  const file = sessionCookiesPath(true)
  if (!isRealFile(file)) return 0
  let raw: Buffer
  try {
    raw = readFileSync(file)
  } finally {
    rmSync(file, { force: true })
  }
  if (isolatedTestVault || !await canEncrypt()) return 0
  try {
    const parsed = JSON.parse(await decrypt(raw)) as { version?: number; byProfile?: Record<string, Electron.CookiesSetDetails[]> }
    if (parsed.version !== 1 || !parsed.byProfile || typeof parsed.byProfile !== 'object') return 0
    let restored = 0
    for (const [profileId, list] of Object.entries(parsed.byProfile)) {
      if (!VALID_PROFILE_ID.test(profileId) || !Array.isArray(list)) continue
      const ses = sessionFor(profileId)
      if (!ses) continue
      for (let i = 0; i < list.length; i += 50) {
        const results = await Promise.allSettled(list.slice(i, i + 50).map(cookie => ses.cookies.set(cookie)))
        restored += results.filter(r => r.status === 'fulfilled').length
      }
    }
    return restored
  } catch {
    return 0
  }
}

export function latestImportBackup(): string | null {
  const metaFile = lastBackupMetaPath()
  if (!isRealFile(metaFile)) return null
  try {
    const { backupDir } = JSON.parse(readFileSync(metaFile, 'utf8')) as { backupDir?: unknown }
    if (typeof backupDir !== 'string') return null
    const userData = app.getPath('userData')
    if (!backupDir.startsWith(userData + sep) || !basename(backupDir).startsWith('pre-import-')) return null
    return isRealDir(backupDir) ? backupDir : null
  } catch {
    return null
  }
}

export function hasPendingStorageImport(): boolean {
  return isRealFile(manifestPath())
}
