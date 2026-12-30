import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { defineConfig, externalizeDepsPlugin } from 'electron-vite'
import type { Plugin } from 'vite'
import react from '@vitejs/plugin-react'
import tailwindcss from '@tailwindcss/vite'

const { repository } = createRequire(import.meta.url)(resolve('build/repository.cjs'))
const { pushConfig } = createRequire(import.meta.url)(resolve('build/push-config.cjs'))
const { bundleNotices } = createRequire(import.meta.url)(resolve('build/notices.cjs'))
const target = repository(process.env.OPENARC_RELEASE_REPOSITORY)
const driveId = process.env.OPENARC_DRIVE_CLIENT_ID || ''
if (driveId && !/^[0-9]+-[a-z0-9-]+\.apps\.googleusercontent\.com$/.test(driveId)) throw Error('Expected a public desktop OAuth client ID for Drive')
const homepage = JSON.stringify(target ? `https://github.com/${target.owner}/${target.repo}` : '')

/** The extension libraries are bundled into the main file; without node_modules they look for their preload scripts next to it. */
function extensionPreloads(): Plugin {
  const files = ['electron-chrome-extensions/dist/chrome-extension-api.preload.js', 'electron-chrome-web-store/dist/chrome-web-store.preload.js']
  return {
    name: 'openarc:extension-preloads',
    generateBundle() {
      for (const file of files) this.emitFile({ type: 'asset', fileName: file.split('/').pop()!, source: readFileSync(resolve('node_modules', file)) })
      // Chromium's own driver for the Google Translate element, run as it is in a page's isolated world (src/main/translate.ts).
      this.emitFile({ type: 'asset', fileName: 'chromium-translate.js', source: readFileSync(resolve('src/main/vendor/chromium-translate.js')) })
      this.emitFile({ type: 'asset', fileName: 'pdf-lib.min.js', source: readFileSync(resolve('node_modules/pdf-lib/dist/pdf-lib.min.js')) })
    }
  }
}

export default defineConfig({
  main: {
    define: { __OPENARC_DRIVE_ID__: JSON.stringify(driveId), __OPENARC_HOMEPAGE__: homepage, __OPENARC_PUSH__: JSON.stringify(pushConfig(process.env)), 'process.env.ECE_KEYLOG': 'undefined' },
    // Only `dependencies` stay external; devDependencies are bundled, so they aren't shipped as node_modules.
    plugins: [externalizeDepsPlugin(), extensionPreloads(), bundleNotices()],
    resolve: { alias: { '@shared': resolve('src/shared') } },
    build: {
      minify: true,
      rollupOptions: {
        input: { index: resolve('src/main/index.ts'), historySearch: resolve('src/main/historySearch.ts') }
      }
    }
  },
  preload: {
    plugins: [externalizeDepsPlugin({ exclude: ['electron-chrome-extensions'] }), bundleNotices()],
    resolve: { alias: { '@shared': resolve('src/shared') } },
    build: {
      // Left unminified: contextBridge.executeInMainWorld serialises functions from these files, and they total about 30 KB.
      // Sandboxed preloads can only require('electron'), so shared code must be inlined into each one.
      isolatedEntries: true,
      rollupOptions: {
        input: {
          shell: resolve('src/preload/shell.ts'),
          tab: resolve('src/preload/tab.ts'),
          prompt: resolve('src/preload/prompt.ts'),
          'document-pip': resolve('src/preload/documentPipReady.ts'),
          'private-worker': resolve('src/preload/privateWorker.ts'),
          'extension-compat': resolve('src/preload/extension-compat.ts'),
          'user-scripts': resolve('src/preload/user-scripts.ts')
        },
        output: { format: 'cjs', entryFileNames: '[name].js' }
      }
    }
  },
  renderer: {
    define: { __OPENARC_HOMEPAGE__: homepage },
    root: resolve('src/renderer'),
    base: './',
    resolve: {
      alias: {
        '@shared': resolve('src/shared'),
        '@renderer': resolve('src/renderer')
      }
    },
    server: {
      port: 5317,
      strictPort: true,
      hmr: { host: 'localhost', port: 5317, protocol: 'ws' }
    },
    build: {
      minify: true,
      rollupOptions: { input: { index: resolve('src/renderer/index.html') } }
    },
    plugins: [
      react(),
      tailwindcss(),
      bundleNotices(),
      {
        name: 'openarc:dev-csp',
        apply: 'serve',
        transformIndexHtml: (html) => html.replace("script-src 'self'", "script-src 'self' 'unsafe-inline'").replace("connect-src 'self'", "connect-src 'self' ws://localhost:5317 http://localhost:5317")
      }
    ]
  }
})
