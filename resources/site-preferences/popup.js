const site = document.getElementById('site')
const statusText = document.getElementById('status')
const exportButton = document.getElementById('export')
const choices = document.getElementById('choices')
const sessionChoice = document.getElementById('session')
const databaseChoice = document.getElementById('databases')
const themeChoice = document.getElementById('themeCookie')

function setEnabled(enabled) {
  choices.disabled = !enabled
  exportButton.disabled = !enabled
}

async function activeSite() {
  const tabs = await chrome.tabs.query({ active: true, currentWindow: true })
  if (tabs.length !== 1) return null
  const [tab] = tabs
  if (tab.active !== true || tab.incognito !== false || !Number.isInteger(tab.id) || tab.id < 0 || !Number.isInteger(tab.windowId) || tab.windowId < 0 || tab.pendingUrl || !tab.url) return null
  const url = new URL(tab.url)
  if (url.protocol !== 'https:' || url.username || url.password || url.origin.length > 300) return null
  return { tabId: tab.id, windowId: tab.windowId, origin: url.origin }
}

async function stillSelected(selected) {
  const current = await activeSite()
  if (current && current.tabId === selected.tabId && current.windowId === selected.windowId && current.origin === selected.origin) return true
  statusText.textContent = 'The tab changed. Reopen this popup on the site you want to export.'
  return false
}

function download(file) {
  const blob = new Blob([JSON.stringify(file, null, 2)], { type: 'application/json' })
  if (blob.size > 16384) throw Error('Display settings too large')
  const link = document.createElement('a')
  link.download = 'openarc-site-appearance.json'
  link.href = URL.createObjectURL(blob)
  link.click()
  setTimeout(() => URL.revokeObjectURL(link.href), 1000)
}

function checkedPreferences(preferences, allowlist) {
  if (Object.prototype.toString.call(preferences) !== '[object Object]') throw Error('Invalid display settings')
  const checked = {}
  for (const [key, value] of Object.entries(preferences)) {
    const rule = allowlist.find(entry => entry.keys.includes(key))
    if (!rule || typeof value !== 'string' || value.length > 32) throw Error('Unsupported display setting')
    const raw = value.startsWith('"') && value.endsWith('"') ? value.slice(1, -1) : value
    if (!new RegExp('^(?:' + rule.values + ')$', 'i').test(raw)) throw Error('Unsupported value')
    checked[key] = value
  }
  return checked
}

function checkedFile(result, allowlist, options) {
  const { format, version, origin } = result
  const file = { format, version, origin, preferences: checkedPreferences(result.preferences, allowlist) }
  let hasSettings = Object.keys(file.preferences).length > 0
  for (const key of ['sessionPreferences', 'idbKeyval', 'localForage']) {
    const selected = key === 'sessionPreferences' ? options.session : options.databases
    if (!selected || !Object.hasOwn(result, key)) continue
    const preferences = checkedPreferences(result[key], allowlist)
    if (!Object.keys(preferences).length) continue
    file[key] = preferences
    hasSettings = true
  }
  if (options.themeCookie && Object.hasOwn(result, 'themeCookie')) {
    if (new URL(origin).port || !['dark', 'light', 'system'].includes(result.themeCookie)) throw Error('Unsupported theme')
    file.themeCookie = result.themeCookie
    hasSettings = true
  }
  return hasSettings ? file : null
}

async function exportAppearance(selected) {
  const options = {
    session: sessionChoice.checked,
    databases: databaseChoice.checked,
    themeCookie: !new URL(selected.origin).port && themeChoice.checked
  }
  setEnabled(false)
  statusText.textContent = 'Checking display settings…'
  const allowlist = await (await fetch('appearance.json')).json()
  if (!await stillSelected(selected)) return
  const frames = await chrome.scripting.executeScript({
    target: { tabId: selected.tabId, frameIds: [0] },
    world: 'ISOLATED',
    func: readSiteAppearance,
    args: [allowlist, selected.origin, options]
  })
  if (!await stillSelected(selected)) return
  const result = frames.length === 1 && frames[0].frameId === 0 ? frames[0].result : null
  if (result?.origin !== selected.origin || result.format !== 'openarc-site-appearance' || result.version !== 2) {
    statusText.textContent = 'This page can’t export display settings. Try another HTTPS website.'
    return
  }
  const file = checkedFile(result, allowlist, options)
  if (file) {
    download(file)
    statusText.textContent = 'Import the downloaded JSON file in OpenArc.'
  } else {
    statusText.textContent = 'No supported display settings were found for these choices.'
  }
  setEnabled(true)
}

async function showSite() {
  const selected = await activeSite()
  if (!selected) {
    statusText.textContent = 'Open an HTTPS website in a regular window, then try again.'
    return
  }
  site.textContent = selected.origin
  if (new URL(selected.origin).port) {
    themeChoice.disabled = true
    document.getElementById('themeExplanation').textContent = 'Available only on the standard HTTPS port.'
  }
  statusText.textContent = ''
  setEnabled(true)
  exportButton.addEventListener('click', event => {
    if (!event.isTrusted || exportButton.disabled) return
    exportAppearance(selected).catch(() => {
      statusText.textContent = 'Couldn’t export these settings. Reload the page and try again.'
    })
  })
}

showSite().catch(() => {
  statusText.textContent = 'Couldn’t identify this tab. Reopen the popup to try again.'
})
