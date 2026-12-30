import type { ActionName, ActionPayload, ActionResult, EventMap, EventName } from '@shared/actions'
import type {} from '../../../preload/api'

export function invoke<K extends ActionName>(name: K, ...payload: ActionPayload<K> extends void ? [] : [ActionPayload<K>]): Promise<ActionResult<K>> {
  return window.openarc.invoke(name, payload[0] as ActionPayload<K>)
}

export function on<K extends EventName>(event: K, cb: (payload: EventMap[K]) => void): () => void {
  return window.openarc.on(event, cb)
}

export const runCommand = (id: string, arg?: unknown): Promise<void> => invoke('command.run', { id, arg })
