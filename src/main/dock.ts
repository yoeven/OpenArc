import { app, nativeImage } from 'electron'
import { rmSync } from 'node:fs'
import { join } from 'node:path'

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

/** Older versions could save another Dock icon. The app now has one, so drop the saved copy. */
export function discardCustomDockIcon(): void {
  rmSync(join(app.getPath('userData'), 'dock-icon.png'), { force: true })
}
