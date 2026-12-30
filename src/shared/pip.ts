/**
 * Electron has no document picture-in-picture window. The page-side shim (preload/documentPip.ts) opens an ordinary
 * popup with this window feature instead, and the main process gives that popup the floating call window.
 */
export const DOCUMENT_PIP_FEATURE = 'openarc-document-pip'
