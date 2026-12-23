// RFC-667 (RFC-294 S17 batch 11): the capability template rows Resource Catalog's config packages take from their owner.
//
// Resource Catalog carries capability templates in config packages, but the `capability_templates` table is this module's.
// The statements below moved here verbatim from Resource Catalog (`packageResourceRows.ts` and the PostgreSQL apply reader
// in `postgresqlResourcePackageMutationParticipants.ts`; the catalog predicate is the identity for this type); each runs on
// the handle the caller passes, so every read stays in the catalog's transaction. They are part of the RFC-609 owner
// contract, taken from the designated adapter. The ACL identity rows are in `../configAclIdentity.ts` (RFC-732).
import { first } from '@/platform/persistence/queryHelpers'
import { tablesOf } from '@/platform/persistence/sessionTables'
import { and, asc, eq, inArray } from 'drizzle-orm'
import type { PersistenceDb, PersistenceTx } from '@/platform/persistence/persistenceDb'
import type { CapabilityTemplatePackageMutationOwner } from '../../application/adapters/resource-catalog-adapter'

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
