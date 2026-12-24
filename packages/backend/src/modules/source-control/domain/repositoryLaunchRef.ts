/** RFC-362 wire syntax only. Decoding a reference does not resolve its record. */
declare const sealedPublicRepositorySourceRefBrand: unique symbol
export type SealedPublicRepositorySourceRef = string & {
  readonly [sealedPublicRepositorySourceRefBrand]: 'SealedPublicRepositorySourceRef'
}

declare const frozenRepositoryPreparationRefBrand: unique symbol
export type FrozenRepositoryPreparationRef = string & {
  readonly [frozenRepositoryPreparationRefBrand]: 'FrozenRepositoryPreparationRef'
}

declare const repositoryPreparationOperationRefBrand: unique symbol
export type RepositoryPreparationOperationRef = string & {
  readonly [repositoryPreparationOperationRefBrand]: 'RepositoryPreparationOperationRef'
}

declare const repositoryPreparationReceiptRefBrand: unique symbol
export type RepositoryPreparationReceiptRef = string & {
  readonly [repositoryPreparationReceiptRefBrand]: 'RepositoryPreparationReceiptRef'
}

declare const repositoryPreparationStopReceiptBrand: unique symbol
export type RepositoryPreparationStopReceipt = string & {
  readonly [repositoryPreparationStopReceiptBrand]: 'RepositoryPreparationStopReceipt'
}

declare const repositoryPreparationDiagnosticsRefBrand: unique symbol
export type RepositoryPreparationDiagnosticsRef = string & {
  readonly [repositoryPreparationDiagnosticsRefBrand]: 'RepositoryPreparationDiagnosticsRef'
}

declare const authorizedWorkspaceSnapshotRefBrand: unique symbol
export type AuthorizedWorkspaceSnapshotRef = string & {
  readonly [authorizedWorkspaceSnapshotRefBrand]: 'AuthorizedWorkspaceSnapshotRef'
}

interface RepositoryLaunchRefs {
  source: SealedPublicRepositorySourceRef
  preparation: FrozenRepositoryPreparationRef
  operation: RepositoryPreparationOperationRef
  receipt: RepositoryPreparationReceiptRef
  stopped: RepositoryPreparationStopReceipt
  diagnostics: RepositoryPreparationDiagnosticsRef
  workspace: AuthorizedWorkspaceSnapshotRef
}

/** Exact kind/version round-trip. Record lookup and lifetime belong to the provider. */
export function decodeRepositoryLaunchRef<K extends keyof RepositoryLaunchRefs>(
  kind: K,
  value: string,
): RepositoryLaunchRefs[K] {
  const prefix = `sc:${kind}:v1:`
  if (!value.startsWith(prefix) || !/^[0-9A-HJKMNP-TV-Z]{26}$/.test(value.slice(prefix.length))) {
    throw new Error(`invalid-repository-launch-ref:${kind}`)
  }
  return value as RepositoryLaunchRefs[K]
}
