#!/usr/bin/env node
const assert = require('node:assert/strict')
const { mkdtemp, readFile, rm, writeFile } = require('node:fs/promises')
const { createRequire } = require('node:module')
const { tmpdir } = require('node:os')
const { join } = require('node:path')
const { gzipSync, gunzipSync } = require('node:zlib')
const { name, version } = require('../../../../package.json')
const { verifyEmbeddedFeed, parseUpdateManifest, verifyBlockmap } = require('../../../../build/release.cjs')

const builder = createRequire(createRequire(require.resolve('electron-builder')).resolve('app-builder-lib'))
const { Arch, serializeToYaml } = builder('builder-util')
const { Platform } = builder('app-builder-lib/out/core')
const { getAppUpdatePublishConfiguration } = builder('app-builder-lib/out/publish/PublishManager')
const { createUpdateInfoTasks, writeUpdateInfoFiles } = builder('app-builder-lib/out/publish/updateInfoBuilder')
const { buildBlockMap } = builder('app-builder-lib/out/targets/blockmap/blockmap')
const yaml = value => Buffer.from(serializeToYaml(value, false, true))
const gzip = value => gzipSync(value, { level: 9 })
const publish = { provider: 'github', owner: 'example', repo: 'browser' }
const config = { publish }
const appInfo = { version, updaterCacheDirName: name + '-updater' }
const packager = {
  config, appInfo, platform: Platform.MAC, platformSpecificBuildOptions: {}, info: { config, appInfo },
  expandMacro: value => value, getResource: async () => null
}

function checkBlockmap(data, archive, name) {
  verifyBlockmap(data, archive, name)
  const json = gunzipSync(data).toString()
  const map = JSON.parse(json)
  assert.ok(map.files[0].sizes.length > 1)
  const reject = bytes => assert.throws(() => verifyBlockmap(bytes, archive, name), /Invalid blockmap/)
  reject(gzip(JSON.stringify({ ...map, author: 'fixture' })))
  reject(gzip(JSON.stringify({ ...map, files: [{ ...map.files[0], source: 'fixture' }] })))
  reject(gzip(json.replace('{', '{"version":"fixture",')))
  reject(gzip(json.replace('version', '\\u0076ersion')))
  reject(gzip('{"fixture":'))
  reject(Buffer.concat([data, gzip('')]))
  for (const flag of [8, 16]) {
    const header = Buffer.from(data.subarray(0, 10))
    header[3] |= flag
    const tagged = Buffer.concat([header, Buffer.from('fixture\0'), data.subarray(10)])
    assert.equal(gunzipSync(tagged).toString(), json)
    reject(tagged)
  }
}

async function checkMetadata(outDir) {
  const feed = await getAppUpdatePublishConfiguration(packager, null, Arch.x64, false)
  verifyEmbeddedFeed(yaml(feed), publish)
  for (const data of [yaml({ ...feed, requestHeaders: {} }), yaml({ ...feed, repo: 'other' }), Buffer.from('# fixture\n' + yaml(feed))]) {
    assert.throws(() => verifyEmbeddedFeed(data, publish), /embedded update feed/)
  }

  // Exercise the locked builder's metadata writers with inert bytes and no publisher.
  const tasks = []
  for (const arch of [Arch.arm64, Arch.x64]) {
    for (const suffix of ['.dmg', '-mac.zip']) {
      const filename = `OpenArc-${version}${arch === Arch.arm64 ? '-arm64' : ''}${suffix}`
      const file = join(outDir, filename)
      const archive = Buffer.alloc(96 * 1024, filename)
      await writeFile(file, archive)
      const updateInfo = await buildBlockMap(file, 'gzip', file + '.blockmap')
      checkBlockmap(await readFile(file + '.blockmap'), archive, filename)
      tasks.push(...await createUpdateInfoTasks({ file, arch, updateInfo, packager, target: { outDir } }, [publish]))
    }
  }
  await writeUpdateInfoFiles(tasks, { emitArtifactCreated: async () => {} })
  const data = await readFile(join(outDir, 'latest-mac.yml'))
  const manifest = parseUpdateManifest(data)
  assert.equal(manifest.files.length, 4)
  assert.equal(manifest.path, `OpenArc-${version}-mac.zip`)
  assert.equal(new Date(manifest.releaseDate).toISOString(), manifest.releaseDate)
  assert.deepEqual(yaml(manifest), data)
  const reject = bytes => assert.throws(() => parseUpdateManifest(bytes), /latest-mac\.yml/)
  reject(yaml({ ...manifest, releaseNotes: 'fixture' }))
  reject(yaml({ ...manifest, files: manifest.files.map(file => ({ ...file, extra: 'fixture' })) }))
  for (const releaseDate of [null, 0, 'fixture', '2026-02-30T00:00:00.000Z', '2026-01-01T00:00:00.000Z fixture']) {
    reject(yaml({ ...manifest, releaseDate }))
  }
  reject(Buffer.from('# fixture\n' + data))
  reject(Buffer.from('releaseNotes: "f\\u0069xture"\n' + data))
  reject(Buffer.from('version: duplicate\n' + data))
  assert.throws(() => parseUpdateManifest(Buffer.from('fixture: [invalid')), { message: 'Invalid latest-mac.yml' })
}

async function main() {
  const directory = await mkdtemp(join(tmpdir(), 'openarc-update-metadata-'))
  try {
    await checkMetadata(directory)
    console.log('Synthetic update metadata checks passed')
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
}

main().catch(error => {
  console.error(error)
  process.exitCode = 1
})
