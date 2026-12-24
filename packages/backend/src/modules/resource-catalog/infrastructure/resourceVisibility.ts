// 目录资源的 ACL 表注册、可见性谓词与授权读法：一份实现，两个引擎共用（RFC-359 W4-B2、W10）。
//
// 合一前两侧各写一份逐字相同的。文件头写“只有一份”不构成证据，由 `tests/rfc359-w10-grant-read-conformance.test.ts` 钉住。

import { tablesOf } from '@/platform/persistence/sessionTables'
import type { AclResourceType, GrantResourceType, ResourceGrantLevel } from '@agent-workflow/shared'
import { and, eq, inArray, or, sql, type SQL, type SQLWrapper } from 'drizzle-orm'

import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import type {
  ResourceCatalogGrantReadPort,
  ResourceCatalogTableAclType,
} from '../application/ports/providerResourceCatalogPersistence'
import {
  hasPrivateResourceAccess,
  hasResourceAclBypass,
  type ResourceAclActorProjection,
} from '../domain/resourceAccess'

/**
 * RFC-345 D4 —— canonical ACL roster 的表注册（两个 provider 共用同一张逻辑表清单）。
 *
 * RFC-667（RFC-294 S17 第 11 批）：名册只含 resource-catalog 自己的六张表。他域的五类（能力模板、动作模板、验证配置、
 * 数字员工、自动化策略）的 identity 行由 owner 在目录事务里回答（`ResourceAclContributions`，bootstrap 汇总），
 * 包读写里的能力模板行由它的 owner 交来（`CapabilityTemplatePackageRows`）。
 */
export const ACL_TABLES = (db: object) => {
  const { agents, skills } = tablesOf(db)
  const { mcps, plugins, workflows, workgroups } = tablesOf(db)
  return {
    agent: agents,
    skill: skills,
    mcp: mcps,
    plugin: plugins,
    workflow: workflows,
    workgroup: workgroups,
  } as const satisfies Readonly<Record<ResourceCatalogTableAclType, object>>
}

/** The canonical grant-set predicate: one user's grants of one resource type. */
export function grantsOfUserWhere(db: object, type: GrantResourceType, userId: string) {
  const { resourceGrants } = tablesOf(db)
  return and(eq(resourceGrants.resourceType, type), eq(resourceGrants.userId, userId))
}

/** The canonical by-resource predicate, shared by audience and ACL reads. */
export function grantsOfResourceWhere(db: object, type: GrantResourceType, resourceId: string) {
  const { resourceGrants } = tablesOf(db)
  return and(eq(resourceGrants.resourceType, type), eq(resourceGrants.resourceId, resourceId))
}

/** Column handles accepted by the count-only visibility projection. */
export interface AclColumnRef {
  readonly id: SQLWrapper
  readonly ownerUserId: SQLWrapper
  readonly visibility: SQLWrapper
}

/** SQL twin of the domain visibility ladder for count-only surfaces. */
export function visibleRowsCondition(
  db: PersistenceDb,
  actor: ResourceAclActorProjection,
  type: AclResourceType,
  cols: AclColumnRef,
): SQL<unknown> | undefined {
  if (hasResourceAclBypass(actor)) return undefined
  const isPublic = sql`COALESCE(${cols.visibility}, 'public') = 'public'`
  if (!hasPrivateResourceAccess(actor)) return isPublic
  const { resourceGrants } = tablesOf(db)
  const granted = inArray(
    cols.id,
    db
      .select({ resourceId: resourceGrants.resourceId })
      .from(resourceGrants)
      .where(grantsOfUserWhere(db, type, actor.user.id)),
  )
  return or(isPublic, sql`${cols.ownerUserId} = ${actor.user.id}`, granted)!
}

/**
 * 授权集读法的唯一一份实现（RFC-359 W10）：“这个用户被授权了哪些资源、什么档位”。列表页的 access 徽章、编辑按钮的可用性、
 * 授权者能不能收到实时刷新推送都由它回答；两条代码路径各答一遍时，改一边漏一边就是用户看得见的漂移。
 */
export async function listGrantedResourceIds(
  db: PersistenceDb,
  actor: ResourceAclActorProjection,
  type: GrantResourceType,
): Promise<Set<string>> {
  const { resourceGrants } = tablesOf(db)
  const rows = await db
    .select({ resourceId: resourceGrants.resourceId })
    .from(resourceGrants)
    .where(grantsOfUserWhere(db, type, actor.user.id))
  return new Set(rows.map((row) => row.resourceId))
}

/**
 * 「引用检查要看的那批被授权 id」：**bypass 直接给空集**（它看得见全部，授权集无意义），
 * 否则就是 `listGrantedResourceIds`。
 *
 * RFC-359 W57：`workflowPersistenceSemantics.ts` 与 `agentPersistenceSemantics.ts` 此前各存
 * 一份**逐字相同**的私有 `grantedIds`——而它的查询与本文件的 `listGrantedResourceIds`
 * 一字不差，两份副本只是各自在前面加了同一句 bypass 短路。收在这里，两个语义文件都直接用。
 */
export async function grantedResourceIdsFor(
  db: Parameters<typeof listGrantedResourceIds>[0],
  actor: ResourceAclActorProjection,
  type: GrantResourceType,
): Promise<ReadonlySet<string>> {
  if (hasResourceAclBypass(actor)) return new Set()
  return await listGrantedResourceIds(db, actor, type)
}

export async function loadGrantLevel(
  db: PersistenceDb,
  type: GrantResourceType,
  resourceId: string,
  userId: string,
): Promise<ResourceGrantLevel | null> {
  const { resourceGrants } = tablesOf(db)
  const rows = await db
    .select({ level: resourceGrants.level })
    .from(resourceGrants)
    .where(and(grantsOfResourceWhere(db, type, resourceId), eq(resourceGrants.userId, userId)))
    .limit(1)
  return rows[0]?.level ?? null
}

/**
 * 分批 500 不是装饰：两个引擎的绑定参数数量都有上限（bun:sqlite 默认 32766，PostgreSQL 协议
 * 65535），一次把几千个 id 塞进 `IN (…)` 会在**行数够多时**才炸。分批口径两侧必须一致，
 * 否则「同一份列表页在两个引擎上徽章不一样」只会在大目录上出现。
 */
export async function loadGrantLevelsForUser(
  db: PersistenceDb,
  type: GrantResourceType,
  resourceIds: readonly string[],
  userId: string,
): Promise<Map<string, ResourceGrantLevel>> {
  const out = new Map<string, ResourceGrantLevel>()
  for (let index = 0; index < resourceIds.length; index += 500) {
    const chunk = resourceIds.slice(index, index + 500)
    const { resourceGrants } = tablesOf(db)
    const rows = await db
      .select({ resourceId: resourceGrants.resourceId, level: resourceGrants.level })
      .from(resourceGrants)
      .where(and(grantsOfUserWhere(db, type, userId), inArray(resourceGrants.resourceId, chunk)))
    for (const row of rows) out.set(row.resourceId, row.level)
  }
  return out
}

/** Promise-shaped grant reads used by the composition root on both providers. */
export function createResourceGrantReadPort(db: PersistenceDb): ResourceCatalogGrantReadPort {
  const port: ResourceCatalogGrantReadPort = {
    listGrantedResourceIds: (actor, type) => listGrantedResourceIds(db, actor, type),
    loadGrantLevel: (type, resourceId, userId) => loadGrantLevel(db, type, resourceId, userId),
    loadGrantLevelsForUser: (type, resourceIds, userId) =>
      loadGrantLevelsForUser(db, type, resourceIds, userId),
  }
  return Object.freeze(port)
}
