const seen = new Set<string>()

/** A point on the launch timeline, recorded once. Read them over --inspect with performance.getEntriesByType('mark'). */
export function mark(name: string): void {
  if (seen.has(name)) return
  seen.add(name)
  performance.mark(`oa:${name}`)
}

/** Running totals for hot paths, read over --inspect as globalThis.oaPerf. */
const totals: Record<string, { count: number; ms: number }> = {}
;(globalThis as { oaPerf?: typeof totals }).oaPerf = totals

export function timed<T>(name: string, fn: () => T): T {
  const start = performance.now()
  try {
    return fn()
  } finally {
    const total = (totals[name] ??= { count: 0, ms: 0 })
    total.count++
    total.ms += performance.now() - start
  }
}

mark('entry')
