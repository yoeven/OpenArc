// Track the next sibling, independent of renderer refresh rate or the host theme.
module.exports = async (req, dir) => {
  const { app, webContents } = req('electron')
  if (app.isPackaged || !app.commandLine.hasSwitch('user-data-dir') || !process.env.OA_TEST_WINDOW) throw Error('Requires an isolated development instance')
  const shell = webContents.getAllWebContents().find(w => w.getURL().includes('view=shell'))
  const run = script => shell.executeJavaScript(script)
  const invoke = (...args) => run('window.openarc.invoke(...' + JSON.stringify(args) + ')')
  const initial = await invoke('state.get')
  const [win] = Object.values(initial.windows)
  if (!win || Object.keys(initial.tabs).length || Object.keys(initial.folders).length) throw Error('Start with a blank profile')
  const spaceId = win.activeSpaceId
  const wait = ms => new Promise(resolve => setTimeout(resolve, ms))
  if (win.sidebarCollapsed) await invoke('sidebar.toggle')
  await invoke('space.update', { spaceId, theme: { colors: ['#6E6AE8'], mode: 'dark', grain: 0, intensity: 0.6, arc: 'default' } })
  const root = await invoke('folder.new', { spaceId, name: 'Projects' })
  for (const name of ['One', 'Two', 'Three']) await invoke('folder.new', { spaceId, name, parentId: root })
  const other = await invoke('folder.new', { spaceId, name: 'Other' })
  const checks = {}
  const samples = {}
  const sample = async (name, opening, reduced) => {
    const frames = await run(`new Promise(resolve => {
      const parent = document.querySelector('[data-folder-row="${root}"]')
      const next = document.querySelector('[data-folder-row="${other}"]')
      const start = performance.now()
      const frames = []
      const tick = () => {
        const height = next.getBoundingClientRect().y - parent.getBoundingClientRect().y - 41
        frames.push([Math.round(performance.now() - start), height])
        if (performance.now() - start < 550) requestAnimationFrame(tick)
        else resolve(frames)
      }
      tick()
      parent.click()
    })`)
    const heights = frames.map(([, h]) => h)
    const from = opening ? 0 : 123
    const to = 123 - from
    checks[name + 'Travel'] = heights[0] === from && heights.at(-1) === to
    checks[name + 'Smooth'] = heights.every((h, i) => !i || (opening ? h >= heights[i - 1] : h <= heights[i - 1]))
    const inside = heights.filter(h => h > 0 && h < 123).length
    checks[name + 'Frames'] = reduced ? !inside : inside > 1
    checks[name + 'Rows'] = await run('document.querySelectorAll("[data-folder-row]").length') === (opening ? 5 : 2)
    samples[name] = { inside, first: frames.find(([, h]) => h !== from)?.[0], settled: frames.find(([, h]) => h === to)?.[0] }
    if (dir) req('node:fs').writeFileSync(dir + '/' + name + '.png', await require('./capture-view.cjs')(shell))
  }
  shell.debugger.attach('1.3')
  try {
    await wait(550)
    const reduced = await run("matchMedia('(prefers-reduced-motion: reduce)').matches")
    checks.fill = await run(`getComputedStyle(document.querySelector('[data-folder-row="${root}"] svg g')).fill`) === 'rgb(45, 74, 252)'
    await sample('close', false, reduced)
    await sample('open', true, reduced)
    await shell.debugger.sendCommand('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] })
    await wait(120)
    await sample('reducedClose', false, true)
    await sample('reducedOpen', true, true)
    return { checks, samples, failed: Object.keys(checks).filter(k => !checks[k]) }
  } finally {
    if (!shell.isDestroyed() && shell.debugger.isAttached()) shell.debugger.detach()
  }
}
