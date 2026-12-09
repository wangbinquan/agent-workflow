// RFC-609 (RFC-294 S9): the owner-native arm the PostgreSQL resource package transaction calls for capability templates.
// Capability-template persistence stays with its native aggregate (development automation's capability templates), which
// implements this port; Resource Catalog offers it through `composition/required-ports` so the implementation takes it
// from its designated adapter instead of this module's infrastructure.
import type { ResourceVisibility } from '@agent-workflow/shared'
import type { PersistenceDb, PersistenceTx } from '@/platform/persistence/persistenceDb'
import type { ResourceRequestContext } from '../../public/participants'
import type { ResourcePackageArtifactContext } from '../package/artifactOwners'
import type { CapabilityTemplatePackageMutation } from '../package/preparedMutations'

/**
 * RFC-667: a capability template row as the package reads take it — the owner's whole row (the export document is its
 * JSON); Resource Catalog reads only these fields by name.
 */
export interface CapabilityTemplatePackageRow {
  readonly id: string
  readonly name: string
  readonly ownerUserId: string | null
  readonly visibility: ResourceVisibility
  readonly builtin: boolean
  readonly updatedAt: number
  readonly aclRevision: number
}

/**
 * RFC-667 (RFC-294 S17 batch 11): the capability template rows the package reads (owner + name lookup, preview and
 * export) and the PostgreSQL apply reader take from the owner, each on the handle the caller passes.
 */
export interface CapabilityTemplatePackageRows {
  /** The ids an owner holds under a name (package import planning), on the caller's handle. */
  findOwnedIdsByName(
    handle: PersistenceDb,
    ownerUserId: string,
    name: string,
  ): Promise<readonly string[]>
  /** Whole rows by id (preview / export), on the catalog's read transaction; optionally ordered by id. */
  listByIds(
    transaction: PersistenceTx,
    ids: readonly string[],
    orderById: boolean,
  ): Promise<readonly CapabilityTemplatePackageRow[]>
  /** Whole rows by name (preview / export), on the catalog's read transaction; optionally ordered by id. */
  listByNames(
    transaction: PersistenceTx,
    names: readonly string[],
    orderById: boolean,
  ): Promise<readonly CapabilityTemplatePackageRow[]>
  /** One whole row (the apply reader), on the apply transaction. */
  getById(transaction: PersistenceTx, id: string): Promise<CapabilityTemplatePackageRow | undefined>
  /** A built-in template's id by name (the apply reader), on the apply transaction. */
  findBuiltinId(transaction: PersistenceTx, name: string): Promise<string | undefined>
}

/** Capability-template persistence remains owned by its native aggregate. */
export interface CapabilityTemplatePackageMutationOwner extends CapabilityTemplatePackageRows {
  prepareOwnerNative(
    context: ResourcePackageArtifactContext,
    input: Readonly<{
      mutation: CapabilityTemplatePackageMutation
      resourceId: string
    }>,
  ): Promise<unknown>
  commitOwnerNativeInTransaction(
    transaction: PersistenceTx,
    context: ResourcePackageArtifactContext,
    input: Readonly<{
      mutation: CapabilityTemplatePackageMutation
      resourceId: string
      payload: Readonly<Record<string, unknown>>
      prepared: unknown
      ownership: Readonly<{
        authority: ResourceRequestContext
        ownerUserId: string
        visibility: 'private'
        builtin: false
      }>
    }>,
  ): Promise<void>
}
