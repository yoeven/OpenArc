import type { OverlayState } from './types'

export const sitePermissionNames = [
  'camera', 'microphone', 'camera+microphone', 'geolocation', 'geolocation-approximate', 'notifications',
  'window-management', 'clipboard-read', 'local-fonts', 'midi', 'midiSysex', 'storage-access'
] as const

export function anchorsToSiteControls(state: OverlayState): boolean {
  return state.kind === 'permission' && !!state.permission && !state.permission.system && !state.permission.fromDocumentPip &&
    (state.permission.permission !== 'storage-access' || !!state.permission.storageParent) &&
    sitePermissionNames.some(name => name === state.permission!.permission)
}

export function overlayRequestId(state?: OverlayState | null): string | undefined {
  switch (state?.kind) {
    case 'permission':
    case 'screenShare':
      return state.permission?.requestId
    case 'deviceChooser':
      return state.chooser?.requestId
    case 'moveTab':
      return state.moveRequestId
    case 'autofillSave':
      return state.autofillSave?.requestId
    case 'passkey':
      return state.passkey?.requestId
  }
}

/** These cards grow out of their pointer and shrink back into it. */
export function hasPointer({ kind }: OverlayState): boolean {
  return ['siteControls', 'translate', 'toolbarExtensions', 'spaceEditor', 'tabIcon'].includes(kind)
}

// Only wheels on exposed content pass through. Modal sheets and native menus own the whole window.
export function allowsBackdropScroll(state: OverlayState): boolean {
  switch (state.kind) {
    case 'commandBar':
    case 'siteControls':
    case 'toolbarExtensions':
    case 'translate':
    case 'downloads':
      return true
    case 'permission':
      return !!state.permission && !state.permission.system && !state.permission.file && !state.permission.permission.startsWith('openExternal:')
    default:
      return false
  }
}
