// Only the guarded packaged launcher supplies the app and isolated profile.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { join } from 'node:path'
import { inspectPage, until } from './site-probe.mjs'

async function submit({ invoke, overlay }, url, recent) {
  await invoke('command.run', { id: 'tab.new' })
  const bar = await overlay()
  await until('New Tab field', () => bar.evaluate(`document.activeElement?.matches('input[role="combobox"][aria-label="Search or Enter URL"]') && document.activeElement.value === ''`))
  if (recent) {
    const rows = await bar.evaluate('Array.from(document.querySelectorAll("[data-cmd-index]"), r => r.innerText)')
    assert.equal(rows.length, 1, 'Expected exactly one other tab in this profile')
    assert.ok(rows[0].includes(recent) && rows[0].includes('Switch to Tab'), 'Unexpected recent tab ' + rows[0])
  }
  await bar.send('Input.insertText', { text: url })
  await until('typed address', () => bar.evaluate('document.activeElement.value === ' + JSON.stringify(url)))
  for (const type of ['rawKeyDown', 'keyUp']) await bar.send('Input.dispatchKeyEvent', { type, key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 })
}

async function checkPage({ instance, sockets, invoke }, url, spaceId, profileId, previous, marker) {
  await until('selected page in destination Space', async () => {
    const state = await invoke('state.get')
    const tab = Object.values(state.tabs).find(t => t.url === url)
    return tab && tab.spaceId === spaceId && tab.profileId === profileId &&
      Object.values(state.windows).some(w => w.activeSpaceId === spaceId && w.focusedTabId === tab.id)
  })
  const page = await inspectPage(instance, sockets, target => target === url)
  await until('loopback document', () => page.evaluate('document.title === "Route fixture " + location.pathname'))
  assert.equal(await page.evaluate('localStorage.getItem("owner")'), previous)
  if (marker) await page.evaluate('localStorage.setItem("owner", ' + JSON.stringify(marker) + ')')
}

export async function routingJourney(app, launch) {
  const plist = join(app, 'Contents/Info.plist')
  const info = key => execFileSync('/usr/bin/plutil', ['-extract', key, 'raw', plist], { encoding: 'utf8' }).trim()
  assert.equal(info('NSAppleScriptEnabled'), 'true')
  assert.equal(info('OSAScriptingDefinition'), 'OpenArc.sdef')
  assert.ok(readFileSync(join(app, 'Contents/Resources/OpenArc.sdef')).equals(readFileSync(join(import.meta.dirname, '../../../../resources/OpenArc.sdef'))), 'Packaged scripting dictionary differs from source')

  const server = createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/html', 'Cache-Control': 'no-store' })
    res.end('<!doctype html><title>Route fixture</title><script>document.title += " " + location.pathname</script>')
  })
  await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve))
  const base = 'http://127.0.0.1:' + server.address().port
  let home, personal, work, team
  try {
    await launch(1, async ctx => {
      const { invoke } = ctx
      const initial = await invoke('state.get')
      assert.equal(initial.profiles.length, 1)
      home = initial.spaces[0].id
      personal = initial.profiles[0].id
      team = await invoke('profile.new', { name: 'Team' })
      work = await invoke('space.new', { name: 'Work', icon: '★', profileId: team })
      await invoke('settings.update', { openExternalLinksInLittleArc: false, linkRouting: { routes: [
        { mode: 'all', conditions: [{ match: 'contains', value: '/work/' }], destination: 'space:' + work }
      ] } })
      await invoke('space.activate', { spaceId: home })
      await submit(ctx, base + '/home')
      await checkPage(ctx, base + '/home', home, personal, null, 'personal')
      await submit(ctx, base + '/work/new')
      await checkPage(ctx, base + '/work/new', work, team, null, 'team')
      await invoke('space.activate', { spaceId: home })
    })
    const incoming = base + '/work/incoming'
    await launch(2, async ctx => {
      await checkPage(ctx, incoming, work, team, 'team')
      await submit(ctx, base + '/work/next', 'Route fixture /work/new')
      await checkPage(ctx, base + '/work/next', work, team, 'team')
      await ctx.invoke('space.activate', { spaceId: home })
      await submit(ctx, base + '/personal')
      await checkPage(ctx, base + '/personal', home, personal, 'personal')
      await submit(ctx, base + '/work/again', 'Route fixture /home')
      await checkPage(ctx, base + '/work/again', work, team, 'team')
    }, [incoming])
    console.log('Verified scripting dictionary, Command Bar routes, launch URL, recent tabs and separate website data across two launches')
  } finally {
    server.close()
  }
}
