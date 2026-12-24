// RFC-735 — the stored group with this name, for cases that know a group only by the name they gave it.
import type { WorkgroupDetail } from '@agent-workflow/shared'
import { eq } from 'drizzle-orm'

import { getWorkgroupById } from '@/modules/resource-catalog/infrastructure/workgroupPersistence'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import { tablesOf } from '@/platform/persistence/sessionTables'

export async function workgroupByName(
  db: PersistenceDb,
  name: string,
): Promise<WorkgroupDetail | null> {
  const { workgroups } = tablesOf(db)
  const [row] = await db
    .select({ id: workgroups.id })
    .from(workgroups)
    .where(eq(workgroups.name, name))
    .limit(1)
  return row === undefined ? null : getWorkgroupById(db, row.id)
}
