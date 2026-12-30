/**
 * What Chrome puts on `chrome` in every script world and Electron leaves out: the two page-timing functions
 * (`chrome.csi`, `chrome.loadTimes`) and, on web pages, `chrome.app`. Sites look for them to tell a Chromium browser
 * from something else. Runs in the world it is for (as an argument of executeInMainWorld, or as source text), so it
 * may only use what it declares itself.
 */
export function installChromeObject(withApp: boolean): void {
  /* eslint-disable @typescript-eslint/no-explicit-any */
  const g = globalThis as any
  let chrome = g.chrome
  if (!chrome || typeof chrome !== 'object') {
    chrome = {}
    try {
      Object.defineProperty(g, 'chrome', { value: chrome, configurable: true, enumerable: true, writable: true })
    } catch {
      return
    }
  }
  const seconds = (ms: number): number => (performance.timeOrigin + ms) / 1000
  const entry = (): any => {
    try {
      return performance.getEntriesByType('navigation')[0] ?? {}
    } catch {
      return {}
    }
  }
  const painted = (): number => {
    try {
      return (performance.getEntriesByType('paint')[0] as any)?.startTime ?? 0
    } catch {
      return 0
    }
  }
  const members: Record<string, unknown> = {
    loadTimes: function loadTimes() {
      const nav = entry()
      const protocol: string = nav.nextHopProtocol || 'http/1.1'
      const multiplexed = /^(h2|h3|quic)/.test(protocol)
      const paint = painted()
      return {
        requestTime: seconds(nav.startTime || 0),
        startLoadTime: seconds(nav.startTime || 0),
        commitLoadTime: seconds(nav.responseStart || 0),
        finishDocumentLoadTime: nav.domContentLoadedEventEnd ? seconds(nav.domContentLoadedEventEnd) : 0,
        finishLoadTime: nav.loadEventEnd ? seconds(nav.loadEventEnd) : 0,
        firstPaintTime: paint ? seconds(paint) : 0,
        firstPaintAfterLoadTime: 0,
        navigationType: ({ reload: 'Reload', back_forward: 'BackForward' } as Record<string, string>)[nav.type] ?? 'Other',
        wasFetchedViaSpdy: multiplexed,
        wasNpnNegotiated: multiplexed,
        npnNegotiatedProtocol: multiplexed ? protocol : 'unknown',
        wasAlternateProtocolAvailable: false,
        connectionInfo: protocol
      }
    },
    csi: function csi() {
      const nav = entry()
      return { onloadT: Math.round(performance.timeOrigin + (nav.domContentLoadedEventEnd || 0)), pageT: performance.now(), startE: Math.round(performance.timeOrigin), tran: 15 }
    }
  }
  if (withApp) {
    const InstallState = { DISABLED: 'disabled', INSTALLED: 'installed', NOT_INSTALLED: 'not_installed' }
    const RunningState = { CANNOT_RUN: 'cannot_run', READY_TO_RUN: 'ready_to_run', RUNNING: 'running' }
    members.app = {
      isInstalled: false,
      getDetails: function getDetails() {
        return null
      },
      getIsInstalled: function getIsInstalled() {
        return false
      },
      installState: function installState(callback: unknown) {
        if (typeof callback !== 'function') throw new TypeError('Error in invocation of app.installState(function callback)')
        setTimeout(() => callback(InstallState.NOT_INSTALLED), 0)
      },
      runningState: function runningState() {
        return RunningState.CANNOT_RUN
      },
      InstallState,
      RunningState
    }
  }
  for (const [name, value] of Object.entries(members)) {
    try {
      if (chrome[name] === undefined) Object.defineProperty(chrome, name, { value, configurable: true, enumerable: true, writable: true })
    } catch {
      // The object won't take it.
    }
  }
  /* eslint-enable @typescript-eslint/no-explicit-any */
}
