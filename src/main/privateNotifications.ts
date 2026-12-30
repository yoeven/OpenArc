import type { Session, WebContents, WebFrameMain } from 'electron'
import { preloadPath } from './paths'
import { livePermissionFrame, watchPermissionSource } from './permissionSource'

type Pending = { origin: string; answers: ((allowed: boolean) => void)[]; update(): void; finish(): void }

// Chromium keeps an off-the-record origin indistinguishable from an undecided one
// until it has had 1–2 seconds of visible time to ask. No access is ever granted.
export class PrivateNotifications {
  private denied = new Set<string>()
  private pending = new Map<WebFrameMain, Pending>()
  private workers = new Map<number, () => void>()

  constructor(private session: Session, private changed: (origin: string) => void) {
    session.serviceWorkers.on('running-status-changed', this.running)
    session.registerPreloadScript({ id: 'openarc-private-worker', type: 'service-worker', filePath: preloadPath('private-worker') })
  }

  state(origin: string): 'prompt' | 'denied' {
    return this.denied.has(origin) ? 'denied' : 'prompt'
  }

  visibilityChanged(): void {
    for (const request of this.pending.values()) request.update()
  }

  request(wc: WebContents, frame: WebFrameMain, origin: string, visible: () => boolean, answer: (allowed: boolean) => void): void {
    if (this.denied.has(origin) || !/^https?:\/\//.test(origin)) return answer(false)
    for (let current: WebFrameMain | null = frame; current; current = current.parent) {
      if (current.origin !== origin) return answer(false)
    }
    const existing = this.pending.get(frame)
    if (existing) {
      existing.answers.push(answer)
      return
    }
    const answers = [answer]
    let timer: NodeJS.Timeout | undefined
    let remaining = 1000 + Math.random() * 1000
    let since: number | undefined
    const finish = (): void => {
      if (!this.pending.delete(frame)) return
      clearTimeout(timer)
      stop()
      for (const done of answers) done(false)
    }
    const stop = watchPermissionSource(wc, frame, finish)
    const update = (): void => {
      if (!livePermissionFrame(wc, frame) || frame.origin !== origin) return finish()
      const now = performance.now()
      if (!visible()) {
        if (since !== undefined) remaining -= now - since
        since = undefined
        clearTimeout(timer)
        timer = undefined
        return
      }
      if (timer) return
      if (since !== undefined) remaining -= now - since
      since = now
      if (remaining > 0) {
        timer = setTimeout(() => {
          timer = undefined
          update()
        }, remaining)
        timer.unref()
        return
      }
      this.denied.add(origin)
      // Publish before resolving Blink's callback so "denied" isn't read as dismissal.
      this.changed(origin)
      for (const id of this.workers.keys()) {
        const worker = this.session.serviceWorkers.getWorkerFromVersionID(id)
        if (worker && !worker.isDestroyed() && URL.parse(worker.scope)?.origin === origin) {
          try {
            worker.send('openarc-private-denied')
          } catch {
            // An idle worker may stop before dispatch. Its next start reads this decision.
          }
        }
      }
      for (const request of this.pending.values()) if (request.origin === origin) request.finish()
    }
    this.pending.set(frame, { origin, answers, update, finish })
    update()
  }

  private running = ({ runningStatus, versionId }: { runningStatus: string; versionId: number }): void => {
    if (runningStatus === 'stopped' || runningStatus === 'stopping') {
      this.workers.get(versionId)?.()
      return
    }
    const worker = this.session.serviceWorkers.getWorkerFromVersionID(versionId)
    if (!worker || worker.isDestroyed() || this.workers.has(versionId)) return
    const ipc = worker.ipc
    const origin = URL.parse(worker.scope)?.origin
    const read = (event: Electron.IpcMainServiceWorkerEvent): void => {
      event.returnValue = !!origin && this.state(origin) === 'prompt'
    }
    ipc.on('openarc-private-undecided', read)
    this.workers.set(versionId, () => {
      ipc.off('openarc-private-undecided', read)
      this.workers.delete(versionId)
    })
  }

  dispose(): void {
    this.session.unregisterPreloadScript('openarc-private-worker')
    this.session.serviceWorkers.off('running-status-changed', this.running)
    for (const detach of this.workers.values()) detach()
    for (const request of this.pending.values()) request.finish()
    this.denied.clear()
  }
}
