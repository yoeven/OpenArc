import { app } from 'electron'
import { lstatSync, realpathSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import { join, sep } from 'node:path'
import type { Profile } from '@shared/types'
import { dropImportBackups } from './storageImport'

const partition = (id: string): string => 'persist:profile-' + id

/** Only generated, app-owned directories. Neither imported profile paths nor unpacked extension paths are deletion targets. */
function ownedDirectories(id: string, others: readonly Profile[]): { files: string; storage: string } {
  if (!/^[a-f0-9]{12}$/.test(id) || others.some(p => p.id.toLowerCase() === id || p.partition.toLowerCase() === partition(id))) {
    throw new Error('Invalid or shared profile')
  }
  function directory(root: string, prefix: string): string {
    const path = join(root, prefix + id)
    for (const current of [root, path]) {
      const entry = lstatSync(current, { throwIfNoEntry: false })
      if (entry && !entry.isDirectory()) throw new Error('Linked profile directory')
    }
    for (const other of others) {
      if (!/^[a-z0-9_-]+$/i.test(other.id)) throw new Error('Invalid profile')
      const sibling = join(root, prefix + other.id)
      if (lstatSync(sibling, { throwIfNoEntry: false })?.isSymbolicLink()) {
        const target = realpathSync(path)
        const link = realpathSync(sibling)
        if (link === target || link.startsWith(target + sep)) throw new Error('Shared profile directory')
      }
    }
    return path
  }
  return {
    files: directory(join(app.getPath('userData'), 'Profiles'), ''),
    storage: directory(join(app.getPath('sessionData'), 'Partitions'), 'profile-')
  }
}

export function canDeleteProfile(profile: Profile, profiles: readonly Profile[]): boolean {
  if (profile === profiles[0] || profile.partition !== partition(profile.id)) return false
  try {
    ownedDirectories(profile.id, profiles.filter(p => p !== profile))
    return true
  } catch {
    return false
  }
}

export async function removeProfileFiles(id: string, active: readonly Profile[], onLaunch: boolean): Promise<void> {
  const { files, storage } = ownedDirectories(id, active)
  const options = { recursive: true, force: true, maxRetries: 2 }
  await rm(files, options)
  // Electron retains the partition until quit. Its databases can still be open or flushing.
  if (onLaunch) await rm(storage, options)
  await dropImportBackups(id)
}
