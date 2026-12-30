import { app, components, ipcMain, webContents, webFrameMain, type WebContents, type WebFrameMain } from 'electron'

export let installingWidevine = false

function updatesDisabled(): boolean {
  return components.updatesEnabled === false || app.commandLine.hasSwitch('disable-component-update')
}

export function widevineStatus(): string | null {
  if (!components?.WIDEVINE_CDM_ID) return null
  const status = components.status()[components.WIDEVINE_CDM_ID]
  const disabled = updatesDisabled()
  if (!status?.version) {
    if (disabled) return 'Not installed. Component updates are disabled.'
    return installingWidevine ? 'Installing…' : 'Not installed. Check your connection and restart OpenArc.'
  }
  const state = ['new', 'updated', 'up-to-date'].includes(status.status) ? 'Installed' : status.status
  return `${state} (${status.version})${disabled ? '. Updates disabled.' : ''}`
}

// Only unsupported capability probes wait for the first CDM download. On a
// slow link it took over six minutes. Navigation has its own three-second cap.
const FIRST_INSTALL_LIMIT = 15 * 60_000
type Notice = (message: string, affected: (page: WebContents) => boolean) => void
type Probe = { processId: number; frameToken: string; origin: string; result?: Promise<number | false> }
type DocumentProbes = { processId: number; frameToken: string; requests: Map<number, Probe> }

export function watchWidevine(installed: Promise<boolean>, allowed: (page: WebContents, origin: string) => boolean, notice: Notice): void {
  installingWidevine = true
  let attempts = new WeakMap<WebContents, DocumentProbes>()
  const eligible = (page: WebContents, frame: WebFrameMain | null): frame is WebFrameMain =>
    !page.isDestroyed() && !!frame && !frame.isDestroyed() && !frame.detached && frame.top === page.mainFrame &&
    /^https?:\/\//.test(frame.origin) && allowed(page, frame.origin)

  function liveDocument(page: WebContents): DocumentProbes | undefined {
    const document = attempts.get(page)
    if (!document || page.isDestroyed()) return
    const main = page.mainFrame
    if (main.processId === document.processId && main.frameToken === document.frameToken) return document
  }
  function valid(page: WebContents, probe: Probe): boolean {
    const frame = webFrameMain.fromFrameToken(probe.processId, probe.frameToken)
    return eligible(page, frame) && frame.origin === probe.origin
  }
  function report(message: string, only?: number): void {
    try {
      notice(message, page => {
        if (only !== undefined && page.id !== only) return false
        const document = liveDocument(page)
        if (!document) return false
        for (const probe of document.requests.values()) if (valid(page, probe)) return true
        return false
      })
    } catch {
      // A window or frame can disappear before a toast. Always settle the player.
    }
  }

  let ready: Promise<boolean> | undefined
  let readyAt: number | false = false
  let expired = false
  let pending = false
  let deadline: NodeJS.Timeout
  let hint: NodeJS.Timeout
  const installing = 'Installing Widevine for protected video…'
  const complete = installed.catch(() => false).then(ok => {
    installingWidevine = false
    if (ok) readyAt = Date.now()
    clearTimeout(deadline)
    clearTimeout(hint)
    if (ok && expired) report('Widevine installed. Reload to retry protected video.')
    if (!ok && ready) report('Widevine installation failed. Check your connection and restart OpenArc.')
    // Drop frame records after the waiting promise reactions have checked them.
    if (ready) setImmediate(() => { attempts = new WeakMap() })
    return ok
  })
  function start(): Promise<boolean> {
    const timeout = new Promise<boolean>(resolve => {
      hint = setTimeout(() => {
        pending = true
        report(installing)
      }, 5000)
      deadline = setTimeout(() => {
        expired = true
        resolve(false)
        report('Widevine is taking longer than expected. Try again later.')
      }, FIRST_INSTALL_LIMIT)
    })
    return Promise.race([complete, timeout])
  }
  // Keep native pages and frames out of the waiting promise. A single embed
  // losing permission must never decide a sibling's or its parent's result.
  function wait(id: number, node: number, probe: Probe): Promise<number | false> {
    ready ??= start()
    return ready.then(ok => {
      if (!ok) return false
      try {
        const page = webContents.fromId(id)
        return !!page && liveDocument(page)?.requests.get(node) === probe && valid(page, probe) && readyAt
      } catch {
        return false
      }
    })
  }
  ipcMain.handle('wait-for-widevine', ({ sender, senderFrame }) => {
    if (!eligible(sender, senderFrame)) return false
    // Installation can finish between Blink starting a probe and its failure reaching us.
    if (!installingWidevine) return !expired && readyAt
    if (updatesDisabled() && !components.status()[components.WIDEVINE_CDM_ID]?.version) return false
    let document = liveDocument(sender)
    const { processId, frameToken, origin, frameTreeNodeId } = senderFrame
    if (!document) {
      const main = sender.mainFrame
      document = { processId: main.processId, frameToken: main.frameToken, requests: new Map() }
      attempts.set(sender, document)
    }
    const previous = document.requests.get(frameTreeNodeId)
    if (previous?.processId === processId && previous.frameToken === frameToken && previous.origin === origin) {
      return !expired && (previous.result ?? false)
    }
    const probe: Probe = { processId, frameToken, origin }
    document.requests.set(frameTreeNodeId, probe)
    if (expired) return false
    if (pending && document.requests.size === 1) report(installing, sender.id)
    probe.result = wait(sender.id, frameTreeNodeId, probe)
    return probe.result
  })
}
