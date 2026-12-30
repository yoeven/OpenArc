import { app, Menu, MenuItem, type ContextMenuParams, type MenuItemConstructorOptions, type WebContents } from 'electron'
import { toUSVString } from 'node:util'
import { SEARCH_ENGINES, isExternalDestination, isLikelyUrl, normalizeInput, searchUrl } from '@shared/urls'
import { extensionsFor, saveDownloadAs } from './profiles'
import { printPage, savePage } from './pageOutput'
import { choosePassword, saveFieldPassword } from './passwordManager'
import { hasPasswordVault } from './passwordVault'
import { store } from './store'
import { translateLanguageName } from '@shared/translate'
import { translatable, translatePage, translateTarget } from './translate'
import { copyText, highlightLink, linkAddress, pageLink } from './linkCopy'
import { tabs } from './tabs'
import { windows, type BrowserWindowController } from './windows'

type Item = MenuItemConstructorOptions

const mac = process.platform === 'darwin'

/** The field is in an overlay view. Never route a late edit to the page or a newer Command Bar. */
export function commandBarMenu(win: BrowserWindowController, wc: WebContents, params: ContextMenuParams, current: () => boolean): void {
  const edit = (label: string, enabled: boolean, run: () => void): Item => ({
    label, enabled, click: () => {
      if (!wc.isDestroyed() && current()) run()
    }
  })
  const flags = params.editFlags
  const items: Item[] = [
    edit('Cut', flags.canCut, () => wc.cut()),
    edit('Copy', flags.canCopy, () => wc.copy()),
    edit('Paste', flags.canPaste, () => wc.paste()),
    edit('Paste and Match Style', flags.canPaste, () => wc.pasteAndMatchStyle())
  ]
  if (mac) {
    items.push({ type: 'separator' }, { label: 'Speech', submenu: [{ role: 'startSpeaking' }, { role: 'stopSpeaking' }] })
    if (flags.canCopy) items.push({ type: 'separator' }, { role: 'services' })
  }
  win.popupMenu(Menu.buildFromTemplate(items))
}

const selectionLabel = (text: string): string => {
  const t = text.replace(/\s+/g, ' ').trim()
  const short = t.length > 24 ? `${t.slice(0, 24).replace(/[\uD800-\uDBFF]$/, '')}…` : t
  return short.replaceAll('&', '&&')
}

/** Addresses Chromium does not let a website open. A tab OpenArc opens itself has no source page left to check. */
const LOCAL = /^(?:file|openarc|chrome|chrome-extension|devtools|view-source):/i

/** Runs against the <video>/<audio> under the click; a user gesture so Picture in Picture is allowed. */
function mediaAction(wc: WebContents, params: ContextMenuParams, body: string): void {
  const code = `(() => {
    const el = document.elementFromPoint(${params.x}, ${params.y})
    const m = el && (el.closest('video, audio') || el.querySelector?.('video, audio'))
    if (m) { ${body} }
  })()`
  wc.mainFrame.executeJavaScript(code, true).catch(() => undefined)
}

/** Chrome's page context menus (page, link, image, media, selection, editable) plus Arc's link actions. */
export function showContextMenu(tabId: string, wc: WebContents, params: ContextMenuParams): void {
  const win = windows.forTab(tabId) ?? windows.focused()
  if (!win || wc.isDestroyed() || wc.isCrashed()) return
  const main = wc.mainFrame
  const frame = params.frame === undefined ? main : params.frame
  const url = wc.getURL()
  const canOpen = (target: string): boolean => LOCAL.test(url) || !LOCAL.test(target)
  let navigated = false
  const onPage = (run: () => void): (() => void) => () => {
    if (navigated || wc.isDestroyed() || wc.isCrashed() || win.win.isDestroyed() || !win.isShowing(tabId) || tabs.view(tabId)?.webContents !== wc) return
    if (wc.mainFrame !== main || wc.getURL() !== url || !frame || frame.isDestroyed() || frame.detached || params.frame === null) return
    run()
  }
  // WebContents edit commands target the frame focused at click time.
  const onFocusedFrame = (run: () => void): (() => void) => onPage(() => {
    if (wc.focusedFrame === frame) run()
  })
  const engine = store.state.settings.searchEngine
  const { linkURL, srcURL, mediaType, mediaFlags, editFlags, isEditable, pageURL } = params
  const password = params.formControlType === 'input-password'
  const selection = password ? '' : toUSVString(params.selectionText.trim())
  const printable = selectionLabel(selection)
  const link = linkURL && !/^javascript:/i.test(linkURL) ? linkURL : ''
  const profileId = tabs.get(tabId)?.profileId ?? win?.state.profileId
  const newWindow = (url: string): void => {
    const current = win?.kind === 'main' ? win : windows.anyMain(profileId)
    const space = store.state.spaces.find((s) => s.id === current?.state?.activeSpaceId && s.profileId === profileId && !s.draft)
      ?? store.state.spaces.find((s) => s.profileId === profileId && !s.draft)
    if (space) windows.createMain({ url, spaceId: space.id })
  }
  const openTab = (destination: string | (() => string), kind: 'link' | 'media' | 'address' | 'generated') => onPage(() => {
    if (win.state?.profileId !== profileId) return
    const url = typeof destination === 'string' ? destination : destination()
    const background = kind === 'link' || kind === 'media'
    if (kind !== 'generated' && win.routeLink(url, { background })) return
    const linkSource = kind === 'link' ? tabId : undefined
    const target = win.kind === 'little' ? windows.mainForLittleLink(profileId, background) : win
    if (!target) return newWindow(url)
    target.newTab({ url, background, afterTabId: tabId, linkSource, notify: background })
    if (target !== win && !background) target.reveal('tab')
  })
  const saveAs = (url: string): void => {
    try {
      saveDownloadAs(wc, url, win.id)
    } catch {
      win.toast('Couldn’t save file')
    }
  }
  const selectionItems = (): Item[] => {
    if (!selection) return []
    if (isLikelyUrl(selection)) {
      const destination = URL.parse(normalizeInput(selection, engine))
      if (!destination || !['http:', 'https:'].includes(destination.protocol) || destination.href === link) return []
      return [{ label: `Go to ${printable}`, click: openTab(destination.href, 'address') }]
    }
    return [{ label: `Search ${SEARCH_ENGINES[engine].name} for “${printable}”`, click: openTab(() => searchUrl(selection, engine), 'generated') }]
  }
  const macTextItems = (): Item[] =>
    mac && selection
      ? [
          { label: `Look Up “${printable}”`, click: onFocusedFrame(() => wc.showDefinitionForSelection()) },
          { label: 'Speech', submenu: [{ role: 'startSpeaking' }, { role: 'stopSpeaking' }] }
        ]
      : []

  const groups: Item[][] = []
  if (isEditable) {
    if (password && frame === main && win.kind === 'main' && url.startsWith('https://') && wc.session.isPersistent() && profileId) {
      const current = () => !navigated && !win.win.isDestroyed() && !wc.isDestroyed() && !wc.isCrashed() &&
        win.win.isFocused() && win.canPromptFor(tabId) && win.focusedTabId() === tabId && tabs.view(tabId)?.webContents === wc &&
        !frame.isDestroyed() && !frame.detached && wc.mainFrame === frame && wc.focusedFrame === frame && wc.getURL() === url &&
        tabs.get(tabId)?.profileId === profileId && !tabs.get(tabId)?.certError
      const profile = store.state.profiles.find(p => p.id === profileId)
      const actions: Item[] = []
      if (hasPasswordVault(profileId)) actions.push({ label: 'Fill Saved Password…', click: onFocusedFrame(() => void choosePassword(win, wc, frame, profileId, current)) })
      if (profile) actions.push({ label: 'Save Password…', click: onFocusedFrame(() => void saveFieldPassword(win, wc, frame, profileId, profile.name, current)) })
      if (actions.length) groups.push(actions)
    }
    const misspelled = !password && !!params.misspelledWord
    if (misspelled) {
      const suggestions = params.dictionarySuggestions.slice(0, 5)
      groups.push([
        ...(suggestions.length ? suggestions.map((s): Item => ({ label: s.replaceAll('&', '&&'), click: onFocusedFrame(() => wc.replaceMisspelling(s)) })) : [{ label: 'No Guesses Found', enabled: false }]),
        { label: 'Add to Dictionary', click: onPage(() => wc.session.addWordToSpellCheckerDictionary(params.misspelledWord)) }
      ])
    }
    if (mac && !misspelled && ['none', 'input-email', 'input-password', 'input-search', 'input-text', 'input-url', 'text-area'].includes(params.formControlType)) {
      groups.push([{ label: 'Emoji && Symbols', click: onFocusedFrame(() => app.showEmojiPanel()) }])
    }
    groups.push([
      { label: 'Undo', enabled: editFlags.canUndo, click: onFocusedFrame(() => wc.undo()) },
      { label: 'Redo', enabled: editFlags.canRedo, click: onFocusedFrame(() => wc.redo()) }
    ])
    groups.push([
      { label: 'Cut', enabled: editFlags.canCut, click: onFocusedFrame(() => wc.cut()) },
      { label: 'Copy', enabled: editFlags.canCopy, click: onFocusedFrame(() => wc.copy()) },
      { label: 'Paste', enabled: editFlags.canPaste, click: onFocusedFrame(() => wc.paste()) },
      ...(!misspelled ? [{ label: 'Paste and Match Style', enabled: editFlags.canPaste, click: onFocusedFrame(() => wc.pasteAndMatchStyle()) }] : []),
      { label: 'Select All', enabled: editFlags.canSelectAll, click: onFocusedFrame(() => wc.selectAll()) }
    ])
    groups.push(selectionItems())
    groups.push(macTextItems())
  } else {
    if (link) {
      const external = isExternalDestination(link)
      const openable = !external && canOpen(link)
      if (openable) groups.push([
        { label: 'Open Link in New Tab', click: openTab(link, 'link') },
        { label: 'Open Link in Split View', enabled: win.canAddSplit(tabs.rowId(tabId)), click: onPage(() => win.openInSplit(tabId, link)) },
        { label: 'Open Link in Little OpenArc', visible: win?.kind !== 'incognito', click: onPage(() => windows.createLittle({ url: link, profileId })) },
        { label: 'Peek Link', enabled: !!win, click: onPage(() => win?.openPeek(link)) },
        { label: 'Open Link in New Window', visible: win?.kind !== 'incognito', click: onPage(() => newWindow(link)) },
        { label: 'Open Link in Incognito Window', click: onPage(() => windows.createIncognito({ url: link, profileId })) }
      ])
      groups.push([
        ...(openable ? [{ label: 'Save Link As…', click: onPage(() => saveAs(link)) }] : []),
        { label: /^mailto:/i.test(link) ? 'Copy Email Address' : 'Copy Link Address', click: () => copyText(win, linkAddress(link)) },
        ...(params.linkText && mediaType !== 'image' ? [{ label: 'Copy Link Text', click: () => copyText(win, params.linkText) }] : [])
      ])
    }
    if (mediaType === 'image' && srcURL) {
      groups.push([
        ...(canOpen(srcURL) ? [{ label: 'Open Image in New Tab', click: openTab(srcURL, 'media') }] : []),
        { label: 'Save Image As…', click: onPage(() => saveAs(srcURL)) },
        { label: 'Copy Image', click: onPage(() => wc.copyImageAt(params.x, params.y)) },
        { label: 'Copy Image Address', click: () => copyText(win, srcURL) },
        { label: 'Search Image with Google', click: openTab(() => `https://lens.google.com/uploadbyurl?url=${encodeURIComponent(srcURL)}`, 'generated') }
      ])
    }
    if (mediaType === 'video' || mediaType === 'audio') {
      const kind = mediaType === 'video' ? 'Video' : 'Audio'
      groups.push([
        { label: 'Loop', type: 'checkbox', checked: mediaFlags.isLooping, click: onPage(() => mediaAction(wc, params, 'm.loop = !m.loop')) },
        { label: 'Show Controls', type: 'checkbox', checked: mediaFlags.isControlsVisible, click: onPage(() => mediaAction(wc, params, 'm.controls = !m.controls')) },
        ...(mediaType === 'video'
          ? [
              {
                label: 'Picture in Picture',
                type: 'checkbox' as const,
                checked: mediaFlags.isShowingPictureInPicture,
                enabled: mediaFlags.canShowPictureInPicture,
                click: onPage(() => mediaAction(wc, params, 'document.pictureInPictureElement === m ? document.exitPictureInPicture() : m.requestPictureInPicture()'))
              }
            ]
          : [])
      ])
      if (srcURL && !srcURL.startsWith('blob:')) {
        groups.push([
          ...(canOpen(srcURL) ? [{ label: `Open ${kind} in New Tab`, click: openTab(srcURL, 'media') }] : []),
          { label: `Save ${kind} As…`, enabled: mediaFlags.canSave, click: onPage(() => saveAs(srcURL)) },
          { label: `Copy ${kind} Address`, click: () => copyText(win, srcURL) }
        ])
      }
    }
    if (selection) {
      groups.push([
        { label: 'Copy', click: onFocusedFrame(() => wc.copy()) },
        ...(/^https?:/.test(pageURL) ? [{ label: 'Copy Link to Highlight', click: () => copyText(win, highlightLink(pageURL, selection, 'highlight')) }] : []),
        ...selectionItems(),
        { label: 'Print…', click: onPage(() => printPage(wc)) }
      ])
      groups.push(macTextItems())
    }
    if (!link && !selection && mediaType === 'none') {
      groups.push([
        { label: 'Back', enabled: tabs.canGoBack(tabId), click: onPage(() => tabs.back(tabId)) },
        { label: 'Forward', enabled: wc.navigationHistory.canGoForward(), click: onPage(() => tabs.forward(tabId)) },
        { label: 'Reload', click: onPage(() => tabs.reload(tabId)) }
      ])
      groups.push([
        { label: 'Save As…', click: onPage(() => void savePage(wc)) },
        { label: 'Print…', click: onPage(() => printPage(wc)) },
        ...(mac && /^https?:/.test(pageURL) ? [{ label: 'Share', role: 'shareMenu' as const, sharingItem: { urls: [pageLink(pageURL)] } }] : [])
      ])
      // Chrome's: there for any page Google Translate may be used on, whatever language it is in.
      if (translatable(wc)) groups.push([{ label: `Translate to ${translateLanguageName(translateTarget())}`, click: onPage(() => void translatePage(tabId, undefined, !!windows.forTab(tabId)?.state?.sidebarCollapsed)) }])
    }
  }

  const template = groups.filter((g) => g.length).flatMap((g, i): Item[] => (i ? [{ type: 'separator' }, ...g] : g))
  const menu = Menu.buildFromTemplate(template)
  const extensionItems = extensionsFor(wc.session)?.getContextMenuItems(wc, password ? { ...params, selectionText: '' } : params) ?? []
  // Appended individually: buildFromTemplate drops a template's leading separator.
  if (extensionItems.length) {
    menu.append(new MenuItem({ type: 'separator' }))
    for (const item of extensionItems) menu.append(item)
  }
  const pageMenu = !isEditable && !link && !selection && mediaType === 'none'
  menu.append(new MenuItem({ type: 'separator' }))
  const devItems: Item[] = [
    ...(pageMenu && /^https?:/.test(pageURL) ? [{ label: 'View Page Source', click: openTab(`view-source:${pageURL}`, 'generated') }] : []),
    {
      label: 'Inspect',
      click: onPage(() => {
        if (url !== pageURL) return
        if (!wc.isDevToolsOpened()) wc.openDevTools()
        wc.inspectElement(params.x, params.y)
      })
    }
  ]
  for (const item of Menu.buildFromTemplate(devItems).items) menu.append(item)
  // The same frame and URL can survive a reload. Scope the navigation watch to the native menu's lifetime.
  menu.once('menu-will-show', () => {
    const invalidate = (event: Electron.WebContentsDidStartNavigationEventParams): void => {
      if (!event.isSameDocument && (event.isMainFrame || event.frame === frame)) navigated = true
    }
    wc.on('did-start-navigation', invalidate)
    menu.once('menu-will-close', () => wc.off('did-start-navigation', invalidate))
  })
  win.popupMenu(menu)
}
