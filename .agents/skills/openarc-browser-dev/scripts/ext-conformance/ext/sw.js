importScripts('surface.js', 'harness.js', 'tests-messaging.js', 'tests-tabs.js', 'tests-net.js', 'tests-ui.js', 'tests-data.js', 'tests-misc.js')

self.oaEvents = []
self.oaHello = []
const note = (name) => (...args) => self.oaEvents.push({ name, args: JSON.parse(JSON.stringify(args)), at: Date.now() })

chrome.runtime.onInstalled.addListener((details) => chrome.storage.local.set({ _installed: details }))
chrome.runtime.onStartup.addListener(() => chrome.storage.local.set({ _startup: Date.now() }))
chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg || msg.to) return
  const from = { id: sender.id, url: sender.url, origin: sender.origin, frameId: sender.frameId, documentId: sender.documentId, tab: sender.tab ? { id: sender.tab.id, url: sender.tab.url, windowId: sender.tab.windowId } : null }
  if (msg.echo !== undefined) sendResponse({ echoed: msg.echo, from })
  else if (msg.echoAsync !== undefined) {
    setTimeout(() => sendResponse({ echoed: msg.echoAsync, from }), 60)
    return true
  } else if (msg.hello) self.oaHello.push({ msg, from })
})
chrome.runtime.onConnect.addListener((port) => {
  if (port.name === 'echo-port') port.onMessage.addListener((m) => port.postMessage({ echoed: m, name: port.name, from: { url: port.sender?.url, tab: port.sender?.tab?.id ?? null, frameId: port.sender?.frameId } }))
  if (port.name === 'close-me') port.disconnect()
})
chrome.runtime.onMessageExternal.addListener((msg, sender, sendResponse) => sendResponse({ external: msg, from: sender.url }))
chrome.action.onClicked.addListener(note('action.onClicked'))
chrome.contextMenus?.onClicked.addListener(note('contextMenus.onClicked'))
chrome.commands?.onCommand.addListener(note('commands.onCommand'))
chrome.omnibox?.onInputEntered.addListener(note('omnibox.onInputEntered'))
chrome.notifications?.onClicked.addListener(note('notifications.onClicked'))
chrome.notifications?.onClosed.addListener(note('notifications.onClosed'))

// An idle worker is stopped after 30 s and the runner could no longer reach it; an API call resets the timer.
setInterval(() => chrome.runtime.getPlatformInfo(), 20000)

// Listeners registered while the worker first runs, as extensions do (events for a stopped worker go only to these).
self.oaTop = { storage: 0, alarm: 0, session: 0 }
chrome.storage.onChanged.addListener(() => self.oaTop.storage++)
chrome.storage.session.onChanged.addListener(() => self.oaTop.session++)
chrome.alarms?.onAlarm.addListener(() => self.oaTop.alarm++)
