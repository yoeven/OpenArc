import { webContents, type Session, type WebContents, type WebFrameMain } from 'electron'
import { hasDocumentStorage } from './embeddedStorage'
import { onPageIpc } from './pageIpc'

export type CookiePolicy = { mode: 'allow' | 'block' | 'filter'; exceptions: ((top: URL) => boolean)[] }
type Target = {
  sessionId?: string
  targetId?: string
  type?: string
  url?: string
  restricted?: boolean
  transition?: Promise<boolean>
  grant?: WebFrameMain
}

const policies = new WeakMap<Session, CookiePolicy>()
const controls = new WeakMap<WebContents, PrivateCookies>()

// Chromium binds cookie overrides during navigation. Each out-of-process frame has its own
// Network agent. Keep response buffers off and never retain network events or request bodies.
const limits = { maxTotalBufferSize: 0, maxResourceBufferSize: 0, maxPostDataSize: 1 }
// Pausing new targets can stall frame commits in Electron. Register overrides as soon as the agent attaches.
const children = { autoAttach: true, waitForDebuggerOnStart: false, flatten: true, filter: [{ type: 'iframe' }, { type: 'worker' }] }

class PrivateCookies {
  private root: Target = {}
  private frames = new Map<string, Target>()
  private grants = new Set<WebFrameMain>()
  private navigating = false
  private binding = false
  private attached = false
  private failed = false

  constructor(private wc: WebContents, private policy: CookiePolicy) {
    const debug = wc.debugger
    const message = (_event: unknown, method: string, params: { sessionId: string; targetInfo: Target }): void => {
      if (method === 'Target.attachedToTarget') {
        const { sessionId, targetInfo } = params
        const target: Target = { sessionId, targetId: targetInfo.targetId, type: targetInfo.type, url: targetInfo.url }
        this.frames.set(sessionId, target)
        this.configure(target)
      } else if (method === 'Target.targetInfoChanged' && params.targetInfo.type === 'iframe') {
        for (const target of this.frames.values()) {
          if (target.targetId === params.targetInfo.targetId) target.url = params.targetInfo.url
        }
      } else if (method === 'Target.detachedFromTarget') {
        const target = this.frames.get(params.sessionId)
        if (target) this.clearGrant(target)
        this.frames.delete(params.sessionId)
      }
    }
    const detached = (): void => {
      this.attached = false
      this.frames.clear()
      this.grants.clear()
      this.root = {}
    }
    debug.on('message', message)
    debug.on('detach', detached)
    onPageIpc(wc, 'private-cookie-frame-ready', event => {
      const frame = event.senderFrame
      if (!frame || frame.isDestroyed() || frame.detached || frame.top !== wc.mainFrame || this.blocked()) return
      for (const target of this.frames.values()) {
        if (target.type === 'iframe' && target.url === frame.url) void this.restrict(target, false)
      }
    })
    wc.on('did-start-navigation', details => {
      if (details.isSameDocument) return
      if (details.isMainFrame) {
        this.navigating = true
        this.connect()
      }
      if (!this.grants.size) return
      for (const target of this.frames.values()) {
        if (target.grant && (details.isMainFrame || target.grant === details.frame)) {
          this.clearGrant(target)
          void this.restrict(target, this.blocked())
        }
      }
    })
    wc.on('did-navigate', () => {
      this.navigating = false
      this.refresh()
    })
    wc.on('did-frame-navigate', () => {
      if (!this.binding) return
      this.binding = false
      void this.restrict(this.root, this.blocked())
    })
    wc.on('did-stop-loading', () => {
      if (!this.binding && !this.navigating) return
      this.navigating = this.binding = false
      this.refresh()
    })
    wc.once('destroyed', () => {
      debug.off('message', message)
      debug.off('detach', detached)
      detached()
      controls.delete(wc)
    })
    this.connect()
  }

  private blocked(): boolean {
    if (this.policy.mode === 'allow') return false
    if (this.policy.mode === 'block' || this.navigating || !this.policy.exceptions.length) return true
    const top = URL.parse(this.wc.getURL())
    return !top || !this.policy.exceptions.some(matches => matches(top))
  }

  bindFrame(): void {
    // Even on an excepted site, bind a revocable cookie manager at commit. Release
    // the parent after commit and the frame after its preload binds Cookie Store.
    if (!this.attached || this.root.restricted) return
    this.binding = true
    void this.restrict(this.root, true)
  }

  private connect(): void {
    const debug = this.wc.debugger
    if (!this.attached && !debug.isAttached()) {
      try {
        debug.attach('1.3')
        this.attached = true
        this.failed = false
        this.configure(this.root)
      } catch {
        this.failed = true
      }
    } else if (this.attached) void this.restrict(this.root, this.blocked())
  }

  private configure(target: Target): void {
    void this.restrict(target, !target.url || this.blocked())
    void this.wc.debugger.sendCommand('Target.setAutoAttach', children, target.sessionId).catch(() => this.fallback(target))
  }

  private fallback(target: Target): void {
    // A frame can be destroyed with commands still in flight.
    if (target === this.root || (target.sessionId && this.frames.has(target.sessionId))) this.failed = true
  }

  private restrict(target: Target, restricted: boolean): Promise<boolean> {
    if (target.restricted === restricted && target.transition) return target.transition
    target.restricted = restricted
    return target.transition = this.applyRestriction(target, restricted)
  }

  private async applyRestriction(target: Target, restricted: boolean): Promise<boolean> {
    const send = (method: string, params: object) => this.wc.debugger.sendCommand(method, params, target.sessionId)
    try {
      if (restricted) {
        await Promise.all([send('Network.enable', limits), send('Network.setCookieControls', { enableThirdPartyCookieRestriction: true })])
      } else {
        // Clearing the option alone leaves Blink using its already-bound cookie manager.
        await send('Network.disable', {})
      }
      return target.restricted === restricted
    } catch {
      if (target.restricted === restricted) target.restricted = undefined
      this.fallback(target)
      return false
    }
  }

  refresh(policy = this.policy): void {
    this.policy = policy
    if (!this.attached || this.wc.isDestroyed() || this.wc.isCrashed()) return
    const blocked = this.blocked()
    void this.restrict(this.root, blocked)
    for (const target of this.frames.values()) {
      const frame = target.grant
      if (frame && (policy.mode !== 'filter' || frame.isDestroyed() || frame.detached ||
        !hasDocumentStorage(frame, frame.origin, this.wc.mainFrame.origin))) this.clearGrant(target)
      void this.restrict(target, blocked && !target.grant)
    }
  }

  private clearGrant(target: Target): void {
    if (target.grant) this.grants.delete(target.grant)
    target.grant = undefined
  }

  async grant(frame: WebFrameMain): Promise<boolean> {
    if (!this.attached || this.navigating || this.policy.mode !== 'filter') return false
    // Electron identifies the requesting document by URL. Never lift restrictions on
    // the parent or on an ambiguous target, even when two siblings share an origin.
    const matches = [...this.frames.values()].filter(t => t.type === 'iframe' && t.url === frame.url)
    if (matches.length !== 1 || this.wc.mainFrame.framesInSubtree.filter(f => f.url === frame.url).length !== 1) return false
    const target = matches[0]
    this.clearGrant(target)
    target.grant = frame
    this.grants.add(frame)
    let timer: NodeJS.Timeout | undefined
    try {
      const enabled = await Promise.race([this.restrict(target, false), new Promise<boolean>(resolve => {
        timer = setTimeout(() => resolve(false), 2000)
      })])
      return enabled && target.grant === frame && !!target.sessionId && this.frames.get(target.sessionId) === target
    } finally {
      clearTimeout(timer)
    }
  }

  filtersCookies(frame?: WebFrameMain | null): boolean {
    if (!this.attached || this.failed || !this.root.restricted) return false
    // The network filter still narrows a granted frame's requests to its own origin.
    return frame ? !this.grants.has(frame) : !this.grants.size
  }

  ownsDebugger(): boolean {
    return this.attached
  }
}

export function watchPrivateCookies(wc: WebContents): void {
  const policy = policies.get(wc.session)
  if (!policy || wc.getType() === 'remote') return
  const page = controls.get(wc)
  if (page) page.refresh(policy)
  else if (policy.mode !== 'allow') controls.set(wc, new PrivateCookies(wc, policy))
}

export function setPrivateCookiePolicy(session: Session, policy: CookiePolicy): void {
  const existing = policies.has(session)
  policies.set(session, policy)
  if (existing) for (const wc of webContents.getAllWebContents()) if (wc.session === session) watchPrivateCookies(wc)
}

export function releasePrivateCookiePolicy(session: Session): void {
  policies.delete(session)
}

export function nativePrivateCookies(wc: WebContents, frame?: WebFrameMain | null): boolean {
  return !!controls.get(wc)?.filtersCookies(frame)
}

export function privateCookieDebugger(wc: WebContents): boolean {
  return !!controls.get(wc)?.ownsDebugger()
}

export function refreshPrivateCookies(wc: WebContents): void {
  controls.get(wc)?.refresh()
}

export function grantPrivateCookies(wc: WebContents, frame: WebFrameMain): Promise<boolean> | undefined {
  return controls.get(wc)?.grant(frame)
}

export function bindCookieFrame(wc: WebContents): void {
  controls.get(wc)?.bindFrame()
}
