// This function is serialized and runs without a closure in the selected tab's isolated world.
async function readSiteAppearance(allowlist, expectedOrigin, selected) {
  const current = () => window === window.top && window.isSecureContext && location.protocol === 'https:' &&
    location.origin === expectedOrigin && window.origin === expectedOrigin
  if (!current()) return null
  const rules = allowlist.flatMap(({ keys, values }) => {
    const rule = new RegExp('^(?:' + values + ')$', 'i')
    return keys.map(key => [key, rule])
  })
  const add = (prefs, key, rule, value) => {
    if (typeof value !== 'string' || !value || value.length > 32) return
    const raw = value.startsWith('"') && value.endsWith('"') ? value.slice(1, -1) : value
    if (rule.test(raw)) prefs[key] = value
  }
  const webSettings = read => {
    const prefs = {}
    try {
      const storage = read()
      for (const [key, rule] of rules) add(prefs, key, rule, storage.getItem(key))
    } catch {
      // Storage access can be denied independently for each area.
    }
    return prefs
  }
  const data = { format: 'openarc-site-appearance', version: 2, origin: expectedOrigin, preferences: webSettings(() => localStorage) }
  if (selected.session) {
    const prefs = webSettings(() => sessionStorage)
    if (Object.keys(prefs).length) data.sessionPreferences = prefs
  }
  if (selected.themeCookie && !location.port) {
    try {
      const theme = await cookieStore.get('theme')
      if (theme?.name === 'theme' && theme.secure === true && theme.domain === null && theme.path === '/' &&
        theme.partitioned === false && ['dark', 'light', 'system'].includes(theme.value)) data.themeCookie = theme.value
    } catch {
      // Never fall back to enumerating cookies.
    }
  }
  if (!selected.databases || !current()) return current() ? data : null

  // Read just the known display keys from existing idb-keyval and localForage stores.
  // Abort creation if the site deletes a database between discovery and open.
  const readStore = (name, storeName) => new Promise(resolve => {
    const request = indexedDB.open(name)
    let done = false
    let db
    const finish = prefs => {
      done = true
      clearTimeout(timer)
      db?.close()
      resolve(prefs)
    }
    const timer = setTimeout(() => finish(), 1200)
    request.onupgradeneeded = () => request.transaction.abort()
    request.onerror = request.onblocked = () => finish()
    request.onsuccess = () => {
      db = request.result
      if (done || !current() || !db.objectStoreNames.contains(storeName)) return finish()
      db.onversionchange = () => finish()
      try {
        const tx = db.transaction(storeName, 'readonly')
        const store = tx.objectStore(storeName)
        if (store.keyPath !== null || store.autoIncrement || store.indexNames?.length) return finish()
        const prefs = {}
        tx.onabort = () => finish()
        tx.oncomplete = () => finish(prefs)
        for (const [key, rule] of rules) {
          const entry = store.get(key)
          entry.onsuccess = () => add(prefs, key, rule, entry.result)
        }
      } catch {
        finish()
      }
    }
  })
  try {
    const databases = await indexedDB.databases()
    await Promise.all([
      ['keyval-store', 'keyval', 'idbKeyval'],
      ['localforage', 'keyvaluepairs', 'localForage']
    ].map(async ([name, store, field]) => {
      if (!current() || !databases.some(db => db.name === name)) return
      const prefs = await readStore(name, store)
      if (prefs && Object.keys(prefs).length) data[field] = prefs
    }))
  } catch {
    // Unsupported or disabled IndexedDB does not prevent a Web Storage export.
  }
  return current() ? data : null
}
