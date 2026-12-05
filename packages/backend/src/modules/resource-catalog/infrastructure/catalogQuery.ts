// RFC-359 W4-B2 —— 目录摘要查询（分页 / 搜索 / 可见性）：一份实现，两个 provider 共用。
// 此前 sqlite / postgresql 两份只差客户端类型与搜索谓词的方言写法；SQLite 侧另有三个无消费者的便捷函数一并删除。

import { workflowCatalogPredicate } from './workflowCatalogPredicate'
import { engineOf } from '@/platform/persistence/databaseTransaction'
import { tablesOf } from '@/platform/persistence/sessionTables'
import { and, asc, eq, or, sql, type SQL, type SQLWrapper } from 'drizzle-orm'
import type { Actor } from '../application/ports/actor'
import type { QueryContext } from '@/modules/identity-access/public/participants'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import type {
  ResourceCatalogSummaryReadPort,
  ResourceCatalogSummaryReadQuery,
} from '../application/ports/providerResourceCatalogPersistence'
import { createResourceCatalogQueryApplication } from '../application/resourceCatalogQuery'
import { encodeSkillToken } from '../application/skills/skillToken'
import type { CatalogSelectorKind } from '../domain/resourceKinds'
import type { ResourceCatalogQuery } from '../public/queries'
import type { ResourceSummary } from '../public/types'
import { mcpConfigHash, mcpFromPersistenceRow } from './mcpPersistence'
import { pluginConfigHash, pluginFromPersistenceRow } from './pluginPersistence'
import { visibleRowsCondition } from './resourceVisibility'

interface CatalogColumns {
  readonly id: SQLWrapper
  readonly name: SQLWrapper
  readonly description: SQLWrapper
  readonly ownerUserId: SQLWrapper
  readonly visibility: SQLWrapper
}

/** One SQL/projection implementation for pages and exact reads. The exact-id
 * selector stays private to this adapter; public list cursors do not carry it. */
interface SummaryReadSelection extends ResourceCatalogSummaryReadQuery {
  readonly exactId?: string
}

function afterCondition(
  columns: Pick<CatalogColumns, 'id' | 'name'>,
  after: ResourceCatalogSummaryReadQuery['after'],
): SQL<unknown> | undefined {
  if (after === undefined) return undefined
  return or(
    sql`${columns.name} > ${after.name}`,
    and(eq(columns.name, after.name), sql`${columns.id} > ${after.id}`),
  )!
}

function catalogWhere(
  db: PersistenceDb,
  actor: Actor,
  kind: CatalogSelectorKind,
  columns: CatalogColumns,
  query: SummaryReadSelection,
): SQL<unknown> | undefined {
  const visibility = visibleRowsCondition(db, actor, kind, columns)
  const normalizedSearch = query.search?.trim()
  const engine = engineOf(db)
  const matching =
    normalizedSearch === undefined || normalizedSearch === ''
      ? undefined
      : or(
          sql`${engine.instr(sql`lower(${columns.name})`, sql`lower(${normalizedSearch})`)} > 0`,
          sql`${engine.instr(sql`lower(COALESCE(${columns.description}, ''))`, sql`lower(${normalizedSearch})`)} > 0`,
        )
  return and(
    visibility,
    query.exactId === undefined ? undefined : eq(columns.id, query.exactId),
    matching,
    afterCondition(columns, query.after),
  )
}

async function readKind(
  db: PersistenceDb,
  actor: Actor,
  kind: CatalogSelectorKind,
  query: SummaryReadSelection,
): Promise<ResourceSummary[]> {
  switch (kind) {
    case 'agent': {
      const { agents } = tablesOf(db)
      const rows = await db
        .select({
          id: agents.id,
          name: agents.name,
          description: agents.description,
          ownerUserId: agents.ownerUserId,
          visibility: agents.visibility,
          aclRevision: agents.aclRevision,
          updatedAt: agents.updatedAt,
        })
        .from(agents)
        .where(catalogWhere(db, actor, kind, agents, query))
        .orderBy(asc(agents.name), asc(agents.id))
        .limit(query.limit)

      return rows.map((row) => ({
        ref: { kind, id: row.id },
        kind,
        name: row.name,
        description: row.description,
        revision: { kind, updatedAt: row.updatedAt, aclRevision: row.aclRevision },
        visibilityHint: row.visibility,
      }))
    }
    case 'skill': {
      const { skills } = tablesOf(db)
      const rows = await db
        .select({
          id: skills.id,
          name: skills.name,
          description: skills.description,
          ownerUserId: skills.ownerUserId,
          visibility: skills.visibility,
          contentVersion: skills.contentVersion,
          metaRevision: skills.metaRevision,
        })
        .from(skills)
        .where(catalogWhere(db, actor, kind, skills, query))
        .orderBy(asc(skills.name), asc(skills.id))
        .limit(query.limit)

      return rows.map((row) => ({
        ref: { kind, id: row.id },
        kind,
        name: row.name,
        description: row.description,
        revision: {
          kind,
          token: encodeSkillToken({
            skillId: row.id,
            contentVersion: row.contentVersion,
            metaRevision: row.metaRevision,
          }),
        },
        visibilityHint: row.visibility,
      }))
    }
    case 'mcp': {
      const { mcps } = tablesOf(db)
      const rows = await db
        .select()
        .from(mcps)
        .where(catalogWhere(db, actor, kind, mcps, query))
        .orderBy(asc(mcps.name), asc(mcps.id))
        .limit(query.limit)

      return rows.map((row) => {
        const resource = mcpFromPersistenceRow(row)
        return {
          ref: { kind, id: row.id },
          kind,
          name: row.name,
          description: row.description,
          revision: { kind, configHash: mcpConfigHash(resource) },
          visibilityHint: row.visibility,
        }
      })
    }
    case 'plugin': {
      const { plugins } = tablesOf(db)
      const rows = await db
        .select()
        .from(plugins)
        .where(catalogWhere(db, actor, kind, plugins, query))
        .orderBy(asc(plugins.name), asc(plugins.id))
        .limit(query.limit)

      return rows.map((row) => ({
        ref: { kind, id: row.id },
        kind,
        name: row.name,
        description: row.description,
        revision: {
          kind,
          configHash: pluginConfigHash(pluginFromPersistenceRow(row)),
        },
        visibilityHint: row.visibility,
      }))
    }
    case 'workflow': {
      const { workflows } = tablesOf(db)
      const rows = await db
        .select({
          id: workflows.id,
          name: workflows.name,
          description: workflows.description,
          ownerUserId: workflows.ownerUserId,
          visibility: workflows.visibility,
          version: workflows.version,
        })
        .from(workflows)
        .where(
          workflowCatalogPredicate(workflows.id, catalogWhere(db, actor, kind, workflows, query)),
        )
        .orderBy(asc(workflows.name), asc(workflows.id))
        .limit(query.limit)

      return rows.map((row) => ({
        ref: { kind, id: row.id },
        kind,
        name: row.name,
        description: row.description,
        revision: { kind, version: row.version },
        visibilityHint: row.visibility,
      }))
    }
    case 'workgroup': {
      const { workgroups } = tablesOf(db)
      const rows = await db
        .select({
          id: workgroups.id,
          name: workgroups.name,
          description: workgroups.description,
          ownerUserId: workgroups.ownerUserId,
          visibility: workgroups.visibility,
          version: workgroups.version,
        })
        .from(workgroups)
        .where(catalogWhere(db, actor, kind, workgroups, query))
        .orderBy(asc(workgroups.name), asc(workgroups.id))
        .limit(query.limit)

      return rows.map((row) => ({
        ref: { kind, id: row.id },
        kind,
        name: row.name,
        description: row.description,
        revision: { kind, version: row.version },
        visibilityHint: row.visibility,
      }))
    }
  }
}

export function createResourceCatalogSummaryReadPort(
  db: PersistenceDb,
): ResourceCatalogSummaryReadPort {
  const port: ResourceCatalogSummaryReadPort = {
    async readOne(actor, ref) {
      const rows = await readKind(db, actor, ref.kind, { exactId: ref.id, limit: 1 })
      return rows[0] ?? null
    },
    listKind: (actor, kind, query) => readKind(db, actor, kind, query),
  }
  return Object.freeze(port)
}

export interface ResourceCatalogQueryDependencies {
  resolveActor(context: QueryContext): Actor
}

/** 精确 public ResourceCatalogQuery 合同的工厂（两个 provider 共用）。 */
export function createResourceCatalogQuery(
  db: PersistenceDb,
  dependencies: ResourceCatalogQueryDependencies,
): ResourceCatalogQuery {
  return createResourceCatalogQueryApplication({
    summaries: createResourceCatalogSummaryReadPort(db),
    resolveActor: dependencies.resolveActor,
  })
}
