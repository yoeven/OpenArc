import { execFileSync } from 'node:child_process'
import { assertPortOwner, assertTestDebugger, testProcess } from '../test-profile.mjs'
import { chromeDebuggerProfile, requireFixture } from './fixture.mjs'

function chromeTarget(port, kind) {
  if (!/^[1-9]\d{3,4}$/.test(String(port)) || Number(port) <= 1024 || Number(port) >= 65536) throw Error('Invalid Chrome port')
  const owner = execFileSync('/usr/sbin/lsof', ['-nP', '-t', '-iTCP:' + port, '-sTCP:LISTEN'], { encoding: 'utf8' }).trim()
  const pid = Number(owner)
  if (!Number.isSafeInteger(pid) || pid <= 1) throw Error('Expected a single Chrome listener')
  const command = execFileSync('/bin/ps', ['-ww', '-p', owner, '-o', 'command='], { encoding: 'utf8' })
  return { pid, profile: chromeDebuggerProfile(command, port, kind) }
}

function client(pid, port) {
  return {
    async request(path = 'list', method = 'GET') {
      assertPortOwner(pid, port)
      const response = await fetch('http://127.0.0.1:' + port + '/json/' + path, { method, redirect: 'error' })
      if (!response.ok) throw Error('Debugger request failed for ' + path)
      return response
    },
    async list() {
      return (await this.request()).json()
    },
    connect(url) {
      if (new URL(url).origin !== 'ws://127.0.0.1:' + port) throw Error('Unexpected debugger endpoint')
      assertPortOwner(pid, port)
      return new WebSocket(url)
    }
  }
}

export function fixtureDebugger(port, kind, { inspect, chrome, profile } = {}) {
  const useChrome = chrome ?? !testProcess({ cdp: port })
  const target = useChrome ? chromeTarget(port, kind) : assertTestDebugger(port)
  if (profile && target.profile !== profile) throw Error('Mismatched extension profile')
  if (!useChrome) requireFixture(target.profile, kind)
  if (inspect !== undefined && (useChrome || assertTestDebugger(inspect, true).pid !== target.pid)) throw Error('Expected both ports on one isolated OpenArc process')
  return { chrome: useChrome, cdp: client(target.pid, port), main: inspect === undefined ? undefined : client(target.pid, inspect) }
}

// A single debugger connection multiplexes commands sent to several targets.
export function commandChannel(write) {
  const pending = new Map()
  let next = 0
  let closed = false
  const got = text => {
    const message = JSON.parse(text)
    pending.get(message.id)?.(message)
  }
  const close = () => {
    closed = true
    for (const finish of pending.values()) finish({ error: { message: 'Disconnected' } })
  }
  const send = (method, params = {}, sessionId, timeout = 30000) => new Promise((resolve, reject) => {
    if (closed) return reject(new Error('Disconnected'))
    const id = ++next
    const finish = ({ result, error }) => {
      clearTimeout(timer)
      pending.delete(id)
      if (error) reject(new Error(`${method}: ${error.message}`))
      else resolve(result)
    }
    const timer = setTimeout(() => {
      const name = params.expression?.match(/^oa[A-Za-z]+/)?.[0]
      finish({ error: { message: (name ? name + ' ' : '') + 'timed out' } })
    }, timeout)
    pending.set(id, finish)
    try {
      write(JSON.stringify({ id, method, params, sessionId }))
    } catch (error) {
      finish({ error })
    }
  })
  return { got, close, send }
}
