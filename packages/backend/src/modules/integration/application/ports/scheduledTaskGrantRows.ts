// RFC-660 (RFC-294 S17 batch 7) — the grant rows the scheduled-task persistence reads and writes: the overview count's
// grant set, the access ladder's grant level, the list's granted ids, the ACL snapshot's grants and the ACL write's grant
// replacement (inside its transaction). Resource Catalog owns `resource_grants` (RFC-656) and implements this port;
// bootstrap binds the factory. What a grant means for a schedule (the access ladder, the owner never listed as a grantee)
// stays with integration.
import type { ResourceGrantLevel } from '@agent-workflow/shared'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'

export interface ScheduledTaskGrantRows {
  grantLevel(
    type: 'scheduled_task',
    resourceId: string,
    userId: string,
  ): Promise<ResourceGrantLevel | null>
  grantedResourceIds(type: 'scheduled_task', userId: string): Promise<readonly string[]>
  grants(
    type: 'scheduled_task',
    resourceId: string,
  ): Promise<readonly { readonly userId: string; readonly level: ResourceGrantLevel }[]>
  /** Deletes the schedule's grants, then inserts the given ones (none: no insert). */
  replace(input: {
    readonly type: 'scheduled_task'
    readonly resourceId: string
    readonly grants: ReadonlyMap<string, ResourceGrantLevel>
    readonly addedBy: string
    readonly addedAt: number
  }): Promise<void>
}

export type ScheduledTaskGrantRowsFactory = (db: PersistenceDb) => ScheduledTaskGrantRows
