import { View, type WebContentsView } from 'electron'

// Electron paints a WebContentsView's background and rounded clip a second time, into a layer of the window's own that
// spans all of it (21 MB of GPU memory for 1440 × 920 at 2x). The page covers that copy and draws both by itself, so
// these leave only the page's. The `View` methods change the window's side alone.

/** The colour a page shows until it paints. */
export function setViewBackground(view: WebContentsView, color: string): void {
  view.setBackgroundColor(color)
  // Electron accepts null here, which its types leave out. A transparent colour would still be painted.
  View.prototype.setBackgroundColor.call(view, null as unknown as string)
}

/** Only for a view that is in a window. Electron resets the page's corners when it joins one, so set them again then. */
export function setViewRadius(view: WebContentsView, radius: number): void {
  view.setBorderRadius(radius)
  View.prototype.setBorderRadius.call(view, 0)
}
