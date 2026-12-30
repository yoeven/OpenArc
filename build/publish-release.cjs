const { createHash } = require('node:crypto')
const { openAsBlob } = require('node:fs')

// Verify through the same file-backed Blob that fetch will upload. Checking
// GitHub's digest alone would detect a changed file only after sending it.
async function verifiedBody(file) {
  const body = await openAsBlob(file.path)
  const hash = createHash('sha256')
  for await (const chunk of body.stream()) hash.update(chunk)
  if (body.size !== file.size || 'sha256:' + hash.digest('hex') !== file.digest) throw new Error('Release file ' + file.name + ' changed before upload')
  return body
}

function verifyAssets(expected, actual) {
  if (!Array.isArray(actual) || actual.length !== expected.length) throw new Error('Unexpected GitHub release asset count')
  for (const file of expected) {
    const asset = actual.find((item) => item.name === file.name)
    if (asset?.state !== 'uploaded' || asset.size !== file.size || asset.digest !== file.digest) {
      throw new Error(`GitHub did not confirm the verified bytes for ${file.name}`)
    }
  }
}

async function publishRelease({ owner, repo }, version, assets, token, request, log) {
  const name = `${owner}/${repo}`
  const repository = `https://api.github.com/repos/${name}`
  const releases = `${repository}/releases`
  const tag = 'v' + version
  async function github(method, url, body) {
    const binary = body instanceof Blob
    const headers = {
      Authorization: 'Bearer ' + token,
      Accept: 'application/vnd.github+json',
      'User-Agent': 'OpenArc-release',
      'Content-Type': binary ? 'application/octet-stream' : 'application/json'
    }
    if (binary) headers['Content-Length'] = String(body.size)
    let response
    try {
      response = await request(url, {
        method, headers, redirect: 'error', body: binary ? body : JSON.stringify(body)
      })
      if (response.status === (method === 'POST' ? 201 : 200)) return await response.json()
    } catch {
      throw new Error(`GitHub ${method} ${url} failed`)
    }
    throw new Error(`GitHub ${method} ${url} returned HTTP ${response.status}`)
  }

  // Installed copies read the feed without the publisher's credentials.
  async function publicRepositoryId() {
    const info = await github('GET', repository)
    if (!Number.isSafeInteger(info?.id) || info.id < 1 || typeof info.full_name !== 'string' ||
        info.full_name.toLowerCase() !== name.toLowerCase() || info.private !== false || info.visibility !== 'public' ||
        info.archived || info.disabled) throw new Error(`Expected an active public GitHub repository at ${name}`)
    return info.id
  }

  const repositoryId = await publicRepositoryId()
  // Never reuse a draft or replace assets from a previous run.
  const draft = await github('POST', releases, { tag_name: tag, name: version, draft: true, prerelease: false })
  const id = draft.id
  if (!Number.isSafeInteger(id) || id < 1 || draft.tag_name !== tag || draft.draft !== true || draft.prerelease !== false) {
    throw new Error('GitHub did not create the requested draft')
  }
  verifyAssets([], draft.assets)
  const upload = `https://uploads.github.com/repos/${owner}/${repo}/releases/${id}/assets`
  if (draft.upload_url?.split('{')[0].toLowerCase() !== upload.toLowerCase()) throw new Error('Unexpected GitHub draft upload URL')
  const release = `${releases}/${id}`
  log(`Created GitHub draft ${id} for ${owner}/${repo} ${tag}`)
  for (const file of assets) {
    const asset = await github('POST', `${upload}?name=${encodeURIComponent(file.name)}`, await verifiedBody(file))
    verifyAssets([file], [asset])
  }
  const ready = await github('GET', release)
  if (ready.id !== id || ready.tag_name !== tag || ready.draft !== true || ready.prerelease !== false) throw new Error('GitHub draft changed during upload')
  verifyAssets(assets, ready.assets)
  if (await publicRepositoryId() !== repositoryId) throw new Error('GitHub repository changed during upload')
  const published = await github('PATCH', release, { draft: false })
  if (published.id !== id || published.tag_name !== tag || published.draft !== false || published.prerelease !== false) throw new Error('Could not confirm published release')
  verifyAssets(assets, published.assets)
  log(`Published ${owner}/${repo} ${tag}`)
}

module.exports = { publishRelease }
