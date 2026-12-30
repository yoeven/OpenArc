import { app } from 'electron'
import { join } from 'node:path'

export const isDev = !app.isPackaged && !!process.env['ELECTRON_RENDERER_URL']
export const devServerUrl = process.env['ELECTRON_RENDERER_URL'] ?? ''

export const rendererDir = join(__dirname, '../renderer')
export const preloadPath = (name: 'shell' | 'tab' | 'prompt' | 'document-pip' | 'private-worker' | 'extension-compat' | 'user-scripts'): string => join(__dirname, '../preload', `${name}.js`)

/** URL for the browser UI renderer in a given mode (shell, overlay, little). */
export function uiUrl(view: string, extra: Record<string, string> = {}): string {
  const params = new URLSearchParams({ view, ...extra }).toString()
  if (isDev) return `${devServerUrl}/?${params}`
  return `openarc://ui/?${params}`
}
