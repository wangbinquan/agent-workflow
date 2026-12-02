// RFC-633 §8.6 — "right now" in SQL: exact counts of the unfinished units of a scope (none
// archived), their open gate rounds oldest first a page at a time, and the unresolved alerts of
// the scope's units newest first a page at a time (`liveState.ts`, without its limits).
//
// A round is the unit's own, not void, not closed, of a unit that has not ended; rows keyed by a
// workgroup member are read in the viewer's view (design §2.2 #7). An alert is listed only from a
// unit's `alert` rows: the alerts of a task that is no unit stay out, as before.

import { sql, type SQL } from 'drizzle-orm'
import type { ProcessGateKind } from '@agent-workflow/shared'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import { tablesOf } from '@/platform/persistence/sessionTables'
import type {
  ListAlertRow,
  ListOpenRound,
  ListPageRequest,
  ListScope,
  ListVariant,
  LiveCounts,
  LiveQueries,
} from '../../../application/statistics/lists/ports'
import {
  andAll,
  factVariant,
  int,
  num,
  numOrNull,
  parseJson,
  phaseConditions,
  rows,
  scopeUnitConditions,
  text,
  unitRefColumns,
  unitRefOf,
  variantOfViewer,
} from './listSql'
import { createListUnitReads } from './unitReads'

/** The open rounds of the scope's unfinished units: `FROM … WHERE …`. */
function openRoundsFrom(db: object, scope: ListScope, variant: ListVariant): SQL {
  const t = tablesOf(db)
  // Drive from `observation_units` via `observation_units_open_idx` (`row_state = 'projected' AND
  // ended_at IS NULL AND archived_at IS NULL`) and probe `observation_unit_facts` on its PK
  // `(unit_id, kind)` instead of scanning every historical `gate-round` fact row.
  return sql`FROM ${t.observationUnits} o CROSS JOIN ${t.observationUnitFacts} g
    WHERE ${andAll([
      scopeUnitConditions(db, scope),
      phaseConditions({ kind: 'open' }),
      sql`g.unit_id = o.unit_id`,
      sql`g.kind = 'gate-round'`,
      sql`g.t_end IS NULL`,
      sql`COALESCE(g.b_void, FALSE) = FALSE`,
      sql`COALESCE(g.b_inherited, FALSE) = FALSE`,
      factVariant('g', variant),
    ])}`
}

/** The unresolved alerts of the scope's units that are not archived: `FROM … WHERE …`. */
function openAlertsFrom(db: object, scope: ListScope): SQL {
  const t = tablesOf(db)
  return sql`FROM ${t.observationUnitFacts} a JOIN ${t.observationUnits} o ON o.unit_id = a.unit_id
    WHERE ${andAll([
      sql`a.kind = 'alert'`,
      sql`a.k_status = 'open'`,
      factVariant('a', variantOfViewer(scope.viewer)),
      scopeUnitConditions(db, scope),
      sql`o.archived_at IS NULL`,
    ])}`
}

export async function queryLiveCounts(db: PersistenceDb, scope: ListScope): Promise<LiveCounts> {
  const t = tablesOf(db)
  const [units, alerts] = await Promise.all([
    rows(
      db,
      sql`SELECT
          SUM(CASE WHEN o.status = 'active' AND o.waiting = FALSE THEN 1 ELSE 0 END) AS running,
          SUM(CASE WHEN o.status = 'active' AND o.waiting = TRUE THEN 1 ELSE 0 END) AS waiting,
          SUM(CASE WHEN o.status = 'interrupted' THEN 1 ELSE 0 END) AS interrupted
        FROM ${t.observationUnits} o
        WHERE ${andAll([
          scopeUnitConditions(db, scope),
          sql`o.ended_at IS NULL`,
          sql`o.archived_at IS NULL`,
          sql`o.status IN ('active', 'interrupted')`,
        ])}`,
    ),
    rows(db, sql`SELECT COUNT(*) AS total ${openAlertsFrom(db, scope)}`),
  ])
  return {
    running: num(units[0]?.running),
    waiting: num(units[0]?.waiting),
    interrupted: num(units[0]?.interrupted),
    openAlerts: num(alerts[0]?.total),
  }
}

export async function queryOldestOpenRound(
  db: PersistenceDb,
  scope: ListScope,
  variant: ListVariant,
): Promise<number | null> {
  const [row] = await rows(
    db,
    sql`SELECT MIN(g.t_start) AS oldest ${openRoundsFrom(db, scope, variant)}`,
  )
  return numOrNull(row?.oldest)
}

export async function queryOpenRounds(
  db: PersistenceDb,
  scope: ListScope,
  variant: ListVariant,
  page: ListPageRequest,
): Promise<{
  readonly total: number
  readonly before: number
  readonly rows: readonly ListOpenRound[]
}> {
  const from = openRoundsFrom(db, scope, variant)
  const [counted] = await rows(db, sql`SELECT COUNT(*) AS total ${from}`)
  const total = num(counted?.total)
  const limit = Math.max(0, Math.trunc(page.limit))
  const offset = Math.max(0, Math.trunc(page.offset))
  if (total === 0 || limit === 0 || offset >= total) return { total, before: 0, rows: [] }
  // The opening times at the two ends of the page; rows tied with them are all returned.
  const [edges] = await rows(
    db,
    sql`SELECT MIN(x.opened) AS lo, MAX(x.opened) AS hi FROM (
        SELECT g.t_start AS opened ${from} ORDER BY g.t_start ASC LIMIT ${int(limit)} OFFSET ${int(offset)}
      ) x`,
  )
  const lo = num(edges?.lo)
  const hi = num(edges?.hi)
  const [earlier, found] = await Promise.all([
    rows(db, sql`SELECT COUNT(*) AS earlier_rows ${from} AND g.t_start < ${lo}`),
    rows(
      db,
      sql`SELECT ${unitRefColumns('o')}, g.k_gate_kind AS gate_kind, g.k_stage AS stage_key,
          g.k_instance AS instance_key, g.n_ordinal AS ordinal, g.t_start AS opened_at
        ${from} AND g.t_start >= ${lo} AND g.t_start <= ${hi}`,
    ),
  ])
  return {
    total,
    before: num(earlier[0]?.earlier_rows),
    rows: found.map((row) => ({
      unit: unitRefOf(row),
      kind: text(row.gate_kind) as ProcessGateKind,
      stageKey: text(row.stage_key),
      instanceKey: text(row.instance_key),
      ordinal: num(row.ordinal),
      openedAt: num(row.opened_at),
    })),
  }
}

export async function queryOpenAlerts(
  db: PersistenceDb,
  scope: ListScope,
  page: ListPageRequest,
): Promise<ListAlertRow[]> {
  const limit = Math.max(0, Math.trunc(page.limit))
  if (limit === 0) return []
  const found = await rows(
    db,
    sql`SELECT a.k_ref AS alert_id, a.j_extra AS payload, a.t_start AS detected_at,
        a.t_end AS resolved_at, ${unitRefColumns('o')}
      ${openAlertsFrom(db, scope)}
      ORDER BY a.t_start DESC, a.k_ref DESC
      LIMIT ${int(limit)} OFFSET ${int(Math.max(0, Math.trunc(page.offset)))}`,
  )
  return found.map((row) => {
    const payload = parseJson(row.payload)
    const fields =
      payload !== null && typeof payload === 'object'
        ? (payload as { readonly rule?: unknown; readonly severity?: unknown })
        : {}
    return {
      id: text(row.alert_id),
      rule: text(fields.rule),
      severity: text(fields.severity),
      detectedAt: num(row.detected_at),
      resolvedAt: numOrNull(row.resolved_at),
      unit: unitRefOf(row),
    }
  })
}

export function createLiveQueries(db: PersistenceDb): LiveQueries {
  return {
    ...createListUnitReads(db),
    counts: (scope) => queryLiveCounts(db, scope),
    oldestOpenRound: (scope, variant) => queryOldestOpenRound(db, scope, variant),
    openRounds: (scope, variant, page) => queryOpenRounds(db, scope, variant, page),
    openAlerts: (scope, page) => queryOpenAlerts(db, scope, page),
  }
}
