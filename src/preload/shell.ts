import { contextBridge, ipcRenderer } from 'electron'
import { reportEditing } from './editing'

const view = new URLSearchParams(location.search).get('view')
if ((view === 'shell' || view === 'little') && 'userAgentData' in navigator) {
  ipcRenderer.send('browser-hints', (navigator.userAgentData as { toJSON(): unknown }).toJSON())
}

contextBridge.exposeInMainWorld('openarc', {
  invoke: (name: string, payload?: unknown) => ipcRenderer.invoke('action', name, payload),
  on: (event: string, cb: (payload: unknown) => void) => {
    const listener = (_e: Electron.IpcRendererEvent, payload: unknown): void => cb(payload)
    ipcRenderer.on(event, listener)
    return () => { ipcRenderer.removeListener(event, listener) }
  },
  subscribe: () => ipcRenderer.send('subscribe'),
  reportControlFailure: () => ipcRenderer.send('control-render-failed'),
  platform: process.platform,
  macVersion: process.platform === 'darwin' ? Number(process.getSystemVersion().split('.')[0]) : 0
})

reportEditing()
