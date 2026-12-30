#!/usr/bin/env node
import { spawnSync } from 'node:child_process'
import { createInterface } from 'node:readline'

const actions = {
  list: [], open: ['url'], little: ['url'], 'new-window': [], raise: ['window'], 'close-window': ['window'],
  'set-location': ['tab', 'location'], focus: ['space'], select: ['tab'], close: ['tab'], pin: ['tab'], unpin: ['tab'], move: ['tab', 'space'],
  split: ['tab', 'withTab'], unsplit: ['tab'], navigate: ['tab', 'url'], back: ['tab'], forward: ['tab'], reload: ['tab'], stop: ['tab']
}
const sides = ['left', 'right', 'top', 'bottom']
const help = `Usage: node scripts/openarc.mjs ACTION [ARGUMENTS] [--window ID] [--space ID] [--background] [--location LOCATION]
       node scripts/openarc.mjs mcp
${Object.entries(actions).map(([name, args]) => name === 'new-window' ? '  new-window [url]' : '  ' + [name, ...args.map(a => '<' + a + '>')].join(' ')).join('\n')}
Run list for IDs. Only open accepts --space, --background and --location. Locations are topApp, pinned and unpinned. Open and focus prefer a window already showing the requested Space. Tab actions prefer a window showing the tab. Set --window to choose a particular copy or to address a Little OpenArc tab.
For open, use --position beginning|end, --before TAB_ID or --after TAB_ID. A neighboring tab determines the Space, section and folder.
For split, use --side left|right|top|bottom to place the second tab. Existing groups accept only sides along their current axis.
Use --background to open without interrupting an edit. An open without a window or neighbor may use a new window while editing.`

export function parse(argv) {
  const [action, ...rest] = argv
  if (!Object.hasOwn(actions, action)) throw Error(help)
  const request = { action }
  const keys = action === 'new-window' ? ['url'] : [...actions[action]]
  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i]
    if (arg === '--background' && !request.background) request.background = true
    else if (action === 'split' && arg === '--side') {
      if (request.side || !sides.includes(rest[i + 1])) throw Error(help)
      request.side = rest[++i]
    } else if (action === 'open' && ['--before', '--after', '--position'].includes(arg)) {
      const value = rest[++i]
      if (request.position || !value || value.startsWith('--')) throw Error(help)
      if (arg === '--position') {
        if (!['beginning', 'end'].includes(value)) throw Error(help)
        request.position = value
      } else {
        request.position = arg.slice(2)
        request.relativeTo = value
      }
    } else if (arg === '--window' || arg === '--space' || arg === '--location' && action === 'open') {
      if (Object.hasOwn(request, arg.slice(2)) || !rest[i + 1] || rest[i + 1].startsWith('--')) throw Error(help)
      request[arg.slice(2)] = rest[++i]
    } else if (keys.length && !arg.startsWith('--') && !Object.hasOwn(request, keys[0])) request[keys.shift()] = arg
    else throw Error(help)
  }
  return request
}

export function perform(request, run = spawnSync) {
  const action = request?.action
  if (!Object.hasOwn(actions, action) || typeof action !== 'string') throw Error('Unknown action')
  const allowed = ['action', ...actions[action]]
  if (action === 'open') allowed.push('background', 'space', 'location', 'position', 'relativeTo')
  if (action === 'split') allowed.push('side')
  if (action === 'new-window') allowed.push('url')
  if (!['list', 'new-window', 'little'].includes(action)) allowed.push('window')
  if (Object.keys(request).some(k => !allowed.includes(k)) || actions[action].some(k => !request[k])) throw Error('Invalid action parameters')
  if (request.location !== undefined && !['pinned', 'unpinned', 'topApp'].includes(request.location)) throw Error('Invalid location')
  if (request.side !== undefined && !sides.includes(request.side)) throw Error('Invalid split side')
  if (request.position !== undefined && !['beginning', 'end', 'before', 'after'].includes(request.position)) throw Error('Invalid position')
  if (['before', 'after'].includes(request.position) !== !!request.relativeTo) throw Error('Invalid relative tab')
  for (const [key, value] of Object.entries(request)) {
    if (key === 'background' ? typeof value !== 'boolean' : typeof value !== 'string' || !value || value.length > 32768) throw Error('Invalid parameter')
  }
  // Match the browser's webAddress check before launching an app or asking for consent.
  if (request.url !== undefined) {
    const url = URL.parse(request.url)
    if (!url || !['http:', 'https:'].includes(url.protocol) || url.username || url.password || /[\u0000-\u001f]/.test(request.url)) {
      throw Error('Use an HTTP or HTTPS address without embedded credentials or control characters.')
    }
  }
  // Keep URLs out of the script source and the child process command line.
  const source = `use framework "Foundation"
set input to current application's NSFileHandle's fileHandleWithStandardInput()'s readDataToEndOfFile()
set payload to (current application's NSString's alloc()'s initWithData:input encoding:4) as text
tell application id "com.openarc.browser" to return «event OArcRqst» payload`
  const child = run('/usr/bin/osascript', ['-e', source], { input: JSON.stringify(request), encoding: 'utf8', maxBuffer: 16 << 20, timeout: 30000 })
  if (child.status !== 0) {
    // An Apple event can still complete after its sender stops waiting.
    const code = /\((-\d+)\)\s*$/.exec(child.stderr ?? '')?.[1]
    if (child.error?.code === 'ETIMEDOUT' || code === '-1712') throw Error('OpenArc timed out. Check the browser and any macOS Automation prompt before retrying. The action may have completed.')
    if (code === '-1743') throw Error('macOS Automation permission was denied. Check the sending app under Privacy & Security → Automation.')
    if (code === '-1744') throw Error('macOS Automation consent is required. Run list from the same app in an interactive session to request access to OpenArc.')
    if (code === '-1708') throw Error('OpenArc rejected the request. Check the target, pending edits or prompts, and app version.')
    throw Error('OpenArc request failed. Check the target, pending edits or prompts, app version and macOS Automation permission.')
  }
  try {
    return JSON.parse(child.stdout)
  } catch {
    throw Error('OpenArc returned an invalid reply. Check the browser before retrying.')
  }
}

const schema = { type: 'object', additionalProperties: false, required: ['action'], properties: {
  action: { type: 'string', enum: Object.keys(actions) }, window: { type: 'string' }, tab: { type: 'string' },
  side: { type: 'string', enum: sides, description: 'Optional edge for withTab in a split. Use the existing axis when adding a pane to a group.' },
  position: { type: 'string', enum: ['beginning', 'end', 'before', 'after'] }, relativeTo: { type: 'string', description: 'Tab ID required only for before and after. Inherits the tab’s Space, section and folder.' },
  location: { type: 'string', enum: ['pinned', 'unpinned', 'topApp'] }, withTab: { type: 'string' }, space: { type: 'string' }, url: { type: 'string' }, background: { type: 'boolean' }
} }

export function createSession(call = perform) {
  const used = new Set()
  return message => respond(message, call, used)
}

export function respond(message, call = perform, used) {
  const error = (id, code, message) => ({ jsonrpc: '2.0', id, error: { code, message } })
  const invalid = () => error(null, -32600, 'Invalid Request')
  if (message?.jsonrpc !== '2.0') return invalid()
  const { method, id, params } = message
  if ('result' in message || 'error' in message) return method === undefined ? undefined : invalid()
  if (typeof method !== 'string') return invalid()
  if (id === undefined) return
  if (typeof id !== 'string' && !Number.isSafeInteger(id)) return invalid()
  // Reserve the ID before dispatch. A timeout can still mean the action ran.
  if (used?.has(id)) return error(id, -32600, 'Request ID already used in this session')
  used?.add(id)
  const record = value => !!value && typeof value === 'object' && !Array.isArray(value)
  if (params !== undefined && !record(params)) return error(id, -32602, 'Invalid params')
  const reply = result => ({ jsonrpc: '2.0', id, result })
  if (method === 'initialize') return reply({
    protocolVersion: '2025-06-18', serverInfo: { name: 'openarc', version: '1.0.0' }, capabilities: { tools: {} }
  })
  if (method === 'ping') return reply({})
  if (method === 'tools/list') return reply({ tools: [{
    name: 'openarc', description: 'Control OpenArc. Use list for IDs. Open takes a URL and optional location and position. Set-location takes tab and location (topApp for Favorites, pinned, unpinned for Today). Use space for focus and tab for tab actions. Move takes tab and destination space. Split takes tab and withTab. Navigate takes tab and URL. Tab actions prefer a window showing the tab. Specify window for a particular copy, Little OpenArc tabs, raise and close-window. An open without a window or neighbor can use a new window while editing. Set background to true to leave the selection alone. Private windows are unavailable.',
    inputSchema: schema
  }] })
  if (method === 'tools/call') {
    if (params?.name !== 'openarc' || !record(params.arguments)) return error(id, -32602, 'Invalid tool or arguments')
    try {
      return reply({ content: [{ type: 'text', text: JSON.stringify(call(params.arguments)) }] })
    } catch (error) {
      return reply({ isError: true, content: [{ type: 'text', text: error.message }] })
    }
  }
  return error(id, -32601, 'Unknown method')
}

if (import.meta.main) {
  if (process.argv[2] === 'mcp') {
    const session = createSession()
    for await (const line of createInterface({ input: process.stdin })) {
      try {
        const reply = session(JSON.parse(line))
        if (reply) console.log(JSON.stringify(reply))
      } catch {
        console.log(JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }))
      }
    }
  } else if (!process.argv[2] || process.argv[2] === '--help') console.log(help)
  else {
    try {
      console.log(JSON.stringify(perform(parse(process.argv.slice(2))), null, 2))
    } catch (error) {
      console.error(error.message)
      process.exitCode = 1
    }
  }
}
