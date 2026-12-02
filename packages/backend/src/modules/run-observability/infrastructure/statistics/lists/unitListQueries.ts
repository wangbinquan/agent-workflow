// RFC-633 §8.5 — the unit list in SQL: filter, search, sort and page every projected unit of the
// scope, with the exact total. The sort and its ties are `unitList.ts`'s (RFC-630): the sort
// value in the asked direction, then newest first, then by id — all in plain columns, so the
// database orders exactly as the in-memory sort did (text columns compare bytes on both engines:
// PostgreSQL's are `COLLATE "C"`). A unit's cost includes the calls its projection has not taken
// in yet (`liveUnitUsageSql`); the lead time of a unit that has not ended runs to now.

import { sql, type SQL } from 'drizzle-orm'
import type { ProcessGateKind } from '@agent-workflow/shared'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import { engineForHandle, tablesOf } from '@/platform/persistence/sessionTables'
import type { ProjectedUnitStatus, ProjectedUnitType } from '../../../domain/projection/rows'
import type {
  ListGateRow,
  ListUnitRow,
  ListWaitRow,
  UnitListQueries,
  UnitListQuery,
} from '../../../application/statistics/lists/ports'
import {
  NO_LIVE_CALLS,
  findUnabsorbedLiveCalls,
  liveCallsCte,
  liveUnitUsageSql,
  presentFactKinds,
} from '../sqlParts'
import {
  EVER,
  andAll,
  batchesOf,
  bool,
  boolOrNull,
  factVariant,
  inList,
  int,
  num,
  numOrNull,
  parseJson,
  phaseConditions,
  rows,
  scopeUnitConditions,
  sliceWindowOfList,
  text,
  textOrNull,
} from './listSql'
import { createListUnitReads } from './unitReads'

/** What a search matches: a part of the folded name, or of the id (`unitList.ts:159-170`). */
function searchCondition(db: object, search: string | null): SQL | null {
  if (search === null || search === '') return null
  const engine = engineForHandle(db)
  return sql`(${engine.instr(sql`o.name_folded`, search)} > 0 OR ${engine.instr(sql`lower(o.unit_id)`, search)} > 0)`
}

function listRowOf(row: Record<string, unknown>): ListUnitRow {
  return {
    unitId: text(row.unit_id),
    unitKind: text(row.unit_kind) === 'case' ? 'case' : 'task',
    type: text(row.unit_type) as ProjectedUnitType,
    capability: text(row.capability),
    subjectId: textOrNull(row.subject_id),
    subjectRevision: numOrNull(row.subject_revision),
    subjectNameFrozen: textOrNull(row.subject_name_frozen),
    name: text(row.unit_name),
    status: text(row.unit_status) as ProjectedUnitStatus,
    startedAt: num(row.started_at),
    ownerUserId: textOrNull(row.owner_user_id),
    origin: text(row.origin),
    outcome: text(row.outcome),
    endedAt: numOrNull(row.ended_at),
    waiting: bool(row.waiting),
    leadMs: numOrNull(row.lead_ms),
    autoMs: numOrNull(row.auto_ms),
    otherMs: numOrNull(row.other_ms),
    autoRecordMs: numOrNull(row.auto_record_ms),
    calls: num(row.calls),
    incompleteCalls: num(row.calls_incomplete),
    unpricedCalls: num(row.calls_unpriced),
    tokenClasses: {
      input: num(row.tok_input),
      cacheRead: num(row.tok_cache_read),
      cacheWrite: num(row.tok_cache_write),
      output: num(row.tok_output),
    },
    costNano: num(row.cost_nano),
    autoRetries: num(row.retry_runs),
    manualRetries: num(row.manual_retries),
    interventions: num(row.interventions),
    firstPass: boolOrNull(row.first_pass),
    typeJson: parseJson(row.type_json),
    archived: row.archived_at !== null && row.archived_at !== undefined,
  }
}

export async function queryUnitPage(
  db: PersistenceDb,
  query: UnitListQuery,
): Promise<{ readonly total: number; readonly rows: readonly ListUnitRow[] }> {
  const t = tablesOf(db)
  const engine = engineForHandle(db)
  const where = andAll([
    scopeUnitConditions(db, query.scope),
    phaseConditions(query.phase),
    searchCondition(db, query.search),
  ])
  const [counted] = await rows(
    db,
    sql`SELECT COUNT(*) AS total FROM ${t.observationUnits} o WHERE ${where}`,
  )
  const total = num(counted?.total)
  const limit = Math.max(0, Math.trunc(query.limit))
  const offset = Math.max(0, Math.trunc(query.offset))
  if (total === 0 || limit === 0 || offset >= total) return { total, rows: [] }

  // The calls a unit made since its projection (running, or ended after it), added to its usage.
  const window = query.phase.kind === 'window' ? query.phase.window : EVER
  const sliceWindow = sliceWindowOfList(query.scope, window)
  const hasCallPlace = (await presentFactKinds(db, sliceWindow, ['call-place'])).has('call-place')
  const liveCalls = hasCallPlace
    ? await findUnabsorbedLiveCalls(db, query.asOf, sliceWindow)
    : NO_LIVE_CALLS
  const hasLiveCalls = liveCalls.kind !== 'none'
  const live = hasLiveCalls ? liveUnitUsageSql(db, query.asOf, sliceWindow) : null
  const plus = (name: string) =>
    hasLiveCalls ? sql.raw(`(o.${name} + COALESCE(lu.${name}, 0))`) : sql.raw(`o.${name}`)
  const sortValue: SQL = (() => {
    switch (query.sort) {
      case 'start':
        return sql`o.started_at`
      case 'lead':
        // An ended unit's lead time as projected; one that has not ended runs to now.
        return sql`COALESCE(o.lead_ms, ${engine.greatest(int(query.asOf), sql`o.started_at`)} - o.started_at)`
      case 'cost':
        return plus('cost_nano')
      case 'interventions':
        return sql`o.interventions`
    }
  })()
  const direction = sql.raw(query.direction === 'asc' ? 'ASC' : 'DESC')
  const found = await rows(
    db,
    sql`${hasLiveCalls ? sql`WITH ${liveCallsCte(db, query.asOf, sliceWindow, liveCalls)} ` : sql``}SELECT o.unit_id AS unit_id, o.unit_kind AS unit_kind, o.type AS unit_type,
        o.capability AS capability, o.subject_id AS subject_id, o.subject_revision AS subject_revision,
        o.subject_name_frozen AS subject_name_frozen, o.name AS unit_name, o.status AS unit_status,
        o.started_at AS started_at, o.owner_user_id AS owner_user_id, o.origin AS origin,
        o.outcome AS outcome, o.ended_at AS ended_at, o.waiting AS waiting, o.lead_ms AS lead_ms,
        o.auto_ms AS auto_ms, o.other_ms AS other_ms, o.auto_record_ms AS auto_record_ms,
        ${plus('calls')} AS calls, ${plus('calls_incomplete')} AS calls_incomplete,
        ${plus('calls_unpriced')} AS calls_unpriced, ${plus('tok_input')} AS tok_input,
        ${plus('tok_cache_read')} AS tok_cache_read, ${plus('tok_cache_write')} AS tok_cache_write,
        ${plus('tok_output')} AS tok_output, ${plus('cost_nano')} AS cost_nano,
        o.retry_runs AS retry_runs, o.manual_retries AS manual_retries,
        o.interventions AS interventions, o.first_pass AS first_pass, o.type_json AS type_json,
        o.archived_at AS archived_at
      FROM ${t.observationUnits} o${live === null ? sql`` : sql` LEFT JOIN (${live}) lu ON lu.unit_id = o.unit_id`}
      WHERE ${where}
      ORDER BY ${sortValue} ${direction}, o.started_at DESC, o.unit_id DESC
      LIMIT ${int(limit)} OFFSET ${int(offset)}`,
  )
  return { total, rows: found.map(listRowOf) }
}

export async function queryUnitGates(
  db: PersistenceDb,
  unitIds: readonly string[],
  variant: 'raw' | 'folded',
): Promise<ListGateRow[]> {
  const t = tablesOf(db)
  const out: ListGateRow[] = []
  for (const batch of batchesOf([...new Set(unitIds)])) {
    const found = await rows(
      db,
      sql`SELECT g.unit_id AS unit_id, g.k_gate_kind AS gate_kind, g.k_stage AS stage_key,
          g.k_instance AS instance_key, g.n_ordinal AS ordinal, g.t_start AS opened_at,
          g.t_end AS closed_at, g.b_void AS is_void, g.b_inherited AS inherited
        FROM ${t.observationUnitFacts} g
        WHERE g.kind = 'gate-round' AND ${inList(sql`g.unit_id`, batch)} AND ${factVariant('g', variant)}
        ORDER BY g.unit_id, g.seq`,
    )
    for (const row of found)
      out.push({
        unitId: text(row.unit_id),
        kind: text(row.gate_kind) as ProcessGateKind,
        stageKey: text(row.stage_key),
        instanceKey: text(row.instance_key),
        ordinal: num(row.ordinal),
        openedAt: num(row.opened_at),
        closedAt: numOrNull(row.closed_at),
        void: bool(row.is_void),
        inherited: bool(row.inherited),
      })
  }
  return out
}

export async function queryUnitWaits(
  db: PersistenceDb,
  unitIds: readonly string[],
  variant: 'raw' | 'folded',
): Promise<ListWaitRow[]> {
  const t = tablesOf(db)
  const out: ListWaitRow[] = []
  for (const batch of batchesOf([...new Set(unitIds)])) {
    const found = await rows(
      db,
      sql`SELECT w.unit_id AS unit_id, w.k_gate_kind AS gate_kind, w.n_wait_ms AS wait_ms
        FROM ${t.observationUnitFacts} w
        WHERE w.kind = 'unit-wait' AND ${inList(sql`w.unit_id`, batch)} AND ${factVariant('w', variant)}`,
    )
    for (const row of found)
      out.push({
        unitId: text(row.unit_id),
        kind: text(row.gate_kind) as ProcessGateKind,
        ms: num(row.wait_ms),
      })
  }
  return out
}

export function createUnitListQueries(db: PersistenceDb): UnitListQueries {
  return {
    ...createListUnitReads(db),
    page: (query) => queryUnitPage(db, query),
    gates: (unitIds, variant) => queryUnitGates(db, unitIds, variant),
    waits: (unitIds, variant) => queryUnitWaits(db, unitIds, variant),
  }
}
