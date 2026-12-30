// Called by packaged-sites.mjs --local-video in a fresh background process for each clip.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { join } from 'node:path'
import { setTimeout as wait } from 'node:timers/promises'
import { inspectPage, until } from './site-probe.mjs'
import { assertTestProfile } from './test-profile.mjs'

export const clips = [{ width: 1920, height: 1080, fps: 60 }, { width: 3840, height: 2160, fps: 30 }]

function player() {
  const video = document.querySelector('video')
  let error
  let seeked = false
  let frame
  const observe = (_, metadata) => {
    frame = metadata
    video.requestVideoFrameCallback(observe)
  }
  video.requestVideoFrameCallback(observe)
  video.onseeked = () => { seeked = true }
  document.querySelector('#start').onclick = event => {
    if (event.isTrusted) video.play().catch(e => { error = e.name })
  }
  document.querySelector('#jump').onclick = event => {
    if (event.isTrusted) video.currentTime = video.currentTime < 4 ? 4.5 : 1.5
  }
  window.sample = () => {
    const { totalVideoFrames, droppedVideoFrames } = video.getVideoPlaybackQuality()
    return {
      width: video.videoWidth, height: video.videoHeight, duration: video.duration, time: video.currentTime,
      muted: video.muted, paused: video.paused, ended: video.ended, seeking: video.seeking, seeked,
      frames: totalVideoFrames - droppedVideoFrames, dropped: droppedVideoFrames,
      presented: frame?.presentedFrames ?? 0, mediaTime: frame?.mediaTime ?? 0,
      ready: video.readyState, visibility: document.visibilityState, error: error || video.error?.message || video.error?.code
    }
  }
}

function serve(clip) {
  return createServer((request, response) => {
    if (request.url === '/') return response.writeHead(200, { 'Content-Type': 'text/html' }).end(
      '<!doctype html><title>Local H.264</title><link rel="icon" href="data:,"><button id="start">Play</button><button id="jump">Seek</button>' +
      '<video style="display:block;width:100%;height:80vh" preload="auto" muted playsinline disablepictureinpicture src="/clip.mp4"></video>' +
      '<script>(' + player + ')()</script>')
    if (request.url !== '/clip.mp4') return response.writeHead(404).end()
    const range = /^bytes=(\d+)-(\d*)$/.exec(request.headers.range ?? '')
    const start = Number(range?.[1] ?? 0)
    const end = Math.min(Number(range?.[2] || clip.length - 1), clip.length - 1)
    if (start > end) return response.writeHead(416).end()
    const headers = { 'Content-Type': 'video/mp4', 'Accept-Ranges': 'bytes', 'Content-Length': end - start + 1 }
    if (range) headers['Content-Range'] = 'bytes ' + start + '-' + end + '/' + clip.length
    response.writeHead(range ? 206 : 200, headers).end(clip.subarray(start, end + 1))
  })
}

async function playback({ instance, sockets, invoke }, url, { width, height, fps }) {
  const tabId = await invoke('tab.new', { url })
  const site = await inspectPage(instance, sockets, target => target === url)
  const click = async id => {
    const point = await until('hittable player control ' + id, () => site.evaluate(`(() => {
      const button = document.getElementById(${JSON.stringify(id)})
      const r = button.getBoundingClientRect()
      const x = r.x + r.width / 2, y = r.y + r.height / 2
      if (document.elementFromPoint(x, y) === button) return { x, y }
    })()`))
    for (const type of ['mousePressed', 'mouseReleased']) await site.send('Input.dispatchMouseEvent', { type, ...point, button: 'left', clickCount: 1 })
  }
  let last
  const check = (label, ready) => until(label, async () => {
    last = await site.evaluate('window.sample?.()')
    if (!last) return
    assert.ok(!last.error && last.muted, last.error || 'Player unmuted')
    if (ready(last)) return last
  })
  try {
    // Under Rosetta the media metadata can arrive before the page has a visible, clickable surface.
    const initial = await check('visible decoded first frame', s => s.visibility === 'visible' && s.ready >= 2 && s.presented > 0 && s.paused)
    assert.deepEqual([initial.width, initial.height], [width, height])
    assert.ok(Math.abs(initial.duration - 8) < 1 / fps, 'Incorrect clip duration')
    await click('start')
    const advancing = (s, before) => !s.paused && s.mediaTime >= before.mediaTime + 1 && s.presented > before.presented + 1 && s.frames >= before.frames + fps / 2
    await check('advancing presented frames', s => advancing(s, initial))
    await until('OpenArc media controls', async () => (await invoke('state.get')).tabs[tabId]?.media?.playing)
    await invoke('tab.media', { tabId, command: 'pause' })
    const paused = await check('pause', s => s.paused && !s.ended)
    await wait(350)
    const held = await check('paused clock', s => s.paused && !s.ended)
    assert.ok(Math.abs(held.time - paused.time) < 0.03, 'Playback moved while paused')
    const target = held.time < 4 ? 4.5 : 1.5
    await click('jump')
    const jumped = await check('seek reached a new frame while paused', s => s.paused && s.seeked && !s.seeking && s.ready >= 2 && s.presented > held.presented && Math.abs(s.time - target) < 0.05 && Math.abs(s.mediaTime - target) < 0.05)
    await invoke('tab.media', { tabId, command: 'play' })
    const resumed = await check('resumed playback', s => advancing(s, jumped))
    const end = await check('natural end', s => s.ended && s.paused && Math.abs(s.time - s.duration) < 1 / fps && s.mediaTime > 7 && s.frames > resumed.frames)
    console.log('Silent local H.264', JSON.stringify({ width, height, fps, pausedAt: paused.time, seekedTo: jumped.time, resumedAt: resumed.time, end }))
  } catch (error) {
    console.error('Last local video observation', last)
    throw error
  }
}

export async function videoJourney(root, clip, launch) {
  assertTestProfile(root)
  assert.equal(process.env.OA_PROFILE, join(root, 'profile'))
  const file = join(root, 'clip.mp4')
  const { width, height, fps } = clip
  execFileSync('ffmpeg', ['-nostdin', '-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=' + width + 'x' + height + ':rate=' + fps,
    '-t', '8', '-an', '-c:v', 'libx264', '-preset', 'veryfast', '-threads', '4', '-crf', '26', '-pix_fmt', 'yuv420p', '-g', String(fps), '-movflags', '+faststart', file], { timeout: 60000 })
  const server = serve(readFileSync(file))
  try {
    await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve))
    const url = 'http://127.0.0.1:' + server.address().port + '/'
    await launch(ctx => playback(ctx, url, clip))
  } finally {
    server.close()
    server.closeAllConnections()
  }
}
