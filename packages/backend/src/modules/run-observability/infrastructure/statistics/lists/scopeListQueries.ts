// RFC-633 §8.8 — the scope picker in SQL: every projected unit that started in the window, counted
// by type and capability (before any "only" filter), each capability with its newest unit and the
// newest name frozen on its units; the revisions a capability's units ran (`observationQueries.ts`
// `createScopeList`, without its limit).

import { sql } from 'drizzle-orm'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import { tablesOf } from '@/platform/persistence/sessionTables'
import type { ProjectedUnitType } from '../../../domain/projection/rows'
import type {
  ListCapabilityCount,
  ListScope,
  ListUnitRef,
  ListWindow,
  ScopeListQueries,
} from '../../../application/statistics/lists/ports'
import {
  andAll,
  batchesOf,
  inList,
  num,
  rows,
  scopeUnitConditions,
  startedIn,
  text,
  textOrNull,
  unitRefColumns,
  unitRefOf,
} from './listSql'
import { createListUnitReads } from './unitReads'

const NAMED = sql`(CASE WHEN o.subject_name_frozen IS NOT NULL AND o.subject_name_frozen <> '' THEN 1 ELSE 0 END)`

export async function queryCapabilityCounts(
  db: PersistenceDb,
  scope: ListScope,
  window: ListWindow,
): Promise<ListCapabilityCount[]> {
  const t = tablesOf(db)
  const groups = await rows(
    db,
    sql`SELECT x.unit_type AS unit_type, x.capability AS capability, COUNT(*) AS units,
        MAX(CASE WHEN x.r = 1 THEN x.unit_id END) AS newest_id,
        MAX(CASE WHEN x.named = 1 AND x.nr = 1 THEN x.subject_name_frozen END) AS newest_name
      FROM (
        SELECT o.type AS unit_type, o.capability AS capability, o.unit_id AS unit_id,
          o.subject_name_frozen AS subject_name_frozen, ${NAMED} AS named,
          ROW_NUMBER() OVER (PARTITION BY o.type, o.capability ORDER BY o.started_at DESC, o.unit_id DESC) AS r,
          ROW_NUMBER() OVER (PARTITION BY o.type, o.capability, ${NAMED} ORDER BY o.started_at DESC, o.unit_id DESC) AS nr
        FROM ${t.observationUnits} o
        WHERE ${andAll([scopeUnitConditions(db, scope), startedIn('o', window)])}
      ) x
      GROUP BY x.unit_type, x.capability`,
  )
  const newestIds = groups.map((row) => text(row.newest_id))
  const newest = new Map<string, ListUnitRef>()
  for (const batch of batchesOf(newestIds)) {
    const found = await rows(
      db,
      sql`SELECT ${unitRefColumns('o')} FROM ${t.observationUnits} o WHERE ${inList(sql`o.unit_id`, batch)}`,
    )
    for (const row of found) {
      const unit = unitRefOf(row)
      newest.set(unit.unitId, unit)
    }
  }
  return groups.flatMap((row) => {
    const unit = newest.get(text(row.newest_id))
    if (unit === undefined) return []
    return [
      {
        type: text(row.unit_type) as ProjectedUnitType,
        capability: text(row.capability),
        units: num(row.units),
        newest: unit,
        newestFrozenName: textOrNull(row.newest_name),
      },
    ]
  })
}

export async function queryRevisions(
  db: PersistenceDb,
  scope: ListScope,
  window: ListWindow,
): Promise<{ revision: number; units: number }[]> {
  const t = tablesOf(db)
  const found = await rows(
    db,
    sql`SELECT o.subject_revision AS revision, COUNT(*) AS units FROM ${t.observationUnits} o
      WHERE ${andAll([
        scopeUnitConditions(db, scope),
        startedIn('o', window),
        sql`o.subject_revision IS NOT NULL`,
      ])}
      GROUP BY o.subject_revision`,
  )
  return found
    .map((row) => ({ revision: num(row.revision), units: num(row.units) }))
    .sort((a, b) => b.revision - a.revision)
}

export function createScopeListQueries(db: PersistenceDb): ScopeListQueries {
  return {
    ...createListUnitReads(db),
    capabilities: (scope, window) => queryCapabilityCounts(db, scope, window),
    revisions: (scope, window) => queryRevisions(db, scope, window),
  }
}
