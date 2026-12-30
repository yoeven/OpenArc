import { ipcRenderer } from 'electron'
import { tabInit } from './tabInit'

const INTERACTIVE = 'a, button, canvas, input, textarea, select, label, summary, audio[controls], video[controls], [tabindex]:not([tabindex="-1"]), [role="button"], [role="link"], [role="slider"], [role="scrollbar"], [role="textbox"]'

function interactiveTarget(target: EventTarget): boolean {
  if (target instanceof HTMLElement && (target.isContentEditable || target.draggable)) return true
  return target instanceof Element && target.matches(INTERACTIVE)
}

/** Allows dragging the browser window from empty space along the top 14px of a webpage when enabled. */
export function provideTopDrag(): void {
  if (window.top !== window || !/^https?:$/.test(location.protocol)) return
  let active = false
  let lastX = 0
  let lastY = 0
  window.addEventListener(
    'mousedown',
    (e) => {
      if (!e.isTrusted || e.button !== 0 || e.clientY > 14 || !tabInit().dragFromTop) return
      // A web component retargets events to its host. The actual control can be inside a shadow root.
      if (e.composedPath().some(interactiveTarget)) return
      active = true
      lastX = e.screenX
      lastY = e.screenY
    },
    { capture: true }
  )
  window.addEventListener(
    'mousemove',
    (e) => {
      if (!active || !e.isTrusted) return
      if ((e.buttons & 1) === 0) return void (active = false)
      const dx = e.screenX - lastX
      const dy = e.screenY - lastY
      if (!dx && !dy) return
      lastX = e.screenX
      lastY = e.screenY
      ipcRenderer.send('window-drag-move', { dx, dy })
    },
    { passive: true, capture: true }
  )
  const stop = (): void => {
    active = false
  }
  window.addEventListener('mouseup', stop, { passive: true, capture: true })
  window.addEventListener('blur', stop, { passive: true })
}

/** Shows a lightweight floating "Copy Quote" pill above highlighted text when Shared Quotes is enabled. */
export function provideSharedQuotes(): void {
  if (window.top !== window || !/^https?:$/.test(location.protocol)) return
  let host: HTMLDivElement | null = null
  let currentText = ''
  let pending: number | undefined

  const remove = (): void => {
    if (pending !== undefined) window.clearTimeout(pending)
    pending = undefined
    host?.remove()
    host = null
    currentText = ''
  }

  const show = (text: string, rect: DOMRect): void => {
    remove()
    currentText = text
    host = document.createElement('div')
    host.style.cssText = 'position:fixed;z-index:2147483647;pointer-events:auto;'
    const x = Math.max(8, Math.min(rect.left + rect.width / 2 - 58, window.innerWidth - 124))
    const y = rect.top > 44 ? rect.top - 38 : rect.bottom + 8
    host.style.left = `${Math.round(x)}px`
    host.style.top = `${Math.round(y)}px`
    const shadow = host.attachShadow({ mode: 'closed' })
    const btn = document.createElement('button')
    btn.type = 'button'
    btn.textContent = '“ Copy Quote'
    btn.style.cssText =
      'all:unset;cursor:pointer;display:inline-flex;align-items:center;gap:5px;padding:6px 11px;border-radius:999px;font:600 12px/1 -apple-system,BlinkMacSystemFont,sans-serif;background:rgba(28,28,30,0.92);color:#fff;border:1px solid rgba(255,255,255,0.16);box-shadow:0 6px 20px rgba(0,0,0,0.32);backdrop-filter:blur(12px);'
    btn.addEventListener('mousedown', (e) => {
      if (!e.isTrusted || e.button !== 0) return
      e.preventDefault()
      e.stopPropagation()
      const quote = currentText
      remove()
      if (quote) void ipcRenderer.invoke('copy-quote', quote)
    })
    shadow.appendChild(btn)
    document.documentElement.appendChild(host)
  }

  window.addEventListener(
    'mouseup',
    (e) => {
      if (!e.isTrusted || e.button !== 0 || (host && e.target === host) || !tabInit().sharedQuotes) return
      remove()
      pending = window.setTimeout(() => {
        pending = undefined
        if (!tabInit().sharedQuotes) return remove()
        const sel = window.getSelection()
        const text = sel?.toString().replace(/\s+/g, ' ').trim() ?? ''
        if (text.length < 4 || !sel || sel.rangeCount === 0) return remove()
        const anchorEl = sel.anchorNode instanceof Element ? sel.anchorNode : sel.anchorNode?.parentElement
        if (anchorEl?.closest('input, textarea') || (anchorEl instanceof HTMLElement && anchorEl.isContentEditable)) return remove()
        const rect = sel.getRangeAt(0).getBoundingClientRect()
        if (!rect.width && !rect.height) return remove()
        show(text, rect)
      }, 10)
    },
    { passive: true }
  )

  window.addEventListener('mousedown', (e) => {
    if (e.target !== host) remove()
  })
  window.addEventListener('scroll', remove, { passive: true, capture: true })
  window.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') remove()
  })
}

type PageLink = HTMLAnchorElement | HTMLAreaElement | SVGAElement

function pageLink(path: EventTarget[]): PageLink | undefined {
  return path.find((el): el is PageLink => el instanceof HTMLAnchorElement || el instanceof HTMLAreaElement || el instanceof SVGAElement)
}

function linkAddress(link: PageLink): string | undefined {
  if (!(link instanceof SVGAElement)) return link.hasAttribute('href') ? link.href : undefined
  const href = link.href.animVal
  return href ? URL.parse(href, link.baseURI)?.href : undefined
}

/** Arc: Shift-click opens Peek; ⌥⌘-click opens Little OpenArc. */
export function provideLinkModifiers(): void {
  if (window.top !== window || !/^https?:$/.test(location.protocol)) return
  const observeLink = (e: MouseEvent): void => {
    if (!e.isTrusted || e.defaultPrevented || e.button > 1 || !tabInit().routeLinks) return
    const path = e.composedPath()
    const link = pageLink(path)
    if (!link) return
    // Sites can stop bubbling without cancelling navigation, or cancel at window and
    // open a scripted popup. Read the link after the site's handlers on the last node.
    const report = (event: Event): void => {
      if (event !== e || (e.currentTarget !== window && !e.cancelBubble) || e.defaultPrevented || link.hasAttribute('download')) return
      const target = link instanceof SVGAElement ? link.target.animVal : link.target
      if (!e.metaKey && !e.ctrlKey && e.button !== 1 && (target || document.querySelector('base[target]')?.getAttribute('target'))?.toLowerCase() !== '_blank') return
      const href = linkAddress(link)
      if (href && /^https?:/i.test(href)) ipcRenderer.send('openarc-link-gesture', href)
    }
    // Remove even the listeners skipped by stopImmediatePropagation after this dispatch.
    const signal = AbortSignal.timeout(0)
    for (const node of path) {
      if (node !== window) node.addEventListener(e.type, report, { signal, capture: true })
      node.addEventListener(e.type, report, { signal })
    }
  }
  window.addEventListener('click', observeLink, true)
  window.addEventListener('auxclick', observeLink, true)
  window.addEventListener(
    'click',
    (e) => {
      if (!e.isTrusted || e.button !== 0 || e.defaultPrevented || (!e.shiftKey && !(e.altKey && e.metaKey))) return
      const link = pageLink(e.composedPath())
      const href = link && linkAddress(link)
      if (!href || !/^https?:/i.test(href)) return
      if (e.shiftKey && !e.metaKey && !e.altKey && !e.ctrlKey) {
        if (!tabInit().peekOnShift) return
        e.preventDefault()
        e.stopPropagation()
        void ipcRenderer.invoke('open-peek-url', href)
        return
      }
      if (e.altKey && e.metaKey && !e.shiftKey) {
        if (!tabInit().littleOnOptCmd) return
        e.preventDefault()
        e.stopPropagation()
        void ipcRenderer.invoke('open-little-url', href)
      }
    },
    true
  )
}
