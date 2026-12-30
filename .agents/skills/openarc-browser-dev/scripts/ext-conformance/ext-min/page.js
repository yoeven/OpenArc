const settled = async (make) => { try { return ['resolved', await make()] } catch (e) { return ['rejected', e.message] } }
const tell = (heard) => chrome.runtime.sendMessage({ heard }).catch(() => {})
chrome.permissions.onAdded.addListener((p) => tell(['page onAdded', p, typeof chrome.alarms]))
chrome.permissions.onRemoved.addListener((p) => tell(['page onRemoved', p, typeof chrome.alarms]))
window.last = null
// What a real options page does: the click is the user gesture chrome.permissions.request needs.
document.getElementById('grant').addEventListener('click', async () => {
  const before = typeof chrome.alarms
  const r = await settled(() => chrome.permissions.request({ permissions: ['alarms', 'idle', 'system.cpu'] }))
  window.last = { r, before, after: [typeof chrome.alarms, typeof chrome.idle, typeof (chrome.system && chrome.system.cpu), typeof chrome.bookmarks] }
})
document.getElementById('remove').addEventListener('click', async () => {
  const r = await settled(() => chrome.permissions.remove({ permissions: ['alarms', 'idle', 'system.cpu'] }))
  window.last = { r, after: [typeof chrome.alarms, typeof chrome.idle, typeof (chrome.system && chrome.system.cpu)] }
})
document.getElementById('refuse').addEventListener('click', async () => {
  window.last = { r: await settled(() => chrome.permissions.request({ permissions: ['history'] })) }
})
chrome.runtime.onMessage.addListener((m, sender, reply) => {
  if (!m || m.to !== 'page') return
  if (m.cmd === 'shape') reply({ v: oaShape() })
  else if (m.cmd === 'last') reply({ v: window.last })
})
