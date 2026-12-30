document.documentElement.dataset.oaContent = document.readyState
chrome.runtime.sendMessage({ hello: 'content', href: location.href, top: window === top, readyState: document.readyState }).catch(() => {})
chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg || msg.to !== 'content') return
  const reply = (p) => { Promise.resolve(p).then((v) => sendResponse({ ok: true, v }), (e) => sendResponse({ ok: false, error: String((e && e.message) || e) })); return true }
  switch (msg.cmd) {
    case 'ping': return reply({ pong: msg.value, href: location.href, top: window === top, senderId: sender.id, senderTab: sender.tab ?? null })
    case 'api': return reply({ id: chrome.runtime.id, namespaces: Object.keys(chrome).sort(), getURL: chrome.runtime.getURL('war.txt'), manifest: chrome.runtime.getManifest().name, message: chrome.i18n.getMessage('name'), tabs: typeof chrome.tabs, incognito: chrome.extension?.inIncognitoContext })
    case 'echo': return reply(chrome.runtime.sendMessage({ echo: msg.value }))
    case 'port': return reply(new Promise((resolve) => { const port = chrome.runtime.connect({ name: 'echo-port' }); port.onMessage.addListener((m) => { port.disconnect(); resolve(m) }); port.postMessage(msg.value) }))
    case 'storage': return reply(chrome.storage.local.set({ fromContent: msg.value }).then(() => chrome.storage.local.get('fromContent')))
    case 'sync': return reply((async () => {
      const heard = []
      const whole = (changes, area) => heard.push(['storage', area, Object.keys(changes).sort()])
      const own = (changes) => heard.push(['sync', Object.keys(changes).sort()])
      chrome.storage.onChanged.addListener(whole)
      chrome.storage.sync.onChanged.addListener(own)
      await chrome.storage.sync.set({ csA: { n: msg.value }, csB: 'two' })
      const got = await chrome.storage.sync.get(['csA', 'csB', 'csNone'])
      const withDefault = await chrome.storage.sync.get({ csNone: 'fallback' })
      const viaCallback = await new Promise((resolve) => chrome.storage.sync.get('csB', (items) => resolve([items, chrome.runtime.lastError === undefined])))
      const bytes = await chrome.storage.sync.getBytesInUse('csB')
      const keys = (await chrome.storage.sync.getKeys()).filter((k) => k.startsWith('cs')).sort()
      const tooBig = await chrome.storage.sync.set({ csBig: 'x'.repeat(9000) }).then(() => 'stored', (e) => e.message)
      const tooBigCallback = await new Promise((resolve) => chrome.storage.sync.set({ csBig: 'x'.repeat(9000) }, () => resolve(chrome.runtime.lastError && chrome.runtime.lastError.message)))
      await chrome.storage.sync.remove('csB')
      const afterRemove = await chrome.storage.sync.get(['csA', 'csB'])
      await chrome.storage.local.set({ csLocal: 1 })
      await chrome.storage.local.remove('csLocal')
      // The worker writes to sync now; this script hears it.
      await chrome.runtime.sendMessage({ syncWrite: { fromWorker: msg.value } })
      for (let i = 0; i < 40 && !heard.some((h) => h[0] === 'sync' && h[1].includes('fromWorker')); i++) await new Promise((r) => setTimeout(r, 50))
      chrome.storage.onChanged.removeListener(whole)
      chrome.storage.sync.onChanged.removeListener(own)
      const managed = await chrome.storage.managed.get(null)
      const managedSet = await chrome.storage.managed.set({ a: 1 }).then(() => 'stored', (e) => e.message)
      return { got, withDefault, viaCallback, bytes, keys, tooBig, tooBigCallback, afterRemove, heard, managed, managedSet, limits: [chrome.storage.sync.QUOTA_BYTES, chrome.storage.sync.QUOTA_BYTES_PER_ITEM, chrome.storage.sync.MAX_ITEMS], listening: chrome.storage.onChanged.hasListener(whole) }
    })())
    case 'shim': return reply(fetch(chrome.runtime.getURL('openarc-content.js')).then((r) => 'readable ' + r.status, () => 'blocked'))
    case 'war': return reply(fetch(chrome.runtime.getURL('war.txt')).then((r) => r.text()))
    case 'shadow': return reply(Promise.resolve(chrome.dom.openOrClosedShadowRoot(document.getElementById('host'))?.innerHTML))
    case 'css': return reply(getComputedStyle(document.documentElement).getPropertyValue('--oa-content-css').trim())
    case 'mainWorld': return reply(typeof window.pageVar)
    case 'frame': return reply(new Promise((resolve) => { const f = document.createElement('iframe'); f.src = chrome.runtime.getURL('frame.html'); window.addEventListener('message', (e) => e.data && e.data.oaFrame && resolve(e.data.oaFrame)); document.body.appendChild(f) }))
  }
})
chrome.runtime.onConnect.addListener((port) => port.onMessage.addListener((m) => port.postMessage({ fromContent: m, top: window === top, name: port.name })))
