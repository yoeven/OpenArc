import type { IpcMainEvent, WebContents } from 'electron'

const removers = new WeakMap<WebContents, (() => void)[]>()

// Electron can retain the last page's IPC emitter in the session after the page closes.
export function onPageIpc<T extends unknown[]>(wc: WebContents, channel: string, handle: (event: IpcMainEvent, ...args: T) => void): void {
  const ipc = wc.ipc
  let cleanup = removers.get(wc)
  if (!cleanup) {
    const list: (() => void)[] = []
    removers.set(wc, list)
    wc.once('destroyed', () => {
      removers.delete(wc)
      for (const remove of list) remove()
    })
    cleanup = list
  }
  ipc.on(channel, handle)
  cleanup.push(() => ipc.off(channel, handle))
}
