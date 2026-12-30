import { app, BaseWindow, dialog, Menu, type MenuItemConstructorOptions } from 'electron'
import { acceleratorFor, COMMANDS_BY_ID } from '@shared/commands'
import { HOMEPAGE } from '@shared/help'
import { runCommand, setDefaultBrowser } from './commands'
import { settingsWindow } from './ipc'
import { CONTEXTUAL_ALIASES, tabMenuKey, takeMenuKey, UNLISTED } from './shortcuts'
import { store } from './store'
import { checkForUpdates } from './updater'
import { windows } from './windows'
import { spaceLabel } from '@shared/spaceIcons'
import { pathToFileURL } from 'node:url'

function openHelp(): void {
  const win = windows.focused()
  const url = HOMEPAGE ? `${HOMEPAGE}#readme` : 'openarc://browser-settings/about'
  if (!win) {
    if (!windows.clearingData) windows.createMain({ url })
    return
  }
  win.win.show()
  win.newTab({ url })
}

function menuBrowser(target = BaseWindow.getFocusedWindow()) {
  return target ? windows.byBaseWindow(target) : windows.focused()
}

function menuCommand(id: string, target = BaseWindow.getFocusedWindow(), arg?: number): void {
  if (target?.isDestroyed()) return
  let win = menuBrowser(target)
  // Standalone Settings and popups have native focus but aren't in the browser MRU.
  if (target && !win) {
    if (id === 'tab.close' || id === 'window.close') return target.close()
    if (id === 'window.minimize') return target.minimize()
    if (id === 'window.fullscreen') return target.setFullScreen(!target.isFullScreen())
    if (!id.startsWith('app.') && !id.startsWith('settings.') && !['window.new', 'window.incognito', 'window.blank', 'littleArc.open', 'tab.new'].includes(id)) return
    win = windows.focused()
    if (id === 'tab.new') win?.win.show()
  }
  if (win) runCommand(win, id, arg)
  else if (!windows.clearingData) openWithoutWindow(id)
}

/** The app keeps running with its last window closed. */
function openWithoutWindow(id: string): void {
  switch (id) {
    case 'window.new':
    case 'tab.new':
    case 'tab.openLocation':
      windows.newWindow()
      break
    case 'window.blank':
      windows.createMain({ blank: true })
      break
    case 'window.incognito':
      windows.createIncognito()
      break
    case 'littleArc.open':
      windows.createLittle()
      break
    case 'settings.open':
      settingsWindow()
      break
    case 'app.import':
      settingsWindow('import')
      break
    case 'settings.shortcuts':
      settingsWindow('shortcuts')
      break
    case 'app.setDefault':
      void setDefaultBrowser()
      break
    case 'file.open':
      void dialog.showOpenDialog({ properties: ['openFile'] }).then(({ canceled, filePaths: [file] }) => {
        if (!canceled && file) windows.createMain({ blank: true, url: pathToFileURL(file).href })
      })
      break
    // The shell subscribes to commands after it loads. Supply its first panel with the window.
    case 'library.open':
    case 'library.downloads':
    case 'archive.view':
      windows.createMain({ library: id === 'library.open' ? 'media' : id === 'archive.view' ? 'archive' : 'downloads', sidebarCollapsed: false })
      break
    case 'app.restoreData':
    case 'tab.reopenClosed':
    case 'history.view':
    case 'extensions.manage':
    case 'extensions.store':
    case 'space.new':
    case 'profile.new':
      runCommand(windows.createMain({ blank: true }), id)
  }
}

function item(id: string, label?: string, extra: Partial<MenuItemConstructorOptions> = {}): MenuItemConstructorOptions {
  return {
    label: label ?? COMMANDS_BY_ID[id]?.title ?? id,
    accelerator: acceleratorFor(id, store.state.settings.shortcuts),
    click: (_, target, event) => { if (!event.triggeredByAccelerator || takeMenuKey(id)) menuCommand(id, target) },
    ...extra
  }
}

function numbered(prefix: 'tab.select' | 'space.select' | 'split.focus', modifier: string, label: (n: number) => string): MenuItemConstructorOptions[] {
  return Array.from({ length: 9 }, (_, i) => ({
    label: label(i + 1),
    accelerator: `${modifier}+${i + 1}`,
    visible: false,
    acceleratorWorksWhenHidden: true,
    click: (_, target) => { if (takeMenuKey(prefix)) menuCommand(prefix, target, i + 1) }
  }))
}

const HIDDEN = { visible: false, acceleratorWorksWhenHidden: true }

/** Edit › Undo and Redo, whose keys also undo tab actions where there is no text to edit. */
function textEdit(command: 'tab.undo' | 'tab.redo', label: string, accelerator: string, selector: string): MenuItemConstructorOptions {
  return {
    label,
    accelerator,
    click: (_, target, event) => {
      if (!event.triggeredByAccelerator || !tabMenuKey(command)) Menu.sendActionToFirstResponder(selector)
      else if (takeMenuKey(command)) menuCommand(command, target)
    }
  }
}

/** Edit › Undo and Redo hold ⌘Z and ⇧⌘Z for both. macOS runs either item when two have the same key, so these show only another one. */
function tabStep(id: 'tab.undo' | 'tab.redo'): MenuItemConstructorOptions {
  const accelerator = acceleratorFor(id, store.state.settings.shortcuts)
  return item(id, undefined, { accelerator: accelerator === COMMANDS_BY_ID[id].accelerator ? undefined : accelerator })
}

/** What the menu shows from the store, besides shortcuts (settings.update rebuilds for those). */
const menuSignature = (): string => `${store.state.isDefaultBrowser}|${store.state.spaces.map((s) => `${s.id}:${s.name}:${s.icon}`).join('|')}`
let lastMenuSignature = ''

export function rebuildMenu(): void {
  lastMenuSignature = menuSignature()
  const isMac = process.platform === 'darwin'
  const { shortcuts } = store.state.settings
  const template: MenuItemConstructorOptions[] = [
    ...(isMac
      ? [
          {
            label: 'OpenArc',
            submenu: [
              { role: 'about' as const, label: 'About OpenArc', accelerator: acceleratorFor('app.about', store.state.settings.shortcuts) },
              { type: 'separator' as const },
              item('settings.open', 'Settings…'),
              item('app.setDefault', 'Set as Default Browser', store.state.isDefaultBrowser ? { type: 'checkbox', checked: true, enabled: false } : {}),
              item('app.import', 'Import from Another Browser…'),
              item('app.checkForUpdates', 'Check for Updates…', { click: () => checkForUpdates(true) }),
              { type: 'separator' as const },
              { role: 'services' as const },
              { type: 'separator' as const },
              { role: 'hide' as const, label: 'Hide OpenArc' },
              { role: 'hideOthers' as const },
              { role: 'unhide' as const, label: 'Show All' },
              { type: 'separator' as const },
              { role: 'quit' as const, label: 'Quit OpenArc', accelerator: acceleratorFor('app.quit', store.state.settings.shortcuts) }
            ]
          }
        ]
      : []),
    {
      label: 'File',
      submenu: [
        item('tab.new', 'New Tab'),
        item('window.new'),
        item('window.incognito'),
        item('littleArc.open', 'New Little OpenArc Window'),
        { type: 'separator' },
        item('tab.openLocation'),
        item('file.open'),
        item('tab.reopenClosed'),
        { type: 'separator' },
        item('page.saveAs'),
        item('page.print'),
        { type: 'separator' },
        item('tab.close'),
        item('window.close')
      ]
    },
    {
      label: 'Edit',
      submenu: [
        ...(isMac
          ? [textEdit('tab.undo', 'Undo', 'Cmd+Z', 'undo:'), textEdit('tab.redo', 'Redo', 'Shift+Cmd+Z', 'redo:')]
          : [{ role: 'undo' as const }, { role: 'redo' as const }]),
        { type: 'separator' },
        { role: 'cut' },
        { role: 'copy' },
        { role: 'paste' },
        { role: 'pasteAndMatchStyle' },
        { role: 'selectAll' },
        { type: 'separator' },
        item('tab.copyUrl'),
        item('tab.copyMarkdown'),
        item('tab.copyQuote'),
        item('find.open'),
        item('find.next'),
        item('find.previous'),
        { type: 'separator' },
        { role: 'startSpeaking' as never, label: 'Start Speaking' },
        { role: 'stopSpeaking' as never, label: 'Stop Speaking' }
      ]
    },
    {
      label: 'View',
      submenu: [
        item('sidebar.toggle'),
        { type: 'separator' },
        item('tab.reload'),
        item('tab.hardReload'),
        { type: 'separator' },
        item('zoom.reset'),
        item('zoom.in'),
        item('zoom.out'),
        item('zoom.in', 'Zoom In (Plus)', { accelerator: 'CmdOrCtrl+Plus', visible: false, acceleratorWorksWhenHidden: true }),
        { type: 'separator' },
        item('window.fullscreen'),
        { type: 'separator' },
        item('devtools.toggle'),
        {
          label: 'Developer',
          submenu: [
            item('page.viewSource'),
            item('devtools.console'),
            item('devtools.network'),
            item('devtools.inspect', 'Inspect Element'),
            item('site.devMode'),
            { type: 'separator' },
            { label: 'Inspect Browser UI', click: () => menuBrowser()?.shell.webContents.openDevTools() },
            { label: 'Inspect Overlay UI', click: () => menuBrowser()?.uiContents()[1]?.openDevTools() },
            { label: 'Reload Browser UI', click: () => menuBrowser()?.uiContents().forEach((wc) => wc.reload()) }
          ]
        }
      ]
    },
    {
      label: 'Spaces',
      submenu: [
        item('space.new'),
        item('space.edit'),
        { type: 'separator' },
        item('space.next'),
        item('space.previous'),
        { type: 'separator' },
        ...store.state.spaces.slice(0, 9).map((sp, i) => ({
          label: spaceLabel(sp, '  ').replaceAll('&', '&&'),
          accelerator: `Ctrl+${i + 1}`,
          click: () => menuBrowser()?.selectSpace(sp.id)
        })),
        { type: 'separator' },
        item('space.reset'),
        item('profile.new')
      ]
    },
    {
      label: 'Tabs',
      submenu: [
        item('tab.next'),
        item('tab.previous'),
        item('tab.switcher'),
        { type: 'separator' },
        item('tab.pin'),
        item('tab.favorite'),
        item('tab.rename'),
        item('tab.duplicate'),
        item('tab.reset'),
        item('tab.replacePin'),
        item('folder.new'),
        { type: 'separator' },
        item('split.add'),
        item('split.addVertical'),
        item('split.remove'),
        item('split.expand'),
        item('split.add', 'Add Split View (Alt)', { accelerator: 'CmdOrCtrl+.', visible: false, acceleratorWorksWhenHidden: true }),
        { type: 'separator' },
        item('tab.back'),
        item('tab.forward'),
        { type: 'separator' },
        ...CONTEXTUAL_ALIASES.map(({ command, accelerator }) => item(command, undefined, { accelerator, ...HIDDEN })),
        tabStep('tab.undo'),
        tabStep('tab.redo'),
        item('little.moveToSpace'),
        ...numbered('tab.select', 'CmdOrCtrl', (n) => `Select Tab ${n}`),
        ...numbered('split.focus', 'Ctrl+Shift', (n) => `Focus Split ${n}`).slice(0, 4)
      ]
    },
    {
      label: 'Archive',
      submenu: [item('tab.archive'), item('tab.clearToday'), { type: 'separator' }, item('archive.view'), item('history.view'), item('library.open'), item('library.downloads')]
    },
    {
      label: 'Extensions',
      submenu: [item('extensions.manage'), item('extensions.store')]
    },
    {
      label: 'Window',
      submenu: [item('window.minimize'), { role: 'zoom' }, { type: 'separator' }, item('littleArc.open'), { type: 'separator' }, { role: 'front' }, ...UNLISTED.filter(id => acceleratorFor(id, shortcuts)).map(id => item(id, undefined, HIDDEN))]
    },
    {
      role: 'help',
      submenu: [
        { label: 'OpenArc Help', click: openHelp },
        item('settings.shortcuts', 'Keyboard Shortcuts'),
        { type: 'separator' },
        item('app.restoreData', 'Restore Data…')
      ]
    }
  ]
  Menu.setApplicationMenu(Menu.buildFromTemplate(template))
  updateDockMenu()
}

let hasLittleWindows: boolean | undefined

function updateDockMenu(): void {
  if (!app.dock) return
  const little = () => windows.all().filter((w) => w.kind === 'little' && !w.win.isDestroyed() && w.state)
  const enabled = little().length > 0
  if (hasLittleWindows === enabled) return
  hasLittleWindows = enabled
  app.dock.setMenu(Menu.buildFromTemplate([
    { label: 'New Window', click: () => { if (!windows.clearingData) windows.newWindow() } },
    { label: 'New Incognito Window', click: () => { if (!windows.clearingData) windows.createIncognito() } },
    {
      label: 'Show Little OpenArc Windows', enabled,
      click: () => {
        for (const { win } of little()) {
          if (win.isMinimized()) win.restore()
          win.show()
        }
      }
    },
    {
      label: 'Close Little OpenArc Windows', enabled,
      click: () => {
        for (const { win } of little()) win.close()
      }
    }
  ]))
}

export function watchMenuInputs(): void {
  store.onChange((patch) => {
    if (patch?.entries.windows) updateDockMenu()
    if (!patch?.set.spaces && patch?.set.isDefaultBrowser === undefined) return
    if (menuSignature() !== lastMenuSignature) rebuildMenu()
  })
}
