chrome.runtime.onMessage.addListener((m, sender, reply) => {
  if (!m) return
  if (m.cmd === 'cs') reply({ storage: typeof chrome.storage, keys: Object.keys(chrome).sort() })
  else if (m.cmd === 'use') {
    ;(async () => {
      try {
        await chrome.storage.local.set({ cs: 7 })
        reply({ ok: (await chrome.storage.local.get('cs')).cs })
      } catch (e) {
        reply({ error: e.message })
      }
    })()
    return true
  }
})
