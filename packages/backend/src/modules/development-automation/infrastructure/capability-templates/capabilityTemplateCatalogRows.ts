// RFC-667 (RFC-294 S17 batch 11): the capability template rows Resource Catalog's generic machinery takes from their owner.
//
// Resource Catalog serves capability templates' ACL (snapshot and write) and carries them in config packages, but the
// `capability_templates` table is this module's. The statements below moved here verbatim from Resource Catalog
// (`aclReadRepository.ts`, `resourceAclRepository.ts`, `packageResourceRows.ts` and the PostgreSQL apply reader in
// `postgresqlResourcePackageMutationParticipants.ts`; the catalog predicate is the identity for this type); each runs on
// the handle the caller passes, so every read and write stays in the catalog's transaction.
//
// The ACL identity is structural (Resource Catalog's `ResourceAclContribution` is not imported — bootstrap assembles and
// checks it); the package rows are part of the RFC-609 owner contract, taken from the designated adapter.
import { first } from '@/platform/persistence/queryHelpers'
import { tablesOf } from '@/platform/persistence/sessionTables'
import { and, asc, eq, inArray, ne } from 'drizzle-orm'
import type { PersistenceDb, PersistenceTx } from '@/platform/persistence/persistenceDb'
import type { CapabilityTemplatePackageMutationOwner } from '../../application/adapters/resource-catalog-adapter'

/** The ACL identity row a capability template's ACL write reads (the catalog's write transaction). */
export interface CapabilityTemplateAclIdentityRow {
  readonly id: string
  readonly name: string
  readonly ownerUserId: string | null
  readonly visibility: 'private' | 'public'
  readonly aclRevision: number
}

/** The ACL write's view of one row: collision probe and CAS write-back on the same transaction. */
export interface CapabilityTemplateAclIdentityMutation {
  readonly current: CapabilityTemplateAclIdentityRow
  readonly ownerNameIsUnique: boolean
  hasOwnerNameCollision(nextOwnerUserId: string): Promise<boolean>
  update(input: {
    readonly ownerUserId: string | null
    readonly visibility: 'private' | 'public'
    readonly aclRevision: number
    readonly updatedAt: number
  }): Promise<boolean>
}

/** Capability templates' ACL identity rows, answered on the transaction Resource Catalog passes. */
export function createCapabilityTemplateAclIdentity() {
  return Object.freeze({
    type: 'capability_template' as const,
    async readSnapshotRow(transaction: PersistenceTx, resourceId: string) {
      const { capabilityTemplates } = tablesOf(transaction)
      return (
        await transaction
          .select({
            id: capabilityTemplates.id,
            ownerUserId: capabilityTemplates.ownerUserId,
            visibility: capabilityTemplates.visibility,
            aclRevision: capabilityTemplates.aclRevision,
          })
          .from(capabilityTemplates)
          .where(eq(capabilityTemplates.id, resourceId))
          .limit(1)
      )[0]
    },
    async loadForMutation(
      transaction: PersistenceTx,
      resourceId: string,
    ): Promise<CapabilityTemplateAclIdentityMutation | undefined> {
      const { capabilityTemplates } = tablesOf(transaction)
      const current = (
        await transaction
          .select({
            id: capabilityTemplates.id,
            name: capabilityTemplates.name,
            ownerUserId: capabilityTemplates.ownerUserId,
            visibility: capabilityTemplates.visibility,
            aclRevision: capabilityTemplates.aclRevision,
          })
          .from(capabilityTemplates)
          .where(eq(capabilityTemplates.id, resourceId))
          .limit(1)
      )[0]
      if (current === undefined) return undefined
      return {
        current,
        // `capability_templates_owner_name_unique` (owner_user_id, name).
        ownerNameIsUnique: true,
        async hasOwnerNameCollision(nextOwnerUserId) {
          const rows = await transaction
            .select({ id: capabilityTemplates.id })
            .from(capabilityTemplates)
            .where(
              and(
                eq(capabilityTemplates.ownerUserId, nextOwnerUserId),
                eq(capabilityTemplates.name, current.name),
                ne(capabilityTemplates.id, resourceId),
              ),
            )
            .limit(1)
          return rows[0] !== undefined
        },
        async update(input) {
          // The identity row's CAS: a changed aclRevision means someone wrote first; the catalog rolls the write back.
          const updated = await transaction
            .update(capabilityTemplates)
            .set(input)
            .where(
              and(
                eq(capabilityTemplates.id, resourceId),
                eq(capabilityTemplates.aclRevision, current.aclRevision),
              ),
            )
            .returning({ id: capabilityTemplates.id })
          return updated.length === 1
        },
      }
    },
  })
}

type CapabilityTemplatePackageRows = Pick<
  CapabilityTemplatePackageMutationOwner,
  'findOwnedIdsByName' | 'listByIds' | 'listByNames' | 'getById' | 'findBuiltinId'
>

/** The package reads' and the PostgreSQL apply reader's capability template rows, each on the handle passed. */
export function createCapabilityTemplatePackageRows(): CapabilityTemplatePackageRows {
  const rows: CapabilityTemplatePackageRows = {
    async findOwnedIdsByName(handle: PersistenceDb, ownerUserId: string, name: string) {
      const { capabilityTemplates } = tablesOf(handle)
      const found = await handle
        .select({ id: capabilityTemplates.id })
        .from(capabilityTemplates)
        .where(
          and(eq(capabilityTemplates.ownerUserId, ownerUserId), eq(capabilityTemplates.name, name)),
        )
      return found.map((row) => row.id)
    },
    async listByIds(transaction: PersistenceTx, ids: readonly string[], orderById: boolean) {
      const { capabilityTemplates } = tablesOf(transaction)
      const query = transaction
        .select()
        .from(capabilityTemplates)
        .where(inArray(capabilityTemplates.id, [...ids]))
      return orderById ? await query.orderBy(asc(capabilityTemplates.id)) : await query
    },
    async listByNames(transaction: PersistenceTx, names: readonly string[], orderById: boolean) {
      const { capabilityTemplates } = tablesOf(transaction)
      const query = transaction
        .select()
        .from(capabilityTemplates)
        .where(inArray(capabilityTemplates.name, [...names]))
      return orderById ? await query.orderBy(asc(capabilityTemplates.id)) : await query
    },
    async getById(transaction: PersistenceTx, id: string) {
      const { capabilityTemplates } = tablesOf(transaction)
      return await first(
        transaction.select().from(capabilityTemplates).where(eq(capabilityTemplates.id, id)),
      )
    },
    async findBuiltinId(transaction: PersistenceTx, name: string) {
      const { capabilityTemplates } = tablesOf(transaction)
      return (
        await first(
          transaction
            .select({ id: capabilityTemplates.id })
            .from(capabilityTemplates)
            .where(and(eq(capabilityTemplates.name, name), eq(capabilityTemplates.builtin, true))),
        )
      )?.id
    },
  }
  return Object.freeze(rows)
}
