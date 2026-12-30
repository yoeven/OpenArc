import { app } from 'electron'

// Packaged tests cannot inject the development launcher's Keychain and Touch ID stubs.
export const isolatedTestVault = app.commandLine.hasSwitch('oa-isolated-test') && app.commandLine.hasSwitch('user-data-dir') && app.commandLine.hasSwitch('use-mock-keychain')
