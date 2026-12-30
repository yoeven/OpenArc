// An extension page (tab, popup or options). The worker's tests drive it with { to: 'page', cmd }.
const commands = {
  ping: () => 'pong',
  surface: () => oaSurface(),
  getCurrent: () => chrome.tabs.getCurrent(),
  windowsCurrent: () => chrome.windows.getCurrent(),
  echo: (m) => chrome.runtime.sendMessage({ echo: m.value }),
  echoAsync: (m) => chrome.runtime.sendMessage({ echoAsync: m.value }),
  echoCallback: (m) => new Promise((resolve) => chrome.runtime.sendMessage({ echo: m.value }, (r) => resolve({ r, lastError: chrome.runtime.lastError?.message ?? null }))),
  port: (m) => new Promise((resolve, reject) => {
    const port = chrome.runtime.connect({ name: 'echo-port' })
    port.onMessage.addListener((reply) => { port.disconnect(); resolve(reply) })
    port.onDisconnect.addListener(() => reject(new Error('port closed: ' + (chrome.runtime.lastError?.message ?? 'no error'))))
    port.postMessage(m.value)
  }),
  portClosed: () => new Promise((resolve) => {
    const port = chrome.runtime.connect({ name: 'close-me' })
    port.onDisconnect.addListener(() => resolve('disconnected'))
  }),
  getViews: () => chrome.extension.getViews().length,
  sessionGet: () => chrome.storage.session.get(null),
  cssMessage: () => [getComputedStyle(document.getElementById('msg'), '::after').content, getComputedStyle(document.getElementById('msg')).getPropertyValue('--ext-id').trim()],
  size: () => [innerWidth, innerHeight, location.search],
  tabCaptureStream: async (m) => {
    const stream = await navigator.mediaDevices.getUserMedia({ audio: false, video: { mandatory: { chromeMediaSource: 'tab', chromeMediaSourceId: m.streamId } } })
    const tracks = stream.getTracks().map((track) => track.kind)
    stream.getTracks().forEach((track) => track.stop())
    return tracks
  },
  getBackgroundPage: () => chrome.runtime.getBackgroundPage().then((bg) => typeof bg),
  clipboard: async (m) => { await navigator.clipboard.writeText(m.value); return 'written' }
}
chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (!msg || msg.to !== 'page') return
  const run = commands[msg.cmd]
  if (!run) return void sendResponse({ ok: false, error: 'unknown page command ' + msg.cmd })
  Promise.resolve()
    .then(() => run(msg))
    .then((v) => sendResponse({ ok: true, v }), (e) => sendResponse({ ok: false, error: String((e && e.message) || e) }))
  return true
})
