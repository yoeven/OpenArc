import { dialog, Menu, type BaseWindow, type WebContents, type WebFrameMain } from 'electron'
import type { ActionResult } from '@shared/actions'
import { nativeWindowId, nativeWindows } from './nativeWindows'
import { KEYCHAIN_HELP, KEYCHAIN_LOCKED, compareLogin, fillSelectedPassword, listPasswords, removePassword, savePassword, siteOrigin } from './passwordVault'
import { isolatedTestVault } from './vaultIsolation'
import type { BrowserWindowController } from './windows'

interface Destination {
  parent: BaseWindow
  profileId: string
  name: string
  current: () => boolean
}

let verifying = false
async function verify(reason: string): Promise<boolean> {
  if (isolatedTestVault || verifying) return false
  verifying = true
  try {
    return await new Promise<boolean>(resolve => {
      if (!nativeWindows()?.authenticateOwner?.(reason, ok => resolve(ok === true))) resolve(false)
    })
  } finally {
    verifying = false
  }
}

export async function savedPasswords({ profileId, current }: Destination): Promise<ActionResult<'passwords.list'>> {
  try {
    if (!current() || !await verify('manage saved passwords') || !current()) return { items: [], canceled: true }
    const items = await listPasswords(profileId)
    return current() ? { items } : { items: [], canceled: true }
  } catch {
    return { items: [], error: 'Could not open saved passwords. ' + KEYCHAIN_HELP }
  }
}

type Draft = { username: string; password: string }
type Edit = { id: string } | { origin: string }

export async function editPassword({ parent, current, profileId, name }: Destination, edit: Edit, fromField?: () => Promise<Draft | undefined>): Promise<ActionResult<'passwords.edit'>> {
  try {
    if (!current() || !await verify('manage a saved password') || !current()) return {}
    const saved = 'id' in edit ? (await listPasswords(profileId)).find(row => row.id === edit.id) : undefined
    const origin = 'id' in edit ? saved?.origin : siteOrigin(edit.origin)
    if (!origin) return { error: 'Check the HTTPS website or reopen the list and try again.' }
    const field = await fromField?.()
    if (!current()) return {}
    if (fromField && !field) return { error: 'Choose a visible password field on this HTTPS site.' }
    let initial = field?.password ?? ''
    if (saved) await fillSelectedPassword(profileId, saved.id, origin, value => { initial = value })
    if (!current() || (saved && !initial)) return {}
    const draft = await new Promise<Draft | null>((resolve, reject) => {
      const shown = nativeWindows()?.showPasswordEditor?.(nativeWindowId(parent), (saved ? 'Edit' : 'Save') + ' password for ' + new URL(origin).host,
        'OpenArc · ' + name + ' · Encrypted on this Mac', saved?.username ?? field?.username ?? '', initial, saved ? 'Update' : 'Save',
        (username, password) => resolve(username === null ? null : { username, password: password ?? '' }))
      if (!shown) reject(Error())
    })
    if (!draft || !current()) return {}
    if (!draft.password) return { error: 'Enter a password to save this login.' }
    const match = (await listPasswords(profileId, origin)).find(row => row.username === draft.username)
    if (!current()) return {}
    if (match && match.id !== saved?.id) {
      if (saved || !fromField) return { error: 'That username is already saved for this site. Edit the existing login instead.' }
      const result = await dialog.showMessageBox(parent, {
        type: 'question', buttons: ['Cancel', 'Update'], cancelId: 0, defaultId: 0,
        message: 'Update the saved password for ' + origin + '?',
        detail: 'This will replace the password for the username you just confirmed.'
      })
      if (result.response !== 1 || !current()) return {}
    }
    const item = await savePassword(profileId, { origin, ...draft }, saved?.id ?? match?.id, current)
    return item && current() ? { item } : {}
  } catch {
    return { error: 'Couldn’t save this login. ' + KEYCHAIN_HELP }
  }
}

export async function forgetPassword({ profileId, parent, current }: Destination, id: string): Promise<boolean> {
  try {
    if (!current() || !await verify('remove a saved password') || !current()) return false
    const saved = (await listPasswords(profileId)).find(row => row.id === id)
    if (!saved || !current()) return false
    const result = await dialog.showMessageBox(parent, {
      type: 'warning', buttons: ['Cancel', 'Remove'], defaultId: 0, cancelId: 0,
      message: 'Remove the saved password for ' + saved.origin + '?',
      detail: 'OpenArc will remove this login from this profile. You cannot undo this.'
    })
    return result.response === 1 && current() && await removePassword(profileId, id, current)
  } catch {
    return false
  }
}

// The native menu is the only entry point. Accept one reply from the original document.
export async function saveFieldPassword(win: BrowserWindowController, wc: WebContents, frame: WebFrameMain, profileId: string, name: string, current: () => boolean): Promise<void> {
  if (isolatedTestVault || !current()) return
  const url = new URL(wc.getURL())
  if (siteOrigin(url.href) !== url.origin || frame !== wc.mainFrame || frame.origin !== url.origin) return
  let canceled = false
  const cancel = () => { canceled = true }
  const live = () => !canceled && current() && wc.mainFrame === frame && frame.origin === url.origin && wc.getURL() === url.href
  wc.once('did-start-navigation', cancel)
  try {
    const result = await editPassword({ parent: win.win, current: live, profileId, name }, { origin: url.origin }, () => new Promise(resolve => {
      const ipc = frame.ipc
      const finish = (draft?: Draft) => {
        clearTimeout(timer)
        ipc.off('openarc-password-draft', receive)
        resolve(draft)
      }
      const receive = (event: Electron.IpcMainEvent, username: string, password: string) => {
        if (event.senderFrame !== frame || !live() || typeof username !== 'string' || username.length > 2048 || typeof password !== 'string' || password.length > 16384) return finish()
        finish({ username, password })
      }
      const timer = setTimeout(finish, 2500)
      ipc.once('openarc-password-draft', receive)
      frame.send('openarc-request-password-draft', url.origin)
    }))
    if (live() && (result.error || result.item)) win.toast(result.error ?? 'Password saved in OpenArc')
  } finally {
    wc.off('did-start-navigation', cancel)
  }
}

/** This path starts in a native password-field menu. No web or settings IPC can ask for a password. */
export async function choosePassword(win: BrowserWindowController, wc: WebContents, frame: WebFrameMain, profileId: string, current: () => boolean): Promise<void> {
  if (isolatedTestVault || !current()) return
  const url = new URL(wc.getURL())
  if (url.protocol !== 'https:' || url.username || url.password || frame !== wc.mainFrame || frame.origin !== url.origin) return
  let canceled = false
  const cancel = (): void => { canceled = true }
  const live = (): boolean => !canceled && current() && wc.mainFrame === frame && frame.origin === url.origin && wc.getURL() === url.href
  wc.once('did-start-navigation', cancel)
  try {
    if (!await verify('fill a password for ' + url.host) || !live()) return
    const matching = await listPasswords(profileId, url.origin)
    if (!live()) return
    if (!matching.length) return win.toast('No saved passwords for this site')
    // The menu may be left open. Re-check the window, document and account after selection.
    const expires = performance.now() + 30000
    let filling: Promise<void> | undefined
    const menu = Menu.buildFromTemplate([
      { label: 'Fill password for ' + url.host.replaceAll('&', '&&'), enabled: false },
      { type: 'separator' },
      ...matching.map(({ id, username }) => ({
        label: username.replace(/[\p{Cc}\p{Cf}]/gu, '').slice(0, 100).replaceAll('&', '&&') || 'No username',
        click: () => {
          if (performance.now() >= expires || !live()) return
          filling = fillSelectedPassword(profileId, id, url.origin, value => {
            if (live()) frame.send('openarc-fill-password', url.origin, value, username)
          }).catch(() => {
            if (live()) win.toast('Couldn’t fill the saved password')
          })
        }
      }))
    ])
    await new Promise<void>(resolve => {
      menu.once('menu-will-close', () => setImmediate(resolve))
      win.popupMenu(menu)
    })
    // A navigation still cancels the fill until it is sent.
    await filling
  } catch {
    if (live()) win.toast(KEYCHAIN_LOCKED)
  } finally {
    wc.off('did-start-navigation', cancel)
  }
}

// Only the trusted browser HUD can display these account labels. The website gets no preview.
export async function unlockLogins(profileId: string, origin: string, current: () => boolean): Promise<{ id: string; username: string }[] | undefined> {
  if (isolatedTestVault || !current() || siteOrigin(origin) !== origin || !await verify('choose a saved login for ' + new URL(origin).host) || !current()) return
  const rows = await listPasswords(profileId, origin)
  if (current()) return rows
}

export async function proposedLogin(profileId: string, origin: string, draft: Draft): Promise<{ replacing?: string } | undefined> {
  if (isolatedTestVault || !draft || typeof draft.username !== 'string' || draft.username.length > 2048 || draft.username.includes('\0') ||
    typeof draft.password !== 'string' || !draft.password || draft.password.length > 16384 || draft.password.includes('\0') || siteOrigin(origin) !== origin) return
  return compareLogin(profileId, { origin, username: draft.username, password: draft.password })
}

export async function confirmLogin(profileId: string, origin: string, draft: Draft, replacing: string | undefined, current: () => boolean): Promise<boolean> {
  if (isolatedTestVault || !current() || siteOrigin(origin) !== origin) return false
  if (!await verify((replacing ? 'update' : 'save') + ' a password for ' + new URL(origin).host) || !current()) return false
  return !!await savePassword(profileId, { origin, username: draft.username, password: draft.password }, replacing, current)
}
