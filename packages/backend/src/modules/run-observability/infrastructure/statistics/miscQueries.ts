// RFC-633 §8 — the smaller reads of a summary: what the units started (read live from the call
// ledger), resolved alerts by page, revisions, the data note, the newest units of a scope, the
// capabilities of a scope with their newest unit, and the values an "only" filter can take.

import { sql, type SQL } from 'drizzle-orm'
import { rawRows } from '@/platform/persistence/queryHelpers'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import { tablesOf } from '@/platform/persistence/sessionTables'
import type { ProjectedUnitType } from '../../domain/projection/rows'
import type {
  CandidateKey,
  InvokedTotals,
  PartRestriction,
  SampleGrouping,
  ScopeAlert,
  ScopeNote,
  ScopeUnitRef,
  StageRowRestriction,
  StatisticsScope,
} from '../../application/statistics/ports'
import { sampleSqlInternals } from './sampleQueries'
import {
  LIVE_CALL_HORIZON_MS,
  liveUnitUsageSql,
  scopeConditions,
  sliceWindowOf,
  valuesTable,
  windowConditions,
  type SliceWindow,
} from './sqlParts'

const num = (value: unknown): number =>
  value === null || value === undefined ? 0 : Number(value)
const numOrNull = (value: unknown): number | null =>
  value === null || value === undefined ? null : Number(value)
const text = (value: unknown): string => (value === null || value === undefined ? '' : String(value))

const windowOf = (scope: StatisticsScope): SliceWindow => sliceWindowOf(scope)

async function rows(db: PersistenceDb, query: SQL): Promise<Record<string, unknown>[]> {
  return (await Promise.resolve(rawRows(db, query))) as Record<string, unknown>[]
}

function unitRefOf(row: Record<string, unknown>): ScopeUnitRef {
  return {
    unitId: text(row.unit_id),
    type: text(row.type) as ProjectedUnitType,
    subjectId: row.subject_id === null || row.subject_id === undefined ? null : text(row.subject_id),
    subjectRevision: numOrNull(row.subject_revision),
    subjectNameFrozen:
      row.subject_name_frozen === null || row.subject_name_frozen === undefined
        ? null
        : text(row.subject_name_frozen),
    capability: text(row.capability),
    name: text(row.name),
    startedAt: num(row.started_at),
  }
}

/**
 * What the tasks the units started spent, once per task (`unitView.ts` `invokedOf`): the first
 * stage that started each task (units newest first, then assembly order); tasks that are units
 * of the scope themselves left out when `excludeScopeUnits`. Read live from the call ledger: a
 * started task's spend keeps moving after its parent ended (design §2.2 #15).
 */
export async function queryInvoked(
  db: PersistenceDb,
  input: {
    readonly scope: StatisticsScope
    /** Stage restriction of the parts (only a stage keeps invoked tasks). */
    readonly stageKeys: readonly string[] | null
    readonly excludeScopeUnits: boolean
    /** Rows of a breakdown by stage: totals per row (each row with what it holds). */
    readonly stageRows?: readonly StageRowRestriction[]
  },
): Promise<{ readonly total: InvokedTotals | null; readonly byRow: ReadonlyMap<string, InvokedTotals> }> {
  const t = tablesOf(db)
  const window = windowOf(input.scope)
  const u = sql`(SELECT o.unit_id AS unit_id, ROW_NUMBER() OVER (ORDER BY o.started_at DESC, o.unit_id DESC) AS r
    FROM ${t.observationUnits} o WHERE ${scopeConditions(db, input.scope)})`
  const stageFilter =
    input.stageKeys === null
      ? sql`1 = 1`
      : input.stageKeys.length === 0
        ? sql`1 = 0`
        : sql`i.k_stage IN (${sql.join(
            input.stageKeys.map((key) => sql`${key}`),
            sql.raw(', '),
          )})`
  const exclusion = input.excludeScopeUnits
    ? sql`AND i.k_ref NOT IN (SELECT su.unit_id FROM ${u} su)`
    : sql``
  // The invoked rows the parts keep, and each started task's spend, live: every call of the task,
  // ended or running (`usageTotals`, read by task). Only the started tasks' calls are read.
  const kept = sql`SELECT i.k_ref AS task_id, i.k_stage AS stage, uu.r AS r, i.seq AS seq
    FROM ${t.observationUnitFacts} i JOIN ${u} uu ON uu.unit_id = i.unit_id
    WHERE i.kind = 'invoked' AND ${windowConditions('i', window)} AND ${stageFilter} ${exclusion}`
  const spendOf = (tasks: SQL) => sql`(SELECT c.task_id AS task_id,
      SUM(c.input_tokens + c.cache_read_tokens + c.cache_write_tokens + c.output_tokens) AS tokens,
      SUM(c.cost_nano) AS cost,
      SUM(CASE WHEN c.cost_state IN ('unpriced', 'partial') THEN 1 ELSE 0 END) AS unpriced
    FROM ${t.observationCalls} c WHERE c.task_id IN (${tasks}) GROUP BY c.task_id)`
  const first = await rows(
    db,
    sql`WITH k AS (${kept})
      SELECT x.task_id AS task_id, x.stage AS stage, s.tokens AS tokens, s.cost AS cost, s.unpriced AS unpriced
      FROM (
        SELECT k.task_id AS task_id, k.stage AS stage,
          ROW_NUMBER() OVER (PARTITION BY k.task_id ORDER BY k.r, k.seq) AS pick
        FROM k
      ) x LEFT JOIN ${spendOf(sql`SELECT DISTINCT k.task_id FROM k`)} s ON s.task_id = x.task_id
      WHERE x.pick = 1`,
  )
  const byStage = new Map<string, { tasks: number; tokens: number; costNano: number; unpriced: boolean }>()
  let tokens = 0
  let cost = 0
  let unpriced = false
  for (const row of first) {
    const stage = text(row.stage)
    const entry = byStage.get(stage) ?? { tasks: 0, tokens: 0, costNano: 0, unpriced: false }
    entry.tasks++
    entry.tokens += num(row.tokens)
    entry.costNano += num(row.cost)
    entry.unpriced ||= num(row.unpriced) > 0
    byStage.set(stage, entry)
    tokens += num(row.tokens)
    cost += num(row.cost)
    unpriced ||= num(row.unpriced) > 0
  }
  const total: InvokedTotals | null =
    first.length === 0
      ? null
      : {
          tasks: first.length,
          tokens,
          costNano: cost,
          unpriced,
          byStage: [...byStage]
            .map(([stageKey, value]) => ({ stageKey, ...value }))
            .sort((a, b) => b.costNano - a.costNano || a.stageKey.localeCompare(b.stageKey)),
        }

  const byRow = new Map<string, InvokedTotals>()
  if (input.stageRows !== undefined && input.stageRows.length > 0) {
    const map = valuesTable(
      ['atom_stage', 'row_key'],
      input.stageRows.flatMap((row) => row.stageKeys.map((key) => [sql`${key}`, sql`${row.key}`])),
    )
    const perRow = await rows(
      db,
      sql`WITH k AS (${kept})
        SELECT x.row_key AS row_key, COUNT(*) AS tasks, SUM(COALESCE(s.tokens, 0)) AS tokens,
          SUM(COALESCE(s.cost, 0)) AS cost, SUM(COALESCE(s.unpriced, 0)) AS unpriced
        FROM (
          SELECT DISTINCT m.row_key AS row_key, k.task_id AS task_id
          FROM k JOIN ${map} m ON m.atom_stage = k.stage
        ) x LEFT JOIN ${spendOf(sql`SELECT DISTINCT k.task_id FROM k`)} s ON s.task_id = x.task_id
        GROUP BY x.row_key`,
    )
    for (const row of perRow) {
      byRow.set(text(row.row_key), {
        tasks: num(row.tasks),
        tokens: num(row.tokens),
        costNano: num(row.cost),
        unpriced: num(row.unpriced) > 0,
        byStage: [],
      })
    }
  }
  return { total, byRow }
}

/** Resolved alerts of the scope's units, newest first (`newestAlertFirst`), one page. */
export async function queryResolvedAlerts(
  db: PersistenceDb,
  scope: StatisticsScope,
  page: { readonly offset: number; readonly limit: number },
): Promise<{ readonly items: readonly ScopeAlert[]; readonly total: number }> {
  const t = tablesOf(db)
  const window = windowOf(scope)
  const base = sql`FROM ${t.observationUnitFacts} a JOIN ${t.observationUnits} o ON o.unit_id = a.unit_id
    WHERE a.kind = 'alert' AND a.k_status = 'resolved' AND ${windowConditions('a', window)}
      AND ${scopeConditions(db, scope)}`
  const [countRow] = await rows(db, sql`SELECT COUNT(*) AS total ${base}`)
  const items = await rows(
    db,
    sql`SELECT a.k_ref AS id, a.j_extra AS payload, a.t_start AS detected_at, a.t_end AS resolved_at,
        o.unit_id AS unit_id, o.type AS type, o.subject_id AS subject_id,
        o.subject_revision AS subject_revision, o.subject_name_frozen AS subject_name_frozen,
        o.capability AS capability, o.name AS name, o.started_at AS started_at,
        o.archived_at AS archived_at
      ${base}
      ORDER BY a.t_start DESC, a.k_ref DESC
      LIMIT ${Math.max(0, Math.trunc(page.limit))} OFFSET ${Math.max(0, Math.trunc(page.offset))}`,
  )
  return {
    total: num(countRow?.total),
    items: items.map((row) => {
      let payload: { rule?: unknown; severity?: unknown } = {}
      try {
        payload = typeof row.payload === 'string' ? JSON.parse(row.payload) : {}
      } catch {
        payload = {}
      }
      return {
        id: text(row.id),
        rule: text(payload.rule),
        severity: text(payload.severity),
        detectedAt: num(row.detected_at),
        resolvedAt: numOrNull(row.resolved_at),
        unit: unitRefOf(row),
        archived: row.archived_at !== null && row.archived_at !== undefined,
      }
    }),
  }
}

/** Revisions of the scope's units, newest first (`revisionsOf`). */
export async function queryRevisions(
  db: PersistenceDb,
  scopes: readonly StatisticsScope[],
): Promise<{ revision: number; units: number }[]> {
  const counts = new Map<number, number>()
  const t = tablesOf(db)
  for (const scope of scopes) {
    const found = await rows(
      db,
      sql`SELECT o.subject_revision AS revision, COUNT(*) AS units FROM ${t.observationUnits} o
        WHERE ${scopeConditions(db, scope)} AND o.subject_revision IS NOT NULL
        GROUP BY o.subject_revision`,
    )
    for (const row of found) counts.set(num(row.revision), (counts.get(num(row.revision)) ?? 0) + num(row.units))
  }
  return [...counts].map(([revision, units]) => ({ revision, units })).sort((a, b) => b.revision - a.revision)
}

/** The data note of the scope's units (`dataNoteOf`, without the limit it no longer has). */
export async function queryNote(db: PersistenceDb, scope: StatisticsScope): Promise<ScopeNote> {
  const t = tablesOf(db)
  const [row] = await rows(
    db,
    sql`SELECT COUNT(*) AS units,
        SUM(CASE WHEN o.status IN ('succeeded', 'failed', 'canceled') AND o.has_usage_record = FALSE THEN 1 ELSE 0 END) AS without_usage,
        SUM(CASE WHEN o.status IN ('succeeded', 'failed', 'canceled') AND o.auto_record_ms IS NULL THEN 1 ELSE 0 END) AS without_runtime,
        SUM(o.runs_without_cause) AS without_cause
      FROM ${t.observationUnits} o WHERE ${scopeConditions(db, scope)}`,
  )
  return {
    units: num(row?.units),
    unitsWithoutUsage: num(row?.without_usage),
    unitsWithoutRuntime: num(row?.without_runtime),
    runsWithoutCause: num(row?.without_cause),
  }
}

/** The newest units of a scope (units newest first: start, then id). */
export async function queryNewestUnits(
  db: PersistenceDb,
  scope: StatisticsScope,
  limit: number,
): Promise<readonly ScopeUnitRef[]> {
  const t = tablesOf(db)
  const found = await rows(
    db,
    sql`SELECT o.unit_id AS unit_id, o.type AS type, o.subject_id AS subject_id,
        o.subject_revision AS subject_revision, o.subject_name_frozen AS subject_name_frozen,
        o.capability AS capability, o.name AS name, o.started_at AS started_at
      FROM ${t.observationUnits} o WHERE ${scopeConditions(db, scope)}
      ORDER BY o.started_at DESC, o.unit_id DESC LIMIT ${Math.max(1, Math.trunc(limit))}`,
  )
  return found.map(unitRefOf)
}

/**
 * The capabilities of a scope with their unit counts and newest unit, ordered as the in-memory
 * engine meets them: by their newest unit, newest first (`hintsAcross`' groups).
 */
export async function queryCapabilityGroups(
  db: PersistenceDb,
  scope: StatisticsScope,
): Promise<readonly { readonly units: number; readonly newest: ScopeUnitRef }[]> {
  const t = tablesOf(db)
  const found = await rows(
    db,
    sql`SELECT x.units AS units, x.unit_id AS unit_id, x.type AS type, x.subject_id AS subject_id,
        x.subject_revision AS subject_revision, x.subject_name_frozen AS subject_name_frozen,
        x.capability AS capability, x.name AS name, x.started_at AS started_at
      FROM (
        SELECT o.unit_id AS unit_id, o.type AS type, o.subject_id AS subject_id,
          o.subject_revision AS subject_revision, o.subject_name_frozen AS subject_name_frozen,
          o.capability AS capability, o.name AS name, o.started_at AS started_at,
          COUNT(*) OVER (PARTITION BY o.type, o.capability) AS units,
          ROW_NUMBER() OVER (PARTITION BY o.type, o.capability ORDER BY o.started_at DESC, o.unit_id DESC) AS pick
        FROM ${t.observationUnits} o WHERE ${scopeConditions(db, scope)}
      ) x
      WHERE x.pick = 1
      ORDER BY x.started_at DESC, x.unit_id DESC`,
  )
  return found.map((row) => ({ units: num(row.units), newest: unitRefOf(row) }))
}

/**
 * The keys a part dimension takes among the scope's units under the parts (`breakdown.ts`
 * `partKeysOf`): the candidates of an "only" filter (design §8.4).
 */
export async function queryCandidateKeys(
  db: PersistenceDb,
  input: {
    readonly scope: StatisticsScope
    readonly parts: readonly PartRestriction[]
    readonly dimension: 'agent' | 'model' | 'system'
    readonly asOf: number
  },
): Promise<readonly CandidateKey[]> {
  const grouping: SampleGrouping = { kind: input.dimension }
  const plan = sampleSqlInternals.planOf(db, {
    scope: input.scope,
    parts: input.parts,
    spec: { grain: 'part', runsAre: 'calls', usage: 'calls', gates: false, wrapperKey: null },
    grouping,
    asOf: input.asOf,
  })
  const atom = input.dimension === 'model' ? 'model-slice' : 'call-slice'
  const kept = sampleSqlInternals.kept(plan, atom)
  const keys = new Map<string, CandidateKey>()
  if (kept !== null) {
    const found = await rows(
      db,
      sql`${plan.ctes} SELECT x.grp AS grp, x.k_agent_name AS agent_name, x.k_runtime AS runtime,
          x.k_runtime_name AS runtime_name, x.k_protocol AS protocol, x.k_model AS model
        FROM ${kept} x ORDER BY x.started_at DESC, x.unit_id DESC, x.seq ASC`,
    )
    for (const row of found) {
      const key = text(row.grp)
      if (keys.has(key)) continue
      keys.set(
        key,
        input.dimension === 'model'
          ? {
              key,
              model: {
                runtimeKey: text(row.runtime),
                runtimeName: row.runtime_name === null ? null : text(row.runtime_name),
                protocol: text(row.protocol),
                model: text(row.model),
              },
            }
          : input.dimension === 'agent'
            ? { key, agentName: row.agent_name === null || row.agent_name === '' ? null : text(row.agent_name) }
            : { key },
      )
    }
  }
  if (input.dimension === 'system') {
    // System kinds of executions as well (`partKeysOf`).
    const executions = sampleSqlInternals.kept(plan, 'execution')
    if (executions !== null) {
      const found = await rows(db, sql`${plan.ctes} SELECT DISTINCT x.grp AS grp FROM ${executions} x`)
      for (const row of found) if (!keys.has(text(row.grp))) keys.set(text(row.grp), { key: text(row.grp) })
    }
  }
  return [...keys.values()]
}

/** Run attributes of the scope's units: what an origin, owner or version filter can take. */
export async function queryAttributeKeys(
  db: PersistenceDb,
  scope: StatisticsScope,
  kind: 'origin' | 'owner' | 'version',
): Promise<readonly string[]> {
  const t = tablesOf(db)
  const column =
    kind === 'origin'
      ? sql`o.origin`
      : kind === 'owner'
        ? sql`COALESCE(o.owner_user_id, '-')`
        : sql`COALESCE(CAST(o.subject_revision AS TEXT), '-')`
  const found = await rows(
    db,
    sql`SELECT DISTINCT ${column} AS k FROM ${t.observationUnits} o WHERE ${scopeConditions(db, scope)}`,
  )
  return found.map((row) => text(row.k))
}

/** Live usage added to a set of units since their projection (unit lists use it per row). */
export { liveUnitUsageSql, LIVE_CALL_HORIZON_MS }

/** Units of the scope by a run attribute (`workflowSummary`'s origin counts). */
export async function queryAttributeCounts(
  db: PersistenceDb,
  scope: StatisticsScope,
  kind: 'origin' | 'owner' | 'version',
): Promise<ReadonlyMap<string, number>> {
  const t = tablesOf(db)
  const column =
    kind === 'origin'
      ? sql`o.origin`
      : kind === 'owner'
        ? sql`COALESCE(o.owner_user_id, '-')`
        : sql`COALESCE(CAST(o.subject_revision AS TEXT), '-')`
  const found = await rows(
    db,
    sql`SELECT ${column} AS k, COUNT(*) AS units FROM ${t.observationUnits} o
      WHERE ${scopeConditions(db, scope)} GROUP BY ${column}`,
  )
  return new Map(found.map((row) => [text(row.k), num(row.units)]))
}

/** Own, closed, non-void gate rounds of the scope's ended units, by kind (`interventionsOf`). */
export async function queryEndedGateRounds(
  db: PersistenceDb,
  scope: StatisticsScope,
): Promise<ReadonlyMap<string, number>> {
  const t = tablesOf(db)
  const window = windowOf(scope)
  const found = await rows(
    db,
    sql`SELECT g.k_gate_kind AS kind, COUNT(*) AS rounds
      FROM ${t.observationUnitFacts} g JOIN ${t.observationUnits} o ON o.unit_id = g.unit_id
      WHERE g.kind = 'gate-round' AND ${windowConditions('g', window)} AND ${scopeConditions(db, scope)}
        AND o.status IN ('succeeded', 'failed', 'canceled')
        AND COALESCE(g.b_inherited, FALSE) = FALSE AND COALESCE(g.b_void, FALSE) = FALSE
        AND g.b_closed = TRUE
      GROUP BY g.k_gate_kind`,
  )
  return new Map(found.map((row) => [text(row.kind), num(row.rounds)]))
}
