chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (!msg || msg.to !== 'offscreen') return
  if (msg.cmd === 'parse') sendResponse({ ok: true, v: new DOMParser().parseFromString(msg.html, 'text/html').querySelector('b')?.textContent })
  if (msg.cmd === 'apis') sendResponse({ ok: true, v: Object.keys(chrome).sort() })
})
