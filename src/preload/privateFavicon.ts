import { ipcRenderer } from 'electron'

// Keep requests for private images inside the website's document. Only a small
// raster is sent to the UI, whose own partition may later serve a new window.
export function providePrivateImages(): void {
  if (process.isMainFrame) provide('icon', 32)
  provide('artwork', 64)
}

function provide(kind: 'icon' | 'artwork', size: number): void {
  let cancel: (() => void) | undefined
  ipcRenderer.on('openarc-draw-' + kind, (_event, token: number | string, source: string, url: string) => {
    cancel?.()
    if (location.href !== url) return
    const image = new Image()
    const finish = (icon: string | null): void => {
      clearTimeout(timeout)
      image.onload = image.onerror = null
      image.removeAttribute('src')
      cancel = undefined
      ipcRenderer.send('openarc-private-' + kind, token, icon)
    }
    cancel = () => finish(null)
    const timeout = setTimeout(cancel, 5000)
    image.onload = () => {
      try {
        if (!image.naturalWidth || !image.naturalHeight) return finish(null)
        const canvas = document.createElement('canvas')
        canvas.width = canvas.height = size
        const context = canvas.getContext('2d')
        if (!context) return finish(null)
        context.drawImage(image, 0, 0, size, size)
        finish(canvas.toDataURL())
      } catch { finish(null) }
    }
    image.onerror = cancel
    image.decoding = 'async'
    image.referrerPolicy = 'no-referrer'
    image.crossOrigin = 'anonymous'
    image.src = source
  })
}
