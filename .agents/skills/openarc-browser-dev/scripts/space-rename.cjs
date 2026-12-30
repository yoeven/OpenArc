// Exercise the real picker, Space dot menu and Manage Spaces column in a fresh window.
module.exports = async (req, dir) => {
  const { app, Menu, webContents } = req('electron')
  if (app.isPackaged || !process.env.OA_TEST_WINDOW || !['oa-isolated-test', 'user-data-dir', 'use-mock-keychain'].every(k => app.commandLine.hasSwitch(k))) throw Error('Requires an isolated development instance')
  const view = name => webContents.getAllWebContents().find(w => w.getURL().includes('view=' + name))
  const shell = view('shell')
  const bar = view('overlay')
  const act = (...args) => shell.executeJavaScript('window.openarc.invoke(...' + JSON.stringify(args) + ')')
  const state = () => act('state.get')
  const initial = await state()
  if (Object.keys(initial.tabs).length || initial.spaces.length !== 1 || Object.keys(initial.windows).length !== 1) throw Error('Expected one blank window')
  const [id] = Object.keys(initial.windows)
  const current = async () => (await state()).windows[id]
  const name = async space => (await state()).spaces.find(s => s.id === space)?.name
  const home = initial.spaces[0].id
  const original = initial.spaces[0].name
  const wait = ms => new Promise(resolve => setTimeout(resolve, ms))
  const until = async fn => {
    for (let i = 0; i < 45; i++) {
      if (await fn()) return true
      await wait(35)
    }
    return false
  }
  const shot = async (wc, file) => {
    if (dir) req('node:fs').writeFileSync(dir + '/' + file + '.png', await require('./capture-view.cjs')(wc))
  }
  const selected = (wc, text) => wc.executeJavaScript(`(() => {
    const el = document.activeElement
    return el?.value === ${JSON.stringify(text)} && !el.closest('[inert]') && !el.selectionStart && el.selectionEnd === el.value.length
  })()`)
  const key = (wc, key) => wc.executeJavaScript(`document.activeElement.dispatchEvent(new KeyboardEvent('keydown', { key: '${key}', bubbles: true, cancelable: true }))`)
  const submit = async (wc, text) => {
    await wc.insertText(text)
    await key(wc, 'Enter')
  }
  const picker = async () => {
    await act('command.run', { id: 'tab.new' })
    if (!await until(() => selected(bar, ''))) throw Error('Missing picker')
    await bar.insertText('/ rename space')
    if (!await until(() => bar.executeJavaScript(`document.querySelector('[data-cmd-index="0"]')?.innerText.includes('Rename Space')`))) throw Error('Missing Rename Space')
    await bar.executeJavaScript(`document.querySelector('[data-cmd-index="0"]').click()`)
  }
  const menu = async (selector, context) => {
    const popup = Menu.prototype.popup
    let clicked = false
    try {
      Menu.prototype.popup = function (opts) {
        const item = this.items.find(entry => entry.label === 'Rename Space…')
        if (item) {
          clicked = true
          item.click()
        }
        opts.callback?.()
      }
      await shell.executeJavaScript(`document.querySelector('${selector}')?.${context ? "dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, button: 2 }))" : 'click()'}`)
      if (!await until(() => clicked)) throw Error('Missing Space menu')
    } finally {
      Menu.prototype.popup = popup
    }
  }
  const inline = async () => (await Promise.all([shell, bar].map(wc => wc.executeJavaScript(`document.querySelectorAll('[data-space-page] input[aria-label=Rename]').length`)))).reduce((a, b) => a + b)
  const checks = {}
  await act('tab.new', { url: 'about:blank#home' })
  const profileId = await act('profile.new', { name: 'Team' })
  const work = await act('space.new', { profileId, name: 'Studio', icon: '●' })
  await act('tab.new', { url: 'about:blank#work' })
  await act('space.activate', { spaceId: home })
  if (!(await current()).sidebarCollapsed) await act('sidebar.toggle')
  await wait(600)
  await picker()
  await until(async () => !(await current()).sidebarCollapsed || await selected(bar, original))
  await act('space.activate', { spaceId: work })
  await wait(550)
  checks.noRetarget = await inline() === 0 && !await selected(bar, 'Studio')
  if (!checks.noRetarget) return { checks, failed: ['noRetarget'] }
  await act('overlay.close')
  await act('space.activate', { spaceId: home })
  await wait(540)
  await picker()
  checks.hidden = await until(() => selected(bar, original)) && (await current()).sidebarCollapsed && await inline() === 0
  if (checks.hidden) {
    await wait(220)
    await shot(bar, 'hidden')
    await bar.insertText('Discard')
    await key(bar, 'Escape')
    await wait(300)
    checks.escape = await name(home) === original && (await current()).sidebarCollapsed
    await picker()
    if (!await until(() => selected(bar, original))) throw Error('Missing second rename dialog')
    await submit(bar, '  Reading  ')
    checks.saved = await until(async () => await name(home) === 'Reading')
    await wait(300)
  }
  if ((await current()).sidebarCollapsed) await act('sidebar.toggle')
  await wait(450)
  await picker()
  checks.visible = await until(() => selected(shell, 'Reading')) && await inline() === 1
  await key(shell, 'Escape')
  await wait(200)
  await menu(`[data-space-dot="${work}"]`, true)
  checks.otherDot = await until(() => selected(bar, 'Studio')) && await inline() === 0
  if (checks.otherDot) {
    await submit(bar, 'Design')
    checks.dotSaved = await until(async () => await name(work) === 'Design')
  }
  await wait(300)
  await act('command.run', { id: 'library.spaces' })
  await wait(730)
  await menu(`[data-library-space="${work}"] [aria-label="Space Options"]`, false)
  checks.library = await until(() => selected(shell, 'Design')) && await shell.executeJavaScript(`document.activeElement.closest('[data-library-space]')?.dataset.librarySpace === '${work}'`)
  if (checks.library) {
    await shot(shell, 'column')
    await shell.insertText('Discard')
    await key(shell, 'Escape')
    await wait(300)
    checks.columnEscape = await name(work) === 'Design' && await shell.executeJavaScript(`!!document.querySelector('[data-library-space="${work}"]')`)
    await menu(`[data-library-space="${work}"] [data-space-name]`, true)
    if (!await until(() => selected(shell, 'Design'))) throw Error('Missing column editor')
    await submit(shell, 'Project')
    checks.columnSaved = await until(async () => await name(work) === 'Project')
  }
  checks.unchangedSource = (await current()).activeSpaceId === home && (await current()).profileId === initial.windows[id].profileId && await name(home) === 'Reading'
  await key(shell, 'Escape')
  await wait(600)
  await menu(`[data-space-dot="${work}"]`, true)
  if (!await until(() => selected(bar, 'Project'))) throw Error('Missing second dot dialog')
  await act('space.delete', { spaceId: work })
  checks.deleted = await until(() => bar.executeJavaScript(`!document.body.innerText.includes('Rename Space')`)) && await name(home) === 'Reading' && !await name(work)
  return { checks, failed: Object.keys(checks).filter(k => !checks[k]) }
}
