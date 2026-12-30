import { shell } from 'electron'
import { createHash, randomBytes } from 'node:crypto'
import { createServer } from 'node:http'

const scope = 'https://www.googleapis.com/auth/drive.file'
const uploadEndpoint = 'https://www.googleapis.com/upload/drive/v3/files'
const pdfType = 'application/pdf'
const cancelled = (): DOMException => new DOMException('Save to Google Drive cancelled', 'AbortError')

function authorize(clientId: string, challenge: string, signal: AbortSignal): Promise<{ code: string; redirect: string }> {
  signal.throwIfAborted()
  return new Promise((resolve, reject) => {
    const state = randomBytes(32).toString('base64url')
    let host = ''
    let redirect = ''
    let result: { code: string; error: string } | undefined
    let closed = false

    function finish(failure?: Error): void {
      if (closed) return
      closed = true
      signal.removeEventListener('abort', abort)
      server.close()
      server.closeAllConnections()
      if (failure) reject(failure)
      else if (result?.code) resolve({ code: result.code, redirect })
      else reject(result?.error === 'access_denied' ? cancelled() : new Error('Google authorization failed'))
    }

    const abort = (): void => finish(cancelled())
    const server = createServer({ headersTimeout: 5000, requestTimeout: 5000 }, (request, response) => {
      response.setHeader('Cache-Control', 'no-store')
      response.setHeader('Referrer-Policy', 'no-referrer')
      response.setHeader('Content-Security-Policy', "default-src 'none'; frame-ancestors 'none'")
      response.setHeader('Connection', 'close')
      const ignore = () => response.writeHead(204).end()
      if (closed || request.method !== 'GET' || request.socket.remoteAddress !== '127.0.0.1' ||
          request.headers.host !== host || request.headersDistinct.host?.length !== 1) return ignore()

      if (result && request.url === '/done') {
        response.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' })
        response.end('You can close this tab and return to OpenArc.', () => finish())
        return
      }
      if (result || !request.url?.startsWith('/?')) return ignore()
      const params = new URLSearchParams(request.url.slice(2))
      if (params.get('state') !== state || ['state', 'code', 'error', 'iss'].some(key => params.getAll(key).length > 1)) return ignore()
      if (params.has('iss') && params.get('iss') !== 'https://accounts.google.com') return ignore()
      const code = params.get('code') ?? ''
      const error = params.get('error') ?? ''
      if (params.has('code') === params.has('error') || !(code || error) || /\s/.test(code)) return ignore()
      result = { code, error }
      // A redirect keeps the authorization response out of the committed page URL.
      response.writeHead(303, { Location: '/done' }).end()
    })
    signal.addEventListener('abort', abort, { once: true })
    server.on('error', finish)
    server.listen({ host: '127.0.0.1', port: 0, exclusive: true, signal }, () => {
      const address = server.address()
      if (closed || !address || typeof address === 'string') return finish(new Error('Cannot start Google authorization'))
      host = '127.0.0.1:' + address.port
      redirect = 'http://' + host + '/'
      const params = new URLSearchParams({
        client_id: clientId, redirect_uri: redirect, response_type: 'code', scope, state,
        code_challenge: challenge, code_challenge_method: 'S256', access_type: 'online', prompt: 'select_account'
      })
      void shell.openExternal('https://accounts.google.com/o/oauth2/v2/auth?' + params).catch(finish)
    })
  })
}

// Use Node's fetch so browser profile cookies, history and extensions never see the API requests.
async function request(url: string, options: RequestInit, signal: AbortSignal): Promise<Response> {
  signal.throwIfAborted()
  const response = await fetch(url, { ...options, signal, credentials: 'omit', cache: 'no-store', redirect: 'error' })
  if (!response.ok || response.redirected) {
    await response.body?.cancel()
    throw new Error('Google request failed')
  }
  return response
}

async function accessToken(clientId: string, signal: AbortSignal): Promise<string> {
  const verifier = randomBytes(32).toString('base64url')
  const challenge = createHash('sha256').update(verifier).digest('base64url')
  const { code, redirect } = await authorize(clientId, challenge, signal)
  const response = await request('https://oauth2.googleapis.com/token', {
    method: 'POST',
    body: new URLSearchParams({ grant_type: 'authorization_code', client_id: clientId, code, redirect_uri: redirect, code_verifier: verifier })
  }, signal)
  const token = await response.json()
  if (token?.scope !== scope || token.token_type !== 'Bearer' || typeof token.access_token !== 'string' || !/^[A-Za-z0-9._~+/-]+=*$/.test(token.access_token)) {
    throw new Error('Missing Drive authorization')
  }
  return token.access_token
}

async function startUpload(token: string, name: string, size: number, signal: AbortSignal): Promise<string> {
  const response = await request(uploadEndpoint + '?uploadType=resumable&fields=id', {
    method: 'POST',
    headers: {
      Authorization: 'Bearer ' + token,
      'Content-Type': 'application/json; charset=UTF-8',
      'X-Upload-Content-Type': pdfType,
      'X-Upload-Content-Length': String(size)
    },
    body: JSON.stringify({ name, mimeType: pdfType })
  }, signal)
  const location = response.headers.get('location')
  await response.body?.cancel()
  const session = location && URL.parse(location)
  if (!session || session.origin + session.pathname !== uploadEndpoint || session.username || session.password || session.hash ||
      session.searchParams.get('uploadType') !== 'resumable' || !session.searchParams.get('upload_id') ||
      ['uploadType', 'upload_id'].some(key => session.searchParams.getAll(key).length !== 1)) throw new Error('Invalid Drive upload location')
  return session.href
}

export async function uploadDrivePdf(clientId: string, name: string, bytes: Uint8Array, signal: AbortSignal): Promise<string> {
  if (signal.aborted) throw cancelled()
  if (!/^\d+-[a-z0-9-]+\.apps\.googleusercontent\.com$/.test(clientId)) throw new Error('Invalid Google Drive client ID')
  if (!name.trim() || /[\x00-\x1f/\\]/.test(name) || !/\.pdf$/i.test(name) || !bytes.byteLength) throw new Error('Invalid PDF document')
  const timeout = AbortSignal.timeout(5 * 60_000)
  const active = AbortSignal.any([signal, timeout])
  const pdf = new Uint8Array(bytes)
  let message = 'Couldn’t connect to Google Drive'
  try {
    const token = await accessToken(clientId, active)
    message = 'Couldn’t save the PDF to Google Drive'
    const session = await startUpload(token, name, pdf.byteLength, active)
    const response = await request(session, { method: 'PUT', headers: { 'Content-Type': pdfType }, body: pdf }, active)
    const file = await response.json()
    active.throwIfAborted()
    if (typeof file?.id !== 'string' || !/^[a-zA-Z0-9_-]{1,256}$/.test(file.id)) throw new Error('Invalid Drive file ID')
    return 'https://drive.google.com/file/d/' + file.id + '/view'
  } catch (error) {
    if (timeout.aborted) throw new DOMException('Saving to Google Drive timed out', 'TimeoutError')
    if (signal.aborted || (error instanceof DOMException && error.name === 'AbortError')) throw cancelled()
    throw new Error(message)
  }
}
