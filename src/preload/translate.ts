import { ipcRenderer, webFrame } from 'electron'

/**
 * Page translation, the page half (src/main/translate.ts has the rest).
 *
 * Tells the browser what the page says it is written in, with a sample of its text for the on-device language check,
 * and runs Google's translate element when asked: in an isolated world of its own whose origin is
 * translate.googleapis.com and whose CSP is Chromium's for that world, so a page's own policy cannot stop it and the
 * page's scripts never see it.
 */

/** Electron keeps 0 (the page) and 999 (this preload); extensions' content scripts start at 1 << 20. */
const WORLD = 990
const SKIPPED = new Set(['SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE', 'TEXTAREA', 'CODE', 'PRE', 'SVG', 'IFRAME'])

/** The first few thousand characters a reader would see, without forcing a layout of the whole page. */
function sampleText(limit = 4000, maxNodes = 2000): string {
  if (!document.body) return ''
  const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT, {
    acceptNode: (node) => (node.parentElement && SKIPPED.has(node.parentElement.tagName.toUpperCase()) ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT)
  })
  let out = ''
  let visited = 0
  for (let node = walker.nextNode(); node && out.length < limit && ++visited <= maxNodes; node = walker.nextNode()) {
    const text = (node.nodeValue ?? '').replace(/\s+/g, ' ').trim()
    // Lone words are menus and buttons, which say little about the page's language.
    if (text.length > 20) out += `${text}\n`
  }
  return out.slice(0, limit)
}

/** Polls Chromium's driver as Chromium's translate agent does: ready, then finished or failed. */
const RUN = (source: string, target: string): string => `new Promise((resolve) => {
  const g = cr.googleTranslate
  const started = Date.now()
  const done = (ok, code) => resolve(JSON.stringify({ ok, detected: ok ? g.sourceLang : '', code: code || g.errorCode }))
  // Only time on show counts: the element leaves a hidden page alone and translates it once it is shown.
  let last = Date.now()
  let shown = 0
  const poll = () => {
    if (g.error) return done(false)
    if (g.finished) return done(true)
    const now = Date.now()
    if (document.visibilityState === 'visible') shown += Math.min(now - last, 1000)
    last = now
    if (shown > 40000) return done(false, 7)
    setTimeout(poll, 100)
  }
  const whenReady = () => {
    if (g.libReady) return g.translate(${JSON.stringify(source)}, ${JSON.stringify(target)}) ? poll() : done(false)
    if (g.error || Date.now() - started > 15000) return done(false)
    setTimeout(whenReady, 50)
  }
  whenReady()
})`

export function provideTranslate(): void {
  if (!/^https?:$/.test(location.protocol)) return

  let reported = false
  const report = (): void => {
    const html = document.documentElement
    if (reported || !html) return
    reported = true
    const meta = document.querySelector('meta[http-equiv="content-language" i]')?.getAttribute('content') ?? ''
    const noTranslate = html.getAttribute('translate') === 'no' || html.classList.contains('notranslate') || !!document.querySelector('meta[name="google" i][content~="notranslate" i], meta[name="google" i][value~="notranslate" i]')
    ipcRenderer.send('translate-page', { htmlLang: html.lang || '', metaLang: meta.split(',')[0].trim(), noTranslate, sample: sampleText() })
  }
  const scheduleReport = (delay: number): void => {
    setTimeout(() => {
      if (reported) return
      if (typeof requestIdleCallback === 'function') requestIdleCallback(report, { timeout: 1500 })
      else report()
    }, delay)
  }
  // Once the page has loaded, as Chromium captures it; a page that never finishes loading is read anyway.
  if (document.readyState === 'complete') scheduleReport(200)
  else {
    window.addEventListener('load', () => scheduleReport(200), { once: true })
    document.addEventListener('DOMContentLoaded', () => scheduleReport(5000), { once: true })
  }

  let injected = false
  const run = (code: string): Promise<unknown> => webFrame.executeJavaScriptInIsolatedWorld(WORLD, [{ code }])
  ipcRenderer.on('translate-run', async (_event, request: { id: number; script: string; source: string; target: string }) => {
    let result: { ok: boolean; detected?: string; code?: number } = { ok: false }
    try {
      if (!injected) {
        webFrame.setIsolatedWorldInfo(WORLD, { name: 'Google Translate', securityOrigin: 'https://translate.googleapis.com', csp: "script-src 'self' 'unsafe-eval'" })
        await run(request.script)
        injected = true
      }
      result = JSON.parse(String(await run(RUN(request.source, request.target))))
    } catch (err) {
      console.warn('Translate:', err)
    }
    // A failed start leaves the driver in its error state: the next try begins from a fresh one.
    if (!result.ok) injected = false
    ipcRenderer.send('translate-result', request.id, result)
  })
  ipcRenderer.on('translate-revert', () => {
    if (injected) run('cr.googleTranslate.revert()').catch(() => undefined)
  })
}
