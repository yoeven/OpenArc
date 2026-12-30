# Security

Report a vulnerability through [private vulnerability reporting](../../security/advisories/new). If that page isn’t available, [open an issue](../../issues) that asks for a private contact and leave out the details. Include the OpenArc version, your macOS version and the steps to reproduce the problem. Leave out passwords, cookies and personal pages.

Only the newest beta gets fixes. OpenArc never installs an update itself, so choose **OpenArc → Check for Updates…** regularly or look at the [releases page](../../releases).

OpenArc runs on castLabs Electron, which publishes its builds after the main Electron project. The bundled Chromium can be several weeks behind Chrome’s security updates. **Browser Settings → About OpenArc** shows the exact version. Use a fully patched browser for banking and other sensitive accounts.

The beta has an ad-hoc signature and no Apple notarization. Compare every download with `SHA256SUMS.txt` from the same release. A match shows that the file is the one in the release. It cannot show who published it.
