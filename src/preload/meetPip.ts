import { ipcRenderer } from 'electron'

const buttonSelector = 'button,[role="button"]'
const visible = (b: HTMLElement): boolean => !b.closest('[hidden]') && b.checkVisibility({ visibilityProperty: true })
const buttons = (): HTMLElement[] => Array.from(document.querySelectorAll<HTMLElement>(buttonSelector)).filter(visible)
const label = (b: HTMLElement): string => b.getAttribute('aria-label') || b.dataset.tooltip || ''
const icon = (b: HTMLElement): string => b.querySelector('i, .google-symbols, .material-icons')?.textContent?.trim() || b.textContent?.trim() || ''
const leaveButton = (b: HTMLElement): boolean => /^leave call\b/i.test(label(b)) || icon(b) === 'call_end'
const joined = (): HTMLElement | undefined => Array.from(document.querySelectorAll<HTMLElement>(buttonSelector)).find((b) => leaveButton(b) && visible(b))
const contains = (nodes: NodeList, selector: string): boolean =>
  Array.from(nodes).some((node) => node instanceof Element && (node.matches(selector) || !!node.querySelector(selector)))

const meetingLink = (): string => location.host + location.pathname
const inviteButton = (b: HTMLElement): boolean => /^add others\b/i.test(label(b) || b.innerText || '') || /^person_add/.test(icon(b))

/** A new meeting's share card is wider than the pop-out and covers the call. Its link and invite button identify it.
 * Join requests, chat and menus stay available. */
function meetingReadyCards(leave: HTMLElement): HTMLElement[] {
  const link = meetingLink()
  const cards = new Set<HTMLElement>()
  const text = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT)
  while (text.nextNode()) {
    const start = text.currentNode.parentElement
    if (!text.currentNode.textContent?.includes(link) || !start || start.closest('script,style,a,aside,[role="complementary"],[data-message-id]')) continue
    let invite = false
    let painted = false
    let card: HTMLElement | undefined
    for (let node: HTMLElement | null = start; node && node !== document.body; node = node.parentElement) {
      if (node.contains(leave) || node.querySelector('video,[data-participant-id],textarea,[contenteditable="true"]')) break
      invite ||= Array.from(node.querySelectorAll<HTMLElement>(buttonSelector)).some(inviteButton)
      if (!invite) continue
      const surface: boolean = !painted && !/^(transparent|rgba\(.*, 0\))$/.test(getComputedStyle(node).backgroundColor)
      painted ||= surface
      if (!card || surface || node.getAttribute('role') === 'dialog') card = node
    }
    if (card) cards.add(card)
  }
  return [...cards]
}

/** Meet's own shortcut opens the site's compact document when the automatic media action is unavailable. */
function requestCompactView(): void {
  if (!document.body || document.activeElement?.closest('input, textarea, [contenteditable="true"], [role="textbox"]')) return
  const key = { key: 'M', code: 'KeyM', keyCode: 77, which: 77, shiftKey: true, bubbles: true, cancelable: true, composed: true }
  for (const type of ['keydown', 'keyup']) document.body.dispatchEvent(new KeyboardEvent(type, key))
}

/** The normal meeting toolbar has an extra Gemini button and can exceed the width of a portrait panel.
 * Only adjust the borrowed page. The site retains its own nodes, event handlers, video and menus. */
function compactLayout(): () => void {
  const sheet = new CSSStyleSheet()
  const marked = new Set<HTMLElement>()
  const mark = (node: HTMLElement, value: string): void => {
    node.dataset.oaMeetPanel = value
    marked.add(node)
  }
  const clear = (): void => {
    for (const node of marked) delete node.dataset.oaMeetPanel
    marked.clear()
  }
  sheet.replaceSync(`
    [data-oa-meet-panel="path"] {
      transform:none!important; translate:none!important; scale:none!important; contain:none!important;
      will-change:auto!important; overflow:visible!important; clip-path:none!important; filter:none!important;
    }
    [data-oa-meet-panel="header"] { visibility:hidden!important; pointer-events:none!important }
    [data-oa-meet-panel="ready"], [data-oa-meet-panel="ready"] * { visibility:hidden!important; pointer-events:none!important }
    [data-oa-meet-panel^="action"] {
      position:fixed!important; inset:auto auto 8px calc(50% + var(--oa-left) * min(1px, 100vw / 292))!important;
      width:calc(var(--oa-width) * min(1px, 100vw / 292))!important; height:44px!important;
      min-width:0!important; max-width:none!important; margin:0!important; padding:0!important; box-sizing:border-box!important;
      border-radius:24px!important; transform:none!important; translate:none!important; z-index:5!important;
      display:inline-flex!important; align-items:center!important; justify-content:center!important;
    }
    [data-oa-meet-panel="gemini"] {
      position:fixed!important; inset:4px 12px auto auto!important; margin:0!important; padding:0!important;
      width:28px!important; min-width:0!important; height:28px!important; transform:none!important; z-index:5!important;
    }
    [data-oa-meet-panel^="video"] {
      transform:none!important; translate:none!important; object-position:center!important; box-sizing:border-box!important;
      position:fixed!important; inset:40px 8px 64px!important; width:calc(100vw - 16px)!important; height:calc(100vh - 104px)!important;
      max-height:none!important; max-width:none!important; margin:0!important; border-radius:28px!important;
      object-fit:contain!important; background:#3c4043!important; z-index:1!important;
    }
    [data-oa-meet-panel="video-mirrored"] { transform:scaleX(-1)!important }
    [data-oa-meet-panel="name"] {
      position:fixed!important; inset:auto auto 76px 20px!important; max-width:calc(100vw - 40px)!important;
      margin:0!important; color:white!important; font-size:15px!important; line-height:20px!important;
      white-space:nowrap!important; text-overflow:ellipsis!important; overflow:hidden!important; z-index:2!important;
    }
  `)
  document.adoptedStyleSheets.push(sheet)
  const expose = (node: HTMLElement, value: string): void => {
    mark(node, value)
    for (let parent = node.parentElement; parent && parent !== document.body; parent = parent.parentElement) {
      if (!marked.has(parent)) mark(parent, 'path')
    }
  }
  let frame = 0
  const media = 'video,[data-participant-id]'
  let solo: HTMLVideoElement | undefined
  const soloVideo = (): HTMLVideoElement | undefined => {
    // A second participant may have their camera off. Preserve Meet's grid even with one stream.
    const tiles = Array.from(document.querySelectorAll<HTMLElement>('[data-participant-id]')).filter(visible)
    if (new Set(tiles.map(t => t.dataset.participantId)).size > 1) return
    const videos = Array.from(document.querySelectorAll('video')).filter(v => v.checkVisibility({ opacityProperty: true, visibilityProperty: true }) && v.clientWidth)
    if (videos.length === 1) return videos[0]
  }
  // Meet reuses hidden tiles when someone joins, leaves or starts presenting.
  const visibility = new MutationObserver(() => {
    if (!frame && soloVideo() !== solo) schedule()
  })
  const layout = (): void => {
    frame = 0
    visibility.disconnect()
    clear()
    const leave = joined()
    if (!leave) return
    // Hidden first so the card can't be mistaken for the clock strip underneath it.
    for (const card of meetingReadyCards(leave)) mark(card, 'ready')
    const all = buttons()
    const bottom = leave.getBoundingClientRect().bottom
    const row = all.filter((b) => Math.abs(b.getBoundingClientRect().bottom - bottom) <= 32)
    const find = (pattern: RegExp, glyph: RegExp): HTMLElement | undefined => row.find((b) => pattern.test(label(b)) || glyph.test(icon(b)))
    const mic = find(/^(turn (on|off) microphone|mute microphone|unmute microphone)/i, /^mic(_off)?$/)
    const camera = find(/^turn (on|off) camera/i, /^videocam(_off)?$/)
    const share = find(/^(present now|share screen|stop presenting|present your screen)/i, /^(present_to_all|screen_share|stop_screen_share)$/)
    const more = find(/^more options/i, /^more_vert$/)
    if (!mic || !camera) return
    const gemini = find(/gemini/i, /^(spark|auto_awesome|smart_toy)$/)
    const controls = [...new Set([mic, camera, share, more, leave].filter((b): b is HTMLElement => !!b))]
    const widths = controls.map((b) => (b === more ? 26 : 54))
    const width = widths.reduce((a, b) => a + b, 0) + 8 * (controls.length - 1)
    let left = -width / 2
    const rules = controls.map((b, i) => {
      expose(b, 'action' + i)
      const rule = `[data-oa-meet-panel="action${i}"] { --oa-left:${left}; --oa-width:${widths[i]} }`
      left += widths[i] + 8
      return rule
    })
    while (sheet.cssRules.length > baseRules) sheet.deleteRule(baseRules)
    for (const rule of rules) sheet.insertRule(rule, sheet.cssRules.length)
    if (gemini) expose(gemini, 'gemini')
    // The small-window layout puts the clock and meeting code in a separate strip above the stage.
    for (let node = document.elementFromPoint(44, 30); node && node !== document.body; node = node.parentElement) {
      if (!(node instanceof HTMLElement) || node.offsetHeight > 86) break
      if (/\d{1,2}:\d{2}/.test(node.textContent || '') && !node.contains(leave)) mark(node, 'header')
    }
    const paths = new Set<HTMLElement>()
    for (const node of Array.from(document.querySelectorAll<HTMLElement>(media))) {
      for (let el: HTMLElement | null = node; el && !paths.has(el); el = el.parentElement) {
        paths.add(el)
        visibility.observe(el, { attributeFilter: ['hidden', 'class', 'style', 'data-participant-id'] })
      }
    }
    solo = soloVideo()
    if (!solo) return
    const video = solo
    const tile = video.closest<HTMLElement>('[data-participant-id],[data-self-name]')
    if (!tile) return
    const mid = video.getBoundingClientRect().top + video.clientHeight / 2
    const transform = getComputedStyle(video).transform
    const name = Array.from(tile.querySelectorAll<HTMLElement>('span,div')).find((el) => {
      if (el.childElementCount || !el.innerText.trim() || !el.checkVisibility() || el.closest('button,[role="button"],[aria-hidden="true"]')) return false
      return el.getBoundingClientRect().top >= mid
    })
    expose(video, transform !== 'none' && new DOMMatrixReadOnly(transform).a < 0 ? 'video-mirrored' : 'video')
    if (name) expose(name, 'name')
  }
  const baseRules = sheet.cssRules.length
  const schedule = (): void => {
    if (!frame) frame = requestAnimationFrame(layout)
  }
  const observer = new MutationObserver((records) => {
    if (frame) return
    for (const node of marked) {
      if (!node.isConnected) return schedule()
    }
    if (records.some((r) => contains(r.addedNodes, media + ',' + buttonSelector) || contains(r.removedNodes, media) || Array.from(r.addedNodes).some((n) => n.textContent?.includes(meetingLink())))) schedule()
  })
  observer.observe(document.body, { childList: true, subtree: true })
  window.addEventListener('resize', schedule)
  schedule()
  return () => {
    cancelAnimationFrame(frame)
    window.removeEventListener('resize', schedule)
    observer.disconnect()
    visibility.disconnect()
    clear()
    document.adoptedStyleSheets = document.adoptedStyleSheets.filter((s) => s !== sheet)
  }
}

/** Only used if Meet does not open its own document. Keep the actual call UI and input handlers together. */
export function watchMeetCall(): void {
  let pending = 0
  let restore: (() => void) | undefined
  let observer: MutationObserver | undefined
  const stop = (): void => {
    clearTimeout(pending)
    restore?.()
    restore = undefined
    observer?.disconnect()
    observer = undefined
  }
  const follow = (button: HTMLElement): void => {
    observer?.disconnect()
    const path = new Set<Node>()
    observer = new MutationObserver((records) => {
      // The same node can move into a new toolbar or become the Rejoin button.
      if (!records.some(r => r.type !== 'childList' || button.contains(r.target) || Array.from(r.removedNodes).some(node => path.has(node)))) return
      observer?.disconnect()
      pending = window.setTimeout(() => {
        const next = button.isConnected && button.matches(buttonSelector) && leaveButton(button) && visible(button) ? button : joined()
        if (next) follow(next)
        else ipcRenderer.send('meet-pip-live', false)
      }, 500)
    })
    // Video frames and most UI changes are unrelated to the lifetime of a call.
    for (let node: HTMLElement | null = button; node; node = node.parentElement) {
      path.add(node)
      observer.observe(node, {
        childList: true, subtree: node === button, characterData: node === button,
        attributeFilter: node === button ? ['aria-label', 'data-tooltip', 'role', 'hidden', 'style', 'class'] : ['hidden', 'style', 'class']
      })
    }
  }
  const check = (): void => {
    const leave = joined()
    if (!leave) return
    ipcRenderer.send('meet-pip-live', true)
    follow(leave)
  }
  ipcRenderer.on('document-pip-auto', (_event, registered: boolean) => {
    stop()
    const prepare = (): void => {
      if (!joined()) return
      observer?.disconnect()
      requestCompactView()
      pending = window.setTimeout(check, 450)
    }
    pending = window.setTimeout(() => {
      // The toolbar can mount after the tab switch. Main cancels this watch when the request expires.
      observer = new MutationObserver((records) => {
        if (records.some(r => r.type === 'attributes' || contains(r.addedNodes, buttonSelector) || (r.target instanceof Element && r.target.closest(buttonSelector)))) prepare()
      })
      observer.observe(document, { subtree: true, childList: true, attributeFilter: ['aria-label', 'data-tooltip', 'role', 'hidden'] })
      prepare()
    }, registered ? 650 : 80)
  })
  ipcRenderer.on('meet-pip-compact', () => {
    restore ??= compactLayout()
  })
  ipcRenderer.on('meet-pip-check', check)
  ipcRenderer.on('document-pip-cancel', stop)
  window.addEventListener('pagehide', stop)
}
