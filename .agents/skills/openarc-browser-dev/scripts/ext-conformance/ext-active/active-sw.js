let clicks = 0
chrome.action.onClicked.addListener(() => clicks++)
chrome.runtime.onMessage.addListener((m, sender, reply) => {
  if (!m || m.to !== 'worker') return
  if (m.cmd === 'clicks') reply({ v: clicks })
  else if (m.cmd === 'exec') {
    chrome.scripting.executeScript({ target: { tabId: m.tabId }, func: () => location.href }).then(
      (r) => reply({ v: { ok: r[0].result } }),
      (e) => reply({ v: { error: e.message } })
    )
    return true
  }
})
const oaOpenPage = async () => (await chrome.tabs.create({ url: chrome.runtime.getURL('page.html'), active: true })).id
