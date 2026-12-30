import type { ActionName, ActionPayload, ActionResult, EventMap, EventName } from '../shared/actions'

export interface OpenArcApi {
  invoke<K extends ActionName>(name: K, payload?: ActionPayload<K>): Promise<ActionResult<K>>
  on<K extends EventName>(event: K, cb: (payload: EventMap[K]) => void): () => void
  subscribe(): void
  reportControlFailure(): void
  platform: string
  /** macOS major version (26 = Tahoe), 0 elsewhere. */
  macVersion: number
}

declare global {
  interface Window {
    openarc: OpenArcApi
  }
}
