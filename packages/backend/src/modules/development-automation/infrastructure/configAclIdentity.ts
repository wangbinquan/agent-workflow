// RFC-667 (RFC-294 S17 batch 11): development automation's ACL types' identity rows, answered on the transaction Resource
// Catalog's ACL snapshot and write pass.
//
// Resource Catalog serves the ACL of action templates, verification profiles, digital employees, automation policies and
// (RFC-732) capability templates — owner, visibility, grants — but the five tables are this module's. The statements below
// moved here verbatim from Resource Catalog (`aclReadRepository.ts`, `resourceAclRepository.ts`; the catalog predicate is
// the identity for these types). Structural: Resource Catalog's `ResourceAclContribution` is not imported — bootstrap
// assembles and checks it.
import { tablesOf } from '@/platform/persistence/sessionTables'
import { and, eq, ne } from 'drizzle-orm'
import type { PersistenceTx } from '@/platform/persistence/persistenceDb'

/** This module's ACL types and their identity tables (the owner's own roster). */
function configAclTables(handle: PersistenceTx) {
  const { actionTemplates, verificationProfiles } = tablesOf(handle)
  const { digitalEmployees, automationPolicies, capabilityTemplates } = tablesOf(handle)
  return {
    action_template: actionTemplates,
    verification_profile: verificationProfiles,
    digital_employee: digitalEmployees,
    automation_policy: automationPolicies,
    capability_template: capabilityTemplates,
  } as const
}

export type DevelopmentConfigAclType = keyof ReturnType<typeof configAclTables>

/** The ACL identity row the ACL write reads (the catalog's write transaction). */
export interface DevelopmentConfigAclIdentityRow {
  readonly id: string
  readonly name: string
  readonly ownerUserId: string | null
  readonly visibility: 'private' | 'public'
  readonly aclRevision: number
}

/** The ACL write's view of one row: collision probe and CAS write-back on the same transaction. */
export interface DevelopmentConfigAclIdentityMutation {
  readonly current: DevelopmentConfigAclIdentityRow
  readonly ownerNameIsUnique: boolean
  hasOwnerNameCollision(nextOwnerUserId: string): Promise<boolean>
  update(input: {
    readonly ownerUserId: string | null
    readonly visibility: 'private' | 'public'
    readonly aclRevision: number
    readonly updatedAt: number
  }): Promise<boolean>
}

function configAclIdentity<Type extends DevelopmentConfigAclType>(type: Type) {
  const kind: DevelopmentConfigAclType = type
  return Object.freeze({
    type,
    async readSnapshotRow(transaction: PersistenceTx, resourceId: string) {
      const table = configAclTables(transaction)[kind]
      return (
        await transaction
          .select({
            id: table.id,
            ownerUserId: table.ownerUserId,
            visibility: table.visibility,
            aclRevision: table.aclRevision,
          })
          .from(table)
          .where(eq(table.id, resourceId))
          .limit(1)
      )[0]
    },
    async loadForMutation(
      transaction: PersistenceTx,
      resourceId: string,
    ): Promise<DevelopmentConfigAclIdentityMutation | undefined> {
      const table = configAclTables(transaction)[kind]
      const current = (
        await transaction
          .select({
            id: table.id,
            name: table.name,
            ownerUserId: table.ownerUserId,
            visibility: table.visibility,
            aclRevision: table.aclRevision,
          })
          .from(table)
          .where(eq(table.id, resourceId))
          .limit(1)
      )[0]
      if (current === undefined) return undefined
      return {
        current,
        // Each of the five tables has an `(owner_user_id, name)` unique index (`<table>_owner_name_unique`).
        ownerNameIsUnique: true,
        async hasOwnerNameCollision(nextOwnerUserId) {
          const rows = await transaction
            .select({ id: table.id })
            .from(table)
            .where(
              and(
                eq(table.ownerUserId, nextOwnerUserId),
                eq(table.name, current.name),
                ne(table.id, resourceId),
              ),
            )
            .limit(1)
          return rows[0] !== undefined
        },
        async update(input) {
          // The identity row's CAS: a changed aclRevision means someone wrote first; the catalog rolls the write back.
          const updated = await transaction
            .update(table)
            .set(input)
            .where(and(eq(table.id, resourceId), eq(table.aclRevision, current.aclRevision)))
            .returning({ id: table.id })
          return updated.length === 1
        },
      }
    },
  })
}

/** The five types' identity rows, each under its own type (bootstrap hands them to Resource Catalog). */
export function createDevelopmentConfigAclIdentities() {
  return Object.freeze({
    action_template: configAclIdentity('action_template'),
    verification_profile: configAclIdentity('verification_profile'),
    digital_employee: configAclIdentity('digital_employee'),
    automation_policy: configAclIdentity('automation_policy'),
    capability_template: configAclIdentity('capability_template'),
  })
}
