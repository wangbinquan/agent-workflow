// RFC-667 (RFC-294 S17 batch 11): the ACL types Resource Catalog serves whose identity table another context owns.
//
// The ACL snapshot and write (`infrastructure/aclReadRepository.ts`, `infrastructure/resourceAclRepository.ts`) read and
// CAS-write the identity row inside the catalog's own SERIALIZABLE transaction. For Resource Catalog's own tables (its
// static table roster) the statements are there; for these five the owner answers on the transaction the catalog
// passes — Code Capability for capability templates, Development Automation for action templates, verification profiles,
// digital employees and automation policies. Bootstrap assembles the record from the owners' compositions; the owners
// implement it structurally and do not import this file (no context edge is added).
import type { AclResourceType, ResourceVisibility } from '@agent-workflow/shared'
import type { PersistenceTx } from '@/platform/persistence/persistenceDb'
import type { ResourceAclIdentityMutation } from './resourceAclPersistence'

/** The ACL types whose identity row another context owns and answers on the catalog's transaction. */
export type ContributedAclResourceType = Extract<
  AclResourceType,
  | 'capability_template'
  | 'action_template'
  | 'verification_profile'
  | 'digital_employee'
  | 'automation_policy'
>

/** The identity row the ACL snapshot reads (the same four columns as the catalog's own statement). */
export interface ContributedAclSnapshotRow {
  readonly id: string
  readonly ownerUserId: string | null
  readonly visibility: ResourceVisibility
  readonly aclRevision: number
}

/** One contributed type's identity rows, answered on the transaction the catalog passes. */
export interface ResourceAclContribution<
  Type extends ContributedAclResourceType = ContributedAclResourceType,
> {
  readonly type: Type
  /** The ACL snapshot's identity row, on the snapshot transaction; `undefined` when the row is gone. */
  readSnapshotRow(
    transaction: PersistenceTx,
    resourceId: string,
  ): Promise<ContributedAclSnapshotRow | undefined>
  /** The ACL write's identity row, owner × name collision probe and CAS write-back, on the write transaction. */
  loadForMutation(
    transaction: PersistenceTx,
    resourceId: string,
  ): Promise<ResourceAclIdentityMutation | undefined>
}

/** Every contributed type exactly once, under its own key (bootstrap assembles it; `composeResourceCatalogFor` requires it). */
export type ResourceAclContributions = {
  readonly [Type in ContributedAclResourceType]: ResourceAclContribution<Type>
}
