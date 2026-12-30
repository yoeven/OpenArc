import { siteSettingsOrigin } from './urls'

const prefix = 'storage-access:'

export function requiresStorageContext(key: string): boolean {
  return key === 'storage-access' || key === 'top-level-storage-access'
}

/** Permissions live under the requesting origin. Keep the top document's origin in the key. */
export function storageAccessKey(parent: string): string | undefined {
  if (siteSettingsOrigin(parent) === parent) return prefix + parent
}

export function storageAccessParent(key: string): string | undefined {
  if (!key.startsWith(prefix)) return
  const parent = key.slice(prefix.length)
  if (storageAccessKey(parent) === key) return parent
}
