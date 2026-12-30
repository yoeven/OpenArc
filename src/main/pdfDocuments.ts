import type { Session } from 'electron'
import { requestHub } from './requestHub'

export function downloadPdfDocument(details: Electron.OnHeadersReceivedListenerDetails): { responseHeaders: Record<string, string[]> } | undefined {
  // The hub also sees fetches, embedded viewers and partial reads issued by an already-open PDF.
  const headers = details.responseHeaders
  if (!headers || details.resourceType !== 'mainFrame' || details.statusCode !== 200 || details.method === 'HEAD' || !/^https?:\/\//i.test(details.url)) return
  let type: string | undefined
  let disposition: string | undefined
  for (const key of Object.keys(headers)) {
    const name = key.toLowerCase()
    if (name === 'content-range') return
    if (name === 'content-type') {
      if (type) return
      type = key
    } else if (name === 'content-disposition') {
      if (disposition) return
      disposition = key
    }
  }
  if (!type || headers[type].length !== 1 || headers[type][0].split(';', 1)[0].trim().toLowerCase() !== 'application/pdf') return
  if (!disposition) return { responseHeaders: { ...headers, 'Content-Disposition': ['attachment'] } }
  const values = headers[disposition]
  if (values.length !== 1 || !/^\s*inline\s*(?:;|$)/i.test(values[0])) return
  // Keep filename, filename* and other parameters from the original response, including on POST.
  return { responseHeaders: { ...headers, [disposition]: [values[0].replace(/^\s*inline/i, 'attachment')] } }
}

export function configurePdfDownloads(session: Session, enabled: boolean): void {
  requestHub(session).set('headersReceived', 'pdf-documents', enabled ? downloadPdfDocument : null, ['http://*/*', 'https://*/*'], ['mainFrame'])
}
