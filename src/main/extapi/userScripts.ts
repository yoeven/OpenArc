import { ipcMain, type IpcMainEvent, type IpcMainInvokeEvent, type MessagePortMain, type Session, type WebFrameMain } from 'electron'
import { readFileSync } from 'node:fs'
import { preloadPath } from '../paths'
import { tabs } from '../tabs'
import { matchesAny, patternTest, type ExtApi } from './core'
import type { RegisteredPlan, RegisteredScripts } from './scripting'
import type { TabsApi } from './tabs'
import { extensionFile } from './ui'

/**
 * chrome.userScripts: the scripts a user script manager (Tampermonkey, Violentmonkey) registers, run in the pages they
 * match by `src/preload/user-scripts.ts`, with messaging back to the extension (runtime.onUserScriptMessage and
 * runtime.onUserScriptConnect).
 *
 * Chrome keeps this API off until the user turns on "Allow User Scripts" for the extension. OpenArc has no such
 * switch: installing an extension that asks for the `userScripts` permission is taken as that choice.
 */

type Json = Record<string, unknown>
interface Source {
  code?: string
  file?: string
}
interface Script {
  id: string
  matches?: string[]
  excludeMatches?: string[]
  includeGlobs?: string[]
  excludeGlobs?: string[]
  js: Source[]
  allFrames?: boolean
  runAt?: 'document_start' | 'document_end' | 'document_idle'
  world?: 'MAIN' | 'USER_SCRIPT'
  worldId?: string
}
interface World {
  worldId?: string
  csp?: string
  messaging?: boolean
}
interface Injection {
  ext: string
  world: 'MAIN' | 'USER_SCRIPT'
  worldNum: number
  runAt: string
  code: string[]
  messaging: boolean
  csp?: string
  name: string
}
interface Registry {
  scriptsFor(url: string, top: boolean, event: IpcMainEvent): (Injection | RegisteredPlan)[]
  message(event: IpcMainInvokeEvent, extensionId: string, message: unknown): Promise<unknown>
  connect(event: IpcMainEvent, extensionId: string, name: string, channel: MessagePortMain): void
}

const PRELOAD_ID = 'openarc-user-scripts'
const NO_RECEIVER = 'Could not establish connection. Receiving end does not exist.'
const RUN_AT = ['document_start', 'document_end', 'document_idle']

const registries = new WeakMap<Session, Registry>()
/** Frames whose document loaded the preload: only those can be asked to run a script in a script world. */
const reachable = new Set<string>()
const frameKey = (frame: WebFrameMain): string => `${frame.processId}:${frame.routingId}`
/** A number for each document that loaded the preload, by its frame: what an extension's side keeps a document's id under. */
const documents = new Map<string, number>()
const runs = new Map<string, (outcome: { result?: unknown; error?: string }) => void>()
let counter = 0

/** Electron's number for a script world. Its own are 0 and 999, and extensions' content scripts start at 1 << 20. */
const worldNumbers = new Map<string, number>()
function worldNumber(extensionId: string, worldId = ''): number {
  const key = `${extensionId}:${worldId}`
  if (!worldNumbers.has(key)) {
    if (worldNumbers.size >= 498000) throw new Error('No isolated user script worlds available.')
    worldNumbers.set(key, 2000 + worldNumbers.size)
  }
  return worldNumbers.get(key)!
}

function disconnectScript(channel: MessagePortMain): void {
  try {
    channel.postMessage({ closed: true })
  } catch {
    // The document already went away.
  }
  channel.close()
}

let ipcReady = false
function setupIpc(): void {
  if (ipcReady) return
  ipcReady = true
  ipcMain.on('openarc-user-scripts', (event, url: string, top: boolean) => {
    let list: (Injection | RegisteredPlan)[] = []
    try {
      const frame = event.senderFrame
      if (frame) {
        if (reachable.size > 5000) {
          reachable.clear()
          documents.clear()
        }
        reachable.add(frameKey(frame))
        documents.set(frameKey(frame), ++counter)
      }
      list = registries.get(event.sender.session)?.scriptsFor(String(url), !!top, event) ?? []
    } catch (err) {
      console.warn(`User scripts not found for a page: ${(err as Error).message}`)
    }
    event.returnValue = list
  })
  ipcMain.handle('openarc-user-script-message', (event, extensionId: string, message: unknown) => {
    const registry = registries.get(event.sender.session)
    if (!registry) throw new Error(NO_RECEIVER)
    return registry.message(event, String(extensionId), message)
  })
  ipcMain.on('openarc-user-script-connect', (event, request: { extensionId: string; name: string }) => {
    const channel = event.ports[0]
    if (!channel) return
    const registry = registries.get(event.sender.session)
    if (!registry) return disconnectScript(channel)
    registry.connect(event, String(request?.extensionId), String(request?.name), channel)
  })
  ipcMain.on('openarc-user-script-ran', (_event, token: string, outcome: { result?: unknown; error?: string }) => {
    runs.get(token)?.(outcome ?? {})
    runs.delete(token)
  })
}

const globTest = (glob: string): ((url: string) => boolean) => {
  const re = new RegExp(`^${glob.split('').map((c) => (c === '*' ? '.*' : c === '?' ? '.' : c.replace(/[.+^${}()|[\]\\]/g, '\\$&'))).join('')}$`)
  return (url) => re.test(url)
}
const strings = (value: unknown, what: string, id: string): string[] | undefined => {
  if (value === undefined || value === null) return undefined
  if (!Array.isArray(value) || value.some((v) => typeof v !== 'string')) throw new Error(`Script with ID '${id}' has an invalid value for ${what}.`)
  return value as string[]
}

export function setupUserScripts(api: ExtApi, tabsApi: TabsApi, registered?: RegisteredScripts): void {
  const { ses } = api
  setupIpc()
  const kept = api.file<Record<string, { scripts: Script[]; worlds: Record<string, World> }>>('extension-user-scripts.json', {})
  const entry = (extension: Electron.Extension): { scripts: Script[]; worlds: Record<string, World> } => (kept.data[extension.id] ??= { scripts: [], worlds: {} })
  const allowed = (extension: Electron.Extension): boolean => api.has(extension, 'userScripts')

  // The preload is in the profile's pages only while an extension actually has registered scripts or configured worlds
  // (e.g. uBlock Origin Lite declares the permission without registering any, so pages skip a blocking sendSync per frame).
  let preloaded = false
  const syncPreload = (): void => {
    const wanted = registered?.needed() || ses.extensions.getAllExtensions().some((ext) => {
      if (!allowed(ext)) return false
      const mine = kept.data[ext.id]
      return !!(mine && (mine.scripts.length || Object.keys(mine.worlds).length))
    })
    if (wanted === preloaded) return
    preloaded = wanted
    if (wanted) ses.registerPreloadScript({ id: PRELOAD_ID, type: 'frame', filePath: preloadPath('user-scripts') })
    else ses.unregisterPreloadScript(PRELOAD_ID)
  }

  const sources = (extension: Electron.Extension, list: Source[]): string[] =>
    list.map((source) => {
      if (typeof source.code === 'string') return source.code
      const file = source.file ? extensionFile(extension, source.file) : null
      if (!file) throw new Error(`Could not load file: '${source.file}'.`)
      return readFileSync(file, 'utf8')
    })
  const injection = (extension: Electron.Extension, script: Pick<Script, 'js' | 'world' | 'worldId' | 'runAt'>): Injection => {
    const world = script.world ?? 'USER_SCRIPT'
    const config = world === 'USER_SCRIPT' ? (kept.data[extension.id]?.worlds[script.worldId ?? ''] ?? {}) : {}
    return {
      ext: extension.id,
      world,
      worldNum: world === 'MAIN' ? 0 : worldNumber(extension.id, script.worldId),
      runAt: script.runAt ?? 'document_idle',
      code: sources(extension, script.js),
      messaging: !!config.messaging,
      ...(config.csp ? { csp: config.csp } : {}),
      name: `${extension.name} user scripts`
    }
  }
  const applies = (script: Script, url: string): boolean => {
    const included = matchesAny(script.matches ?? [], url) || (script.includeGlobs ?? []).some((glob) => globTest(glob)(url))
    return included && !matchesAny(script.excludeMatches ?? [], url) && !(script.excludeGlobs ?? []).some((glob) => globTest(glob)(url))
  }

  // -------------------------------------------------------------------------
  // Messaging from a script world to its extension
  // -------------------------------------------------------------------------

  const senderOf = (frame: WebFrameMain | null, wc: Electron.WebContents, extension: Electron.Extension): Json => {
    const url = frame?.url ?? wc.getURL()
    let origin = ''
    try {
      origin = new URL(url).origin
    } catch {
      // Left empty.
    }
    const tab = tabsApi.detailsFor(wc, extension)
    const document = frame ? documents.get(frameKey(frame)) : undefined
    return { id: extension.id, ...(tab ? { tab } : {}), frameId: frame && frame.parent ? frame.frameTreeNodeId : 0, url, origin, documentLifecycle: 'active', ...(document ? { openarcDocument: document } : {}) }
  }
  const messagingFor = (extensionId: string, frame: WebFrameMain | null): Electron.Extension => {
    const extension = api.extension(extensionId)
    const worlds = extension && allowed(extension) ? Object.values(kept.data[extensionId]?.worlds ?? {}) : []
    if (!extension || !worlds.some((w) => w.messaging) || !frame || !api.canAccess(extension, frame.url)) throw new Error(NO_RECEIVER)
    return extension
  }
  type Reply = { value: unknown } | { error: unknown }
  const replies = new Map<string, { extensionId: string; finish(reply?: Reply): void }>()
  // The other endpoint belongs to the document, including in subframes. Losing it closes the port without retaining
  // the frame or waiting for its whole WebContents to go away.
  const ports = new Map<string, { extensionId: string; channel: MessagePortMain; close(fromScript: boolean): void }>()
  const closeMessaging = (extensionId?: string): void => {
    for (const port of ports.values()) if (extensionId === undefined || port.extensionId === extensionId) port.close(false)
    for (const reply of replies.values()) if (extensionId === undefined || reply.extensionId === extensionId) reply.finish()
  }
  const unloaded = (_event: Electron.Event, extension: Electron.Extension): void => {
    closeMessaging(extension.id)
    syncPreload()
  }
  registered?.onChange(syncPreload)
  ses.extensions.on('extension-loaded', syncPreload)
  ses.extensions.on('extension-unloaded', unloaded)
  api.onForget((extensionId) => {
    closeMessaging(extensionId)
    if (!kept.data[extensionId]) return
    delete kept.data[extensionId]
    kept.save()
    syncPreload()
  })
  api.onDispose(() => {
    registries.delete(ses)
    closeMessaging()
    ses.extensions.off('extension-loaded', syncPreload)
    ses.extensions.off('extension-unloaded', unloaded)
    if (preloaded) ses.unregisterPreloadScript(PRELOAD_ID)
  })
  syncPreload()
  registries.set(ses, {
    scriptsFor: (url, top, event) => {
      const out: (Injection | RegisteredPlan)[] = registered?.plans(url, top, event) ?? []
      for (const extension of ses.extensions.getAllExtensions()) {
        const scripts = kept.data[extension.id]?.scripts
        if (!scripts?.length || !allowed(extension) || !api.canAccess(extension, url)) continue
        for (const script of scripts) {
          if ((!top && !script.allFrames) || !applies(script, url)) continue
          try {
            out.push(injection(extension, script))
          } catch (err) {
            console.warn(`User script ${script.id} of ${extension.name}: ${(err as Error).message}`)
          }
        }
      }
      return out
    },
    message: (event, extensionId, message) => {
      const extension = messagingFor(extensionId, event.senderFrame)
      if (!api.listening('runtime.onUserScriptMessage').includes(extensionId)) throw new Error(NO_RECEIVER)
      const token = `${++counter}`
      return new Promise((resolve, reject) => {
        const finish = (reply?: Reply): void => {
          if (!replies.delete(token)) return
          clearTimeout(timer)
          if (!reply) reject(new Error('The message port closed before a response was received.'))
          else if ('error' in reply) reject(reply.error)
          else resolve(reply.value ?? undefined)
        }
        const timer = setTimeout(finish, 5 * 60_000)
        replies.set(token, { extensionId, finish })
        try {
          api.send(extensionId, 'runtime.onUserScriptMessage', token, message, senderOf(event.senderFrame, event.sender, extension))
        } catch (error) {
          finish({ error })
        }
      })
    },
    connect: (event, extensionId, name, channel) => {
      let sender: Json
      try {
        const frame = event.senderFrame
        const extension = messagingFor(extensionId, frame)
        if (!api.listening('runtime.onUserScriptConnect').includes(extensionId)) throw new Error(NO_RECEIVER)
        sender = senderOf(frame, event.sender, extension)
      } catch {
        return disconnectScript(channel)
      }
      const portId = String(++counter)
      const receive = ({ data }: Electron.MessageEvent): void => api.send(extensionId, 'userScripts.portMessage', portId, data)
      const lost = (): void => close(true)
      const close = (fromScript: boolean): void => {
        if (!ports.delete(portId)) return
        channel.off('message', receive)
        channel.off('close', lost)
        if (fromScript) {
          channel.close()
          api.send(extensionId, 'userScripts.portDisconnected', portId)
        } else disconnectScript(channel)
      }
      ports.set(portId, { extensionId, channel, close })
      channel.on('message', receive)
      channel.once('close', lost)
      try {
        channel.start()
        api.send(extensionId, 'runtime.onUserScriptConnect', portId, name, sender)
      } catch {
        close(false)
      }
    }
  })
  api.handle('userScripts.reply', ({ extension }, token: string, value: unknown) => {
    const reply = replies.get(token)
    if (reply?.extensionId === extension.id) reply.finish({ value })
  })
  api.handle('userScripts.portPost', ({ extension }, portId: string, message: unknown) => {
    const port = ports.get(portId)
    if (!port || port.extensionId !== extension.id) throw new Error('Attempting to use a disconnected port object')
    try {
      port.channel.postMessage({ message })
    } catch {
      port.close(true)
    }
  })
  api.handle('userScripts.portDisconnect', ({ extension }, portId: string) => {
    const port = ports.get(portId)
    if (port?.extensionId === extension.id) port.close(false)
  })

  // -------------------------------------------------------------------------
  // The API
  // -------------------------------------------------------------------------

  const guard = (extension: Electron.Extension): void => {
    if (!allowed(extension)) throw new Error("The 'userScripts' API is only available to extensions with the 'userScripts' permission.")
  }
  const checked = (raw: Json, id: string, whole: boolean): Partial<Script> => {
    const out: Partial<Script> = {}
    for (const key of ['matches', 'excludeMatches', 'includeGlobs', 'excludeGlobs'] as const) {
      const list = strings(raw[key], key, id)
      if (!list) continue
      if (key === 'matches' || key === 'excludeMatches') {
        const bad = list.findIndex((pattern) => !patternTest(pattern))
        if (bad >= 0) throw new Error(`Script with ID '${id}' has invalid value for ${key}[${bad}]: Invalid match pattern '${list[bad]}'.`)
      }
      out[key] = list
    }
    if (raw.js !== undefined) {
      const js = raw.js as Source[]
      if (!Array.isArray(js) || !js.length) throw new Error(`User script with ID '${id}' must specify at least one js source.`)
      for (const source of js) if (!source || (typeof source.code === 'string') === (typeof source.file === 'string')) throw new Error(`User script with ID '${id}' must specify exactly one of 'code' or 'file' as a js source.`)
      out.js = js.map((source) => (typeof source.code === 'string' ? { code: source.code } : { file: source.file }))
    } else if (whole) throw new Error(`User script with ID '${id}' must specify at least one js source.`)
    if (raw.allFrames !== undefined) out.allFrames = !!raw.allFrames
    if (raw.runAt !== undefined) {
      if (!RUN_AT.includes(raw.runAt as string)) throw new Error(`Script with ID '${id}' has an invalid value for runAt.`)
      out.runAt = raw.runAt as Script['runAt']
    }
    if (raw.world !== undefined) {
      if (raw.world !== 'MAIN' && raw.world !== 'USER_SCRIPT') throw new Error(`Script with ID '${id}' has an invalid value for world.`)
      out.world = raw.world
    }
    if (raw.worldId !== undefined) {
      if (typeof raw.worldId !== 'string' || raw.worldId.startsWith('_')) throw new Error(`World IDs beginning with '_' are reserved.`)
      out.worldId = raw.worldId
    }
    return out
  }
  const scriptId = (raw: Json): string => {
    const id = raw?.id
    if (typeof id !== 'string' || !id) throw new Error('Script ID must not be empty.')
    if (id.startsWith('_')) throw new Error(`Script's ID '${id}' must not start with '_'.`)
    return id
  }
  const sound = (script: Script): Script => {
    if (script.world === 'MAIN' && script.worldId) throw new Error(`Script with ID '${script.id}' specifies a worldId for the MAIN world.`)
    if (!script.matches?.length && !script.includeGlobs?.length) throw new Error(`User script with ID '${script.id}' must specify 'matches' or 'includeGlobs'.`)
    return script
  }
  const described = (script: Script): Json => ({ ...script, allFrames: !!script.allFrames, runAt: script.runAt ?? 'document_idle', world: script.world ?? 'USER_SCRIPT' })

  api.handle('userScripts.register', ({ extension }, list: Json[] = []) => {
    guard(extension)
    const mine = entry(extension)
    const added: Script[] = []
    for (const raw of list) {
      const id = scriptId(raw)
      if ([...mine.scripts, ...added].some((s) => s.id === id)) throw new Error(`Duplicate script ID '${id}'`)
      added.push(sound({ id, js: [], ...checked(raw, id, true) }))
    }
    mine.scripts.push(...added)
    kept.save()
    syncPreload()
  })
  api.handle('userScripts.update', ({ extension }, list: Json[] = []) => {
    guard(extension)
    const mine = entry(extension)
    const next = [...mine.scripts]
    for (const raw of list) {
      const id = scriptId(raw)
      const at = next.findIndex((s) => s.id === id)
      if (at < 0) throw new Error(`Script with ID '${id}' does not exist or is not fully registered`)
      next[at] = sound({ ...next[at], ...checked(raw, id, false) })
    }
    mine.scripts = next
    kept.save()
  })
  const wantedIds = (filter: { ids?: unknown } | undefined): string[] | undefined => (Array.isArray(filter?.ids) ? (filter!.ids as unknown[]).map(String) : undefined)
  api.handle('userScripts.unregister', ({ extension }, filter?: { ids?: string[] }) => {
    guard(extension)
    const mine = entry(extension)
    const ids = wantedIds(filter)
    const missing = ids?.find((id) => !mine.scripts.some((s) => s.id === id))
    if (missing !== undefined) throw new Error(`Nonexistent script ID '${missing}'`)
    mine.scripts = ids ? mine.scripts.filter((s) => !ids.includes(s.id)) : []
    kept.save()
    syncPreload()
  })
  api.handle('userScripts.getScripts', ({ extension }, filter?: { ids?: string[] }) => {
    guard(extension)
    const ids = wantedIds(filter)
    return entry(extension).scripts.filter((s) => !ids || ids.includes(s.id)).map(described)
  })
  api.handle('userScripts.configureWorld', ({ extension }, properties: World = {}) => {
    guard(extension)
    if (properties.worldId !== undefined && (typeof properties.worldId !== 'string' || !properties.worldId || properties.worldId.startsWith('_'))) throw new Error(`World IDs beginning with '_' are reserved.`)
    const mine = entry(extension)
    if (properties.worldId && !mine.worlds[properties.worldId] && Object.keys(mine.worlds).length >= 100) throw new Error('You may only configure 100 individual user script worlds.')
    mine.worlds[properties.worldId ?? ''] = {
      ...(properties.worldId ? { worldId: properties.worldId } : {}),
      ...(typeof properties.csp === 'string' ? { csp: properties.csp } : {}),
      ...(typeof properties.messaging === 'boolean' ? { messaging: properties.messaging } : {})
    }
    kept.save()
    syncPreload()
  })
  api.handle('userScripts.getWorldConfigurations', ({ extension }) => {
    guard(extension)
    return Object.values(entry(extension).worlds)
  })
  api.handle('userScripts.resetWorldConfiguration', ({ extension }, worldId?: string) => {
    guard(extension)
    delete entry(extension).worlds[worldId ?? '']
    kept.save()
    syncPreload()
  })

  api.handle('userScripts.execute', async ({ extension }, details: { target?: { tabId?: number; frameIds?: number[]; documentIds?: string[]; allFrames?: boolean }; js?: Source[]; world?: 'MAIN' | 'USER_SCRIPT'; worldId?: string } = {}) => {
    guard(extension)
    const target = details.target
    if (typeof target?.tabId !== 'number') throw new Error("Missing required property 'target.tabId'.")
    if (target.allFrames && target.frameIds?.length) throw new Error("Cannot specify both 'allFrames' and 'frameIds'.")
    if (target.documentIds?.length) throw new Error('OpenArc cannot address a document by its id here; use frameIds.')
    const wc = tabs.ensureView(tabsApi.tab(target.tabId).id).webContents
    if (wc.isDestroyed() || wc.session !== ses) throw new Error(`No tab with id: ${target.tabId}.`)
    const item = injection(extension, { js: checked({ js: details.js }, 'execute', true).js!, world: details.world, worldId: details.worldId })
    const idOf = (frame: WebFrameMain): number => (frame.parent ? frame.frameTreeNodeId : 0)
    const all = wc.mainFrame.framesInSubtree
    const frames = target.allFrames ? all : target.frameIds?.length ? target.frameIds.map((id) => all.find((frame) => idOf(frame) === id)) : [wc.mainFrame]
    const missing = frames.findIndex((frame) => !frame)
    if (missing >= 0) throw new Error(`No frame with id ${target.frameIds![missing]} in tab with id ${target.tabId}`)
    for (const frame of frames as WebFrameMain[]) {
      if (!api.canAccess(extension, frame.url)) {
        if (target.allFrames && frame.parent) continue
        throw new Error('Cannot access contents of the page. Extension manifest must request permission to access the respective host.')
      }
    }
    return Promise.all(
      (frames as WebFrameMain[])
        .filter((frame) => api.canAccess(extension, frame.url))
        .map(async (frame) => {
          const frameId = idOf(frame)
          try {
            let result: unknown
            if (reachable.has(frameKey(frame))) {
              const token = `${++counter}`
              const outcome = await new Promise<{ result?: unknown; error?: string }>((resolve) => {
                const timer = setTimeout(() => {
                  runs.delete(token)
                  resolve({ error: 'The script did not finish.' })
                }, 30_000)
                runs.set(token, (value) => {
                  clearTimeout(timer)
                  resolve(value)
                })
                frame.send('openarc-user-script-run', token, item)
              })
              if (outcome.error) throw new Error(outcome.error)
              result = outcome.result
            } else if (item.world === 'MAIN') {
              for (const code of item.code) result = await frame.executeJavaScript(code)
            } else if (!frame.parent) {
              result = await wc.executeJavaScriptInIsolatedWorld(item.worldNum, item.code.map((code) => ({ code })))
            } else throw new Error('This frame was opened before the extension could run user scripts; reload the page.')
            return { frameId, ...(result === undefined ? {} : { result }) }
          } catch (err) {
            return { frameId, error: (err as Error).message }
          }
        })
    )
  })
}
