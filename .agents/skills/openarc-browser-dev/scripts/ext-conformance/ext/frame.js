// An extension frame inside a web page: it must have the extension's full API, and events must reach it.
;(async () => {
  const out = { tabs: typeof chrome.tabs?.query, storage: typeof chrome.storage?.local }
  try { out.current = (await chrome.tabs.getCurrent())?.url ?? null } catch (e) { out.current = 'ERR ' + e.message }
  try { out.echo = (await chrome.runtime.sendMessage({ echo: 'frame' })).echoed } catch (e) { out.echo = 'ERR ' + e.message }
  out.event = await new Promise((resolve) => { chrome.storage.onChanged.addListener((changes) => changes.frameProbe && resolve('fired')); chrome.storage.local.set({ frameProbe: Date.now() }); setTimeout(() => resolve('not fired'), 2000) })
  parent.postMessage({ oaFrame: out }, '*')
})()
