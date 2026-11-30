// RFC-633 §8.1 / §9 — what statistic jobs read of the projection: whether a finished result no
// longer holds, and how many units a scope holds (to choose between computing now and a job).

import { sql } from 'drizzle-orm'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import { rawRows } from '@/platform/persistence/queryHelpers'
import { tablesOf } from '@/platform/persistence/sessionTables'
import type { StatisticJobQueries } from '../../application/statistics/statisticJobs'
import { inList, scopeConditions } from './sqlParts'

async function firstRow(db: PersistenceDb, query: ReturnType<typeof sql>) {
  const rows = (await Promise.resolve(rawRows(db, query))) as Record<string, unknown>[]
  return rows[0]
}

export function createStatisticJobQueries(db: PersistenceDb): StatisticJobQueries {
  return {
    async changedSince(scope, since) {
      const t = tablesOf(db)
      // A unit of the window projected again after the job finished, or deleted since. A unit's
      // row keeps its start time when it becomes a tombstone, so a deletion in the window is seen.
      const row = await firstRow(
        db,
        sql`SELECT
            (SELECT COUNT(*) FROM (SELECT 1 AS x FROM ${t.observationUnits} o
              WHERE ${scopeConditions(db, scope)} AND o.last_projected_at > ${since} LIMIT 1) a) AS changed,
            (SELECT COUNT(*) FROM (SELECT 1 AS x FROM ${t.observationUnits} d
              WHERE d.row_state = 'tombstone' AND d.deleted_at > ${since}
                AND d.started_at >= ${scope.from} AND d.started_at < ${scope.to}
                AND ${inList(sql`d.type`, scope.types)} LIMIT 1) b) AS deleted`,
      )
      return Number(row?.changed ?? 0) > 0 || Number(row?.deleted ?? 0) > 0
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
