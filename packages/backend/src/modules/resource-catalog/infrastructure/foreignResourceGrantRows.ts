// RFC-660 (RFC-294 S17 batch 7) — grant rows of resources another context owns, as that context's persistence reads and
// writes them: integration's scheduled tasks (the overview count's grant set, the access ladder's grant level, the list's
// granted ids, the ACL snapshot and, inside its ACL write transaction, the grant replacement) and its development adapters
// (the tool connection catalog's grantees). Resource Catalog owns `resource_grants` (RFC-656); the statements moved here
// verbatim from `integration/infrastructure/scheduledTaskPersistence.ts` and `developmentToolConnectionStore.ts`.
// Bootstrap binds the factory; callers pass the handle they hold (the ACL write its transaction). Which type a caller
// reads, and what a grant means, stay with the caller.

import { tablesOf } from '@/platform/persistence/sessionTables'
import type { GrantResourceType, ResourceGrantLevel } from '@agent-workflow/shared'
import { and, eq } from 'drizzle-orm'

import type { PersistenceDb } from '@/platform/persistence/persistenceDb'

export function createForeignResourceGrantRows(db: PersistenceDb) {
  return Object.freeze({
    /** The users granted on one resource (unordered). */
    async granteeUserIds(type: GrantResourceType, resourceId: string): Promise<readonly string[]> {
      const { resourceGrants } = tablesOf(db)
      const rows = await db
        .select({ userId: resourceGrants.userId })
        .from(resourceGrants)
        .where(
          and(eq(resourceGrants.resourceType, type), eq(resourceGrants.resourceId, resourceId)),
        )
      return rows.map((row) => row.userId)
    },
    /** One user's grant level on one resource, or null. */
    async grantLevel(
      type: GrantResourceType,
      resourceId: string,
      userId: string,
    ): Promise<ResourceGrantLevel | null> {
      const { resourceGrants } = tablesOf(db)
      return (
        (
          await db
            .select({ level: resourceGrants.level })
            .from(resourceGrants)
            .where(
              and(
                eq(resourceGrants.resourceType, type),
                eq(resourceGrants.resourceId, resourceId),
                eq(resourceGrants.userId, userId),
              ),
            )
            .limit(1)
        )[0]?.level ?? null
      )
    },
    /** The resources of one type a user is granted on (unordered). */
    async grantedResourceIds(type: GrantResourceType, userId: string): Promise<readonly string[]> {
      const { resourceGrants } = tablesOf(db)
      const rows = await db
        .select({ resourceId: resourceGrants.resourceId })
        .from(resourceGrants)
        .where(and(eq(resourceGrants.resourceType, type), eq(resourceGrants.userId, userId)))
      return rows.map((row) => row.resourceId)
    },
    /** One resource's grants (unordered). */
    async grants(
      type: GrantResourceType,
      resourceId: string,
    ): Promise<readonly { readonly userId: string; readonly level: ResourceGrantLevel }[]> {
      const { resourceGrants } = tablesOf(db)
      return await db
        .select({ userId: resourceGrants.userId, level: resourceGrants.level })
        .from(resourceGrants)
        .where(
          and(eq(resourceGrants.resourceType, type), eq(resourceGrants.resourceId, resourceId)),
        )
    },
    /** Replaces one resource's grants: delete them all, then insert the given ones (none: no insert). */
    async replace(input: {
      readonly type: GrantResourceType
      readonly resourceId: string
      readonly grants: ReadonlyMap<string, ResourceGrantLevel>
      readonly addedBy: string
      readonly addedAt: number
    }): Promise<void> {
      const { resourceGrants } = tablesOf(db)
      await db
        .delete(resourceGrants)
        .where(
          and(
            eq(resourceGrants.resourceType, input.type),
            eq(resourceGrants.resourceId, input.resourceId),
          ),
        )
      if (input.grants.size > 0) {
        await db.insert(resourceGrants).values(
          [...input.grants].map(([userId, level]) => ({
            resourceType: input.type,
            resourceId: input.resourceId,
            userId,
            level,
            addedBy: input.addedBy,
            addedAt: input.addedAt,
          })),
        )
      }
    },
  })
}
