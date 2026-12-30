import { once } from 'node:events'
import { setTimeout as wait } from 'node:timers/promises'
import { commandChannel } from './ext-conformance/debugger.mjs'

export async function until(label, read, limit = 10000) {
  const deadline = performance.now() + limit
  do {
    const result = await read()
    if (result) return result
    await wait(100)
  } while (performance.now() < deadline)
  throw Error('Timed out waiting for ' + label)
}

export async function inspectPage(instance, sockets, matches, visible = false) {
  const ws = await until('document target', async () => {
    const { targets, connect } = await instance.inspect()
    const target = targets.find(t => t.type === 'page' && matches(t.url))
    if (target) return connect(target)
  }, 45000)
  sockets.push(ws)
  const { send, got, close } = commandChannel(text => ws.send(text))
  ws.onmessage = event => got(event.data)
  ws.onclose = close
  await once(ws, 'open', { signal: AbortSignal.timeout(5000) })
  const evaluate = async expression => {
    const result = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true })
    if (result.exceptionDetails) {
      const error = result.exceptionDetails.exception
      const reason = visible ? error?.description?.split('\n')[0] : error?.className
      throw Error('Evaluation failed in the isolated document' + (reason ? ' (' + reason + ')' : ''))
    }
    return result.result.value
  }
  return { send, evaluate }
}
