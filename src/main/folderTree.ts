import { store } from './store'
import { tabs } from './tabs'
import { repairReferences } from './tabHistory'

export function folderTree(folderId: string): Set<string> {
  const children = new Map<string, string[]>()
  for (const folder of Object.values(store.state.folders)) {
    if (!folder.parentId) continue
    const siblings = children.get(folder.parentId) ?? []
    siblings.push(folder.id)
    children.set(folder.parentId, siblings)
  }
  const ids = new Set([folderId])
  for (const id of ids) for (const child of children.get(id) ?? []) ids.add(child)
  return ids
}

// Call only after the entire selection is confirmed and windows have chosen replacement tabs.
export function removeFolderTree(folderId: string): void {
  const ids = folderTree(folderId)
  const removing = Object.values(store.state.tabs).filter(t => t.folderId && ids.has(t.folderId)).map(t => t.id)
  for (const id of removing) tabs.resetSession(id)
  store.update(s => {
    for (const id of removing) delete s.tabs[id]
    for (const id of ids) delete s.folders[id]
    repairReferences(s)
  })
}
