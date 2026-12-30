import { safeStorage } from 'electron'

// Electron 46 drops the synchronous safeStorage calls. The format is the same: either kind opens what the other saved.
// Encrypting now leaves a gap in which another window, a closed page or a quit can get in. Whoever uses these has to
// change its store in turn, check again right before writing, and let a quit wait.

let unlocked = false

/** macOS asks for the key once per launch, so a refusal lasts until OpenArc reopens. */
export async function canEncrypt(): Promise<boolean> {
  if (unlocked) return true
  try {
    await safeStorage.encryptStringAsync('check')
    return (unlocked = true)
  } catch {
    return false
  }
}

export const encrypt = (text: string): Promise<Buffer> => safeStorage.encryptStringAsync(text)
export const decrypt = async (bytes: Buffer): Promise<string> => (await safeStorage.decryptStringAsync(bytes)).result

const writes = new Set<Promise<unknown>>()

/** A quit waits for this work. */
export function finishBeforeQuit<T>(work: Promise<T>): Promise<T> {
  const done = work.then(() => undefined, () => undefined).then(() => { writes.delete(done) })
  writes.add(done)
  return work
}

/** Saves still under way, or undefined when there are none. */
export function unfinishedSaves(): Promise<void> | undefined {
  if (writes.size) return (async () => { while (writes.size) await Promise.all(writes) })()
}

interface Turns {
  <T>(task: () => T | Promise<T>): Promise<T>
  /** The tasks added so far, or undefined when all are done. */
  busy(): Promise<void> | undefined
}

/** Runs tasks one after another in the order they were added, the first at once. A failed one does not hold up the next. */
export function oneAtATime(): Turns {
  let last: Promise<void> | undefined
  const inTurn = <T>(task: () => T | Promise<T>): Promise<T> => {
    const run = last ? last.then(task) : (async () => task())()
    const done: Promise<void> = run.then(() => undefined, () => undefined).then(() => {
      if (last === done) last = undefined
    })
    last = done
    return finishBeforeQuit(run)
  }
  return Object.assign(inTurn, { busy: () => last })
}
