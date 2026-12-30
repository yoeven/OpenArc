import { globalShortcut, webContents } from 'electron'
import { isRecordingShortcut } from './shortcuts'
import { store } from './store'
import { windows } from './windows'

const ACCEL = 'Alt+CommandOrControl+N'

let registered: boolean | null = null

/** Registers / clears Arc's system-wide ⌥⌘N Little OpenArc shortcut. */
function syncLittleArcGlobalShortcut(): void {
  const enabled = store.state.settings.littleArcGlobalShortcut !== false
  if (registered === enabled) return
  registered = enabled
  try {
    globalShortcut.unregister(ACCEL)
  } catch {
    // Already unregistered.
  }
  if (!enabled) return
  try {
    globalShortcut.register(ACCEL, () => {
      const focused = webContents.getFocusedWebContents()
      if (windows.clearingData || (focused && isRecordingShortcut(focused))) return
      windows.createLittle()
    })
  } catch (err) {
    console.warn('Little OpenArc global shortcut unavailable:', err)
  }
}

export function watchLittleArcGlobalShortcut(): void {
  if (process.env.OA_TEST_WINDOW) return
  syncLittleArcGlobalShortcut()
  store.onChange(() => syncLittleArcGlobalShortcut())
}
