// A message starts the worker; the tab closes itself once it has answered or not.
chrome.runtime.sendMessage({ wake: true }).catch(() => {}).finally(() => window.close())
