// Opt-in signed journeys. Keep the packaged app's Node inspector fuse off.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { createServer as serve } from 'node:http'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as wait } from 'node:timers/promises'
import settleSite from './settle-site.cjs'
import { inspectPage, until } from './site-probe.mjs'
import { assertFreePorts, assertTestLaunch, assertTestProfile, testProcess, waitForTestWindow } from './test-profile.mjs'

const modes = ['--meet-entry', '--public-sample', '--public-documents', '--public-sign-in', '--public-context-auth', '--public-vmp', '--local-setup', '--local-migration', '--local-routing', '--local-files', '--local-video', '--local-push', '--visible-setup', '--visible-media']
if (process.argv.length !== 4 || !modes.includes(process.argv[3])) throw Error('Usage: node packaged-sites.mjs /path/to/OpenArc.app ' + modes.join('|'))
const meeting = process.argv[3] === '--meet-entry' ? readFileSync(0, 'utf8').trim() : null
if (meeting !== null && !/^https:\/\/meet\.google\.com\/[a-z]{3}-[a-z]{4}-[a-z]{3}$/.test(meeting)) throw Error('Provide only a dedicated Meet test URL on stdin')
const documentSample = process.argv[3] === '--public-documents'
const signIn = process.argv[3] === '--public-sign-in'
const contextAuth = process.argv[3] === '--public-context-auth'
const vmp = process.argv[3] === '--public-vmp'
const migration = process.argv[3] === '--local-migration'
const routing = process.argv[3] === '--local-routing'
const files = process.argv[3] === '--local-files'
const push = process.argv[3] === '--local-push'
const video = process.argv[3] === '--local-video' ? await import('./packaged-video.mjs') : null
const media = process.argv[3] === '--visible-media'
const visible = media || process.argv[3] === '--visible-setup'
const setup = process.argv[3] === '--visible-setup' || process.argv[3] === '--local-setup'
const beta = process.env.OA_VERIFY_BETA
if (beta && !['--local-setup', '--local-migration', '--local-files'].includes(process.argv[3])) throw Error('Use offline journeys to verify the beta image')
const app = assertTestLaunch(process.argv[2])
execFileSync('/usr/bin/codesign', ['--verify', '--deep', '--strict', app])
const prefix = join(tmpdir(), video ? 'oa-local-video-' : media ? 'oa-native-media-' : setup ? 'oa-private-setup-' : 'oa-public-')
assertTestProfile(prefix)
const sites = contextAuth ? ['https://www.context.dev/signup', 'https://www.context.dev/login'] : documentSample ? ['https://www.bioid.com/face-database/'] : [
  'https://www.iana.org/domains/reserved', 'https://developer.mozilla.org/en-US/docs/Web/API',
  'https://github.com/', 'https://threejs.org/examples/webgl_animation_keyframes.html',
  'https://webglsamples.org/aquarium/aquarium.html', 'https://www.youtube.com/',
  'https://www.wikipedia.org/', 'https://www.apple.com/mac/'
]

const page = (instance, sockets, matches) => inspectPage(instance, sockets, matches, visible)

// Read the vendor's displayed verdict only. Never download its diagnostic report or use the production backend.
async function verifyPlatform({ instance, sockets, invoke }) {
  const url = 'https://castlabs.github.io/wv-vmp-lab/'
  await invoke('tab.new', { url })
  const lab = await page(instance, sockets, s => s === url)
  await until('Widevine component', async () => (await invoke('browser.info')).widevine?.startsWith('Installed'), 90_000)
  await until('VMP Lab player', () => lab.evaluate('document.readyState === "complete" && !!window.shaka'))
  assert.equal(await lab.evaluate(`(() => {
    const button = document.querySelector('#loadContentBtn')
    if (location.href !== ${JSON.stringify(url)} || !button || button.disabled ||
        document.querySelector('#backendSelect')?.value !== 'https://proxy.uat.widevine.com/proxy' ||
        document.querySelector('#contentSelect')?.value !== 'https://storage.googleapis.com/wvmedia/cenc/h264/tears/tears.mpd') return false
    button.click()
    return true
  })()`), true, 'Unexpected VMP Lab settings')
  const verdict = await until('VMP Lab verdict', () => lab.evaluate(String.raw`(() => {
    if (location.href !== ${JSON.stringify(url)}) return 'NAVIGATED'
    const log = document.querySelector('#logBox')?.textContent || ''
    return log.match(/<<\s*LICENSE\s*\|\s*(PLATFORM_[A-Z_]{1,60})\b/)?.[1] || (/Error:/.test(log) && 'LAB_ERROR')
  })()`), 45_000)
  console.log('castLabs UAT', verdict)
  assert.ok(['PLATFORM_SOFTWARE_VERIFIED', 'PLATFORM_HARDWARE_VERIFIED', 'PLATFORM_SECURE_STORAGE_SOFTWARE_VERIFIED'].includes(verdict), 'VMP Lab did not confirm platform verification')
}

async function pushCapability({ instance, sockets, invoke }) {
  const { packaged, versions, webPushBuiltIn, webPushConfigured } = await invoke('browser.info')
  assert.equal(packaged, true)
  assert.equal(typeof webPushBuiltIn, 'boolean', 'This build does not report its Web Push capability')
  assert.equal(webPushConfigured, false, 'The isolated profile must never connect to a production service')
  const server = serve((req, res) => {
    if (req.url === '/worker.js') {
      res.setHeader('Content-Type', 'text/javascript')
      return res.end('self.addEventListener("activate", e => e.waitUntil(clients.claim()))')
    }
    res.setHeader('Content-Type', 'text/html')
    res.end('<!doctype html><title>OpenArc push check</title><button>Subscribe</button>')
  })
  await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve))
  try {
    const url = 'http://127.0.0.1:' + server.address().port + '/'
    await invoke('tab.new', { url })
    const tab = await page(instance, sockets, value => value === url)
    await until('subscription control', () => tab.evaluate('!!document.querySelector("button")'))
    await tab.evaluate(`(async () => {
      const registration = await navigator.serviceWorker.register('/worker.js')
      await navigator.serviceWorker.ready
      const pair = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign', 'verify'])
      const applicationServerKey = await crypto.subtle.exportKey('raw', pair.publicKey)
      const manager = registration.pushManager
      document.querySelector('button').onclick = async () => {
        const result = { clicked: navigator.userActivation.isActive, worker: registration.active.state, before: Notification.permission }
        try {
          const subscription = await manager.subscribe({ userVisibleOnly: true, applicationServerKey })
          result.reply = 'subscribed'
          await subscription.unsubscribe()
        } catch (error) {
          result.reply = error.name
        }
        result.after = Notification.permission
        result.retained = !!(await manager.getSubscription())
        await registration.unregister()
        window.finished = result
      }
      return true
    })()`)
    for (const type of ['mousePressed', 'mouseReleased']) await tab.send('Input.dispatchMouseEvent', { type, x: 16, y: 16, button: 'left', clickCount: 1 })
    const result = await until('subscription reply', () => tab.evaluate('window.finished'))
    assert.deepEqual(result, { clicked: true, worker: 'activated', before: 'default', reply: 'NotSupportedError', after: 'default', retained: false })
    console.log({ version: versions.app, webPushBuiltIn, isolated: result, publicDeliveryTested: false })
  } finally {
    server.close()
    server.closeAllConnections()
  }
}

async function onboarding({ instance, sockets, shell, invoke, overlay, press }, step, saved) {
  const state = () => invoke('state.get')
  const heading = () => shell.evaluate('document.querySelector("dialog:modal h1")?.textContent || ""')
  const button = async label => {
    assert.ok(['theme', 'Get started', 'Continue', 'Skip', 'Not now', 'Start browsing'].includes(label))
    const { x, y, theme } = await until(label, () => shell.evaluate(`(() => {
      const label = ${JSON.stringify(label)}
      const dialog = document.querySelector('dialog:modal')
      if (!dialog) return
      const b = label === 'theme'
        ? dialog.querySelector('button[aria-label^="Theme "][aria-pressed="false"]')
        : [...dialog.querySelectorAll('button')].find(t => t.textContent.trim() === label && !t.closest('[inert]'))
      if (!b || b.disabled) return
      b.scrollIntoView({ block: 'nearest', behavior: 'instant' })
      const r = b.getBoundingClientRect()
      const x = r.left + r.width / 2
      const y = r.top + r.height / 2
      if (b.contains(document.elementFromPoint(x, y))) return { x, y, theme: b.getAttribute('aria-label') }
    })()`))
    for (const type of ['mousePressed', 'mouseReleased']) await shell.send('Input.dispatchMouseEvent', { type, x, y, button: 'left', clickCount: 1 })
    return theme
  }
  const screen = label => until(label, async () => (await heading()).includes(label))
  const focusedBar = async () => {
    const bar = await overlay()
    await until('focused New Tab after setup', () => bar.evaluate(`document.activeElement?.matches('input[role="combobox"][aria-label="Search or Enter URL"]') && document.activeElement.value === ''`))
    return bar
  }
  const selectedTheme = () => shell.evaluate(`document.querySelector('button[aria-label^="Theme "][aria-pressed="true"]')?.getAttribute('aria-label')`)
  if (step === 1) {
    await screen('Welcome')
    const first = await state()
    saved.defaultBrowser = first.isDefaultBrowser
    saved.prompted = first.settings.promptedDefaultBrowser
    assert.equal(first.settings.onboarded, false)
    assert.equal(Object.keys(first.tabs).length, 0)
    if (press) {
      // DOM selection can survive a different WebContents becoming the native first responder.
      await wait(2100)
      assert.ok(await shell.evaluate('document.hasFocus() && !!document.activeElement?.closest("dialog:modal")'), 'Welcome lost keyboard focus during startup')
      press('tab')
      await until('native Tab to Get started', () => shell.evaluate('document.hasFocus() && document.activeElement?.textContent.trim() === "Get started"'))
      press('enter')
    } else await button('Get started')
    await screen('Pick a color')
    saved.theme = await button('theme')
    assert.ok(saved.theme)
    await until('selected theme', async () => (await selectedTheme()) === saved.theme)
    saved.space = (await state()).spaces[0]
    assert.notDeepEqual(saved.space.theme, first.spaces[0].theme)
    console.log(press ? 'Native keyboard reached theme selection' : 'Theme selected before interruption', saved.theme)
  } else if (step === 2) {
    await screen('Pick a color')
    assert.equal(await selectedTheme(), saved.theme)
    await button('Continue')
    await screen('Bring your stuff with you')
    await button('Skip')
    await screen('default browser')
    await button('Not now')
    await screen('shortcuts')
    await button('Start browsing')
    await until('completed setup', async () => (await state()).settings.onboarded && !(await heading()))
    await focusedBar()
    if (!press) console.log('Theme resumed, import and default skipped, New Tab opened with focus')
  } else {
    await until('restored settings', async () => (await state()).settings.onboarded)
    await until('sidebar mounted', () => shell.evaluate('!!document.querySelector("[data-new-tab]")'))
    const restored = await state()
    assert.equal(await shell.evaluate(`!!document.querySelector('dialog[aria-label="Set up OpenArc"]')`), false)
    assert.equal(restored.isDefaultBrowser, saved.defaultBrowser)
    assert.equal(restored.settings.promptedDefaultBrowser, saved.prompted)
    assert.equal(restored.spaces[0].id, saved.space.id)
    assert.deepEqual(restored.spaces[0].theme, saved.space.theme)
    assert.ok(!restored.settings.onboarding)
    assert.equal(Object.keys(restored.tabs).length, 0)
    await invoke('command.run', { id: 'tab.new' })
    const bar = await focusedBar()
    await bar.send('Input.insertText', { text: 'github.com' })
    await wait(500)
    assert.equal(await bar.evaluate('document.activeElement?.value'), 'github.com')
    console.log('Post-setup relaunch has no welcome, no imported tabs, preserves default status and accepts github.com')
    if (!existsSync(join(app, 'Contents/Resources/app-update.yml'))) {
      await invoke('overlay.close')
      const url = 'openarc://browser-settings/about'
      await invoke('tab.new', { url })
      const about = await page(instance, sockets, s => s === url)
      const text = await until('About version', async () => {
        const content = await about.evaluate('document.body?.innerText')
        return /Version \d/.test(content) && content
      })
      assert.match(text, /Manual updates/)
      assert.doesNotMatch(text, /Local Build|Development Build|Automatically update/)
      console.log('A signed copy without an update feed shows its version and manual update status')
    }
  }
}

// Opt-in guest prejoin only. Never enter a name, send a join request or share media.
async function meetingEntry({ instance, sockets, invoke }) {
  const tabId = await invoke('tab.new', { url: meeting })
  const site = await page(instance, sockets, s => s.startsWith('https://meet.google.com/'))
  const denied = async () => site.evaluate(`Promise.all(['camera','microphone'].map(name => navigator.permissions.query({ name }).then(p => p.state)))`)
  assert.deepEqual(await denied(), ['denied', 'denied'])
  const read = () => site.evaluate(`(() => {
    if (location.origin !== 'https://meet.google.com' || !isSecureContext) return null
    const text = document.body?.innerText ?? ''
    const visible = [...document.querySelectorAll('button, [role="button"]')].filter(b => b.getBoundingClientRect().width)
    const labels = visible.map(b => [b.innerText, b.getAttribute('aria-label'), b.getAttribute('data-tooltip')].join(' '))
    const controls = pattern => labels.some(s => pattern.test(s))
    return {
      present: controls(/present|share screen/i),
      entry: controls(/ask to join|join now|join meeting|request to join|join call|participate/i),
      prejoin: /ready to join|what.s your name|your name|ask to join|join now|no one else is here|guest|welcome to meet/i.test(text),
      access: /allow meet|access to your|permission|microphone is blocked|camera is blocked|without microphone|your devices/i.test(text),
      signIn: /sign in|log in/i.test(text),
      unsupported: /browser isn't supported|not supported|update your browser|switch browsers|browser is out of date/i.test(text),
      restricted: /can't join|can’t join|not allowed to join|meeting code.{0,12}(invalid|expired)|check your meeting code|meeting has ended|unable to join/i.test(text),
      mic: controls(/microphone|mic is off/i),
      camera: controls(/camera/i),
      pip: !!document.pictureInPictureEnabled,
      captureApi: !!navigator.mediaDevices?.getDisplayMedia
    }
  })()`)
  const settled = state => state && (state.entry || state.present || state.restricted || state.unsupported || state.prejoin || (state.camera && state.mic))
  await until('guest entry controls or admission restriction', async () => settled(await read()), 15000).catch(async error => {
    console.error('Guest check', await read())
    throw error
  })
  await wait(1000)
  assert.deepEqual(await denied(), ['denied', 'denied'])
  const settings = await invoke('site.permissions', { tabId })
  for (const name of ['camera', 'microphone']) assert.equal(settings.find(row => row.permission === name)?.setting, 'block')
  const result = await read()
  assert.ok(settled(result))
  console.log({ ...result, devicesBlocked: true, joined: false })
}

// Only use the public entry screen. Do not type into the site or retain addresses, redirects or page content.
async function publicSignIn({ instance, sockets, shell, invoke, overlay: getOverlay }) {
  const overlay = await getOverlay()
  const win = async () => Object.values((await invoke('state.get')).windows)[0]
  const first = (await win()).activeSpaceId
  if ((await win()).sidebarCollapsed) await invoke('sidebar.toggle')
  const profileId = await invoke('profile.new', { name: 'Work' })
  const second = await invoke('space.new', { name: 'Work', icon: '★', profileId })
  const other = await invoke('tab.new', { url: 'about:blank' })
  await invoke('space.activate', { spaceId: first })
  let id = await invoke('tab.new', { url: 'https://login.live.com/' })
  const login = url => /^https:\/\/login\.(live|microsoftonline)\.com\//.test(url)
  const field = `Array.from(document.querySelectorAll('input[type="email"],input[name="loginfmt"],input[autocomplete="username"]')).some(input => input.offsetWidth > 0)`
  const form = `isSecureContext && document.visibilityState === 'visible' && ${field}`
  const ready = async () => {
    const site = await page(instance, sockets, login)
    await until('public sign-in form', () => site.evaluate(form), 30000)
    await wait(1200)
    // Embedded resources can delay load after the sign-in form has become interactive.
    const origin = await until('interactive sign-in form', () => site.evaluate(`(${form}) && document.readyState !== 'loading' && performance.timeOrigin`), 15000)
    const complete = async () => {
      // A slow frame can delay load while the form still works. Diagnose without logging URLs or form data.
      let last
      try {
        await until('sign-in document completion after switching', async () => {
          last = await site.evaluate(`({
            sameDocument: performance.timeOrigin === ${origin}, secure: isSecureContext,
            visible: document.visibilityState === 'visible', field: ${field}, state: document.readyState,
            frames: window.frames.length, pendingImages: Array.from(document.images).filter(i => i.loading !== 'lazy' && !i.complete).length
          })`)
          assert(last.sameDocument, 'Sign-in document changed before load completed')
          return last.secure && last.visible && last.field && last.state === 'complete'
        }, 45000)
      } catch (error) {
        if (last) console.error('Last sign-in readiness check', last)
        throw error
      }
    }
    console.log('Sign-in form visible, switching at document state', await site.evaluate('document.readyState'))
    return { site, origin, complete }
  }
  let loaded = await ready()
  let step = 0
  const selected = async (space, tab) => {
    await until('Space and page selection at step ' + step, async () => {
      const state = await win()
      return state.activeSpaceId === space && state.focusedTabId === tab && shell.evaluate(`document.querySelector('[data-slot]')?.dataset.slot === ${JSON.stringify(tab)}`)
    })
    await wait(370)
    if (tab === id) {
      assert.equal(await loaded.site.evaluate('performance.timeOrigin'), loaded.origin, 'Sign-in page reloaded at step ' + step)
      await until('visible sign-in form at step ' + step, () => loaded.site.evaluate(form), 2500)
    }
  }
  const change = async (view, space, deltaX) => {
    step++
    if (view === overlay) {
      const folder = await invoke('folder.new', { spaceId: (await win()).activeSpaceId, name: 'Sidebar' })
      await invoke('command.run', { id: 'folder.open', arg: folder })
      await wait(300)
    }
    const point = await until('interactive Space button', () => view.evaluate(`(() => {
      const dot = document.querySelector('[data-space-dot="${space}"]')
      if (!dot) return
      const sidebar = dot.closest('[data-sidebar]')
      if (!sidebar || Math.abs(sidebar.getBoundingClientRect().left - ${view === overlay ? 5 : 0}) > 0.5) return
      const r = dot.getBoundingClientRect()
      const x = r.x + r.width / 2, y = r.y + r.height / 2
      if (dot.contains(document.elementFromPoint(x, y))) return { x, y }
    })()`))
    await view.evaluate(`window.receivedSwitch = false
      addEventListener('${deltaX ? 'wheel' : 'pointerdown'}', event => {
        window.receivedSwitch = !!event.target.closest('${deltaX ? '[data-sidebar]' : '[data-space-dot="' + space + '"]'}')
      }, {capture: true, once: true, passive: true})
      true`)
    const send = params => view.send('Input.dispatchMouseEvent', params)
    if (deltaX) {
      await send({ type: 'mouseMoved', x: 80, y: 190 })
      await send({ type: 'mouseWheel', x: 80, y: 190, deltaX, deltaY: 0 })
    } else {
      await send({ type: 'mouseMoved', ...point })
      await send({ type: 'mousePressed', ...point, button: 'left', buttons: 1, clickCount: 1 })
      await send({ type: 'mouseReleased', ...point, button: 'left', buttons: 0, clickCount: 1 })
    }
    await until('browser input at step ' + step, () => view.evaluate('window.receivedSwitch'), 1500)
    await selected(space, space === first ? id : other)
  }
  await selected(first, id)
  for (const view of [shell, overlay]) {
    if (view === overlay) await invoke('sidebar.toggle')
    await change(view, second)
    await change(view, first, -55)
    await change(view, second, 55)
    await change(view, first)
    console.log('Public sign-in form retained through profile clicks and horizontal wheel input', view === shell ? 'pinned' : 'floating')
  }
  await loaded.complete()
  await invoke('tab.close', { tabId: id })
  await until('sign-in tab closure', async () => !(await instance.inspect()).targets.some(t => t.type === 'page' && login(t.url)))
  await invoke('command.run', { id: 'tab.reopenClosed' })
  id = await until('restored tab', async () => (await win()).focusedTabId)
  const replaced = loaded.origin
  loaded = await ready()
  assert.notEqual(loaded.origin, replaced)
  await selected(first, id)
  await change(overlay, second)
  await change(overlay, first, -55)
  await loaded.complete()
  console.log('Closed and reopened the public form and switched both ways')
}

// Listen on the trusted overlay before navigation. A prompt can be withdrawn before the form paints.
async function publicContextAuth({ instance, sockets, invoke, overlay: getOverlay }, url) {
  const overlay = await getOverlay()
  assert.equal(Object.keys((await invoke('state.get')).tabs).length, 0)
  await until('overlay bridge', () => overlay.evaluate('!!window.openarc'))
  await overlay.evaluate(`(() => {
    let requested = false, showing = false, rendered = false, googleOnContext = false
    const stop = window.openarc.on('overlay', state => {
      showing = state?.kind === 'permission' && ['storage-access', 'top-level-storage-access'].includes(state.permission?.permission)
      requested ||= showing
      googleOnContext ||= showing && state.permission.origin === 'https://www.google.com' && state.permission.storageParent === 'https://www.context.dev'
    })
    const card = () => showing && !!document.querySelector('[aria-labelledby="permission-heading"] #permission-description')
    const observer = new MutationObserver(() => { rendered ||= card() })
    observer.observe(document, { childList: true, subtree: true })
    window.finishStorageAccessCheck = () => {
      observer.disconnect()
      stop()
      return { storageAccessRequested: requested, googleOnContext, storageAccessPromptSeen: rendered || card(), storageAccessPromptOpen: card() }
    }
  })()`)
  const id = await invoke('tab.new', { url })
  const site = await page(instance, sockets, target => target === url)
  await until('interactive public page', () => site.evaluate('document.readyState !== "loading" && document.visibilityState === "visible"'), 30000)
  const read = `(() => {
    if (location.href !== ${JSON.stringify(url)} || document.visibilityState !== 'visible' || !isSecureContext || window.openarc || window.process?.versions?.node || window.process?.versions?.electron) return
    const visible = node => {
      const r = node.getBoundingClientRect()
      return node.checkVisibility({ opacityProperty: true, visibilityProperty: true }) && r.width > 0 && r.height > 0 &&
        r.right > 0 && r.bottom > 0 && r.left < innerWidth && r.top < innerHeight
    }
    const controls = [...document.querySelectorAll('button, [role="button"], input[type="submit"]')].filter(visible)
    const email = [...document.querySelectorAll('input[type="email"], input[name="email"], input[autocomplete="email"], input[placeholder*="@"]')].find(visible)
    const submit = controls.some(b => (b.type === 'submit' && b.form && b.form === email?.form) || /^(continue|create (an )?account|sign up|sign in|log in|login|register)$/i.test(b.textContent.trim()))
    const notices = document.querySelectorAll('dialog, [role="dialog"], [role="alertdialog"], [id*="cookie" i], [class*="cookie" i], [id*="consent" i], [class*="consent" i], #onetrust-banner-sdk')
    return {
      authFormVisible: !!email && submit,
      googleButtonVisible: controls.some(b => /google/i.test(b.innerText + ' ' + b.getAttribute('aria-label'))),
      siteConsentBannerVisible: [...notices].some(n => visible(n) && /cookies?|consent/i.test(n.innerText) &&
        controls.some(b => n.contains(b) && /accept|allow|deny|reject|decline|manage|preferences/i.test(b.innerText)))
    }
  })()`
  // Cross-process Google frames can appear as separate targets. Never print their URLs.
  const seen = { authFormVisible: false, googleButtonVisible: false, siteConsentBannerVisible: false, googleFrame: false, accountsGoogleFrame: false, recaptcha: false }
  const frame = address => {
    const u = URL.parse(address)
    seen.googleFrame ||= u?.origin === 'https://www.google.com'
    seen.accountsGoogleFrame ||= u?.origin === 'https://accounts.google.com'
    seen.recaptcha ||= u?.origin === 'https://www.google.com' && u.pathname.startsWith('/recaptcha/')
  }
  const embedded = tree => {
    if (!tree.frame.unreachableUrl) frame(tree.frame.url)
    tree.childFrames?.forEach(embedded)
  }
  for (let i = 0; i < 36; i++) {
    await wait(250)
    const sample = await site.evaluate(read)
    assert.ok(sample)
    seen.authFormVisible ||= sample.authFormVisible
    seen.googleButtonVisible ||= sample.googleButtonVisible
    seen.siteConsentBannerVisible ||= sample.siteConsentBannerVisible
    const { frameTree } = await site.send('Page.getFrameTree')
    frameTree.childFrames?.forEach(embedded)
    const { targetInfos } = await site.send('Target.getTargets')
    for (const target of targetInfos) if (target.type === 'iframe') frame(target.url)
  }
  const state = await invoke('state.get')
  assert.equal(state.tabs[id]?.windowScope, null)
  assert.ok(Object.values(state.windows).some(w => w.kind === 'main' && w.focusedTabId === id))
  const prompts = await overlay.evaluate('window.finishStorageAccessCheck()')
  console.log(JSON.stringify({ url, ...seen, ...prompts }))
  if (!seen.authFormVisible || prompts.storageAccessRequested) process.exitCode = 1
}

async function exercise({ instance, sockets, shell, invoke, overlay: getOverlay }, url) {
  const overlay = await getOverlay()
  const id = await invoke('tab.new', { url })
  const site = await page(instance, sockets, s => s.startsWith(new URL(url).origin + '/'))
  const { firstOrigin, ...paint } = await until('visible content', () => site.evaluate(`(() => {
    const nav = performance.getEntriesByType('navigation')[0]
    const fcp = performance.getEntriesByName('first-contentful-paint')[0]
    if (!nav || !fcp || !document.body?.offsetWidth) return
    return { firstOrigin: performance.timeOrigin, status: nav.responseStatus, paintedMs: Math.round(fcp.startTime), secure: isSecureContext,
      exposed: !!(window.openarc || window.process?.versions?.node || window.process?.versions?.electron) }
  })()`), 45000)
  assert.ok(paint.secure && !paint.exposed && paint.status >= 200 && paint.status < 400, JSON.stringify(paint))
  const demo = ['threejs.org', 'webglsamples.org'].includes(new URL(url).hostname)
  if (demo) await until('demo canvas', () => site.evaluate('[...document.querySelectorAll("canvas")].some(c => c.offsetWidth >= 300 && c.offsetHeight >= 180)'), 20000)
  const beforePicker = await settleSite(url, firstOrigin, site.evaluate)
  const before = await site.evaluate('({ y: scrollY, origin: performance.timeOrigin, url: location.href })')
  const point = await shell.evaluate('(() => {const r = document.querySelector("[data-slot]").getBoundingClientRect(); return {x: r.x + r.width/2, y: r.y + 39}})()')
  await invoke('command.run', { id: 'tab.new' })
  await until('focused Command Bar', () => overlay.evaluate('document.activeElement?.tagName === "INPUT"'))
  await wait(280)
  await overlay.send('Input.dispatchMouseEvent', { type: 'mouseMoved', ...point })
  await overlay.send('Input.dispatchMouseEvent', { type: 'mouseWheel', ...point, deltaX: 0, deltaY: 149 })
  const query = 'localhost:12345/fixture'
  for (const c of query) await overlay.send('Input.insertText', { text: c })
  await wait(480)
  assert.equal(await overlay.evaluate('document.activeElement?.value'), query)
  const wheel = await site.evaluate('scrollY') - before.y
  if (['www.iana.org', 'developer.mozilla.org'].includes(new URL(url).hostname)) assert.ok(wheel > 0, 'Exposed document did not scroll')
  for (const type of ['rawKeyDown', 'keyUp']) await overlay.send('Input.dispatchKeyEvent', { type, key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 })
  await until('dismissal', () => overlay.evaluate('document.activeElement?.tagName !== "INPUT"'))
  const win = Object.values((await invoke('state.get')).windows)[0]
  assert.equal(win.activeTabBySpace[win.activeSpaceId], id)
  const after = await site.evaluate('({ origin: performance.timeOrigin, url: location.href, visible: document.visibilityState === "visible" })')
  assert.equal(after.origin, before.origin, 'Document reloaded under the picker')
  assert.ok(after.url === before.url && after.visible, 'Website URL or visibility changed under the picker')
  console.log(JSON.stringify({ url, ...paint, demo, beforePicker, wheel, resumed: true }))
  if (documentSample) {
    const { publicDocuments } = await import('./packaged-files.mjs')
    assert.ok(wheel > 0, 'The exposed database page did not scroll')
    await publicDocuments({ instance, sockets, invoke, id, site, url, origin: before.origin })
  }
}

const desktop = code => execFileSync('/usr/bin/osascript', ['-l', 'JavaScript', '-e', 'ObjC.import("AppKit"); ' + code], { timeout: 5000, encoding: 'utf8' }).trim()
const front = () => Number(desktop('$.NSWorkspace.sharedWorkspace.frontmostApplication.processIdentifier'))

function prepareKeyboard(root) {
  execFileSync('/usr/bin/swiftc', [join(import.meta.dirname, 'setup-key.swift'), '-o', join(root, 'setup-key')], { timeout: 60000 })
  const previous = front()
  assert.ok(Number.isInteger(previous) && previous > 0)
  assert.ok(!['com.apple.loginwindow', 'com.apple.ScreenSaver.Engine', ''].includes(desktop('ObjC.unwrap($.NSWorkspace.sharedWorkspace.frontmostApplication.bundleIdentifier)')), 'Unlock the desktop before testing')
  const idle = /"HIDIdleTime" = (\d+)/.exec(execFileSync('/usr/sbin/ioreg', ['-r', '-c', 'IOHIDSystem', '-d', '1'], { encoding: 'utf8' }))
  assert.ok(idle && Number(idle[1]) > 12000000000 && front() === previous, 'Wait for an idle desktop before testing')
  return previous
}

async function keyboardJourney(ctx) {
  const { instance, sockets, shell, overlay, press, invoke } = ctx
  const saved = {}
  await onboarding(ctx, 1, saved)
  await onboarding(ctx, 2, saved)
  const bar = await overlay()
  await until('native New Tab focus', () => bar.evaluate('document.hasFocus() && document.activeElement?.tagName === "INPUT"'))
  console.log('Setup completed with native New Tab focus')
  press('a')
  await until('typing in New Tab', () => bar.evaluate('document.activeElement?.value?.length > 0'))
  press('escape')
  await until('blank sidebar after New Tab', () => shell.evaluate('document.hasFocus()'))
  const settingsId = await invoke('tab.new', { url: 'openarc://browser-settings/autofill' })
  const settings = await page(instance, sockets, s => s === 'openarc://browser-settings/autofill')
  await until('disposable address settings', () => settings.evaluate('!!window.openarc && !!document.querySelector("main")'))
  assert.equal(await settings.evaluate('window.openarc.invoke("autofill.addresses", {}).then(rows => rows.length)'), 0)
  await settings.evaluate('window.openarc.invoke("autofill.saveAddress", { name: "Avery Example", street: "1 Example Road", city: "Example City" })')
  await invoke('tab.close', { tabId: settingsId })
  const server = serve((req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/html' })
    if (req.url === '/popup') return res.end('<!doctype html><title>Keyboard popup</title><p>Opened</p>')
    res.end(`<!doctype html><title>Focus check</title><input id="typing" autofocus><a href="#local">Local link</a>
      <form><input autocomplete="name" id="name"><input autocomplete="address-level2" id="city"></form>
      <script>
        onkeydown = e => {
          if (e.key !== 'Enter' || e.repeat || e.target.id !== 'typing') return
          e.preventDefault()
          const active = e.isTrusted && navigator.userActivation.isActive
          const opened = !!window.open('/popup', '_blank', 'popup,width=460,height=420')
          window.testLaunch = { active, opened }
        }
      </script>`)
  })
  try {
    await new Promise((ok, fail) => server.once('error', fail).listen(0, '127.0.0.1', ok))
    const url = 'http://127.0.0.1:' + server.address().port + '/input'
    await invoke('tab.new', { url })
    const site = await page(instance, sockets, s => s === url)
    await until('local input and link', () => site.evaluate(`location.href === ${JSON.stringify(url)} && document.readyState === "complete" && document.querySelector('a[href="#local"]')?.offsetWidth > 0`))
    const typing = (length, field = 'typing') => until('native typing in ' + field, () => site.evaluate(`document.hasFocus() && document.activeElement?.id === ${JSON.stringify(field)} && document.activeElement.value?.length === ${length}`))
    await typing(0)
    const point = await site.evaluate(`(() => {
      window.testBlurs = 0
      window.addEventListener('blur', () => window.testBlurs++)
      const r = document.querySelector('a').getBoundingClientRect()
      return { x: r.left + r.width / 2, y: r.top + r.height / 2 }
    })()`)
    press('a')
    await typing(1)
    await site.send('Input.dispatchMouseEvent', { type: 'mouseMoved', ...point })
    const status = await page(instance, sockets, s => s.startsWith('openarc://ui/?view=hud') && s.includes('hud=status'))
    await until('visible local link', () => status.evaluate('document.body?.innerText.includes("#local")'))
    press('a')
    await typing(2)
    await invoke('command.run', { id: 'zoom.in' })
    await wait(450)
    press('a')
    await typing(3)
    assert.equal(await site.evaluate('window.testBlurs'), 0)
    console.log('Native setup, New Tab, blank sidebar, link preview and zoom preserved keyboard input')
    press('enter')
    const launch = await until('native popup activation', () => site.evaluate('window.testLaunch'))
    assert.deepEqual(launch, { active: true, opened: true })
    const popup = await page(instance, sockets, s => s === new URL('/popup', url).href)
    await until('popup content', () => popup.evaluate('document.title === "Keyboard popup"'))
    assert.ok(await popup.evaluate('!window.require && !window.openarc && !window.process?.versions?.node'))
    await popup.evaluate('setTimeout(() => window.close(), 50); true')
    await until('popup close', async () => !(await instance.inspect()).targets.some(t => t.url === new URL('/popup', url).href))
    console.log('Native Return opened an isolated website popup and script close removed it')
    await until('page focus after closing the popup', () => site.evaluate('document.hasFocus()'))
    await site.evaluate('document.getElementById("name").focus()')
    press('down')
    const list = await page(instance, sockets, s => s.startsWith('openarc://ui/?view=hud') && s.includes('hud=autofill'))
    await until('local address suggestion', () => list.evaluate('document.body?.innerText.includes("Avery Example")'))
    press('a')
    await typing(1, 'name')
    press('down')
    await until('keyboard suggestion selection', () => list.evaluate('document.querySelector("button")?.style.background.includes("--oa-pill")'))
    press('enter')
    await until('local address filled', () => site.evaluate('document.hasFocus() && document.activeElement?.value === "Avery Example" && document.getElementById("city").value === "Example City"'))
    console.log('The first address suggestion kept field focus and filled a synthetic address with the keyboard')
  } finally {
    server.closeAllConnections()
    server.close()
  }
}

async function launch(root, profile, step, run, documents = []) {
  const listener = createServer()
  await new Promise((done, fail) => listener.once('error', fail).listen(0, '127.0.0.1', done))
  const port = String(listener.address().port)
  await new Promise(done => listener.close(done))
  await assertFreePorts(port)
  const sockets = []
  const previous = visible ? prepareKeyboard(root) : null
  const restore = () => {
    if (!previous) return
    const owner = testProcess({ profile, cdp: port })
    if (owner && front() === owner.pid) desktop(`$.NSRunningApplication.runningApplicationWithProcessIdentifier(${previous}).activateWithOptions(2)`)
  }
  const stop = () => execFileSync(process.execPath, [join(import.meta.dirname, 'bg-instance.mjs'), 'stop', profile], { timeout: 15000 })
  const interrupt = () => {
    try { restore() } finally { stop() }
    process.exit(130)
  }
  process.once('SIGINT', interrupt)
  process.once('SIGTERM', interrupt)
  try {
    const mode = visible ? ['-n'] : ['-g', '-n', '--env', 'OA_TEST_WINDOW=desktop']
    execFileSync('open', [...mode, '--stderr', join(root, 'log-' + step), '-a', app, '--args',
      '--oa-isolated-test', '--use-mock-keychain', '--user-data-dir=' + profile, '--remote-debugging-port=' + port,
      ...(beta || migration || routing ? ['--disable-component-update', '--disable-background-networking', '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1', '--proxy-server=http://127.0.0.1:1'] : []),
      ...(media ? [] : ['--disable-backgrounding-occluded-windows', '--disable-renderer-backgrounding']), '--mute-audio', ...documents], { timeout: 15000 })
    const instance = await waitForTestWindow(port)
    const shell = await page(instance, sockets, s => s.startsWith('openarc://ui/?view=shell'))
    const overlay = () => page(instance, sockets, s => s.startsWith('openarc://ui/?view=overlay'))
    await until('browser bridge', () => shell.evaluate('!!window.openarc'))
    const invoke = async (...args) => {
      try {
        return await shell.evaluate('window.openarc.invoke(...' + JSON.stringify(args) + ')')
      } catch (error) {
        throw new Error(args[0] + ' failed. ' + error.message)
      }
    }
    if (beta || migration || routing) {
      const info = await invoke('browser.info')
      assert.ok(info.packaged)
      if (beta) assert.equal(info.versions.app, beta)
      assert.equal(info.arch, process.env.OA_VERIFY_ARCH ?? process.arch)
      assert.equal(realpathSync(info.userData), realpathSync(profile))
      assert.equal(info.webPushBuiltIn, process.env.OPENARC_DMG_PUSH !== '0' && process.env.OPENARC_PUSH_PROVIDER !== 'none')
      assert.equal(info.webPushConfigured, false)
      const command = execFileSync('/bin/ps', ['-ww', '-p', String(instance.pid), '-o', 'command='], { encoding: 'utf8' }).trim()
      assert.ok(command.startsWith(app + '/Contents/MacOS/OpenArc '))
      console.log('Verified isolated app', info.arch, info.versions.app, info.versions.electron, info.versions.chrome, step, info.webPushBuiltIn ? 'Google Web Push built in' : 'Web Push omitted')
    }
    const press = visible ? key => {
      assert.equal(testProcess({ profile, cdp: port })?.pid, instance.pid)
      assert.equal(front(), instance.pid, 'Focus changed during the isolated test')
      execFileSync(join(root, 'setup-key'), [String(instance.pid), app, key], { timeout: 5000 })
    } : undefined
    await run({ instance, sockets, shell, invoke, overlay, press })
    restore()
    await shell.evaluate('setTimeout(() => window.openarc.invoke("command.run", {id:"app.quit"}), 100); true')
    // Quitting after a new copy's first launch took 4 to 6 seconds at a load of 150.
    await until('test app exit', instance.exited, 30_000)
    assert.ok(!testProcess({ profile }))
  } catch (err) {
    try { restore() } finally { stop() }
    throw err
  } finally {
    for (const ws of sockets) ws.close()
    process.off('SIGINT', interrupt)
    process.off('SIGTERM', interrupt)
  }
}

const cases = video ? video.clips : meeting || setup || migration || routing || media || signIn || files || push || vmp ? [null] : sites
for (const target of cases) {
  const root = mkdtempSync(prefix)
  const identity = lstatSync(root)
  const profile = process.env.OA_PROFILE = join(root, 'profile')
  assertTestProfile(profile)
  mkdirSync(profile)
  const settings = { onboarded: !setup, warnBeforeQuit: false, autoUpdate: false, autoPip: false, littleArcGlobalShortcut: false, searchSuggestions: false }
  if (files) Object.assign(settings, { openExternalLinksInLittleArc: false, restoreSession: false })
  writeFileSync(join(profile, 'state.json'), JSON.stringify({ settings }))
  try {
    if (meeting) {
      writeFileSync(join(profile, 'site-permissions.json'), JSON.stringify({ 'https://meet.google.com': { camera: 'block', microphone: 'block' } }), { flag: 'wx', mode: 0o600 })
      await launch(root, profile, 1, meetingEntry)
    } else if (vmp) {
      await launch(root, profile, 1, verifyPlatform)
    } else if (push) {
      await launch(root, profile, 1, pushCapability)
    } else if (video) {
      await video.videoJourney(root, target, run => launch(root, profile, 1, run))
    } else if (routing) {
      const { routingJourney } = await import('./packaged-routing.mjs')
      await routingJourney(app, (step, run, urls) => launch(root, profile, step, run, urls))
    } else if (migration) {
      const { migrationJourney } = await import('./packaged-migration.mjs')
      await migrationJourney(profile, (step, run) => launch(root, profile, step, run))
    } else if (files) {
      const { fileJourney } = await import('./packaged-files.mjs')
      await fileJourney(root, app, (step, run, documents) => launch(root, profile, step, run, documents))
    } else if (signIn) {
      await launch(root, profile, 1, publicSignIn)
    } else if (contextAuth) {
      await launch(root, profile, 1, ctx => publicContextAuth(ctx, target))
    } else if (media) {
      const { fullscreenJourney } = await import('./packaged-fullscreen.mjs')
      await launch(root, profile, 1, ctx => fullscreenJourney(ctx, page, until))
    } else if (visible) {
      await launch(root, profile, 1, keyboardJourney)
    } else if (setup) {
      const saved = {}
      for (const step of [1, 2, 3]) await launch(root, profile, step, ctx => onboarding(ctx, step, saved))
    } else {
      await launch(root, profile, 1, ctx => exercise(ctx, target))
    }
    const final = lstatSync(root)
    assert.ok(final.isDirectory() && final.ino === identity.ino && final.dev === identity.dev)
    rmSync(root, { recursive: true })
  } catch (err) {
    if (meeting) {
      console.error('Meet entry unavailable. No join action was sent by the fixture.')
      const final = lstatSync(root)
      if (final.isDirectory() && final.ino === identity.ino && final.dev === identity.dev && !testProcess({ profile })) rmSync(root, { recursive: true })
    }
    else if (contextAuth) console.error(JSON.stringify({ url: target, observationFailed: true }))
    else console.error(target ?? (routing ? 'Routing' : migration ? 'Migration' : vmp ? 'VMP' : push ? 'Web Push' : signIn ? 'Sign-in' : media ? 'Fullscreen' : files ? 'Documents' : 'Onboarding'), root, err.message)
    process.exitCode = 1
  }
}
