// 授权集的一个读法：某用户在一类资源里拿到 `write` 档的那些 id（技能 ZIP 导入判断「覆盖得了谁」，
// `legacy/skill-zip.ts`）。其余读法都在 `resourceVisibility.ts`。它吃 `PersistenceDb`，两个引擎同一份：
// **文件名里的 `sqlite` 已经是假的**，属于命名债不是分叉债，随改名那一刀归位。

import { tablesOf } from '@/platform/persistence/sessionTables'
import type { GrantResourceType } from '@agent-workflow/shared'
import { and, eq } from 'drizzle-orm'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import type { ResourceAclActorProjection } from '../domain/resourceAccess'
import { grantsOfUserWhere } from './resourceVisibility'

export async function listWritableGrantedResourceIds(
  db: PersistenceDb,
  actor: ResourceAclActorProjection,
  type: GrantResourceType,
): Promise<Set<string>> {
  const { resourceGrants } = tablesOf(db)
  const rows = await db
    .select({ resourceId: resourceGrants.resourceId })
    .from(resourceGrants)
    .where(and(grantsOfUserWhere(db, type, actor.user.id), eq(resourceGrants.level, 'write')))
  return new Set(rows.map((row) => row.resourceId))
}
