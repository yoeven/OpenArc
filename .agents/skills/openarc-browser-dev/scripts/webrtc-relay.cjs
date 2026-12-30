// Only candidate-free descriptions and two host candidates with rewritten UDP ports cross tabs.
module.exports = async (req, candidates, forwarded) => {
  const assert = req('node:assert/strict')
  assert.equal(candidates.length, 2)
  const relay = req('node:dgram').createSocket('udp4')
  try {
    // Direct signaling can let ICE learn another local interface from peer-reflexive checks.
    // Forward opaque packets only between the two advertised loopback sockets.
    await new Promise((resolve, reject) => relay.once('error', reject).bind(0, '127.0.0.1', resolve))
    const ports = candidates.map(candidate => {
      const fields = candidate.candidate.split(' ')
      assert.equal(fields[2].toLowerCase(), 'udp')
      assert.equal(fields[4], '127.0.0.1')
      assert.deepEqual(fields.slice(6, 8), ['typ', 'host'])
      const port = Number(fields[5])
      assert.ok(Number.isInteger(port) && port > 1023 && port < 65536)
      fields[5] = String(relay.address().port)
      candidate.candidate = fields.join(' ')
      return port
    })
    assert.notEqual(ports[0], ports[1])
    relay.on('message', (packet, source) => {
      const sender = ports.indexOf(source.port)
      if (source.address !== '127.0.0.1' || sender === -1) return
      forwarded[sender]++
      relay.send(packet, ports[1 - sender], '127.0.0.1')
    })
    return relay
  } catch (error) {
    relay.close()
    throw error
  }
}
