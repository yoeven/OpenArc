import { app, nativeImage } from 'electron'
import { existsSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const iconFile = (): string => join(app.getPath('userData'), 'dock-icon.png')

let iconReady = false

// Electron asks AppKit for the application icon the first time it creates a Dock
// progress bar. The implicit IconServices lookup can stall the main thread.
export function prepareDockProgress(): boolean {
  if (iconReady) return true
  if (!app.dock) return false
  const path = app.isPackaged ? join(process.resourcesPath, 'icon.png') : join(app.getAppPath(), 'build', 'icon.png')
  const icon = nativeImage.createFromPath(path)
  if (icon.isEmpty()) return false
  app.dock.setIcon(icon)
  iconReady = true
  return true
}

/** Applies (and remembers) a custom dock icon; null restores the bundle icon. */
export function applyDockIcon(dataUrl: string | null): void {
  if (process.platform !== 'darwin' || !app.dock) return
  if (!dataUrl) {
    rmSync(iconFile(), { force: true })
    iconReady = false
    app.dock.setIcon(nativeImage.createEmpty())
    return
  }
  const image = nativeImage.createFromDataURL(dataUrl)
  writeFileSync(iconFile(), image.toPNG())
  app.dock.setIcon(image)
  iconReady = !image.isEmpty()
}

export function restoreDockIcon(): void {
  if (process.platform !== 'darwin' || !app.dock || !existsSync(iconFile())) return
  const image = nativeImage.createFromPath(iconFile())
  if (image.isEmpty()) return
  app.dock.setIcon(image)
  iconReady = true
}
