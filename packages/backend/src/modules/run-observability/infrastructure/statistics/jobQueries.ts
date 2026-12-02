// RFC-633 §8.1 / §9 — what statistic jobs read of the projection: whether a finished result no
// longer holds, and how many units a scope holds (to choose between computing now and a job).

import { sql } from 'drizzle-orm'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import { rawRows } from '@/platform/persistence/queryHelpers'
import { tablesOf } from '@/platform/persistence/sessionTables'
import type { StatisticsScope } from '../../application/statistics/ports'
import type { StatisticJobQueries } from '../../application/statistics/statisticJobs'
import { inList, scopeConditions } from './sqlParts'

async function firstRow(db: PersistenceDb, query: ReturnType<typeof sql>) {
  const rows = (await Promise.resolve(rawRows(db, query))) as Record<string, unknown>[]
  return rows[0]
}

async function unitsChangedInScope(
  db: PersistenceDb,
  scope: StatisticsScope,
  since: number,
): Promise<boolean> {
  if (scope.types.length === 0) return false
  const t = tablesOf(db)
  const row = await firstRow(
    db,
    sql`SELECT
        (SELECT COUNT(*) FROM (SELECT 1 AS x FROM ${t.observationUnits} o
          WHERE ${scopeConditions(db, scope)} AND o.last_projected_at > ${since} LIMIT 1) a) AS changed,
        (SELECT COUNT(*) FROM (SELECT 1 AS x FROM ${t.observationUnits} d
          WHERE d.row_state = 'tombstone' AND d.deleted_at > ${since}
            AND d.started_at >= ${scope.from} AND d.started_at < ${scope.to}
            AND ${inList(sql`d.type`, scope.types)}${
              // A tombstone keeps the type and the capability its unit was projected with: a unit of
              // another capability that was deleted does not make this capability's result stale.
              scope.capability === null ? sql`` : sql` AND d.capability = ${scope.capability}`
            } LIMIT 1) b) AS deleted`,
  )
  return Number(row?.changed ?? 0) > 0 || Number(row?.deleted ?? 0) > 0
}

async function platformCallsChanged(
  db: PersistenceDb,
  scope: StatisticsScope,
  window: { readonly from: number; readonly to: number },
  since: number,
): Promise<boolean> {
  const t = tablesOf(db)
  const ownerFilter = scope.viewer.canReadAll
    ? sql`1 = 1`
    : sql`c.owner_user_id = ${scope.viewer.userId}`
  const row = await firstRow(
    db,
    sql`SELECT 1 AS x FROM ${t.observationCalls} c
        WHERE c.task_id IS NULL AND ${ownerFilter}
          AND c.started_at >= ${window.from} AND c.started_at < ${window.to}
          AND c.updated_at > ${since}
        LIMIT 1`,
  )
  return row !== undefined
}

export function createStatisticJobQueries(db: PersistenceDb): StatisticJobQueries {
  return {
    async changedSince(scope, since, options) {
      if (await unitsChangedInScope(db, scope, since)) return true
      const prev = options?.previousWindow ?? null
      if (prev !== null && (await unitsChangedInScope(db, { ...scope, ...prev }, since))) {
        return true
      }
      if (options?.includePlatform === true) {
        if (await platformCallsChanged(db, scope, { from: scope.from, to: scope.to }, since)) {
          return true
        }
        if (prev !== null && (await platformCallsChanged(db, scope, prev, since))) {
          return true
        }
      }
      return false
    },

    async count(scope) {
      const t = tablesOf(db)
      const row = await firstRow(
        db,
        sql`SELECT COUNT(*) AS units FROM ${t.observationUnits} o WHERE ${scopeConditions(db, scope)}`,
      )
      return Number(row?.units ?? 0)
    },
  }
}
