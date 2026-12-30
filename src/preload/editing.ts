import { ipcRenderer } from 'electron'

const NON_TEXT_INPUTS = new Set(['button', 'checkbox', 'color', 'file', 'hidden', 'image', 'radio', 'range', 'reset', 'submit'])

/** Focus inside an iframe counts as editing: the frame may hold a text field this document can't see. */
function isEditing(el: Element | null): boolean {
  if (!el) return false
  if ((el as HTMLElement).isContentEditable || ('editContext' in el && el.editContext)) return true
  if (el.tagName === 'TEXTAREA' || el.tagName === 'SELECT' || el.tagName === 'IFRAME') return true
  if (el.tagName === 'INPUT') return !NON_TEXT_INPUTS.has((el as HTMLInputElement).type)
  if (el.matches('[role="textbox" i], [role="searchbox" i]')) return true
  // Chromium retargets a closed shadow editor's selection to its host.
  const range = document.getSelection()?.getComposedRanges()[0]
  return !!range && range.startContainer === el.parentNode && range.endContainer === el.parentNode &&
    range.endOffset === range.startOffset + 1 && range.startContainer.childNodes[range.startOffset] === el &&
    document.queryCommandEnabled('insertText')
}

/** Tells the main process whether text editing has focus, so ⌘Z and ⌘←/→ can do text editing or browser actions. */
export function reportEditing(): void {
  if (window.top !== window) return
  let editing: boolean | undefined
  let observed: Element | null = null
  const attributes = new MutationObserver(report)
  const afterBlur = (): void => queueMicrotask(report)
  function report(): void {
    let active = document.activeElement
    while (active?.shadowRoot?.activeElement) {
      // Focus moves inside a single shadow tree need not reach the window.
      active.shadowRoot.addEventListener('focusin', report, true)
      active.shadowRoot.addEventListener('focusout', afterBlur, true)
      active = active.shadowRoot.activeElement
    }
    if (!document.hasFocus()) active = null
    if (observed !== active) {
      attributes.disconnect()
      observed = active
      if (active) attributes.observe(active, { attributeFilter: ['type', 'role', 'contenteditable'] })
    }
    const now = isEditing(active)
    if (now === editing) return
    editing = now
    ipcRenderer.send('editing', now)
  }
  window.addEventListener('focusin', report, true)
  window.addEventListener('focusout', afterBlur, true)
  window.addEventListener('focus', report)
  window.addEventListener('blur', report)
  document.addEventListener('selectionchange', () => {
    if (observed && observed !== document.body && !editing) report()
  })
  window.addEventListener('pageshow', event => {
    // A cached document and the WebContents can remember different focused fields.
    if (event.persisted) editing = undefined
    report()
  })
  report()
}
