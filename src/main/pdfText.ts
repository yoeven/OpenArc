import type { WebFrameMain } from 'electron'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { pdfPrintSignal, pdfViewer, watchPdfPrints } from './pageOutput'
import { addPdfText, layoutPdfText, type PdfText } from './pdfTextOutput'

// Pinned Chromium's viewer exports its editor and undo manager but Electron does not
// supply getTextInfo. Keep the editor and provide a renderer and writer for its text.
async function attachTextEditor(viewer: any, api: any, requests: { ANNOTATION: string; EDITED: string; ORIGINAL: string }, library: () => typeof import('pdf-lib'), layout: typeof layoutPdfText, exportText: typeof addPdfText, printSignal: string) {
  const root = viewer.shadowRoot as ShadowRoot
  const toolbar = root.querySelector('viewer-toolbar') as any
  await toolbar.updateComplete
  const bar = toolbar.shadowRoot as ShadowRoot
  if (!bar.querySelector('#annotate')) {
    await new Promise<void>(resolve => {
      const observer = new MutationObserver(() => {
        if (!bar.querySelector('#annotate')) return
        observer.disconnect()
        resolve()
      })
      observer.observe(bar, { childList: true, subtree: true })
    })
  }
  if (!viewer.pdfGetSaveDataInBlocks_ || !viewer.pdfUseShowSaveFilePicker_ || bar.querySelector('#text-annotate') || root.querySelector('#pdf-text-layer')) return
  const { Ink2Manager, TextBoxState, pageToScreenCoordinates } = api
  const manager = Ink2Manager.getInstance()
  const controller = viewer.pluginController_
  const viewport = viewer.viewport
  const layer = document.createElement('div')
  layer.id = 'pdf-text-layer'
  layer.style.cssText = 'position:absolute;inset:0;overflow:hidden;pointer-events:none;cursor:text;user-select:none'
  root.querySelector('#scroller')!.append(layer)
  const loaded = new Map<number, PdfText>()
  const hidden = new Set<number>()
  const notes = (): PdfText[] => Array.from(manager.annotations.values() as Iterable<Map<number, PdfText>>).flatMap(page => Array.from(page.values())).filter(note => note !== loaded.get(note.id))
  const elements = new Map<PdfText, HTMLElement>()
  let active: number | null = null
  function placeText() {
    const zoom = viewport.getZoom()
    for (const [note, element] of elements) {
      const rect = pageToScreenCoordinates(note.pageIndex, note.textBoxRect, viewport)
      const turns = (viewport.getClockwiseRotations() + note.textOrientation) % 4
      const x = rect.locationX + (turns === 1 || turns === 2 ? rect.width : 0)
      const y = rect.locationY + (turns === 2 || turns === 3 ? rect.height : 0)
      element.hidden = note.id === active
      element.style.transform = `translate(${x}px, ${y}px) rotate(${turns * 90}deg) scale(${zoom})`
    }
  }
  function refreshText() {
    // Undo restores the exact original object. Let PDFium paint and search it again.
    for (const [id, original] of loaded) {
      const changed = manager.annotations.get(original.pageIndex)?.get(id) !== original
      if (changed && !hidden.has(id)) hideOriginal(id)
      if (!changed && hidden.has(id) && active !== id) {
        nativeFinish({ ...original, isEdited: false, source: 'user', newTypefaces: [] })
        hidden.delete(id)
      }
    }
    const current = new Set(notes())
    for (const [note, element] of elements) {
      if (current.has(note)) continue
      element.remove()
      elements.delete(note)
    }
    for (const note of current) {
      if (elements.has(note)) continue
      const box = layout(note)
      const element = document.createElement('div')
      element.style.cssText = 'position:absolute;top:0;left:0;transform-origin:top left;white-space:pre;pointer-events:none'
      element.style.width = box.width + 'px'
      element.style.font = box.font
      element.style.lineHeight = box.lineHeight + 'px'
      element.style.color = box.ink
      element.style.textAlign = box.alignment
      element.style.textDecoration = [box.styles.underline && 'underline', box.styles.strikethrough && 'line-through'].filter(Boolean).join(' ')
      element.textContent = box.lines.join('\n')
      layer.append(element)
      elements.set(note, element)
    }
    placeText()
  }
  const update = viewer.updateUiForViewportChange.bind(viewer)
  viewer.updateUiForViewportChange = () => {
    update()
    if (elements.size) placeText()
  }
  toolbar.addEventListener('display-annotations-changed', (event: CustomEvent<boolean>) => { layer.hidden = !event.detail })
  manager.addEventListener('annotations-updated', refreshText)

  // PDFium reads Chromium's marked text even without the browser's getTextInfo API.
  // Hiding an existing box also removes its objects from the next edited byte stream.
  const readOriginals = controller.getAllTextAnnotations.bind(controller)
  const nativeEdit = controller.editTextAnnotation.bind(controller)
  const nativeFinish = controller.finishTextAnnotation.bind(controller)
  controller.getAllTextAnnotations = async () => {
    const message = await readOriginals()
    for (const note of message.annotations) loaded.set(note.id, note)
    return message
  }
  function hideOriginal(id: number) {
    if (!loaded.has(id) || hidden.has(id)) return
    nativeEdit(id)
    hidden.add(id)
  }
  // The plugin still owns all drawing strokes. Text commands must never advance its separate ink history.
  let textHistory = false
  controller.editTextAnnotation = (id: number) => {
    active = id
    hideOriginal(id)
    placeText()
  }
  controller.finishTextAnnotation = ({ source }: { source: string }) => {
    textHistory = source === 'undo' || source === 'redo'
    active = null
  }
  for (const action of ['undo', 'redo']) {
    const ink = controller[action].bind(controller)
    controller[action] = () => {
      if (!textHistory) ink()
      textHistory = false
    }
  }
  const setMode = controller.setAnnotationMode.bind(controller)
  controller.setAnnotationMode = (mode: string) => {
    if (mode === 'draw' || viewer.annotationMode_ === 'draw') setMode(mode === 'text' ? 'off' : mode)
    layer.style.pointerEvents = mode === 'text' ? 'auto' : 'none'
  }
  layer.addEventListener('click', event => {
    if (!manager.isTextInitializationComplete() || !viewer.isInTextAnnotationMode_()) return
    const bounds = layer.getBoundingClientRect()
    void viewer.maybeCreateTextAnnotation_({ x: event.clientX - bounds.x, y: event.clientY - bounds.y })
  })
  layer.addEventListener('wheel', event => {
    if (event.ctrlKey) return
    event.preventDefault()
    viewport.scrollBy({ x: event.deltaX, y: event.deltaY })
  }, { passive: false })
  const editor = () => root.querySelector('ink-text-annotations')?.shadowRoot?.querySelector('ink-text-box') as any
  async function finish(box: any, cancel: boolean) {
    if (!box || box.state_ === TextBoxState.INACTIVE) return
    box.resetDrag_()
    if (box.existing_ || (!cancel && box.textValue_)) {
      manager.commitTextAnnotation({
        ...box.annotation,
        text: box.textValue_, textAttributes: structuredClone(box.attributes_), pdfZoom: box.zoom_,
        viewportOrientation: box.viewportRotations_,
        textBoxRect: { locationX: box.locationX_, locationY: box.locationY_, width: box.width_, height: box.height_ }
      }, !cancel && box.state_ === TextBoxState.EDITED, [])
    }
    box.state_ = TextBoxState.INACTIVE
    await box.updateComplete
    viewer.setShowBeforeUnloadDialog_(viewer.shouldShowBeforeUnloadDialog_())
  }
  manager.addEventListener('initialize-text-box', () => {
    const box = editor()
    box.commitTextAnnotation = () => finish(box, false)
  })
  window.addEventListener('keydown', event => {
    if (event.key !== 'Escape' || event.isComposing) return
    const box = editor()
    if (!box || !event.composedPath().includes(box)) return
    event.preventDefault()
    event.stopPropagation()
    void finish(box, true)
  }, true)

  let lib: ReturnType<typeof library> | undefined
  async function readBlocks(request: string) {
    let data: Uint8Array | undefined
    let offset = 0
    do {
      const size = data ? Math.min(data.length - offset, 16_000_000) : 0
      const block = await controller.getSaveDataBlock(request, offset, size)
      if (!data) {
        if (!Number.isSafeInteger(block.totalFileSize) || block.totalFileSize <= 0) throw Error('Invalid PDF length')
        data = new Uint8Array(block.totalFileSize)
      }
      const bytes = new Uint8Array(block.dataToSave)
      if (!bytes.length || bytes.length > data.length - offset) throw Error('Invalid PDF block')
      data.set(bytes, offset)
      offset += bytes.length
    } while (offset < data.length)
    return data
  }
  // Chromium shares its block buffer across saves. A new GET could lose a POST result or a revoked blob.
  let reading = Promise.resolve()
  async function editedBytes(snapshot: PdfText[], request = requests.ANNOTATION, print = false) {
    const read = reading.then(() => readBlocks(request))
    reading = read.then(() => undefined, () => { controller.releaseSaveInBlockBuffers() })
    const data = await read
    return snapshot.length ? exportText(lib ??= library(), data, snapshot, layout, print) : data
  }
  viewer.openArcDriveBytes_ = async () => {
    await viewer.maybeCommitActiveTextbox_()
    const annotated = viewer.hasInk2AnnotationEdits_() || elements.size || hidden.size
    return editedBytes(notes(), annotated ? requests.ANNOTATION : viewer.hasEdits_ ? requests.EDITED : requests.ORIGINAL)
  }
  const nativeSave = viewer.saveInBlocks_.bind(viewer)
  viewer.saveInBlocks_ = async (request: string) => {
    if (request !== requests.ANNOTATION || !elements.size) return nativeSave(request)
    const snapshot = notes()
    let output: FileSystemWritableFileStream | undefined
    try {
      const { fileName } = await controller.getSuggestedFileName(request)
      output = await viewer.selectFileAndGetWritable_(/\.pdf$/i.test(fileName) ? fileName : fileName + '.pdf')
      const bytes = await editedBytes(snapshot)
      await output!.write(bytes as Uint8Array<ArrayBuffer>)
      await output!.close()
      viewer.onSaveSuccessful_(request)
    } catch (error) {
      await output?.abort?.().catch(() => undefined)
      viewer.onSaveFailedOrCancelled_(request)
      if (!(error instanceof Error && error.name === 'AbortError')) window.alert('Couldn’t save the PDF with text. Your edits are still open.')
    }
  }
  // Never load these bytes in a frame here: Chromium kills the browser when a PDF opens inside this page. The main process prints them.
  viewer.openArcPrintBytes_ = async () => {
    await viewer.maybeCommitActiveTextbox_()
    if (!elements.size && !hidden.size) return null
    const bytes = await editedBytes(notes(), requests.ANNOTATION, true)
    // Electron serializes a frame's typed array as its backing buffer.
    return bytes.byteLength === bytes.buffer.byteLength ? bytes.buffer : bytes.slice().buffer
  }
  const nativePrint = controller.print.bind(controller)
  controller.print = () => {
    if (!elements.size && !hidden.size) return nativePrint()
    console.info(printSignal)
  }
  toolbar.pdfTextAnnotationsEnabled_ = true
}

let script: string | undefined
export async function installPdfText(frame: WebFrameMain): Promise<void> {
  if (frame.url !== pdfViewer) return
  watchPdfPrints(frame)
  script ??= `(async () => {
    if (location.href !== ${JSON.stringify(pdfViewer)} || typeof chrome.pdfViewerPrivate?.getTextInfo === 'function') return
    if (document.readyState === 'loading') await new Promise(resolve => document.addEventListener('DOMContentLoaded', resolve, { once: true }))
    const api = await import('./pdf_viewer_wrapper.js')
    const viewer = document.querySelector('pdf-viewer')
    if (!viewer || !api.Ink2Manager || !api.pageToScreenCoordinates) return
    await viewer.updateComplete
    await (${attachTextEditor})(viewer, api, chrome.pdfViewerPrivate.SaveRequestType, () => {
      const exports = {}, module = { exports }
      ${readFileSync(join(__dirname, 'pdf-lib.min.js'), 'utf8')}
      return exports
    }, ${layoutPdfText}, ${addPdfText}, ${JSON.stringify(pdfPrintSignal)})
  })()`
  await frame.executeJavaScript(script)
}
