// The same fixed-size, instanced workload can be served on loopback to other browsers.
async function exercise() {
  const checks = {}
  const samples = { agent: navigator.userAgent, visibility: document.visibilityState }
  const canvas = (name) => {
    const el = document.createElement('canvas')
    el.width = el.height = 1024
    el.style.width = '48%'
    el.title = name
    document.body.appendChild(el)
    return el
  }
  // Measure animation callback intervals. Do the blocking readback outside the sample.
  const measure = async (draw) => {
    const times = []
    for (let i = 0; i <= 110; i++) {
      await new Promise(requestAnimationFrame)
      if (i >= 10) times.push(performance.now())
      draw(i)
    }
    const gaps = times.slice(1).map((t, i) => t - times[i]).sort((a, b) => a - b)
    const round = x => Math.round(x * 100) / 100
    return { intervals: gaps.length, fps: round(100000 / (times.at(-1) - times[0])), medianMs: round(gaps[49]), p95Ms: round(gaps[94]), maxMs: round(gaps.at(-1)), over33ms: gaps.filter(ms => ms > 33.33).length }
  }
  const valid = pixel => pixel.every((v, i) => Math.abs(v - [64, 128, 191, 255][i]) <= 1)
  try {
    const gl = canvas('WebGL 2').getContext('webgl2', { antialias: false })
    if (!gl) throw Error('No WebGL 2 context')
    const debug = gl.getExtension('WEBGL_debug_renderer_info')
    samples.renderer = gl.getParameter(debug ? debug.UNMASKED_RENDERER_WEBGL : gl.RENDERER)
    const program = gl.createProgram()
    const attach = (type, code) => {
      const shader = gl.createShader(type)
      gl.shaderSource(shader, '#version 300 es\n' + code)
      gl.compileShader(shader)
      if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) throw Error(gl.getShaderInfoLog(shader))
      gl.attachShader(program, shader)
    }
    attach(gl.VERTEX_SHADER, `
      out vec2 tile;
      void main() {
        tile = vec2(gl_InstanceID % 256, gl_InstanceID / 256);
        vec2 corner = vec2(gl_VertexID % 2, gl_VertexID / 2);
        gl_Position = vec4((tile + corner) / 128.0 - 1.0, 0.0, 1.0);
      }`)
    attach(gl.FRAGMENT_SHADER, `
      precision highp float;
      in vec2 tile;
      uniform float phase;
      out vec4 color;
      void main() {
        color = vec4(tile / 256.0, 0.5 + 0.25 * cos(length(tile) * 0.15 + phase), 1.0);
      }`)
    gl.linkProgram(program)
    if (!gl.getProgramParameter(program, gl.LINK_STATUS)) throw Error(gl.getProgramInfoLog(program))
    gl.useProgram(program)
    const phase = gl.getUniformLocation(program, 'phase')
    samples.webgl = await measure(i => {
      gl.uniform1f(phase, (i - 110) / 10 - Math.hypot(64, 128) * 0.15)
      gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, 65536)
    })
    const pixel = new Uint8Array(4)
    gl.readPixels(258, 514, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, pixel)
    samples.webgl.pixel = [...pixel]
    checks.webgl = valid(pixel) && !gl.isContextLost() && gl.getError() === gl.NO_ERROR
  } catch (e) {
    checks.webgl = false
    samples.webglError = String(e)
  }

  let device
  try {
    const adapter = await navigator.gpu?.requestAdapter()
    if (!adapter) throw Error('No WebGPU adapter')
    samples.adapter = { vendor: adapter.info.vendor, architecture: adapter.info.architecture, fallback: adapter.info.isFallbackAdapter }
    device = await adapter.requestDevice()
    device.pushErrorScope('validation')
    const ctx = canvas('WebGPU').getContext('webgpu')
    const format = navigator.gpu.getPreferredCanvasFormat()
    ctx.configure({ device, format, usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC })
    const module = device.createShaderModule({ code: `
      struct Vertex {
        @builtin(position) position: vec4f,
        @location(0) tile: vec2f
      }
      @vertex fn vert(@builtin(vertex_index) v: u32, @builtin(instance_index) i: u32) -> Vertex {
        let tile = vec2f(f32(i % 256u), f32(i / 256u));
        let corner = vec2f(f32(v % 2u), f32(v / 2u));
        return Vertex(vec4f((tile + corner) / 128.0 - 1.0, 0.0, 1.0), tile);
      }
      @group(0) @binding(0) var<uniform> phase: f32;
      @fragment fn frag(vtx: Vertex) -> @location(0) vec4f {
        return vec4f(vtx.tile / 256.0, 0.5 + 0.25 * cos(length(vtx.tile) * 0.15 + phase), 1.0);
      }` })
    const pipeline = await device.createRenderPipelineAsync({
      layout: 'auto', vertex: { module, entryPoint: 'vert' }, primitive: { topology: 'triangle-strip' },
      fragment: { module, entryPoint: 'frag', targets: [{ format }] }
    })
    const phase = device.createBuffer({ size: 4, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST })
    const bind = device.createBindGroup({ layout: pipeline.getBindGroupLayout(0), entries: [{ binding: 0, resource: { buffer: phase } }] })
    const result = device.createBuffer({ size: 4, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ })
    samples.webgpu = await measure(i => {
      device.queue.writeBuffer(phase, 0, new Float32Array([(i - 110) / 10 - Math.hypot(64, 128) * 0.15]))
      const encoder = device.createCommandEncoder()
      const texture = ctx.getCurrentTexture()
      const pass = encoder.beginRenderPass({ colorAttachments: [{ view: texture.createView(), loadOp: 'clear', storeOp: 'store', clearValue: [0, 0, 0, 1] }] })
      pass.setPipeline(pipeline)
      pass.setBindGroup(0, bind)
      pass.draw(4, 65536)
      pass.end()
      if (i === 110) encoder.copyTextureToBuffer({ texture, origin: [258, 509] }, { buffer: result }, [1, 1])
      device.queue.submit([encoder.finish()])
    })
    const error = await device.popErrorScope()
    if (error) throw Error(error.message)
    await result.mapAsync(GPUMapMode.READ)
    const [r, g, b, a] = new Uint8Array(result.getMappedRange())
    result.unmap()
    samples.webgpu.pixel = format === 'bgra8unorm' ? [b, g, r, a] : [r, g, b, a]
    checks.webgpu = valid(samples.webgpu.pixel)
  } catch (e) {
    checks.webgpu = false
    samples.webgpuError = String(e)
  } finally {
    device?.destroy()
  }
  return { checks, samples, failed: Object.keys(checks).filter(k => !checks[k]) }
}

module.exports = async (req, dir) => {
  const { app, webContents } = req('electron')
  if (app.isPackaged || !app.commandLine.hasSwitch('user-data-dir') || !process.env.OA_TEST_WINDOW) throw Error('Isolated instance only')
  const shell = webContents.getAllWebContents().find(wc => wc.getURL().includes('view=shell'))
  const invoke = (...args) => shell.executeJavaScript('window.openarc.invoke(...' + JSON.stringify(args) + ')')
  const server = req('node:http').createServer((_request, response) => {
    response.writeHead(200, { 'Content-Type': 'text/html' })
    response.end('<!doctype html><title>Graphics test</title><body></body>')
  })
  await new Promise(done => server.listen(0, '127.0.0.1', done))
  let timer
  try {
    const url = 'http://127.0.0.1:' + server.address().port + '/'
    const id = await invoke('tab.new', { url })
    let page
    for (let i = 0; i < 100; i++) {
      await new Promise(done => setTimeout(done, 50))
      const wc = (await invoke('state.get')).tabs[id].webContentsId
      page = wc && webContents.fromId(wc)
      if (page && page.getURL() === url && !page.isLoading()) break
    }
    if (!page || page.getURL() !== url || page.isLoading()) throw Error('Loopback graphics page did not load')
    page.setBackgroundThrottling(false)
    const result = await Promise.race([
      page.executeJavaScript('(' + exercise.toString() + ')()'),
      new Promise((_, reject) => { timer = setTimeout(() => reject(Error('Graphics timeout')), 30000) })
    ])
    result.samples.features = app.getGPUFeatureStatus()
    if (dir) req('node:fs').writeFileSync(dir + '/graphics.png', await require('./capture-view.cjs')(page))
    return result
  } finally {
    clearTimeout(timer)
    server.close()
  }
}
module.exports.exercise = exercise
