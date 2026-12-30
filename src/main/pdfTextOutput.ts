import type { PDFFont, StandardFonts } from 'pdf-lib'

export interface PdfText {
  id: number
  pageIndex: number
  text: string
  textOrientation: number
  textBoxRect: { locationX: number; locationY: number; width: number; height: number }
  textAttributes: {
    size: number
    color: { r: number; g: number; b: number }
    typeface: 'sans-serif' | 'serif' | 'monospace'
    alignment: 'left' | 'center' | 'right'
    styles: { bold: boolean; italic: boolean; underline: boolean; strikethrough: boolean }
  }
}

// Runs inside the viewer. Use the same layout for the preview and exported page.
export function layoutPdfText(note: PdfText) {
  const { size, color, typeface, alignment, styles } = note.textAttributes
  const { width, height } = note.textBoxRect
  const boxWidth = note.textOrientation % 2 ? height : width
  const boxHeight = note.textOrientation % 2 ? width : height
  const face = { 'sans-serif': 'Arial, sans-serif', serif: 'Times, serif', monospace: '"Courier New", monospace' }[typeface]
  const font = `${styles.italic ? 'italic' : 'normal'} ${styles.bold ? 'bold' : 'normal'} ${size}px ${face}`
  const ink = `rgb(${color.r}, ${color.g}, ${color.b})`
  const ctx = document.createElement('canvas').getContext('2d')!
  ctx.font = font
  const { fontBoundingBoxAscent: ascent, fontBoundingBoxDescent: descent } = ctx.measureText('Mg')
  const lineHeight = ascent + descent
  const lines: string[] = []
  for (const paragraph of note.text.replaceAll('\t', '    ').split('\n')) {
    let line = ''
    for (const word of paragraph.match(/\S+\s*|\s+/gu) ?? []) {
      if (line && ctx.measureText(line + word.trimEnd()).width > boxWidth) {
        lines.push(line.trimEnd())
        line = ''
      }
      if (ctx.measureText(word.trimEnd()).width <= boxWidth) {
        line += word
        continue
      }
      for (const { segment } of new Intl.Segmenter(undefined, { granularity: 'grapheme' }).segment(word)) {
        if (line && ctx.measureText(line + segment).width > boxWidth) {
          lines.push(line)
          line = ''
        }
        line += segment
      }
    }
    lines.push(line)
  }
  return { font, ink, alignment, styles, lines, ascent, lineHeight, width: boxWidth, height: boxHeight }
}

// The editor reports CSS pixels from the top left of the unrotated viewer page.
// PDF content is measured from the bottom left, before applying the file's own /Rotate.
export async function addPdfText(lib: typeof import('pdf-lib'), data: Uint8Array, notes: PdfText[], layout: typeof layoutPdfText, print = false): Promise<Uint8Array> {
  const pdf = await lib.PDFDocument.load(data, { updateMetadata: false })
  // An open action can ask to print by itself, or leave the document.
  if (print) pdf.catalog.delete(lib.PDFName.of('OpenAction'))
  const fonts = new Map<StandardFonts, PDFFont>()
  const mark = (name: string, props: Record<string, number | import('pdf-lib').PDFHexString>) =>
    lib.PDFOperator.of(lib.PDFOperatorNames.BeginMarkedContentSequence, [lib.PDFName.of(name), pdf.context.obj(props).toString()])
  const stream = (contents: string) => pdf.context.register(pdf.context.flateStream(contents))
  const ids = new Set<number>()
  for (const note of notes) {
    const page = pdf.getPage(note.pageIndex)
    const crop = page.getCropBox()
    const rotation = ((page.getRotation().angle / 90) % 4 + 4) % 4
    const { locationX, locationY, width, height } = note.textBoxRect
    const orientation = note.textOrientation
    const { size, color, typeface } = note.textAttributes
    const box = layout(note)
    const { styles, alignment, lines, ascent, lineHeight } = box
    const scale = 72 / 96
    const point = (x: number, y: number) => {
      const u = (locationX + [x, width - y, width - x, y][orientation]) * scale
      const v = (locationY + [y, x, height - y, height - x][orientation]) * scale
      return { x: crop.x + [u, v, crop.width - u, crop.width - v][rotation], y: crop.y + [crop.height - v, u, v, crop.height - u][rotation] }
    }
    const rotate = lib.degrees((rotation - orientation) * 90)
    const family = { 'sans-serif': 'Helvetica', serif: 'Times', monospace: 'Courier' }[typeface]
    const variant = (styles.bold ? 'Bold' : '') + (styles.italic ? (family === 'Times' ? 'Italic' : 'Oblique') : '')
    const name = (variant ? family + '-' + variant : family === 'Times' ? 'Times-Roman' : family) as StandardFonts
    let font = fonts.get(name)
    if (!font) {
      font = await pdf.embedFont(name)
      fonts.set(name, font)
    }
    const ink = lib.rgb(color.r / 255, color.g / 255, color.b / 255)
    const supported = new Set(font.getCharacterSet())
    // Chromium Ink2 groups the text and decoration objects with one /GOOG:CrText
    // mark. Bounds use PDF points from the top left and the payload is UTF-8.
    let id: number
    do { id = crypto.getRandomValues(new Uint32Array(1))[0] & 0x7fffffff } while (ids.has(id))
    ids.add(id)
    page.pushOperators(mark('GOOG:CrText', {
      Version: 2, TextboxId: id,
      BoundsX: locationX * scale, BoundsY: locationY * scale, BoundsWidth: width * scale, BoundsHeight: height * scale,
      Typeface: ['sans-serif', 'serif', 'monospace'].indexOf(typeface),
      Alignment: ['left', 'center', 'right'].indexOf(alignment),
      Orientation: orientation, IsBold: +styles.bold, IsItalic: +styles.italic,
      IsStrikethrough: +styles.strikethrough, IsUnderline: +styles.underline,
      Text: lib.PDFHexString.of(Array.from(new TextEncoder().encode(note.text), byte => byte.toString(16).padStart(2, '0')).join(''))
    }))
    for (const [i, line] of lines.entries()) {
      if (!line) continue
      const baseline = ascent + lineHeight * i
      const offset = (length: number) => (box.width - length) * (alignment === 'center' ? 0.5 : alignment === 'right' ? 1 : 0)
      let width: number
      if (Array.from(line).every(c => supported.has(c.codePointAt(0)!))) {
        width = font.widthOfTextAtSize(line, size)
        page.drawText(line, { ...point(offset(width), baseline), size: size * scale, color: ink, font, rotate })
      } else {
        // Keep the browser's shaping for scripts absent from the PDF base fonts.
        // A Type 3 glyph keeps the whole run inside the editable text object.
        const canvas = document.createElement('canvas')
        const ctx = canvas.getContext('2d')!
        ctx.font = box.font
        width = ctx.measureText(line).width
        const ratio = Math.min(8, 8192 / (width + size), 1024 / (lineHeight + size))
        canvas.width = Math.ceil((width + size) * ratio)
        canvas.height = Math.ceil((lineHeight + size) * ratio)
        ctx.scale(ratio, ratio)
        ctx.font = box.font
        ctx.fillStyle = box.ink
        ctx.fillText(line, size / 2, ascent + size / 2)
        const image = await pdf.embedPng(canvas.toDataURL())
        const em = 1000 / size
        const advance = Math.round(width * em)
        const w = Math.round(canvas.width / ratio * em)
        const h = Math.round(canvas.height / ratio * em)
        const top = Math.round(ascent * em) + 500
        const text = lib.PDFHexString.fromText(line)
        const glyph = stream(`${advance} 0 d0\nq ${w} 0 0 ${h} -500 ${top - h} cm /Run Do Q`)
        const mapping = stream(`/CIDInit /ProcSet findresource begin
12 dict begin
begincmap
/CIDSystemInfo << /Registry (Adobe) /Ordering (UCS) /Supplement 0 >> def
/CMapName /OpenArcText def
/CMapType 2 def
1 begincodespacerange
<01> <01>
endcodespacerange
1 beginbfchar
<01> <${text.asString().slice(4)}>
endbfchar
endcmap
CMapName currentdict /CMap defineresource pop
end end`)
        const run = pdf.context.register(pdf.context.obj({
          Type: 'Font', Subtype: 'Type3', FontBBox: [-500, top - h, w - 500, top], FontMatrix: [0.001, 0, 0, 0.001, 0, 0],
          CharProcs: { Run: glyph }, Encoding: { Type: 'Encoding', Differences: [1, 'Run'] },
          FirstChar: 1, LastChar: 1, Widths: [advance], Resources: { XObject: { Run: image.ref } }, ToUnicode: mapping
        }))
        const key = page.node.newFontDictionary('OpenArcText', run)
        page.pushOperators(mark('Span', { ActualText: text }), ...lib.drawText(lib.PDFHexString.of('01'), {
          ...point(offset(width), baseline), size: size * scale, color: ink, font: key, rotate, xSkew: lib.degrees(0), ySkew: lib.degrees(0)
        }), lib.endMarkedContent())
      }
      for (const y of [styles.underline && baseline + size * 0.1, styles.strikethrough && baseline - size * 0.3]) {
        if (y !== false) page.drawLine({ start: point(offset(width), y), end: point(offset(width) + width, y), thickness: size * scale / 16, color: ink })
      }
    }
    page.pushOperators(lib.endMarkedContent())
  }
  return pdf.save({ updateFieldAppearances: false })
}
