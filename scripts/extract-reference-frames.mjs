#!/usr/bin/env node
// Extracts overview keyframes and contact sheets from video_samples/ into reference/frames/.
import { execFileSync } from 'node:child_process'
import { mkdirSync, readdirSync } from 'node:fs'
import { join } from 'node:path'

const root = new URL('..', import.meta.url).pathname
const videos = readdirSync(join(root, 'video_samples')).filter((f) => /\.(mov|mp4)$/i.test(f))

videos.forEach((file, i) => {
  const out = join(root, 'reference/frames', String.fromCharCode(97 + i))
  mkdirSync(out, { recursive: true })
  const input = join(root, 'video_samples', file)
  execFileSync('ffmpeg', ['-v', 'error', '-y', '-i', input, '-vf', 'fps=1/3,scale=1200:-1', join(out, 'f_%03d.jpg')])
  execFileSync('ffmpeg', ['-v', 'error', '-y', '-i', join(out, 'f_%03d.jpg'), '-vf', 'scale=600:-1,tile=4x5', join(out, 'sheet_%02d.jpg')])
  console.log(`${file} -> ${out}`)
})
