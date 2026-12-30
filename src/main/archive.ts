import type { ArchiveAfter } from '@shared/types'
import { pendingRecoveryTabs } from './startupRecovery'
import { store } from './store'
import { tabs } from './tabs'
import { windows } from './windows'

const THRESHOLD_MS: Record<ArchiveAfter, number> = {
  '12h': 12 * 3_600_000,
  '24h': 24 * 3_600_000,
  '7d': 7 * 86_400_000,
  '30d': 30 * 86_400_000,
  never: Number.POSITIVE_INFINITY
}

/** Archives Today tabs that have not been used within the configured window. */
function autoArchive(): void {
  const now = Date.now()
  const cutoffs = new Map<string, number>()
  for (const profile of store.state.profiles) {
    const threshold = THRESHOLD_MS[profile.archiveAfter ?? store.state.settings.archiveAfter]
    if (Number.isFinite(threshold)) cutoffs.set(profile.id, now - threshold)
  }
  if (cutoffs.size) {
    const activeIds = new Set(windows.all().flatMap((w) => [...w.shownTabIds(), w.focusedTabId()]).filter((id): id is string => !!id).map(id => tabs.rowId(id)))
    for (const id of pendingRecoveryTabs()) activeIds.add(id)
    const expired: string[] = []
    for (const t of Object.values(store.state.tabs)) {
      if (t.location !== 'today' || t.windowScope !== null) continue
      const cutoff = cutoffs.get(t.profileId)
      if (cutoff === undefined || !Number.isFinite(t.lastActiveAt) || t.lastActiveAt > cutoff || activeIds.has(t.id) || tabs.documentIds(t.id).some(id => tabs.activityBlocker(id))) continue
      expired.push(t.id)
    }
    tabs.closeMany(expired, 'auto')
  }
  const archiveCutoff = now - 90 * 86_400_000
  if (store.state.archive.some((a) => a.archivedAt < archiveCutoff)) {
    store.removeArchived((a) => a.archivedAt < archiveCutoff)
  }
}

export function startMaintenance(): void {
  setTimeout(autoArchive, 5_000)
  setInterval(() => {
    autoArchive()
    tabs.hibernate()
  }, 60_000)
}
