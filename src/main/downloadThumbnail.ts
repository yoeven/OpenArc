import { nativeImage } from 'electron'
import { lstat } from 'node:fs/promises'
import { isAbsolute } from 'node:path'
import type { Download } from '@shared/types'

const raster = /\.(?:png|jpe?g|gif|webp|heic|heif|avif|bmp|tiff?|ico)$/i
const pending = new Map<Download, Promise<string | null>>()
const waiting: Array<() => void> = []
let active = 0

async function render(file: Download): Promise<string | null> {
  if (active >= 4) await new Promise<void>(resolve => waiting.push(resolve))
  else active++
  try {
    const path = file.savePath
    const before = await lstat(path, { bigint: true })
    if (!before.isFile() || !before.size || before.size > 64n * 1024n * 1024n || Number(before.size) !== file.receivedBytes) return null
    // Quick Look can return the 2x representation even for toPNG({ scaleFactor: 1 }).
    const thumbnail = await nativeImage.createThumbnailFromPath(path, { width: 160, height: 120 })
    const after = await lstat(path, { bigint: true })
    if (!after.isFile() || before.dev !== after.dev || before.ino !== after.ino || before.ctimeNs !== after.ctimeNs || thumbnail.isEmpty()) return null
    const data = thumbnail.toPNG({ scaleFactor: 1 })
    return data.length && data.length <= 320 * 240 * 5 ? 'data:image/png;base64,' + data.toString('base64') : null
  } catch {
    return null
  } finally {
    const next = waiting.shift()
    if (next) next()
    else active--
  }
}

// Never expose file: access or pass the original bytes to a renderer. Share only outstanding work.
export function downloadThumbnail(file: Download): Promise<string | null> {
  const existing = pending.get(file)
  if (existing) return existing
  if (pending.size >= 64 || !isAbsolute(file.savePath) || !raster.test(file.savePath)) return Promise.resolve(null)
  const result = render(file).finally(() => pending.delete(file))
  pending.set(file, result)
  return result
}
