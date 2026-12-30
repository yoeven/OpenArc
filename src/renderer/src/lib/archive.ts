import type { ArchiveAfter, ArchiveEntry } from '@shared/types'

export const ARCHIVE_TIMES: [ArchiveAfter, string][] = [
  ['12h', '12 hours'],
  ['24h', '24 hours'],
  ['7d', '7 days'],
  ['30d', '30 days'],
  ['never', 'Never']
]

export type ArchiveFilter = 'all' | 'auto' | 'closed' | 'little'

export const ARCHIVE_FILTERS: { id: ArchiveFilter; label: string }[] = [
  { id: 'all', label: 'All' },
  { id: 'auto', label: 'Auto-archived' },
  { id: 'closed', label: 'Closed' },
  { id: 'little', label: 'Little OpenArc' }
]

export function archiveRows(entries: ArchiveEntry[] | undefined, profileId: string | null | undefined, filter: ArchiveFilter, query: string): ArchiveEntry[] {
  if (!profileId || !entries) return []
  return entries.filter(entry => {
    if (entry.profileId !== profileId || (filter !== 'all' && entry.reason !== filter)) return false
    return !query || entry.title.toLowerCase().includes(query) || entry.url.toLowerCase().includes(query)
  })
}
