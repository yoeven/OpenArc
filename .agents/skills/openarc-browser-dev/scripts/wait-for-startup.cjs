// A fresh session can hold its first navigation for five seconds while extensions load.
// Use this only for setup. Keep gesture, UI and subsequent navigation deadlines independent.
module.exports = async (label, read) => {
  const start = performance.now()
  do {
    const result = await read()
    if (result) {
      const elapsed = Math.round(performance.now() - start)
      if (elapsed >= 3000) console.info('Slow fixture startup', label, elapsed, 'ms')
      return result
    }
    await new Promise(resolve => setTimeout(resolve, 50))
  } while (performance.now() - start < 12000)
  throw Error('Timeout waiting for fixture startup at ' + label)
}
