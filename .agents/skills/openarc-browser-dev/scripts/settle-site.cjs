// A fresh YouTube home page can replace itself to match the device theme, even without input.
// Keep the original paint measurement and require the settled document to survive the picker.
module.exports = async (url, firstOrigin, evaluate) => {
  if (url !== 'https://www.youtube.com/') return
  const start = performance.now()
  let themeRefresh = false
  do {
    let sample
    try {
      sample = await evaluate(`({
        expected: location.origin === 'https://www.youtube.com' && location.pathname === '/',
        ready: document.readyState === 'complete' && !!document.querySelector('ytd-app') && !!performance.getEntriesByName('first-contentful-paint').length,
        matchingTheme: document.documentElement?.hasAttribute('dark') === matchMedia('(prefers-color-scheme: dark)').matches,
        themeRefresh: new URLSearchParams(location.search).get('themeRefresh') === '1',
        origin: performance.timeOrigin
      })`)
    } catch (err) {
      if (!/execution context was destroyed|cannot find context|target navigated/i.test(err.message)) throw err
    }
    // The new document clears ?themeRefresh=1 with replaceState even without a picker.
    if (sample?.expected && sample.themeRefresh) themeRefresh = true
    if (sample?.ready && sample.expected && sample.matchingTheme && !sample.themeRefresh) {
      return { newDocument: sample.origin !== firstOrigin, themeRefresh }
    }
    await new Promise(resolve => setTimeout(resolve, 100))
  } while (performance.now() - start < 30000)
  throw Error('YouTube home page did not finish applying the device theme')
}
