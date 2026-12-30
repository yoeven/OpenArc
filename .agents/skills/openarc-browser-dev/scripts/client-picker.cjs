// Drive the native chooser with display strings only. No TLS request or platform identities.
module.exports = async (req, dir) => {
  const { app, BaseWindow, webContents } = req('electron')
  if (app.isPackaged || !process.env.OA_TEST_WINDOW || !globalThis.__prompts ||
      !['oa-isolated-test', 'use-mock-keychain', 'user-data-dir'].every(flag => app.commandLine.hasSwitch(flag))) throw Error('Requires the patched isolated runner')
  const respond = req(dir + '/prompt-test.node')
  const native = req(req('node:path').resolve(__dirname, '../../../../resources/native/openarc-windows.node'))
  const shell = webContents.getAllWebContents().find(wc => wc.getURL().includes('view=shell'))
  const win = BaseWindow.getAllWindows().find(w => w.contentView.children.some(v => v.webContents === shell))
  const id = Number(win.getMediaSourceId().split(':')[1])
  const invoke = (...args) => shell.executeJavaScript('window.openarc.invoke(...' + JSON.stringify(args) + ')')
  const state = await invoke('state.get')
  if (!id || state.profiles.length !== 1 || Object.keys(state.tabs).length || respond()) throw Error('Requires a blank profile and idle window')
  const wait = ms => new Promise(resolve => setTimeout(resolve, ms))
  const until = async (test, label) => {
    for (let i = 0; i < 120; i++) {
      const result = await test()
      if (result) return result
      await wait(50)
    }
    throw Error('Timed out waiting for ' + label)
  }
  const sheet = () => JSON.parse(respond())
  const host = 'client.fixture.invalid:443'
  const long = 'Test identity · ' + 'Synthetic issuer '.repeat(6) + 'Ω'
  const labels = ['Fixture A', long, long]
  const answers = []
  const show = () => native.showClientCertificate(id, host, labels, choice => answers.push(choice))
  const open = async () => {
    if (!show()) throw Error('Native picker did not open')
    await until(() => sheet()?.showing && sheet().picker, 'picker controls')
    await wait(300)
    const info = sheet()
    if (info.parent !== id) throw Error('Picker attached to the wrong window')
    return info
  }
  const close = async (action, count, value) => {
    action()
    await until(() => answers.length >= count && !sheet(), 'picker dismissal at ' + count + ' ' + JSON.stringify(sheet()?.picker))
    return answers.length === count && answers[count - 1] === value
  }
  const checks = {}
  const server = req('node:http').createServer((_request, response) => {
    response.setHeader('Content-Type', 'text/html')
    response.end('<!doctype html><body style="height:4000px">Certificate picker fixture</body>')
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  try {
    const url = 'http://127.0.0.1:' + server.address().port + '/'
    const tab = await invoke('tab.new', { url })
    const page = await until(async () => webContents.fromId((await invoke('state.get')).tabs[tab]?.webContentsId ?? -1), 'tab')
    await until(() => page.getURL() === url && !page.isLoadingMainFrame(), 'loopback page')
    const wheel = async () => {
      respond('Wheel', String(id))
      await wait(300)
      return page.executeJavaScript('scrollY')
    }
    checks.empty = native.showClientCertificate(id, host, [], choice => answers.push(choice)) === false && !sheet()
    const info = await open()
    checks.identity = info.labels.some(label => label.includes(host)) && info.picker.label === 'Client certificate'
    checks.buttons = info.buttons.includes('Cancel') && info.buttons.includes('Choose')
    checks.choices = info.picker.titles.length === labels.length + 1 && labels.every((label, i) => info.picker.titles[i + 1] === label)
    checks.placeholder = info.picker.selected === 0 && !info.picker.placeholderEnabled && !info.picker.canChoose
    checks.overlap = show() === false && sheet()?.id === info.id
    respond('Enter')
    checks.blocksScroll = await wheel() === 0
    checks.noImplicitChoice = !answers.length && sheet()?.picker.selected === 0 && !sheet().picker.canChoose
    checks.cancel = await close(() => respond('Cancel'), 1, null)
    checks.restoresScroll = await wheel() > 0
    const second = await open()
    respond('Pick', '2')
    await wait(150)
    const selected = sheet()
    checks.selected = selected.picker.selected === 2 && selected.picker.canChoose && selected.picker.hint === long && selected.width === second.width
    const image = respond('SheetImage')
    if (image) req('node:fs').writeFileSync(dir + '/client-picker.png', image)
    checks.choose = await close(() => respond('Choose'), 2, '1')
    const reopened = await open()
    checks.fresh = reopened.picker.selected === 0 && !reopened.picker.canChoose
    respond('Pick', '1')
    checks.escape = await close(() => respond('Escape'), 3, null)
    await open()
    respond('Pick', '3')
    checks.ownerCancel = await close(() => native.cancelPrompt(id), 4, null)
    await open()
    respond('Pick', '3')
    await until(() => sheet()?.picker.selected === 3 && sheet().picker.canChoose, 'third entry enabled')
    checks.sameLabel = await close(() => respond('Enter'), 5, '2')
    checks.once = JSON.stringify(answers) === '[null,"1",null,null,"2"]'
    return { checks, failed: Object.keys(checks).filter(key => !checks[key]) }
  } finally {
    native.cancelPrompt(id)
    server.close()
    server.closeAllConnections()
  }
}
