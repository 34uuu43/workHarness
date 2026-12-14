import type { ExtensionKind, ExtensionSource } from './types.ts'

export type ExtensionCode =
  | 'extension-bad-name'
  | 'extension-bad-manifest'
  | 'extension-latest'
  | 'extension-source'
  | 'extension-drift'
  | 'extension-conflict'
  | 'extension-missing'
  | 'extension-integrity'
  | 'extension-corrupt'
  | 'permission-denied'
  | 'undeclared-tool'
  | 'bad-tool-name'
  | 'tool-conflict'
  | 'tool-not-found'
  | 'skill-not-found'
  | 'skill-drift'
  | 'plugin-disabled'
  | 'plugin-quarantined'
  | 'plugin-module'
  | 'plugin-load'
  | 'plugin-timeout'
  | 'manage-args'

export class ExtensionError extends Error {
  constructor(
    readonly code: ExtensionCode,
    message: string,
  ) {
    super(message)
    this.name = 'ExtensionError'
  }
}

export const describeKind = (kind: ExtensionKind): string => (kind === 'plugin' ? '插件' : 'skill')

export const sourceText = (source: ExtensionSource): string =>
  source.kind === 'local' ? `local:${source.path}` : `npm:${source.spec}`

export const sameSource = (a: ExtensionSource, b: ExtensionSource): boolean => {
  if (a.kind === 'local') return b.kind === 'local' && a.path === b.path
  return b.kind === 'npm' && a.spec === b.spec
}
