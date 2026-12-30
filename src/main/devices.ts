import { webContents as allWebContents, type Session, type WebContents, type WebFrameMain } from 'electron'
import type { DeviceKind } from '@shared/types'
import { permissionBlockedByDefault } from './browserSettings'
import { livePermissionFrame, watchPermissionSource } from './permissionSource'
import { getSitePermissions, setSitePermission, watchRules } from './profiles'
import { uid } from './store'
import { tabs } from './tabs'
import { windows, type BrowserWindowController } from './windows'

/**
 * Chrome's device chooser for Web Bluetooth, WebHID, Web Serial and WebUSB. Electron cancels these requests
 * unless the app lists the devices itself; the overlay shows the list (updated as devices come and go) and
 * the picked device is remembered per site, like Chrome's device permissions.
 */

interface ChooserDevice {
  id: string
  name: string
  hint?: string
  /** Stable key for the remembered permission (vendor/product/serial), not the per-session id. */
  key?: string
}

interface Chooser {
  kind: DeviceKind
  wc: WebContents
  tabId: string
  win: BrowserWindowController
  frame: WebFrameMain
  origin: string
  devices: (ChooserDevice & { token: string })[]
  respond: (deviceId: string | null) => void
}

const choosers = new Map<string, Chooser>()

const permissionKey = (kind: DeviceKind, key: string): string => `device:${kind}:${key}`

function current(chooser: Chooser): boolean {
  const { wc, win, frame, origin, tabId } = chooser
  if (wc.isDestroyed() || permissionBlockedByDefault(chooser.kind, wc.session) || win.win.isDestroyed() || !livePermissionFrame(wc, frame) || frame.origin !== origin) return false
  // Peek temporarily detaches its page while a chooser owns the overlay.
  return tabs.tabForWebContents(wc)?.id === tabId && tabs.view(tabId)?.webContents === wc && windows.forTab(tabId) === win && win.canPromptFor(tabId)
}

/** An unplugged port can return with the same native ID before the renderer sees the removal. */
function choices(devices: ChooserDevice[], previous: Chooser['devices'] = []): Chooser['devices'] {
  const before = new Map(previous.map(d => [d.id, d]))
  const unique = new Map(devices.map(d => [d.id, d]))
  return [...unique.values()].map(device => {
    const old = before.get(device.id)
    const token = old && old.key === device.key ? old.token : uid()
    return { ...device, token }
  })
}

function show(requestId: string): void {
  const chooser = choosers.get(requestId)
  if (!chooser) return
  try {
    if (!current(chooser)) return cancel(requestId, chooser)
    const counts = new Map<string, number>()
    for (const { name } of chooser.devices) counts.set(name, (counts.get(name) ?? 0) + 1)
    const labels = new Set<string>()
    const devices = chooser.devices.map(({ token, name, hint }, index) => {
      let label = counts.get(name) === 1 ? name : `${name} (${hint || index + 1})`
      if (labels.has(label)) label += ' · ' + (index + 1)
      labels.add(label)
      return { id: token, name: label }
    })
    chooser.win.openOverlay({ kind: 'deviceChooser', tabId: chooser.tabId, chooser: { requestId, origin: chooser.origin, kind: chooser.kind, devices } })
  } catch {
    cancel(requestId, chooser)
  }
}

function open(kind: DeviceKind, wc: WebContents, devices: ChooserDevice[], reply: Chooser['respond'], frame?: WebFrameMain): string | null {
  if (wc.isDestroyed() || wc.isCrashed() || permissionBlockedByDefault(kind, wc.session)) {
    reply(null)
    return null
  }
  frame ??= wc.mainFrame
  const tab = tabs.tabForWebContents(wc)
  const win = tab && windows.forTab(tab.id)
  const origin = !frame.isDestroyed() && !frame.detached && frame.origin
  if (!tab || !win || !origin || origin === 'null') {
    reply(null)
    return null
  }
  const requestId = uid()
  // tabs.ts already cancels the whole page on main-frame navigation.
  const stop = frame !== wc.mainFrame ? watchPermissionSource(wc, frame, () => cancel(requestId, chooser)) : undefined
  const stopRules = watchRules(wc.session, () => {
    if (permissionBlockedByDefault(kind, wc.session)) cancel(requestId, chooser)
  })
  const chooser: Chooser = {
    kind, wc, win, tabId: tab.id, frame, origin, devices: choices(devices),
    respond(id) {
      stop?.()
      stopRules()
      try {
        reply(id)
      } catch {
        // The requesting frame may already be gone. Electron's callback is single-use.
      }
    }
  }
  choosers.set(requestId, chooser)
  show(requestId)
  return choosers.has(requestId) ? requestId : null
}

function update(kind: DeviceKind, wc: WebContents | null | undefined, change: ChooserDevice | string, frame?: WebFrameMain | null): void {
  const owners = [...choosers].filter(([, c]) => c.kind === kind && c.wc === wc && (!frame || c.frame === frame))
  // USB and serial events lack a frame. Never copy a new candidate into another request's filtered list.
  if (typeof change !== 'string' && owners.length !== 1) return
  for (const [requestId, chooser] of owners) {
    const list = typeof change === 'string' ? chooser.devices.filter(d => d.id !== change) : [...chooser.devices, change]
    chooser.devices = choices(list, chooser.devices)
    show(requestId)
  }
}

export function respondToDeviceChooser(requestId: string, deviceId: string | null): void {
  respond(requestId, deviceId)
}

function respond(requestId: string, deviceId: string | null): void {
  const chooser = choosers.get(requestId)
  if (!chooser) return
  choosers.delete(requestId)
  let selected: string | null = null
  try {
    if (!deviceId || !current(chooser) || !chooser.win.showingRequest('deviceChooser', requestId) ||
        !chooser.win.win.isVisible() || chooser.win.win.isMinimized()) return
    const device = chooser.devices.find(d => d.token === deviceId)
    if (!device) return
    if (device.key) setSitePermission(chooser.origin, permissionKey(chooser.kind, device.key), 'allow', chooser.wc.session)
    selected = device.id
  } catch {
    // A failed permission save must still settle the request and release its watchers.
  } finally {
    chooser.respond(selected)
  }
}

// Without a serial number the key would grant every device of the same model.
function deviceKey(device: Electron.HIDDevice | Electron.SerialPort | Electron.USBDevice): string | undefined {
  if (!device.vendorId?.toString().trim() || !device.productId?.toString().trim() || !device.serialNumber?.trim()) return
  return `${device.vendorId}:${device.productId}:${device.serialNumber}`
}

const hidDevice = (d: Electron.HIDDevice): ChooserDevice => ({ id: d.deviceId, name: d.name || `HID device (${d.vendorId}:${d.productId})`, hint: d.serialNumber?.slice(-6), key: deviceKey(d) })
const usbDevice = (d: Electron.USBDevice): ChooserDevice => ({ id: d.deviceId, name: d.productName || d.manufacturerName || `USB device (${d.vendorId}:${d.productId})`, hint: d.serialNumber?.slice(-6), key: deviceKey(d) })
const serialPort = (p: Electron.SerialPort): ChooserDevice => ({ id: p.portId, name: p.displayName || p.portName, hint: p.portName, key: deviceKey(p) })

const frameContents = (frame: WebFrameMain | null | undefined): WebContents | undefined => (frame && !frame.isDestroyed() && !frame.detached ? allWebContents.fromFrame(frame) : undefined)

export function setupDeviceChoosers(ses: Session): void {
  ses.setDevicePermissionHandler(({ origin, deviceType, device }) => {
    if (permissionBlockedByDefault(deviceType, ses)) return false
    const key = deviceKey(device)
    return !!key && getSitePermissions(origin.replace(/\/$/, ''), ses)[permissionKey(deviceType, key)] === 'allow'
  })

  function revoke(origin: string | undefined, kind: DeviceKind, key?: string): void {
    if (origin && key) setSitePermission(origin.replace(/\/$/, ''), permissionKey(kind, key), 'ask', ses)
  }
  ses.on('hid-device-revoked', (_e, { origin, device }) => revoke(origin, 'hid', deviceKey(device)))
  ses.on('usb-device-revoked', (_e, { origin, device }) => revoke(origin, 'usb', deviceKey(device)))
  ses.on('serial-port-revoked', (_e, { origin, port }) => revoke(origin, 'serial', deviceKey(port)))

  ses.on('select-hid-device', (event, details, callback) => {
    event.preventDefault()
    const wc = frameContents(details.frame)
    if (!wc || wc.session !== ses || !details.frame) return callback(null)
    open('hid', wc, details.deviceList.map(hidDevice), (id) => callback(id), details.frame)
  })
  ses.on('hid-device-added', (_e, { frame, device }) => update('hid', frameContents(frame), hidDevice(device), frame))
  ses.on('hid-device-removed', (_e, { frame, device }) => update('hid', frameContents(frame), device.deviceId, frame))

  ses.on('select-usb-device', (event, details, callback) => {
    event.preventDefault()
    const wc = frameContents(details.frame)
    if (!wc || wc.session !== ses || !details.frame) return callback()
    open('usb', wc, details.deviceList.map(usbDevice), (id) => callback(id ?? undefined), details.frame)
  })
  ses.on('usb-device-added', (_e, device, wc) => update('usb', wc, usbDevice(device)))
  ses.on('usb-device-removed', (_e, device, wc) => update('usb', wc, device.deviceId))

  ses.on('select-serial-port', (event, portList, wc, callback) => {
    event.preventDefault()
    if (wc.isDestroyed() || wc.session !== ses) return callback('')
    open('serial', wc, portList.map(serialPort), (id) => callback(id ?? ''))
  })
  ses.on('serial-port-added', (_e, port, wc) => update('serial', wc, serialPort(port)))
  ses.on('serial-port-removed', (_e, port, wc) => update('serial', wc, port.portId))
}

/** Web Bluetooth reports devices repeatedly while scanning, always with the same callback. */
export function setupBluetoothChooser(wc: WebContents): void {
  let requestId: string | null = null
  wc.on('select-bluetooth-device', (event, deviceList, callback) => {
    event.preventDefault()
    const devices = deviceList.map((d) => ({ id: d.deviceId, name: d.deviceName || 'Unknown device', hint: d.deviceId.slice(-5) }))
    const existing = requestId ? choosers.get(requestId) : undefined
    if (existing) {
      if (!current(existing)) return cancel(requestId!, existing)
      if (devices.length === existing.devices.length && devices.every((d, i) => d.id === existing.devices[i].id && d.name === existing.devices[i].name)) return
      existing.devices = choices(devices, existing.devices)
      show(requestId!)
      return
    }
    requestId = open('bluetooth', wc, devices, (id) => {
      requestId = null
      callback(id ?? '')
    })
  })
}

function cancel(requestId: string, chooser: Chooser): void {
  respond(requestId, null)
  if (!chooser.win.win.isDestroyed()) chooser.win.dismissRequest(requestId)
}

export function cancelDeviceChoosers(wc: WebContents): void {
  for (const [id, chooser] of choosers) if (chooser.wc === wc) cancel(id, chooser)
}
