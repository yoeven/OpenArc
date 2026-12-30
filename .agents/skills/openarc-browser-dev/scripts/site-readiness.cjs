// Evaluate only the local readiness expression. No real website or user data.
const assert = require('node:assert/strict')
const { runInNewContext } = require('node:vm')
const settleSite = require('./settle-site.cjs')

async function check() {
  const home = 'https://www.youtube.com/'
  const samples = [
    { page: 1, dark: false },
    { replacing: true },
    { page: 2, dark: true, search: '?themeRefresh=1', state: 'interactive' },
    { page: 2, dark: true, search: '?themeRefresh=1' },
    { page: 2, dark: true }
  ]
  const observed = await settleSite(home, 1, source => {
    const frame = samples.shift()
    assert.ok(frame, 'Expected the stable home page to be ready')
    if (frame.replacing) throw Error('Execution context was destroyed')
    return runInNewContext(source, {
      URLSearchParams,
      location: new URL(home + (frame.search ?? '')),
      performance: { timeOrigin: frame.page, getEntriesByName: name => name === 'first-contentful-paint' ? [{}] : [] },
      matchMedia: () => ({ matches: true }),
      document: {
        documentElement: { hasAttribute: name => name === 'dark' && frame.dark },
        querySelector: selector => selector === 'ytd-app' ? {} : null,
        readyState: frame.state ?? 'complete'
      }
    })
  })
  assert.equal(samples.length, 0, 'Do not open the picker before theme URL cleanup')
  assert.deepEqual(observed, { newDocument: true, themeRefresh: true })
  assert.equal(await settleSite('https://www.example.org/', 1, () => assert.fail('Unexpected wait')), undefined)
  await assert.rejects(settleSite(home, 1, () => { throw Error('Renderer failed') }), /Renderer failed/)
  console.log('Picker baseline waits for theme navigation and same-document URL cleanup')
}

check().catch(err => {
  console.error(err)
  process.exitCode = 1
})
