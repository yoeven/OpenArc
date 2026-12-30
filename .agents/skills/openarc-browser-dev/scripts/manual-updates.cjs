// About and Check for Updates in a copy without an update feed. Build with OPENARC_RELEASE_REPOSITORY=example/browser to exercise the release list.
module.exports = async (req, dir) => {
  const { app, session, shell: system, webContents } = req('electron')
  if (app.isPackaged || !app.commandLine.hasSwitch('oa-isolated-test') || !process.env.OA_TEST_WINDOW) throw Error('Requires an isolated development instance')
  const shell = webContents.getAllWebContents().find((wc) => wc.getURL().includes('view=shell'))
  const invoke = (...args) => shell.executeJavaScript('window.openarc.invoke(...' + JSON.stringify(args) + ')')
  const until = async (test, ms = 8000) => {
    for (const end = Date.now() + ms; Date.now() < end; await new Promise((resolve) => setTimeout(resolve, 50))) {
      const value = await test()
      if (value) return value
    }
    throw Error('Timed out waiting for ' + test)
  }
  const checks = {}
  const requests = []
  const opened = []
  const open = []
  let reply
  const server = req('node:http').createServer((request, response) => {
    requests.push({ url: request.url, headers: request.headers })
    open.push(response)
    reply(response)
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const local = 'http://127.0.0.1:' + server.address().port
  const ses = session.fromPartition('persist:profile-default')
  const { fetch } = ses
  const { hasSwitch } = app.commandLine
  const { getVersion } = app
  const { openExternal } = system
  const { timeout } = AbortSignal
  const prompts = globalThis.__prompts
  const page = 'https://github.com/example/browser/releases'
  const send = (body, status = 200) => (response) => response.writeHead(status, { 'Content-Type': 'application/json', 'Set-Cookie': 'fixture=reply' }).end(typeof body === 'string' ? body : JSON.stringify(body))
  const ask = async (start = () => invoke('app.checkForUpdates')) => {
    const count = prompts.length
    const began = performance.now()
    await start()
    await until(() => prompts.length > count)
    return { ...prompts.at(-1), ms: performance.now() - began }
  }
  try {
    await ses.cookies.set({ url: local, name: 'fixture', value: 'profile' })
    const id = await invoke('tab.new', { url: 'openarc://browser-settings/about' })
    const about = await until(async () => {
      const wc = webContents.fromId((await invoke('state.get')).tabs[id].webContentsId)
      return wc && /Version \d/.test(await wc.executeJavaScript('document.body.innerText')) && wc
    })
    const text = await about.executeJavaScript('document.body.innerText')
    require('node:fs').writeFileSync(require('node:path').join(dir, 'about.png'), await require('./capture-view.cjs')(about))
    const linked = text.includes('Report an issue')
    checks.noAutomaticUpdates = !text.includes('Automatically update') && text.match(/Manual updates/g)?.length === 1
    // The isolated guard normally keeps every update path off. This run replaces the network and external apps first.
    ses.fetch = (url, options) => fetch.call(ses, String(url).replace('https://api.github.com', local), options)
    system.openExternal = async (url) => { opened.push(url) }
    app.commandLine.hasSwitch = (flag) => !['oa-isolated-test', 'oa-visible-test', 'use-mock-keychain'].includes(flag) && hasSwitch.call(app.commandLine, flag)
    if (!linked) {
      const { message } = await ask()
      checks.manualLabel = text.includes('Manual updates only') && /uses manual updates/.test(message)
      checks.noRequest = !requests.length && !opened.length
      return { checks, failed: Object.keys(checks).filter((name) => !checks[name]) }
    }
    // A development copy reports the engine version.
    app.getVersion = () => '0.1.8'
    globalThis.__answer = 0
    reply = send([{ tag_name: 'v9.0.0', draft: true }, { tag_name: 'v0.1.9', prerelease: true }, { tag_name: 'v0.1.8', prerelease: true }, { tag_name: 'v0.1.7-beta.1', prerelease: true }])
    const newer = await ask(() => about.executeJavaScript("[...document.querySelectorAll('button')].find(b => b.textContent === 'Check for updates').click()"))
    checks.newerFromAbout = newer.message === 'OpenArc 0.1.9 is available.' && newer.detail.endsWith(page)
    checks.opensDownloads = JSON.stringify(opened) === JSON.stringify([page])
    checks.oneRequest = requests.length === 1 && requests[0].url === '/repos/example/browser/releases?per_page=20'
    const { headers } = requests[0]
    checks.noProfileData = !headers.cookie && !headers.referer && !headers.authorization && !(await ses.cookies.get({ url: local })).some((c) => c.value === 'reply')
    globalThis.__answer = 1
    reply = send([{ tag_name: 'v0.1.8', prerelease: true }])
    checks.current = /^No newer version/.test((await ask()).message)
    for (const [name, respond] of Object.entries({
      privateRepository: send({ message: 'Not Found' }, 404), malformed: send('<html>'), wrongShape: send({ tag_name: 'v9.0.0' }), empty: send([]),
      dropped: (response) => response.destroy()
    })) {
      reply = respond
      const { message, detail } = await ask()
      checks[name] = message === 'Could not check for a newer version.' && detail.endsWith(page) && !/HTTP|net::|JSON|function/.test(detail)
    }
    AbortSignal.timeout = (ms) => timeout.call(AbortSignal, ms === 15_000 ? 700 : ms)
    for (const [name, respond] of Object.entries({ slowHeaders: () => {}, slowBody: (response) => response.writeHead(200, { 'Content-Type': 'application/json' }).write('[{"tag_name":"v9') })) {
      reply = respond
      const { message, ms } = await ask()
      checks[name] = message === 'Could not check for a newer version.' && ms < 4000
    }
    AbortSignal.timeout = timeout
    server.closeAllConnections()
    await new Promise((resolve) => server.close(resolve))
    checks.offline = (await ask()).message === 'Could not check for a newer version.'
    checks.onlyOpenedOnRequest = opened.length === 1
    return { checks, failed: Object.keys(checks).filter((name) => !checks[name]), headers }
  } finally {
    delete ses.fetch
    AbortSignal.timeout = timeout
    app.commandLine.hasSwitch = hasSwitch
    app.getVersion = getVersion
    system.openExternal = openExternal
    globalThis.__answer = 1
    for (const response of open) response.destroy()
    server.close()
  }
}
