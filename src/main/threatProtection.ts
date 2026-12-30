import { app, session, type Session } from 'electron'
import { randomUUID } from 'node:crypto'
import type { ThreatListAction, ThreatListStatus } from '@shared/types'
import { SafeBrowsingClient } from './googleSafeBrowsing'
import { proxyConfig, sessionOverrides } from './browserSettings'
import { pushNetworkReady, watchPushNetwork } from './pushNetwork'
import { store } from './store'
import { manageThreatList, notifyThreatList } from './threatList'

const isolated = ['oa-isolated-test', 'use-mock-keychain', 'oa-visible-test'].some(flag => app.commandLine.hasSwitch(flag))
const key = isolated ? '' : process.env.OPENARC_SAFE_BROWSING_API_KEY?.trim() ?? ''
// Never export this key to child processes, web content, state or diagnostic URLs.
delete process.env.OPENARC_SAFE_BROWSING_API_KEY
const automatic = (): boolean => !isolated && store.state.settings.threatListAutomatic !== false
const google = (): boolean => !!key && store.state.settings.googleHashLookups === true
const transports = new WeakMap<Session, { network: Session; config?: string; ready?: Promise<void> }>()
const clients = new Map<Session, SafeBrowsingClient>()
let listFailed = false
let googleFailed = false

// Keep the API key and results out of profile extensions, webRequest observers and service workers.
// Mirror the source profile's committed proxy including any extension override.
export async function transport(ses: Session): Promise<Session> {
  if (!pushNetworkReady(ses) || !ses.isPersistent()) throw Error('Network unavailable')
  if (isolated) return ses
  let info = transports.get(ses)
  if (!info) {
    info = { network: session.fromPartition('threats-' + randomUUID(), { cache: false }) }
    transports.set(ses, info)
  }
  const config = sessionOverrides(ses).proxy ?? proxyConfig(store.state.settings.proxy)
  const token = JSON.stringify(config)
  if (!info.ready || info.config !== token) {
    const network = info.network
    const prior = info.ready
    info.config = token
    info.ready = (async () => {
      if (prior) await prior.catch(() => undefined)
      await network.setProxy(config)
      if (prior) await network.closeAllConnections()
    })()
  }
  const ready = info.ready
  try {
    await ready
  } catch {
    if (info.ready === ready) info.ready = undefined
    throw Error('Network unavailable')
  }
  if (info.ready !== ready || !pushNetworkReady(ses)) throw Error('Network changed')
  return info.network
}

export function googleThreat(ses: Session, url: string): Promise<boolean> | undefined {
  if (!google() || !ses.isPersistent() || !pushNetworkReady(ses)) return
  let client = clients.get(ses)
  if (!client) {
    client = new SafeBrowsingClient(async (target, options) => {
      const network = await transport(ses)
      if (!google() || options.signal?.aborted) throw Error('Lookup cancelled')
      return network.fetch(target, { ...options, bypassCustomProtocolHandlers: true })
    }, key, failed => {
      if (googleFailed === failed) return
      googleFailed = failed
      notifyThreatList()
    })
    clients.set(ses, client)
  }
  return client.unsafe(url)
}

function stopLookups(ses: Session): void {
  clients.get(ses)?.close()
  clients.delete(ses)
}

const interval = 8 * 3600_000
let retryAt = 0
let defaultSession: Session | undefined
let updating = false

async function scheduledRefresh(): Promise<void> {
  const ses = defaultSession
  if (!ses || !automatic() || !pushNetworkReady(ses) || updating || Date.now() < retryAt) return
  updating = true
  try {
    const status = await manageThreatList(ses, 'status')
    if (status.pending || Date.now() - status.published < interval) return
    const network = await transport(ses)
    if (!automatic() || defaultSession !== ses) return
    await manageThreatList(ses, 'refresh', network)
    retryAt = Date.now() + interval
    listFailed = false
  } catch {
    retryAt = Date.now() + 30 * 60_000
    listFailed = true
  } finally {
    updating = false
    notifyThreatList()
  }
}

export function watchProtection(ses: Session, profile?: string): () => void {
  if (!profile || isolated) return () => {}
  const isDefault = profile === 'default'
  if (isDefault) defaultSession = ses
  const timer = isDefault ? setInterval(() => void scheduledRefresh(), 15 * 60_000).unref() : undefined
  const stop = watchPushNetwork(ses, ready => {
    if (!ready) stopLookups(ses)
    else if (isDefault) void scheduledRefresh()
  })
  if (isDefault) void scheduledRefresh()
  return () => {
    stop()
    stopLookups(ses)
    if (timer) clearInterval(timer)
    if (defaultSession === ses) defaultSession = undefined
  }
}

export async function protectionSettings(ses: Session, action: ThreatListAction): Promise<ThreatListStatus> {
  if (action !== 'status' && !ses.isPersistent()) throw Error('Use a regular window')
  const status = await manageThreatList(ses, 'status')
  if (action !== 'status') {
    if (status.pending) throw Error('Update in progress')
    if (action === 'refresh') {
      await manageThreatList(ses, action, await transport(ses))
      retryAt = Date.now() + interval
      listFailed = false
    } else if (action === 'remove') {
      await manageThreatList(ses, action)
      store.update(state => { state.settings.threatListAutomatic = false })
      listFailed = false
    } else if (!isolated && (action === 'auto' || action === 'manual')) {
      store.update(state => { state.settings.threatListAutomatic = action === 'auto' })
      retryAt = 0
      if (action === 'auto') void scheduledRefresh()
    } else if (key && (action === 'googleOn' || action === 'googleOff')) {
      store.update(state => { state.settings.googleHashLookups = action === 'googleOn' })
      if (action === 'googleOff') for (const s of clients.keys()) stopLookups(s)
      googleFailed = false
    } else throw Error('Unknown or unavailable protection setting')
    notifyThreatList()
    return protectionSettings(ses, 'status')
  }
  return { ...status, automatic: automatic(), automaticAvailable: !isolated, listFailed, googleAvailable: !!key, googleEnabled: google(), googleFailed }
}
