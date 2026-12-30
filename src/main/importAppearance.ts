import { app, dialog, shell, type BaseWindow, type Session } from 'electron'
import { constants } from 'node:fs'
import { copyFile, mkdtemp, open, rm } from 'node:fs/promises'
import { extname, join } from 'node:path'
import type { ActionResult } from '@shared/actions'
import { maxAppearanceBytes, parseAppearance, queueSiteAppearance } from './siteAppearance'

const helperFiles = ['manifest.json', 'popup.html', 'popup.css', 'popup.js', 'appearance.json', 'appearance.js']
const importing = new WeakSet<BaseWindow>()
interface Destination {
  parent: BaseWindow
  current: () => boolean
  name: string
}

async function readFile(path: string) {
  if (extname(path).toLowerCase() !== '.json') throw Error('Expected JSON')
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const stat = await file.stat()
    if (!stat.isFile() || stat.size > maxAppearanceBytes || !stat.size) throw Error('Invalid file')
    const bytes = Buffer.alloc(stat.size + 1)
    const { bytesRead } = await file.read(bytes)
    if (bytesRead !== stat.size) throw Error('File changed')
    return parseAppearance(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, bytesRead))))
  } finally {
    await file.close()
  }
}

async function saveHelper(parent: BaseWindow, current: () => boolean) {
  const selection = await dialog.showOpenDialog(parent, {
    title: 'Save the site settings exporter', properties: ['openDirectory', 'createDirectory'], buttonLabel: 'Save Here',
    message: 'In ArcMod or Chrome, open Extensions, enable Developer mode, then choose Load unpacked and select the new folder. Open a site and click the extension to export its display settings. Remove the extension when finished.'
  })
  if (selection.canceled || selection.filePaths.length !== 1 || !current()) return false
  const source = app.isPackaged ? join(process.resourcesPath, 'site-preferences') : join(app.getAppPath(), 'resources/site-preferences')
  const folder = await mkdtemp(join(selection.filePaths[0], 'OpenArc Site Appearance-'))
  try {
    for (const file of helperFiles) await copyFile(join(source, file), join(folder, file), constants.COPYFILE_EXCL)
  } catch {
    await rm(folder, { recursive: true, force: true })
    throw Error('Unable to save the exporter')
  }
  shell.showItemInFolder(folder)
  return true
}

export async function importAppearance({ parent, current, name }: Destination, session: Session): Promise<ActionResult<'app.importAppearance'>> {
  if (importing.has(parent) || !current() || !session.isPersistent()) return {}
  importing.add(parent)
  try {
    const choice = await dialog.showMessageBox(parent, {
      type: 'question', buttons: ['Choose Files…', 'Get Exporter…', 'Cancel'], defaultId: 0, cancelId: 2,
      message: 'Import site display settings',
      detail: 'Choose JSON files from OpenArc Site Appearance. To make one, get the exporter and run it on a site in ArcMod or Chrome. Choose which display settings to include. Sign-ins and passkeys stay with your current browser or password manager.'
    })
    if (!current()) return {}
    if (choice.response === 1) {
      try {
        return await saveHelper(parent, current) ? { exported: true } : {}
      } catch {
        return { error: 'Couldn’t save the exporter. Choose a writable folder.' }
      }
    }
    if (choice.response !== 0) return {}
    const result = await dialog.showOpenDialog(parent, {
      title: 'Choose site settings', properties: ['openFile', 'multiSelections'], buttonLabel: 'Review',
      filters: [{ name: 'Site settings', extensions: ['json'] }]
    })
    if (!current() || result.canceled || !result.filePaths.length) return {}
    if (result.filePaths.length > 12) return { error: 'Choose up to 12 site files at a time.' }
    const selected = await Promise.all(result.filePaths.map(readFile))
    if (!current()) return {}
    const origins = [...new Set(selected.map(item => item.origin))]
    const detail = ['OpenArc will add missing display settings when you next open or reload each site. Existing settings stay in place.']
    if (selected.some(item => item.sessionPreferences)) detail.push('Temporary settings go to the first tab you open or reload for each site before quitting OpenArc.')
    if (selected.some(item => item.idbKeyval || item.localForage)) detail.push('Database settings apply only if the site uses a supported store. You may need to reload to see changes.')
    const themes = [...new Set(selected.filter(item => item.themeCookie).map(item => item.origin))]
    if (themes.length) detail.push('Allow a new theme cookie for this browser session on ' + themes.join(', ') + '.')
    const confirmation = await dialog.showMessageBox(parent, {
      type: 'question', buttons: ['Cancel', 'Import'], defaultId: 0, cancelId: 0,
      message: 'Import display settings into “' + name + '”?',
      detail: detail.join('\n\n') + '\n\n' + origins.join('\n')
    })
    if (confirmation.response !== 1 || !current()) return {}
    try {
      const counts = { tabOnly: 0 }
      const added = queueSiteAppearance(session, selected, counts)
      return counts.tabOnly ? { added, tabOnly: counts.tabOnly } : { added }
    } catch {
      return { error: 'Couldn’t save these settings. Check available storage and the 128 pending site limit.' }
    }
  } catch {
    return { error: 'Choose unmodified JSON files from OpenArc Site Appearance. No settings were imported.' }
  } finally {
    importing.delete(parent)
  }
}
