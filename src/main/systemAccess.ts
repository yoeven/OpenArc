import { systemPreferences } from 'electron'
import type { SystemAccessIssue, SystemAccessTarget } from '@shared/types'
import { nativeWindows } from './nativeWindows'

type Status = SystemAccessIssue['status'] | 'not-determined' | 'granted'
const prompts = new Map<SystemAccessTarget, Promise<Status>>()
let notificationStatus: Status = 'not-determined'
let latestNotificationCheck: Promise<Status>

export function systemTarget(permission: string): SystemAccessTarget | undefined {
  if (permission === 'camera' || permission === 'microphone' || permission === 'notifications') return permission
  if (permission === 'geolocation' || permission === 'geolocation-approximate') return 'location'
}

export function systemAccessStatus(target: SystemAccessTarget): Status {
  if (process.platform !== 'darwin') return 'granted'
  if (target === 'notifications') return notificationStatus
  try {
    if (target === 'location') return nativeWindows()?.locationAccess(false) ?? 'unavailable'
    const status = systemPreferences.getMediaAccessStatus(target)
    return status === 'unknown' ? 'unavailable' : status
  } catch {
    return 'unavailable'
  }
}

export function systemPermissionState(target: SystemAccessTarget): 'prompt' | 'granted' | 'denied' {
  const status = systemAccessStatus(target)
  return status === 'granted' ? 'granted' : status === 'not-determined' ? 'prompt' : 'denied'
}

export async function checkNotifications(request: boolean): Promise<Status> {
  if (process.platform !== 'darwin') return 'granted'
  if (!request && prompts.has('notifications')) return prompts.get('notifications')!
  const check: Promise<Status> = new Promise<Status>((resolve) => {
    const timeout = setTimeout(() => resolve('unavailable'), 60_000)
    const finish = (status: Status): void => {
      clearTimeout(timeout)
      resolve(status)
    }
    try {
      if (!nativeWindows()?.notificationAccess?.(request, finish)) finish('unavailable')
    } catch {
      finish('unavailable')
    }
  }).then(status => {
    // Startup and activation can overlap. Resolving a stale check before the latest
    // decision would let profiles discard saved alerts under the initial prompt state.
    if (latestNotificationCheck !== check) return latestNotificationCheck
    notificationStatus = status
    return status
  })
  latestNotificationCheck = check
  return check
}

async function requestAccess(target: SystemAccessTarget): Promise<Status> {
  if (target === 'notifications') return checkNotifications(true)
  const status = systemAccessStatus(target)
  if (status !== 'not-determined') return status
  if (target !== 'location') return await systemPreferences.askForMediaAccess(target) ? 'granted' : systemAccessStatus(target)
  // Chromium supplies the position, but it doesn't request Core Location authorization.
  const native = nativeWindows()
  if (!native) return 'unavailable'
  let result = native.locationAccess(true)
  const deadline = Date.now() + 60_000
  while (result === 'not-determined' && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 200))
    result = native.locationAccess(false)
  }
  return result
}

export async function checkSystemAccess(targets: SystemAccessTarget[], current: () => boolean): Promise<SystemAccessIssue | undefined> {
  if (process.platform !== 'darwin') return
  for (const target of targets) {
    if (!current()) return
    const prompt = prompts.get(target) ?? requestAccess(target).catch((): Status => 'unavailable').finally(() => prompts.delete(target))
    prompts.set(target, prompt)
    const status = await prompt
    if (status !== 'granted') return { target, status: status === 'not-determined' ? 'unavailable' : status }
  }
  // A previous device may have been revoked while the second prompt was open.
  for (const target of targets) {
    const status = systemAccessStatus(target)
    if (status !== 'granted') return { target, status: status === 'not-determined' ? 'unavailable' : status }
  }
}
