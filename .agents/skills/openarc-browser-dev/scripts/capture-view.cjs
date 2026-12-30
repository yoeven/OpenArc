// Background windows can have no Viz surface for WebContents.capturePage.
module.exports = async (wc) => {
  const attach = !wc.debugger.isAttached()
  if (attach) wc.debugger.attach('1.3')
  try {
    const frame = await wc.debugger.sendCommand('Page.captureScreenshot')
    return Buffer.from(frame.data, 'base64')
  } finally {
    if (attach && !wc.isDestroyed()) wc.debugger.detach()
  }
}
