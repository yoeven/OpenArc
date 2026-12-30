import { dialog, webContents, type Extension, type Session, type WebFrameMain } from 'electron'
import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, writeFileSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { downloadExtension, uninstallExtension, type ExtensionUpdateReview } from 'electron-chrome-web-store'
import type { ActionResult, ExtensionSiteAccess } from '@shared/actions'
import type { ExtensionInfo } from '@shared/types'
import { allowedSites, checkedSiteAccess, declaredPermissions, extensionIcon, extensionIdFor, readSiteAccess, writeSiteAccess } from './extensionAccess'
import { forgetExtension } from './extapi/core'
import { permissionWarnings } from './extapi/runtime'
import { store } from './store'
import { tabs } from './tabs'
import { windows } from './windows'

const validId = (id: unknown): id is string => typeof id === 'string' && /^[a-p]{32}$/.test(id)

function siteAccessNotes(permissions: string[], optionalSites: string[]): string[] {
  const lines = []
  if (permissions.includes('activeTab')) lines.push('Read and change the current tab when you use the extension')
  if (optionalSites.length) lines.push('Ask for optional access to ' + optionalSites.join(', '))
  return lines
}

function installWarnings(manifest: Extension['manifest']): string {
  const legacyHosts = manifest.manifest_version === 3 ? [] : (manifest.permissions ?? []).filter((p: string) => typeof p === 'string' && (p === '<all_urls>' || p.includes('://')))
  const warnings = permissionWarnings({
    permissions: manifest.permissions,
    origins: [...legacyHosts, ...(manifest.host_permissions ?? []), ...(manifest.content_scripts ?? []).flatMap((entry: { matches?: string[] }) => entry.matches ?? [])]
  })
  const optional = manifest.manifest_version === 3 ? manifest.optional_host_permissions ?? [] :
    (manifest.optional_permissions ?? []).filter((p: string) => typeof p === 'string' && (p === '<all_urls>' || p.includes('://')))
  warnings.push(...siteAccessNotes(manifest.permissions ?? [], optional))
  return warnings.length ? 'It can:\n' + warnings.map(line => '• ' + line).join('\n') : 'This extension will be added to OpenArc.'
}

export type ExtensionImportSheet = { parent: Electron.BaseWindow; current: () => boolean }

function manifestAt(path: string): Extension['manifest'] {
  return JSON.parse(readFileSync(join(path, 'manifest.json'), 'utf8').replace(/^\uFEFF/, ''))
}

function disabledName({ id, path, manifest, name }: Pick<Extension, 'id' | 'path' | 'manifest' | 'name'>): string {
  const message = /^__MSG_([a-z0-9_]+)__$/i.exec(name)?.[1]
  if (!message || typeof manifest.default_locale !== 'string' || !/^[a-z0-9_-]+$/i.test(manifest.default_locale)) return name
  try {
    const file = join(path, '_locales', manifest.default_locale, 'messages.json')
    const localized = JSON.parse(readFileSync(file, 'utf8'))[message]?.message
    return typeof localized === 'string' ? localized : id
  } catch {
    return id
  }
}

function readList(file: string): unknown[] | null {
  if (!existsSync(file)) return []
  try {
    const list = JSON.parse(readFileSync(file, 'utf8'))
    if (Array.isArray(list)) return list
  } catch {
    // Keep the file intact until a deliberate change.
  }
  console.warn('Unable to read extension preferences', file)
  return null
}

function writeList(file: string, list: unknown[]): void {
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file + '.tmp', JSON.stringify(list), { mode: 0o600 })
  renameSync(file + '.tmp', file)
}

/** Chromium unloads disabled extensions. Keep their identities and paths local to this profile. */
export class ExtensionManager {
  private readonly disabledFile: string
  private readonly unpackedFile: string
  private readonly disabled: Set<string>
  private readonly recoverDisabled: boolean
  private readonly unpacked = new Map<string, string>()
  private readonly known = new Map<string, Extension>()
  private readonly pendingManaged = new Set<string>()
  private readonly reviews = new Map<string, ExtensionUpdateReview>()
  private readonly reviewing = new Set<string>()
  private readonly siteChoices = new Map<string, ExtensionSiteAccess>()
  private queue = Promise.resolve()
  private editing = false
  optionalGrants?: (id: string) => { permissions: string[]; origins: string[] } | undefined
  revokeSiteGrant?: (id: string, origin: string) => void

  constructor(private readonly profileId: string, private readonly ses: Session, private readonly root: string, private readonly signal: AbortSignal) {
    this.disabledFile = join(dirname(root), 'disabled-extensions.json')
    this.unpackedFile = join(dirname(root), 'unpacked-extensions.json')
    const disabled = readList(this.disabledFile)
    this.recoverDisabled = !disabled || !disabled.every(validId)
    this.disabled = new Set((disabled ?? []).filter(validId))
    for (const entry of readList(this.unpackedFile) ?? []) {
      if (Array.isArray(entry) && validId(entry[0]) && typeof entry[1] === 'string' && isAbsolute(entry[1])) this.unpacked.set(entry[0], entry[1])
    }
    ses.extensions.on('extension-loaded', (_event, extension) => {
      this.siteChoices.delete(extension.id)
      this.reviews.delete(extension.id)
      this.pendingManaged.delete(extension.id)
      this.known.set(extension.id, extension)
      this.refresh()
    })
    ses.extensions.on('extension-unloaded', (_event, extension) => {
      this.reviews.delete(extension.id)
      if (!this.editing && !this.disabled.has(extension.id)) this.known.delete(extension.id)
      this.refresh()
    })
  }

  isDisabled = (id: string): boolean => this.disabled.has(id)

  /** Store installs and updates use the profile's network and its proxy. They need no cookies. */
  fetch = (url: string, init?: RequestInit): Promise<Response> => this.ses.fetch(url, { ...init, credentials: 'omit', cache: 'no-store' })

  shouldLoad = (directory: string, expected: string | undefined, manifest: Extension['manifest']): boolean => {
    if (this.signal.aborted) return false
    const path = resolve(directory)
    const id = extensionIdFor(path, manifest)
    if (expected && id !== expected) return false
    // A damaged preference file must not silently reactivate every extension at launch.
    if (this.recoverDisabled) this.disabled.add(id)
    const name = typeof manifest.name === 'string' ? manifest.name : id
    const extension = { id, dynamicId: '', path, manifest, name, version: manifest.version || '', url: `chrome-extension://${id}/` }
    this.known.set(id, extension)
    if (this.disabled.has(id)) {
      extension.name = disabledName(extension)
      return false
    }
    if (expected && this.managed(extension)) this.pendingManaged.add(id)
    return true
  }

  async restoreUnpacked(): Promise<void> {
    for (const [id, path] of this.unpacked) {
      if (this.signal.aborted) return
      if (this.known.has(id)) continue
      try {
        const manifest = manifestAt(path)
        if (extensionIdFor(path, manifest) !== id) throw new Error('The extension ID changed')
        if (this.shouldLoad(path, id, manifest)) await this.ses.extensions.loadExtension(path)
      } catch (error) {
        this.disabled.add(id)
        console.warn('Unable to restore unpacked extension', id, (error as Error).message)
      }
    }

    // The Store loader catches individual failures. Keep those entries available to retry or remove.
    if (this.signal.aborted || !this.pendingManaged.size) return
    await this.mutate(async () => {
      const before = this.disabled.size
      for (const id of this.pendingManaged) {
        const extension = this.known.get(id)
        if (!extension || this.disabled.has(id) || this.ses.extensions.getExtension(id)) continue
        extension.name = disabledName(extension)
        this.disabled.add(id)
      }
      this.pendingManaged.clear()
      if (this.disabled.size === before) return
      try {
        writeList(this.disabledFile, [...this.disabled])
      } catch (error) {
        console.warn('Unable to save disabled extensions', (error as Error).message)
      }
    })
  }

  disabledExtensions = (): Extension[] => [...this.disabled].filter(id => !this.ses.extensions.getExtension(id)).map(id =>
    this.known.get(id) ?? { id, dynamicId: '', name: id, version: '', manifest: {}, url: `chrome-extension://${id}/`, path: this.unpacked.get(id) ?? '' }
  )

  private managed(extension: Extension): boolean {
    return !!extension.path && !this.unpacked.has(extension.id) && dirname(resolve(extension.path)) === join(this.root, extension.id)
  }

  siteAccess(extension: Extension): ExtensionSiteAccess | undefined {
    if (!this.managed(extension)) return
    const { id } = extension
    if (!this.siteChoices.has(id)) this.siteChoices.set(id, readSiteAccess(this.root, id))
    return this.siteChoices.get(id)
  }

  private find(id: string): Extension {
    if (validId(id) && !this.signal.aborted) {
      const extension = this.ses.extensions.getExtension(id) ?? this.disabledExtensions().find(ext => ext.id === id)
      if (extension) return extension
    }
    throw new Error('This extension is no longer installed in this profile.')
  }

  refresh(): void {
    if (this.signal.aborted || this.editing) return
    const profile = store.state.profiles.find(p => p.id === this.profileId)
    if (!profile) return
    const info = (extension: Extension, enabled: boolean): ExtensionInfo => {
      const { id, name, version, manifest } = extension
      const hasIcon = (manifest.action ?? manifest.browser_action)?.default_icon || Object.keys(manifest.icons ?? {}).length
      const description = typeof manifest.description === 'string' && !manifest.description.startsWith('__MSG_') ? manifest.description : ''
      return {
        id, name, version, description, enabled, unpacked: !!extension.path && !this.managed(extension),
        updateVersion: enabled ? this.reviews.get(id)?.version : undefined,
        icon: enabled && hasIcon ? extensionIcon(id, profile.partition) : null
      }
    }
    const list = [...this.ses.extensions.getAllExtensions().map(e => info(e, true)), ...this.disabledExtensions().map(e => info(e, false))]
    list.sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id))
    store.update(s => (s.extensions[this.profileId] = list), { persist: false })
  }

  details(id: string): ActionResult<'extension.details'> {
    const extension = this.find(id)
    const declared = extension.path ? declaredPermissions(extension) : undefined
    const saved = this.optionalGrants?.(id)
    const siteAccess = this.siteAccess(extension)
    return {
      permissions: declared?.permissions ?? [],
      origins: declared ? [...new Set([...declared.origins, ...declared.scriptable])] : [],
      optionalPermissions: declared?.optionalPermissions ?? [],
      optionalOrigins: declared?.optionalOrigins ?? [],
      grantedPermissions: [...new Set(saved?.permissions ?? [])],
      grantedOrigins: [...new Set(saved?.origins ?? [])].sort(),
      ...(siteAccess && (siteAccess.mode !== 'all' || [...(declared?.origins ?? []), ...(declared?.scriptable ?? []), ...(saved?.origins ?? [])]
        .some(pattern => pattern === '<all_urls>' || /^(\*|https?):\/\//i.test(pattern))) ? { siteAccess } : {})
    }
  }

  setSiteAccess(id: string, version: string, previous: ExtensionSiteAccess, access: ExtensionSiteAccess, current: () => boolean): Promise<void> {
    return this.mutate(async () => {
      const extension = this.find(id)
      const before = this.siteAccess(extension)
      if (!current() || !before || extension.version !== version || JSON.stringify(checkedSiteAccess(previous)) !== JSON.stringify(before)) {
        throw new Error('This extension or its site access changed. Check its details and try again.')
      }
      const next = checkedSiteAccess(access)
      if (JSON.stringify(next) === JSON.stringify(before)) return
      const { origins, grantedOrigins } = this.details(id)
      for (const site of next.sites) {
        if (!before.sites.includes(site) && !allowedSites([...origins, ...grantedOrigins], { mode: 'specific', sites: [site] }).length) {
          throw new Error('This extension does not have permission for ' + site + '.')
        }
      }
      // Remove the previous native grants before replacing the preference. A failed load stays disabled.
      const enabled = !!this.ses.extensions.getExtension(id)
      const review = this.reviews.get(id)
      if (enabled) this.disable(id)
      writeSiteAccess(this.root, id, next)
      this.siteChoices.set(id, next)
      if (enabled) await this.enable(extension)
      if (review && !this.reviews.has(id)) this.reviewUpdate(review)
    })
  }

  removeSiteGrant(id: string, origin: string): Promise<void> {
    return this.mutate(async () => {
      this.find(id)
      if (!this.revokeSiteGrant) throw new Error('Site permissions are unavailable.')
      this.revokeSiteGrant(id, origin)
    })
  }

  mutate = <T>(operation: () => Promise<T>): Promise<T> => {
    const next = this.queue.then(async () => {
      if (this.signal.aborted) throw new Error('Profile closed')
      this.editing = true
      try {
        return await operation()
      } finally {
        this.editing = false
        this.refresh()
      }
    })
    this.queue = next.then(() => {}, () => {})
    return next
  }

  private setDisabled(id: string, off: boolean): void {
    if (off === this.disabled.has(id) || this.signal.aborted) return
    const list = [...this.disabled].filter(item => item !== id)
    if (off) list.push(id)
    writeList(this.disabledFile, list)
    if (off) this.disabled.add(id)
    else this.disabled.delete(id)
  }

  private async load(path: string, id: string): Promise<void> {
    if (!path || !existsSync(join(path, 'manifest.json'))) throw new Error('The extension folder is missing. Remove it and install it again.')
    if (extensionIdFor(path, manifestAt(path)) !== id) throw new Error('The extension ID changed. Remove it and install it again.')
    const extension = await this.ses.extensions.loadExtension(path)
    if (extension.id !== id || this.signal.aborted) {
      this.ses.extensions.removeExtension(extension.id)
      throw new Error('Unable to load the selected extension.')
    }
  }

  private disable(id: string): void {
    this.setDisabled(id, true)
    if (!this.ses.extensions.getExtension(id)) return
    try {
      this.ses.extensions.removeExtension(id)
      if (this.ses.extensions.getExtension(id)) throw new Error('Unable to unload this extension.')
    } catch (error) {
      if (this.ses.extensions.getExtension(id)) this.setDisabled(id, false)
      throw error
    }
  }

  private async enable(extension: Extension): Promise<void> {
    await this.load(extension.path, extension.id)
    try {
      this.setDisabled(extension.id, false)
    } catch (error) {
      this.ses.extensions.removeExtension(extension.id)
      throw error
    }
  }

  setEnabled = (id: string, enabled: boolean): Promise<void> => this.mutate(async () => {
    const extension = this.find(id)
    if (typeof enabled !== 'boolean' || enabled === !!this.ses.extensions.getExtension(id)) return
    if (enabled) await this.enable(extension)
    else this.disable(id)
  })

  reload(id: string): Promise<void> {
    return this.mutate(async () => {
      const extension = this.find(id)
      if (this.disabled.has(id)) throw new Error('Turn on the extension before reloading it.')
      this.ses.extensions.removeExtension(id)
      try {
        await this.load(extension.path, id)
      } catch (error) {
        this.setDisabled(id, true)
        throw error
      }
    })
  }

  async importStore(id: string, sheet: ExtensionImportSheet, disabled = false): Promise<'added' | 'skipped' | 'stop'> {
    const profile = store.state.profiles.find(p => p.id === this.profileId)
    const name = profile?.name
    const current = () => !this.signal.aborted && sheet.current() && !!profile && store.state.profiles.some(p => p.id === this.profileId && p.name === name && p.partition === profile.partition)
    const target = join(this.root, id)
    const existing = () => this.disabled.has(id) || this.unpacked.has(id) || this.known.has(id) || this.ses.extensions.getExtension(id) || existsSync(target)
    if (!validId(id) || this.recoverDisabled || !current()) return 'stop'
    if (existing()) return 'skipped'

    // Only the ID and enabled state come from the source. Review the verified package outside discovery.
    mkdirSync(dirname(this.root), { recursive: true })
    const staging = await mkdtemp(join(dirname(this.root), '.extension-import-'))
    try {
      const path = await downloadExtension(id, staging, { fetch: this.fetch })
      const manifest = manifestAt(path)
      if (path !== join(staging, id, manifest.version + '_0') || extensionIdFor(path, manifest) !== id) throw new Error('Unexpected extension identity')
      if (!current()) return 'stop'
      if (existing()) return 'skipped'
      const label = disabledName({ id, path, manifest, name: manifest.name || id })
      const { response } = await dialog.showMessageBox(sheet.parent, {
        message: `Add “${label}” to ${name}?`,
        detail: `Chrome Web Store · ${id}\n\n${disabled ? 'This extension stays off until you enable it.\n\n' : ''}${installWarnings(manifest)}`,
        buttons: [disabled ? 'Add Disabled' : 'Add Extension', 'Skip', 'Skip Remaining'], defaultId: 1, cancelId: 1
      })
      if (!current() || response === 2) return 'stop'
      if (response !== 0) return 'skipped'
      return await this.mutate(async () => {
        if (!current()) return 'stop' as const
        if (existing()) return 'skipped' as const
        mkdirSync(this.root, { recursive: true })
        if (disabled) this.setDisabled(id, true)
        try {
          renameSync(dirname(path), target)
        } catch (error) {
          if (disabled) this.setDisabled(id, false)
          throw error
        }
        const installed = join(target, manifest.version + '_0')
        if (disabled) {
          this.shouldLoad(installed, id, manifest)
          return 'added' as const
        }
        try {
          await this.load(installed, id)
        } catch (error) {
          await rm(target, { recursive: true, force: true })
          throw error
        }
        return 'added' as const
      })
    } finally {
      await rm(staging, { recursive: true, force: true })
    }
  }

  loadUnpacked(directory: string): Promise<void> {
    return this.mutate(async () => {
      const path = realpathSync(directory)
      const id = extensionIdFor(path, manifestAt(path))
      if (this.ses.extensions.getExtension(id) || this.disabled.has(id)) throw new Error('This extension is already installed in this profile.')
      await this.load(path, id)
      try {
        writeList(this.unpackedFile, [...this.unpacked, [id, path]])
        this.unpacked.set(id, path)
      } catch (error) {
        this.ses.extensions.removeExtension(id)
        throw error
      }
    })
  }

  uninstall = (id: string): Promise<void> => this.mutate(async () => {
    const extension = this.find(id)
    // After a partial Store deletion the manifest may be gone on the next launch.
    const missing = this.disabled.has(id) && !extension.path && !this.unpacked.has(id)
    // Keep a retryable entry across restarts until both the files and preferences are removed.
    this.disable(id)
    if (this.managed(extension) || missing) await uninstallExtension(id, { session: this.ses, extensionsPath: this.root })
    if (this.signal.aborted) return
    if (this.unpacked.has(id)) writeList(this.unpackedFile, [...this.unpacked].filter(([key]) => key !== id))
    if (this.managed(extension) || missing) writeSiteAccess(this.root, id, { mode: 'all', sites: [] })
    this.siteChoices.delete(id)
    this.setDisabled(id, false)
    this.unpacked.delete(id)
    this.known.delete(id)
    forgetExtension(this.profileId, id)
  })

  reviewUpdate = (review: ExtensionUpdateReview): void => {
    if (this.signal.aborted || this.disabled.has(review.id)) return
    const current = this.ses.extensions.getExtension(review.id)
    if (!current || !this.managed(current) || current.path !== review.path) return
    this.reviews.set(review.id, review)
    this.refresh()
  }

  // Called inside mutate. A failed update unloads the previous version, which also clears its review.
  onUpdateRollback = (previous: Extension, review?: ExtensionUpdateReview): void => {
    const { id } = previous
    if (this.signal.aborted || !this.managed(previous) || this.disabled.has(id)) return
    if (this.ses.extensions.getExtension(id)) {
      if (review && !this.reviews.has(id)) this.reviewUpdate(review)
      return
    }
    this.known.set(id, previous)
    try {
      this.setDisabled(id, true)
    } catch (error) {
      this.disabled.add(id)
      console.warn('Unable to save disabled extensions', (error as Error).message)
    }
  }

  async confirmUpdate(id: string, frame: WebFrameMain): Promise<void> {
    const extension = this.find(id)
    const review = this.reviews.get(id)
    if (!review || this.reviewing.has(id)) return
    this.reviewing.add(id)
    try {
      const { permissions, origins, optionalOrigins, connections } = review.changes
      const warnings = permissionWarnings({ permissions, origins })
      if (permissions.length) warnings.push('New permissions include ' + permissions.join(', '))
      if (origins.length) warnings.push('New sites include ' + [...new Set(origins)].join(', '))
      if (connections.length) warnings.push('Accept connections from ' + connections.join(', '))
      warnings.push(...siteAccessNotes(permissions, optionalOrigins))
      const valid = (): boolean => !this.signal.aborted && this.reviews.get(id) === review &&
        !this.disabled.has(id) && this.ses.extensions.getExtension(id)?.path === review.path
      if (!warnings.length || !valid()) return
      const approved = await this.confirm(frame, `Update “${extension.name}” to ${review.version}?`, 'The update requests additional access.\n' + warnings.map(line => '• ' + line).join('\n'), 'Allow and Update', 'extensions')
      if (!approved || !valid()) return
      // The download runs outside the queue. The installer checks validity again inside mutate before activation.
      await review.apply(valid)
      if (this.reviews.get(id) === review) {
        this.reviews.delete(id)
        this.refresh()
      }
    } finally {
      this.reviewing.delete(id)
    }
  }

  private async confirm(frame: WebFrameMain, message: string, detail: string, button: string, source: 'store' | 'extensions' = 'store'): Promise<boolean> {
    if (this.signal.aborted || frame.isDestroyed()) return false
    const wc = webContents.fromFrame(frame)
    const tab = wc && tabs.tabForWebContents(wc)
    const owner = tab && windows.forTab(tab.id)
    if (!wc || !tab || !owner) return false
    const url = frame.url
    const valid = (): boolean => !this.signal.aborted && !owner.win.isDestroyed() && owner.focusedTabId() === tab.id &&
      !wc.isDestroyed() && wc.session === this.ses && !frame.isDestroyed() && wc.mainFrame === frame && frame.url === url &&
      (source === 'store' ? frame.origin === 'https://chromewebstore.google.com' : /^openarc:\/\/extensions(?:[/?#]|$)/.test(url))
    if (!valid() || !owner.win.isFocused()) return false
    const { response } = await dialog.showMessageBox(owner.win, { message, detail, buttons: [button, 'Cancel'], defaultId: 1, cancelId: 1 })
    return response === 0 && valid()
  }

  beforeInstall = async ({ localizedName, id, manifest, frame }: { localizedName: string; id: string; manifest: Extension['manifest']; frame: WebFrameMain }): Promise<{ action: 'allow' | 'deny' }> => {
    if (this.signal.aborted || !validId(id) || !manifest || this.disabled.has(id) || this.ses.extensions.getExtension(id)) return { action: 'deny' }
    const name = localizedName || manifest.name || id
    const detail = installWarnings(manifest)
    const allow = await this.confirm(frame, `Add “${name}”?`, detail, 'Add Extension')
    return { action: allow && !this.disabled.has(id) ? 'allow' : 'deny' }
  }

  getDisabled = () => this.disabledExtensions().map(({ id, name, version }) => ({ id, name, version, enabled: false as const }))

  onSetEnabled = async (id: string, enabled: boolean, frame: WebFrameMain): Promise<boolean> => {
    const extension = this.find(id)
    if (enabled === !!this.ses.extensions.getExtension(id)) return true
    const action = enabled ? 'Enable' : 'Disable'
    if (!await this.confirm(frame, `${action} “${extension.name}”?`, '', action)) return false
    await this.setEnabled(id, enabled)
    return true
  }

  onUninstall = async (id: string, frame: WebFrameMain): Promise<boolean> => {
    const extension = this.find(id)
    if (!await this.confirm(frame, `Remove “${extension.name}”?`, 'This extension will be removed from OpenArc.', 'Remove')) return false
    await this.uninstall(id)
    return true
  }
}
