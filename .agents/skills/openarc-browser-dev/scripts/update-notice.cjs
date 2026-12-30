// The sidebar's update pill and the card after an update. The updater itself stays off in isolated copies, so state arrives as a patch.
module.exports = async (req, dir) => {
  const { webContents, app } = req('electron')
  if (app.isPackaged || !app.commandLine.hasSwitch('oa-isolated-test')) throw Error('Requires an isolated development instance')
  const shell = webContents.getAllWebContents().find((wc) => wc.getURL().includes('view=shell'))
  const js = (code) => shell.executeJavaScript(code)
  const invoke = (...args) => js('window.openarc.invoke(...' + JSON.stringify(args) + ')')
  const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
  const until = async (test, ms = 8000) => {
    for (const end = Date.now() + ms; Date.now() < end; await wait(50)) {
      const value = await test()
      if (value) return value
    }
    throw Error('Timed out waiting for ' + test)
  }
  const set = (fields) => shell.send('statePatch', { set: fields, entries: {} })
  const shot = async (name) => dir && req('node:fs').writeFileSync(dir + '/' + name + '.png', await require('./capture-view.cjs')(shell))
  const box = (selector) => js(`(() => { const el = document.querySelector(${JSON.stringify(selector)}); if (!el) return null; const r = el.getBoundingClientRect(); const t = el.querySelector('span') ?? el; return { x: r.x, right: r.right, y: r.y, bottom: r.bottom, height: r.height, text: el.innerText, cut: t.scrollWidth > t.clientWidth } })()`)
  const pill = 'button[title^="Restart to update"]'
  const card = 'section[aria-label="OpenArc updated"]'
  const settled = async (selector) => {
    await until(() => box(selector))
    await wait(500)
    return box(selector)
  }
  const checks = {}
  const state = await invoke('state.get')
  const [{ id: spaceId, theme }] = state.spaces
  try {
    checks.hiddenByDefault = !(await box(pill)) && !(await box(card)) && state.updateReady === null && state.updatedTo === null
    const library = await box('button[title="Library"]')
    for (const mode of ['dark', 'light']) {
      await invoke('space.update', { spaceId, theme: { colors: [mode === 'dark' ? '#6E6AE8' : '#FFD166'], mode, grain: 0.1, intensity: 0.6 } })
      set({ updateReady: '9.9.9', updatedTo: null })
      const ready = await settled(pill)
      checks[mode + 'Pill'] = ready.text === 'New OpenArc Version Available' && !ready.cut && ready.height === 32 && ready.bottom <= library.y
      await shot(mode + '-ready')
      set({ updateReady: null, updatedTo: '9.9.9' })
      await until(async () => !(await box(pill)))
      const updated = await settled(card)
      checks[mode + 'Card'] = /^OpenArc updated!/.test(updated.text) && updated.bottom <= library.y && /What’s new|Version 9\.9\.9/.test(updated.text)
      await shot(mode + '-updated')
      set({ updatedTo: null })
      await until(async () => !(await box(card)))
    }
    checks.barStays = (await box('button[title="Library"]')).y === library.y
    return { checks, failed: Object.keys(checks).filter((name) => !checks[name]) }
  } finally {
    set({ updateReady: null, updatedTo: null })
    await invoke('space.update', { spaceId, theme })
  }
}
