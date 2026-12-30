// Called by packaged-sites.mjs --visible-media after it verifies the signed, disposable process.
// Use DOM and renderer observations only. Keep the main inspector disabled.
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { setTimeout as wait } from 'node:timers/promises'
import fixture from './fullscreen-media.cjs'

function keyboardPlayer() {
  const keys = []
  const changes = []
  const panels = []
  const errors = []
  const observe = event => changes.push([event.type, document.fullscreenElement?.id ?? null, Math.round(event.timeStamp), Math.round(performance.now()), document.hasFocus(), document.visibilityState, innerWidth, innerHeight])
  for (const name of ['fullscreenchange', 'visibilitychange']) document.addEventListener(name, observe)
  for (const name of ['focus', 'blur', 'resize']) window.addEventListener(name, observe)
  window.enablePanel = () => navigator.mediaSession.setActionHandler('enterpictureinpicture', async event => {
    try {
      const panel = await documentPictureInPicture.requestWindow({ width: 320, height: 240 })
      panel.document.body.textContent = 'Local player'
      panels.push(event.enterPictureInPictureReason)
    } catch (error) {
      errors.push(error.name)
    }
  })
  window.addEventListener('keydown', event => {
    if (event.repeat) return
    keys.push({
      key: ['Enter', 'Escape'].includes(event.key) ? event.key : 'other',
      owner: document.fullscreenElement?.id ?? null,
      trusted: event.isTrusted, active: navigator.userActivation.isActive, sent: Math.round(event.timeStamp), received: Math.round(performance.now())
    })
    if (event.key !== 'Enter') return
    event.preventDefault()
    if (window.next === 'popup') {
      if (!window.open('/popup', '_blank', 'popup,width=420,height=240')) errors.push('Popup blocked')
    } else {
      document.getElementById(window.next).requestFullscreen().catch(error => errors.push(error.name))
    }
  })
  window.playback = () => ({
    ...window.sample(), keys, changes, panels, errors, focused: document.hasFocus(), visible: !document.hidden,
    viewport: [innerWidth, innerHeight], videoPanel: !!document.pictureInPictureElement,
    documentPanel: documentPictureInPicture.window?.document.body?.textContent === 'Local player'
  })
}

export async function fullscreenJourney({ instance, sockets, shell, invoke, press }, page, until) {
  assert.equal(typeof press, 'function', 'A guarded native keyboard is required')
  const initial = await invoke('state.get')
  assert.equal(Object.keys(initial.tabs).length, 0)
  assert.equal(Object.keys(initial.windows).length, 1)
  await invoke('settings.update', { autoPip: true, developerModeOnLocalhost: false })
  await shell.evaluate(`(() => {
    window.mediaTrace = { transitions: [], focus: [] }
    window.openarc.on('fullscreen', value => mediaTrace.transitions.push(value))
    window.openarc.on('windowFocus', value => mediaTrace.focus.push(value))
  })()`)
  const trace = () => shell.evaluate('({ ...mediaTrace, viewport: [innerWidth, innerHeight] })')
  const server = createServer((request, response) => {
    response.writeHead(200, { 'Content-Type': 'text/html', 'Cache-Control': 'no-store' })
    if (request.url === '/popup') return response.end('<!doctype html><title>Focus test</title><p>OpenArc local focus test</p>')
    response.end(`<!doctype html><title>Local player</title><style>body{background:#181c21;color:#eee}</style>
      <main id="stage"><video id="movie" autoplay muted playsinline></video><button>Expand player</button></main>
      <script>(${fixture.player})()</script><script>(${keyboardPlayer})()</script>`)
  })
  let lastSample
  try {
    await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve))
    const url = 'http://127.0.0.1:' + server.address().port + '/'
    const id = await invoke('tab.new', { url })
    const site = await page(instance, sockets, target => target === url)
    const read = site.evaluate
    const sample = async () => {
      const state = await read('window.playback()')
      lastSample = state
      assert.deepEqual(state.errors, [])
      assert.ok(state.muted && state.playing && !state.videoPanel, 'Silent video playback was interrupted or entered automatic PiP')
      return state
    }
    await until('focused silent player', () => read('document.hasFocus() && window.playback?.().playing'), 15000)
    const before = await sample()
    assert.equal(before.owner, null)
    assert.equal(before.fillsViewport, false)
    assert.equal(await read('movie.requestFullscreen().then(() => "allowed", error => error.name)'), 'TypeError')
    const gesture = async target => {
      assert.ok(await read(`location.href === ${JSON.stringify(url)} && document.hasFocus() && !document.hidden`), 'Player lost focus')
      if (target !== 'escape') await read('window.next = ' + JSON.stringify(target))
      press(target === 'escape' ? 'escape' : 'enter')
    }
    const transitions = []
    const verify = async (label, owner, previous) => {
      const state = await until(label, async () => {
        const s = await sample()
        const t = await trace()
        if (s.owner !== owner || s.events.at(-1) !== owner || !s.focused || !s.visible || s.frames <= previous.frames || t.transitions.length < transitions.length) return
        assert.deepEqual(t.transitions, transitions)
        if (owner && !s.viewport.every((value, i) => value === t.viewport[i])) return
        if (owner === 'movie' && !s.fillsViewport) return
        if (!owner && s.fillsViewport) return
        return s
      })
      assert.ok(state.keys.length && state.keys.every(event => event.key === 'Enter' && event.trusted && event.active), label + ' saw untrusted Enter or leaked Escape')
      return state
    }

    const cycles = []
    for (const mode of ['video', 'stacked', 'existing', 'reentry']) {
      const previous = await sample()
      transitions.push(true)
      if (mode === 'existing') {
        await invoke('command.run', { id: 'window.fullscreen' })
        await until('browser fullscreen before the video', async () => (await trace()).transitions.length === transitions.length && (await sample()).focused)
      }
      if (mode === 'stacked') {
        await gesture('stage')
        await verify('fullscreen player wrapper', 'stage', previous)
      }
      await gesture('movie')
      const full = await verify(mode + ' fullscreen', 'movie', previous)
      assert.deepEqual(full.events.slice(previous.events.length), mode === 'stacked' ? ['stage', 'movie'] : ['movie'])
      if (mode === 'existing') {
        // A late hold timer from the preceding Escape must not eject the new fullscreen video.
        await wait(1500)
        const sustained = await sample()
        assert.equal(sustained.owner, 'movie', 'Video left fullscreen before the user pressed Escape')
        assert.deepEqual(sustained.events, full.events)
        assert.ok(sustained.frames > full.frames && sustained.fillsViewport && sustained.focused)
      }
      await gesture('escape')
      if (mode !== 'existing') transitions.push(false)
      const after = await verify(mode + ' Escape', null, full)
      if (mode === 'existing') {
        await wait(650)
        assert.deepEqual((await trace()).transitions, transitions, 'Escape exited the existing fullscreen window')
        transitions.push(false)
        await invoke('command.run', { id: 'window.fullscreen' })
        await verify('browser fullscreen exit', null, after)
      }
      await until('original inline viewport', async () => (await sample()).viewport.every((value, i) => value === before.viewport[i]))
      cycles.push({ mode, viewport: full.viewport, frames: after.frames - previous.frames })
    }
    console.log('Native Return, Escape and fullscreen transitions', JSON.stringify({ cycles, transitions }))
    await gesture('escape')
    const inline = await until('separate Escape in the restored page', async () => {
      const state = await sample()
      return state.keys.at(-1)?.key === 'Escape' && state
    })
    assert.equal(inline.keys.filter(event => event.key === 'Escape').length, 1)
    assert.ok(inline.keys.at(-1).trusted && inline.keys.at(-1).owner === null)

    await until('player registered for automatic PiP', async () => (await invoke('state.get')).tabs[id]?.media?.playing)
    for (const withPanel of [false, true]) {
      if (withPanel) await read('window.enablePanel()')
      const start = (await trace()).focus.length
      await gesture('popup')
      const popup = await page(instance, sockets, target => target === url + 'popup')
      await until('native focus on separate window', async () => await popup.evaluate('document.hasFocus()') && !(await sample()).focused && (await trace()).focus[start] === false)
      const blurred = await sample()
      await until('unfocused playback', async () => {
        const s = await sample()
        return s.frames > blurred.frames && !s.focused && s.documentPanel === withPanel
      })
      await wait(550)
      const during = await sample()
      assert.equal(during.documentPanel, withPanel)
      assert.deepEqual(during.panels, withPanel ? ['contentoccluded'] : [])
      await popup.evaluate('setTimeout(() => window.close(), 50); true')
      await until('player regains native focus and panel closes', async () => {
        const s = await sample()
        return s.frames > during.frames && s.focused && !s.documentPanel && (await trace()).focus.slice(start).at(-1) === true
      })
      assert.deepEqual((await trace()).focus.slice(start), [false, true])
      assert.equal(Object.values((await invoke('state.get')).windows)[0].focusedTabId, id)
    }
    console.log('Two native focus changes and returns preserved muted playback and dismissed the automatic document panel')
    const calls = (await trace()).transitions
    assert.deepEqual(calls, [true, false, true, false, true, false, true, false])
    return { calls, cycles, failed: [], checks: { nativeExit: true, nestedEscape: true, existingFullscreen: true, reentry: true, separateEscape: true, nativeBlur: true, automaticPanel: true } }
  } catch (error) {
    console.error('Last local playback observation', JSON.stringify({ lastSample, window: await trace().catch(() => null) }))
    throw error
  } finally {
    server.closeAllConnections()
    server.close()
  }
}
