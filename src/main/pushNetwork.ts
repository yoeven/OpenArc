import type { Session } from 'electron'

// A restored subscription can start before setProxy settles. Keep it offline
// until its profile is configured and any cross-profile edit has committed.
const configured = new WeakSet<Session>()
const listeners = new Map<Session, Set<(ready: boolean) => void>>()
let available = true

export function pushNetworkReady(session: Session): boolean {
  return available && configured.has(session)
}

export function watchPushNetwork(session: Session, listener: (ready: boolean) => void): () => void {
  const observers = listeners.get(session) ?? new Set()
  listeners.set(session, observers)
  observers.add(listener)
  return () => {
    observers.delete(listener)
    if (!observers.size) listeners.delete(session)
  }
}

export function setPushProxyReady(session: Session, ready: boolean): void {
  if (configured.has(session) === ready) return
  if (ready) configured.add(session)
  else configured.delete(session)
  if (available) for (const listener of listeners.get(session) ?? []) listener(ready)
}

export function setPushNetworkAvailable(ready: boolean): void {
  if (available === ready) return
  available = ready
  for (const [session, observers] of listeners) {
    if (configured.has(session)) for (const listener of observers) listener(ready)
  }
}
