// RFC-633 §8.5–§8.8 — what every list reads of the units themselves: how many a scope holds in a
// phase before any filter narrows them, the newest of them, and the newest name frozen on them —
// what the capability echo is looked up with (`scopeLoader.ts` `capabilityRef`) — and the newest
// units of a scope (the scope picker, the catalogue of an "only" stage).

import { sql } from 'drizzle-orm'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import { tablesOf } from '@/platform/persistence/sessionTables'
import type {
  ListPhase,
  ListScope,
  ListSeen,
  ListUnitReads,
  ListUnitRef,
} from '../../../application/statistics/lists/ports'
import {
  NEWEST_FIRST,
  andAll,
  int,
  num,
  phaseConditions,
  rows,
  scopeUnitConditions,
  text,
  unitRefColumns,
  unitRefOf,
} from './listSql'

export async function newestUnits(
  db: PersistenceDb,
  scope: ListScope,
  phase: ListPhase,
  limit: number,
): Promise<ListUnitRef[]> {
  const t = tablesOf(db)
  const found = await rows(
    db,
    sql`SELECT ${unitRefColumns('o')} FROM ${t.observationUnits} o
      WHERE ${andAll([scopeUnitConditions(db, scope), phaseConditions(phase)])}
      ORDER BY ${NEWEST_FIRST('o')} LIMIT ${int(Math.max(1, Math.trunc(limit)))}`,
  )
  return found.map((row) => unitRefOf(row))
}

export async function seenUnits(
  db: PersistenceDb,
  scope: ListScope,
  phase: ListPhase,
): Promise<ListSeen> {
  const t = tablesOf(db)
  const where = andAll([scopeUnitConditions(db, scope), phaseConditions(phase)])
  const [counted, newest, named] = await Promise.all([
    rows(db, sql`SELECT COUNT(*) AS units FROM ${t.observationUnits} o WHERE ${where}`),
    newestUnits(db, scope, phase, 1),
    rows(
      db,
      sql`SELECT o.subject_name_frozen AS name, o.started_at AS started_at, o.unit_id AS unit_id
        FROM ${t.observationUnits} o
        WHERE ${where} AND o.subject_name_frozen IS NOT NULL AND o.subject_name_frozen <> ''
        ORDER BY ${NEWEST_FIRST('o')} LIMIT 1`,
    ),
  ])
  const first = named[0]
  return {
    units: num(counted[0]?.units),
    newest: newest[0] ?? null,
    newestNamed:
      first === undefined
        ? null
        : { name: text(first.name), startedAt: num(first.started_at), unitId: text(first.unit_id) },
  }
}

export function createListUnitReads(db: PersistenceDb): ListUnitReads {
  return {
    seen: (scope, phase) => seenUnits(db, scope, phase),
    newest: (scope, phase, limit) => newestUnits(db, scope, phase, limit),
  }
}
