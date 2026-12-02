// RFC-633 §8 — the smaller reads of a summary: what the units started (read live from the call
// ledger), resolved alerts by page, revisions, the data note, the newest units of a scope, the
// capabilities of a scope with their newest unit, and the values an "only" filter can take.

import { sql, type SQL } from 'drizzle-orm'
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
  NO_LIVE_CALLS,
  factsSatisfyScope,
  findUnabsorbedLiveCalls,
  int,
  joinSql,
  liveUnitUsageSql,
  partGroupKey,
  presentFactKinds,
  scopeConditions,
  sliceWindowOf,
  statsRows,
  systemWorkOf,
  valuesTable,
  windowConditions,
  type SliceWindow,
} from './sqlParts'

const num = (value: unknown): number => (value === null || value === undefined ? 0 : Number(value))
const numOrNull = (value: unknown): number | null =>
  value === null || value === undefined ? null : Number(value)
const text = (value: unknown): string =>
  value === null || value === undefined ? '' : String(value)

const windowOf = (scope: StatisticsScope): SliceWindow => sliceWindowOf(scope)

async function rows(db: PersistenceDb, query: SQL): Promise<Record<string, unknown>[]> {
  return await statsRows(db, query)
}

function unitRefOf(row: Record<string, unknown>): ScopeUnitRef {
  return {
    unitId: text(row.unit_id),
    type: text(row.type) as ProjectedUnitType,
    subjectId:
      row.subject_id === null || row.subject_id === undefined ? null : text(row.subject_id),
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
): Promise<{
  readonly total: InvokedTotals | null
  readonly byRow: ReadonlyMap<string, InvokedTotals>
}> {
  const t = tablesOf(db)
  const window = windowOf(input.scope)
  if (input.stageKeys !== null && input.stageKeys.length === 0)
    return { total: null, byRow: new Map() }
  const present = await presentFactKinds(db, window, ['invoked'])
  if (!present.has('invoked')) return { total: null, byRow: new Map() }
  const direct = factsSatisfyScope(input.scope)
  const stageFilter =
    input.stageKeys === null
      ? sql`1 = 1`
      : sql`i.k_stage IN (${sql.join(
          input.stageKeys.map((key) => sql`${key}`),
          sql.raw(', '),
        )})`
  const exclusion = input.excludeScopeUnits
    ? sql`AND i.k_ref IS NOT NULL AND NOT EXISTS (SELECT 1 FROM ${t.observationUnits} su WHERE su.unit_id = i.k_ref AND ${scopeConditions(db, input.scope, 'su')})`
    : sql``
  // The invoked rows the parts keep, and each started task's spend, live: every call of the task,
  // ended or running (`usageTotals`, read by task). Only the started tasks' calls are read.
  const kept = sql`SELECT i.k_ref AS task_id, i.k_stage AS stage, i.started_at AS started_at,
      i.unit_id AS unit_id, i.seq AS seq
    FROM ${t.observationUnitFacts} i${direct ? sql`` : sql` JOIN ${t.observationUnits} uu ON uu.unit_id = i.unit_id AND ${scopeConditions(db, input.scope, 'uu')}`}
    WHERE i.kind = 'invoked' AND ${windowConditions('i', window)} AND ${stageFilter} ${exclusion}`
  const spendOf = (tasks: SQL) => sql`(SELECT c.task_id AS task_id,
      SUM(c.input_tokens + c.cache_read_tokens + c.cache_write_tokens + c.output_tokens) AS tokens,
      SUM(c.cost_nano) AS cost,
      SUM(CASE WHEN c.cost_state IN ('unpriced', 'partial') THEN 1 ELSE 0 END) AS unpriced
    FROM ${t.observationCalls} c WHERE c.task_id IN (${tasks}) GROUP BY c.task_id)`
  const first = await rows(
    db,
    sql`WITH k AS MATERIALIZED (${kept})
      SELECT x.task_id AS task_id, x.stage AS stage, s.tokens AS tokens, s.cost AS cost, s.unpriced AS unpriced
      FROM (
        SELECT k.task_id AS task_id, k.stage AS stage,
          ROW_NUMBER() OVER (PARTITION BY k.task_id ORDER BY k.started_at DESC, k.unit_id DESC, k.seq ASC) AS pick
        FROM k
      ) x LEFT JOIN ${spendOf(sql`SELECT DISTINCT k.task_id FROM k`)} s ON s.task_id = x.task_id
      WHERE x.pick = 1`,
  )
  const byStage = new Map<
    string,
    { tasks: number; tokens: number; costNano: number; unpriced: boolean }
  >()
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
      sql`WITH k AS MATERIALIZED (${kept})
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
  const present = await presentFactKinds(db, window, ['alert'])
  if (!present.has('alert')) return { total: 0, items: [] }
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
    for (const row of found)
      counts.set(num(row.revision), (counts.get(num(row.revision)) ?? 0) + num(row.units))
  }
  return [...counts]
    .map(([revision, units]) => ({ revision, units }))
    .sort((a, b) => b.revision - a.revision)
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
  const where = scopeConditions(db, scope)
  // Streaming HashAggregate (no sort over millions of units), followed by an indexed LIMIT 1
  // probe on `(type, capability, started_at)` per capability group.
  const counts = await rows(
    db,
    sql`SELECT o.type AS type, o.capability AS capability, COUNT(*) AS units,
        MAX(o.started_at) AS max_started
      FROM ${t.observationUnits} o WHERE ${where}
      GROUP BY o.type, o.capability`,
  )
  const out: { readonly units: number; readonly newest: ScopeUnitRef }[] = []
  for (const group of counts) {
    const type = text(group.type)
    const capability = text(group.capability)
    const maxStarted = num(group.max_started)
    const [newest] = await rows(
      db,
      sql`SELECT o.unit_id AS unit_id, o.type AS type, o.subject_id AS subject_id,
          o.subject_revision AS subject_revision, o.subject_name_frozen AS subject_name_frozen,
          o.capability AS capability, o.name AS name, o.started_at AS started_at
        FROM ${t.observationUnits} o
        WHERE ${where} AND o.type = ${type} AND o.capability = ${capability} AND o.started_at = ${maxStarted}
        ORDER BY o.unit_id DESC LIMIT 1`,
    )
    if (newest !== undefined) {
      out.push({ units: num(group.units), newest: unitRefOf(newest) })
    }
  }
  return out.sort(
    (a, b) =>
      b.newest.startedAt - a.newest.startedAt ||
      (b.newest.unitId < a.newest.unitId ? -1 : b.newest.unitId > a.newest.unitId ? 1 : 0),
  )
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
  const window = sliceWindowOf(input.scope)
  const present = await presentFactKinds(db, window, ['call-place', 'execution'])
  const liveCalls = present.has('call-place')
    ? await findUnabsorbedLiveCalls(db, input.asOf, window)
    : NO_LIVE_CALLS
  // Fast direct scan on `observation_unit_facts` when there are no part filters, no unabsorbed
  // live calls, and `observation_unit_facts` satisfies the scope: avoids unused `WITH u, cs, ms`
  // CTE planner inflation (which otherwise crosses PostgreSQL's `jit_above_cost` threshold).
  if (input.parts.length === 0 && liveCalls.kind === 'none' && factsSatisfyScope(input.scope)) {
    const t = tablesOf(db)
    if (input.dimension === 'system') {
      const kinds = present.has('execution')
        ? sql`f.kind IN ('call-slice', 'execution')`
        : sql`f.kind = 'call-slice'`
      const found = await rows(
        db,
        sql`SELECT DISTINCT ${systemWorkOf(sql`f.k_system`)} AS grp
          FROM ${t.observationUnitFacts} f
          WHERE ${kinds} AND f.k_cause = 'system' AND ${windowConditions('f', window)}`,
      )
      return found.map((row) => ({ key: text(row.grp) }))
    }
    const atom = input.dimension === 'model' ? 'model-slice' : 'call-slice'
    const grpExpr = partGroupKey(input.dimension, 'f')
    const grpBy = input.dimension === 'model' ? sql`f.k_runtime, f.k_model` : sql`f.k_agent`
    const maxRows = await rows(
      db,
      sql`SELECT ${grpExpr} AS grp, MAX(f.started_at) AS max_started
        FROM ${t.observationUnitFacts} f
        WHERE f.kind = ${atom} AND ${windowConditions('f', window)}
        GROUP BY ${grpBy}`,
    )
    if (maxRows.length === 0) return []
    const maxByGroup = new Map<string, number>()
    const timestamps = new Set<number>()
    for (const row of maxRows) {
      const ts = num(row.max_started)
      maxByGroup.set(text(row.grp), ts)
      timestamps.add(ts)
    }
    let found: Record<string, unknown>[]
    if (timestamps.size <= 200) {
      const tsList = [...timestamps].map((ts) => int(ts))
      const candidates = await rows(
        db,
        sql`SELECT ${grpExpr} AS grp, f.started_at AS started_at, f.unit_id AS unit_id,
            f.seq AS seq, f.k_agent_name AS agent_name, f.k_runtime AS runtime,
            f.k_runtime_name AS runtime_name, f.k_protocol AS protocol, f.k_model AS model
          FROM ${t.observationUnitFacts} f
          WHERE f.kind = ${atom} AND ${windowConditions('f', window)}
            AND f.started_at IN (${joinSql(tsList, ', ')})`,
      )
      found = candidates
        .filter((row) => maxByGroup.get(text(row.grp)) === num(row.started_at))
        .sort(
          (a, b) =>
            num(b.started_at) - num(a.started_at) ||
            (text(b.unit_id) < text(a.unit_id) ? -1 : text(b.unit_id) > text(a.unit_id) ? 1 : 0) ||
            num(a.seq) - num(b.seq),
        )
    } else {
      found = await rows(
        db,
        sql`SELECT r.grp AS grp, r.agent_name AS agent_name, r.runtime AS runtime,
            r.runtime_name AS runtime_name, r.protocol AS protocol, r.model AS model
          FROM (
            SELECT ${grpExpr} AS grp, f.started_at AS started_at, f.unit_id AS unit_id,
              f.seq AS seq, f.k_agent_name AS agent_name, f.k_runtime AS runtime,
              f.k_runtime_name AS runtime_name, f.k_protocol AS protocol, f.k_model AS model,
              ROW_NUMBER() OVER (PARTITION BY ${grpBy} ORDER BY f.started_at DESC, f.unit_id DESC, f.seq ASC) AS rn
            FROM ${t.observationUnitFacts} f
            WHERE f.kind = ${atom} AND ${windowConditions('f', window)}
          ) r WHERE r.rn = 1
          ORDER BY r.started_at DESC, r.unit_id DESC, r.seq ASC`,
      )
    }
    const keys = new Map<string, CandidateKey>()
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
          : {
              key,
              agentName:
                row.agent_name === null || row.agent_name === '' ? null : text(row.agent_name),
            },
      )
    }
    return [...keys.values()]
  }
  const grouping: SampleGrouping = { kind: input.dimension }
  const plan = sampleSqlInternals.planOf(
    db,
    {
      scope: input.scope,
      parts: input.parts,
      spec: { grain: 'part', runsAre: 'calls', usage: 'calls', gates: false, wrapperKey: null },
      grouping,
      asOf: input.asOf,
    },
    present,
    liveCalls,
  )
  const atom =
    input.dimension === 'model' || input.parts.some((part) => part.kind === 'model')
      ? 'model-slice'
      : 'call-slice'
  const keys = new Map<string, CandidateKey>()
  const kept = sampleSqlInternals.kept(plan, atom)
  if (kept !== null) {
    if (input.dimension === 'system') {
      // `system` candidates carry only the key (no agentName/model metadata), so a single
      // streaming DISTINCT replaces the two-step `newestSlicePerGroup` MAX+probe query.
      const found = await rows(db, sql`${plan.ctes} SELECT DISTINCT x.grp AS grp FROM ${kept} x`)
      for (const row of found) {
        const key = text(row.grp)
        if (!keys.has(key)) keys.set(key, { key })
      }
    } else {
      const found = await sampleSqlInternals.newestSlicePerGroup(plan, kept)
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
            : {
                key,
                agentName:
                  row.agent_name === null || row.agent_name === '' ? null : text(row.agent_name),
              },
        )
      }
    }
  }
  if (input.dimension === 'system') {
    // System kinds of executions as well (`partKeysOf`).
    const executions = present.has('execution') ? sampleSqlInternals.kept(plan, 'execution') : null
    if (executions !== null) {
      const found = await rows(
        db,
        sql`${plan.ctes} SELECT DISTINCT x.grp AS grp FROM ${executions} x`,
      )
      for (const row of found)
        if (!keys.has(text(row.grp))) keys.set(text(row.grp), { key: text(row.grp) })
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
