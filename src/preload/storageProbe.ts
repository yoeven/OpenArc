import { ipcRenderer } from 'electron'

// The prompt preload also runs in popups. Only the top-level document can answer this request.
if (process.isMainFrame) {
  ipcRenderer.on('openarc-check-storage', async (_event, id: number, origin: string, checkQuota: boolean, includeTransient: boolean) => {
    let stored: boolean | undefined
    let transient: boolean | undefined
    let quota: boolean | undefined
    if (location.origin === origin && /^https?:$/.test(location.protocol)) {
      if (checkQuota) {
        try {
          const { usage, usageDetails } = await navigator.storage.estimate() as StorageEstimate & { usageDetails?: { caches?: number } }
          if (typeof usage === 'number') quota = usage > 0
          // A deleted cache with a live handle can still count toward quota until navigation.
          if (quota && usageDetails?.caches === usage) quota = (await caches.keys()).length > 0
        } catch {}
      }
      try { stored = localStorage.length > 0 } catch {}
      if (includeTransient) {
        try { transient = sessionStorage.length > 0 } catch {}
      }
    }
    try {
      ipcRenderer.send('openarc-storage', id, { origin: location.origin, active: navigator.userActivation.hasBeenActive, stored, transient, quota })
    } catch {
      // The document may have gone away during the quota check.
    }
  })
}
