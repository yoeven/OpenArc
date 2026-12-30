import { ipcRenderer } from 'electron'
import type { AppearanceArea, PendingAppearance } from '@shared/siteAppearance'

type Preferences = Record<string, string>

function fillMissing(storage: Storage, values: Preferences) {
  for (const [key, value] of Object.entries(values)) {
    if (storage.getItem(key) === null) storage.setItem(key, value)
  }
}

// The site owns the schema. Never create a database or upgrade its version for an import.
function fillDatabase(name: string, storeName: string, values: Preferences, current: () => Promise<boolean>): Promise<boolean> {
  return new Promise(resolve => {
    let db: IDBDatabase | undefined
    let tx: IDBTransaction | undefined
    let done = false
    const finish = (ok: boolean) => {
      done = true
      clearTimeout(timer)
      db?.close()
      resolve(ok)
    }
    const cancel = () => {
      try { tx?.abort() } catch {}
      finish(false)
    }
    const request = indexedDB.open(name)
    const timer = setTimeout(cancel, 1500)
    request.onupgradeneeded = () => request.transaction?.abort()
    request.onerror = request.onblocked = () => finish(false)
    request.onsuccess = async () => {
      db = request.result
      if (done || !db.objectStoreNames.contains(storeName)) return finish(false)
      db.onversionchange = cancel
      try {
        if (!await current() || done) return finish(false)
        tx = db.transaction(storeName, 'readwrite')
        const store = tx.objectStore(storeName)
        if (store.keyPath !== null || store.autoIncrement || store.indexNames.length) return cancel()
        tx.onabort = () => finish(false)
        tx.oncomplete = () => finish(true)
        for (const [key, value] of Object.entries(values)) {
          const present = store.count(key)
          present.onsuccess = () => {
            if (!done && !present.result) store.add(value, key)
          }
        }
      } catch {
        cancel()
      }
    }
  })
}

async function fillDeferred(appearance: PendingAppearance) {
  const applied: AppearanceArea[] = []
  const current = async () => location.origin === appearance.origin && window.origin === appearance.origin &&
    await ipcRenderer.invoke('appearance-current', appearance.id) === true
  if (appearance.themeCookie && !location.port) {
    try {
      if (await cookieStore.get('theme')) {
        applied.push('themeCookie')
      } else if (await current()) {
        await cookieStore.set({ name: 'theme', value: appearance.themeCookie, path: '/', sameSite: 'strict' })
        if (await cookieStore.get('theme')) applied.push('themeCookie')
      }
    } catch {
      // A blocked cookie must not prevent database preferences from being applied.
    }
  }
  if (appearance.idbKeyval || appearance.localForage) {
    try {
      const databases = await indexedDB.databases()
      await Promise.all(([
        ['keyval-store', 'keyval', 'idbKeyval'],
        ['localforage', 'keyvaluepairs', 'localForage']
      ] as const).map(async ([name, store, key]) => {
        const values = appearance[key]
        if (!values || !databases.some(db => db.name === name)) return
        if (await fillDatabase(name, store, values, current)) applied.push(key)
      }))
    } catch {
      // Leave unavailable stores pending until another visit.
    }
  }
  if (applied.length) ipcRenderer.send('appearance-applied', appearance.id, applied)
}

export function applyAppearance(appearance: PendingAppearance) {
  if (!process.isMainFrame || !window.isSecureContext || location.protocol !== 'https:' ||
    window.origin !== appearance.origin || location.origin !== appearance.origin) return
  const applied: AppearanceArea[] = []
  if (Object.keys(appearance.preferences).length) {
    try {
      fillMissing(localStorage, appearance.preferences)
      applied.push('preferences')
    } catch {
      // Retry on a future visit if the page cannot use local storage.
    }
  }
  if (appearance.sessionPreferences) {
    try {
      fillMissing(sessionStorage, appearance.sessionPreferences)
    } catch {
      // A temporary setting belongs to this tab only, including when access is blocked.
    }
    applied.push('sessionPreferences')
  }
  if (applied.length) ipcRenderer.send('appearance-applied', appearance.id, applied)
  if (appearance.themeCookie || appearance.idbKeyval || appearance.localForage) {
    const apply = () => void fillDeferred(appearance).catch(() => {})
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', apply, { once: true })
    else apply()
  }
}
