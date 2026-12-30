# Security

Report a vulnerability through [private vulnerability reporting](../../security/advisories/new). If that page isn’t available, [open an issue](../../issues) that asks for a private contact and leave out the details. Include the OpenArc version, your macOS version and the steps to reproduce the problem. Leave out passwords, cookies and personal pages.

Only the newest version gets fixes. OpenArc installs new versions itself unless you turn that off in **Settings → General**. **OpenArc → Check for Updates…** looks right away.

OpenArc runs on castLabs Electron, which publishes its builds after the main Electron project. The bundled Chromium can be several weeks behind Chrome’s security updates. **Browser Settings → About OpenArc** shows the exact version.

OpenArc has an ad-hoc signature and no Apple notarization. Its updater accepts only a release whose checksums are signed with the project’s update key. Compare every manual download with `SHA256SUMS.txt` from the same release. A match shows that the file is the one in the release. It cannot show who published it.
