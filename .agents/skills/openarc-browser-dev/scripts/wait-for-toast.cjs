// A newly attached desktop-level HUD can report visible and then miss a second of frames.
// Start the repeat only once the initial card has settled and frames are arriving again.
module.exports = (hud, settleMs) => hud.executeJavaScript(`new Promise((resolve, reject) => {
  const start = performance.now()
  let frame, first, previous
  const timer = setTimeout(() => {
    cancelAnimationFrame(frame)
    reject(Error('Toast did not settle on consecutive frames'))
  }, 3000)
  function sample(now) {
    first ??= now
    if (now - first >= ${settleMs} && now - previous < 60 && document.querySelector('[role=status] button') && !document.getAnimations().length) {
      clearTimeout(timer)
      return resolve(Math.round(performance.now() - start))
    }
    previous = now
    frame = requestAnimationFrame(sample)
  }
  frame = requestAnimationFrame(sample)
})`)
