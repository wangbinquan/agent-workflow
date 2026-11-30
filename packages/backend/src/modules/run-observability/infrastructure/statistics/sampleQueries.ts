// RFC-633 §8.3 — the samples of a set of units in SQL: what `domain/process/measures.ts`
// `addUnitSamples` adds up unit by unit, computed over every projected unit in scope at once.
//
// One sample query is a handful of statements over the same CTEs (the units in scope, the call
// and model slices with the running calls added); each returns one part of `MeasureAggregates`
// per group. The parts are put together here; `measuresOfAggregates` finishes them, the same
// function the in-memory engine finishes its samples with.

import { PROCESS_GATE_KINDS, type ProcessCauseGroup, type ProcessGateKind } from '@agent-workflow/shared'
import { sql, type SQL } from 'drizzle-orm'
import { rawRows } from '@/platform/persistence/queryHelpers'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import { tablesOf } from '@/platform/persistence/sessionTables'
import {
  EMPTY_QUANTILE,
  type CauseAggregate,
  type GateAggregate,
  type MeasureAggregates,
  type QuantileAggregate,
} from '../../domain/process/measureAggregates'
import type { MeasureSpec } from '../../domain/process/measures'
import {
  SAMPLE_STATUSES,
  type PartRestriction,
  type SampleGroupMeta,
  type SampleQuery,
  type SampleResult,
} from '../../application/statistics/ports'
import {
  andAll,
  causeGroupOf,
  failureSourceOf,
  groupDimensionOf,
  joinSql,
  keptKind,
  liveUnitUsageSql,
  partGroupKey,
  quantilesSql,
  restrictionOf,
  sliceSourceSql,
  sliceWindowOf,
  systemWorkOf,
  unitsCte,
  valuesTable,
  variantCondition,
  windowConditions,
  type AtomKind,
  type GroupDimension,
  type RestrictionContext,
  type SliceWindow,
} from './sqlParts'

const num = (value: unknown): number => {
  if (value === null || value === undefined) return 0
  const parsed = typeof value === 'number' ? value : Number(value)
  return Number.isFinite(parsed) ? parsed : 0
}
const numOrNull = (value: unknown): number | null =>
  value === null || value === undefined ? null : num(value)
const text = (value: unknown): string => (value === null || value === undefined ? '' : String(value))

/** The SQL text of one statement, with the CTEs every statement of a sample query shares. */
interface Plan {
  readonly db: PersistenceDb
  readonly query: SampleQuery
  readonly window: SliceWindow
  /** The kinds of the parts in order, the grouping dimension last. */
  readonly kinds: readonly GroupDimension[]
  readonly dimension: GroupDimension | null
  readonly context: RestrictionContext
  readonly ctes: SQL
}

function planOf(db: PersistenceDb, query: SampleQuery): Plan {
  const window: SliceWindow = sliceWindowOf(query.scope)
  const dimension = groupDimensionOf(query.grouping)
  const kinds: GroupDimension[] = [
    ...query.parts.map((part) => part.kind),
    ...(dimension === null ? [] : [dimension]),
  ]
  const context: RestrictionContext = {
    db,
    parts: query.parts,
    sliceSource: (kind) => (kind === 'call' ? sql`SELECT * FROM cs` : sql`SELECT * FROM ms`),
  }
  const stageMap =
    query.grouping.kind === 'stage'
      ? valuesTable(
          ['atom_stage', 'row_key'],
          query.grouping.rows.flatMap((row) =>
            row.stageKeys.map((stageKey) => [sql`${stageKey}`, sql`${row.key}`]),
          ),
        )
      : null
  const ctes = sql`WITH ${unitsCte(db, query.scope, query.grouping)},
    cs AS (${sliceSourceSql(db, 'call', query.asOf, window)}),
    ms AS (${sliceSourceSql(db, 'model', query.asOf, window)})${
      stageMap === null ? sql`` : sql`, m AS (SELECT * FROM ${stageMap} sm)`
    }`
  return { db, query, window, kinds, dimension, context, ctes }
}

async function rowsOf(plan: Plan, body: SQL): Promise<Record<string, unknown>[]> {
  return await Promise.resolve(rawRows(plan.db, sql`${plan.ctes} ${body}`))
}

/**
 * The rows of one kind kept by the parts, each with its group key `grp`, as a derived table with
 * every column of the source. Null when the parts keep none of that kind.
 */
function kept(plan: Plan, atom: AtomKind): SQL | null {
  if (!keptKind(plan.kinds, atom)) return null
  const t = tablesOf(plan.db)
  const source =
    atom === 'call-slice'
      ? sql`cs f`
      : atom === 'model-slice'
        ? sql`ms f`
        : sql`${t.observationUnitFacts} f`
  const kindCondition =
    atom === 'call-slice' || atom === 'model-slice'
      ? null
      : andAll([sql`f.kind = ${atom}`, windowConditions('f', plan.window)])
  const restriction = restrictionOf(plan.context, atom, 'f')
  const unitJoin = sql`JOIN u ON u.unit_id = f.unit_id`
  switch (plan.dimension) {
    case null:
      return sql`(SELECT f.*, u.g AS grp, u.status AS u_status FROM ${source} ${unitJoin}
        WHERE ${andAll([kindCondition, restriction])})`
    case 'stage': {
      if (atom === 'gate-round') {
        // Held at a stage of the row, or a review of one of its stages' output: once per row.
        return sql`(SELECT f.*, x.grp AS grp, u.status AS u_status FROM ${source} ${unitJoin}
          JOIN (
            SELECT gf.unit_id AS unit_id, gf.row_key AS fact_key, m.row_key AS grp
              FROM ${t.observationUnitFacts} gf JOIN m ON m.atom_stage = gf.k_stage
              WHERE gf.kind = 'gate-round' AND ${windowConditions('gf', plan.window)}
            UNION
            SELECT gf.unit_id, gf.row_key, m.row_key
              FROM ${t.observationUnitFacts} gf JOIN m ON m.atom_stage = gf.k_related
              WHERE gf.kind = 'gate-round' AND gf.k_gate_kind = 'review' AND ${windowConditions('gf', plan.window)}
          ) x ON x.unit_id = f.unit_id AND x.fact_key = f.row_key
          WHERE ${andAll([kindCondition, restriction])})`
      }
      return sql`(SELECT f.*, m.row_key AS grp, u.status AS u_status FROM ${source} ${unitJoin}
        JOIN m ON m.atom_stage = f.k_stage
        WHERE ${andAll([kindCondition, restriction])})`
    }
    case 'agent':
    case 'model': {
      if (atom === 'call-slice' || atom === 'model-slice') {
        return sql`(SELECT f.*, ${partGroupKey(plan.dimension, 'f')} AS grp, u.status AS u_status
          FROM ${source} ${unitJoin} WHERE ${andAll([kindCondition, restriction])})`
      }
      // Runs (and, for an agent, the gates about its stages) are derived from the slices the
      // parts keep: one row per (row, agent or model).
      const sliceKinds: ('call-slice' | 'model-slice')[] =
        plan.dimension === 'agent' ? ['call-slice', 'model-slice'] : ['model-slice']
      const derived = sliceKinds
        .filter((kind) => keptKind(plan.query.parts.map((part) => part.kind), kind))
        .map(
          (kind) =>
            sql`SELECT s.unit_id AS unit_id, s.k_run AS k_run, s.k_stage AS k_stage, ${partGroupKey(
              plan.dimension!,
              's',
            )} AS grp FROM ${kind === 'call-slice' ? sql`cs` : sql`ms`} s
              WHERE ${restrictionOf(plan.context, kind, 's')}`,
        )
      if (derived.length === 0) return null
      const set = sql`(SELECT DISTINCT d.unit_id, d.k_run, d.k_stage, d.grp FROM (${joinSql(derived, ' UNION ALL ')}) d)`
      if (atom === 'run') {
        return sql`(SELECT f.*, y.grp AS grp, u.status AS u_status FROM ${source} ${unitJoin}
          JOIN (SELECT DISTINCT z.unit_id, z.k_run, z.grp FROM ${set} z WHERE z.k_run IS NOT NULL) y
            ON y.unit_id = f.unit_id AND y.k_run = f.k_run
          WHERE ${andAll([kindCondition, restriction])})`
      }
      if (atom === 'gate-round' && plan.dimension === 'agent') {
        return sql`(SELECT f.*, y.grp AS grp, u.status AS u_status FROM ${source} ${unitJoin}
          JOIN (SELECT DISTINCT z.unit_id, z.k_stage, z.grp FROM ${set} z) y
            ON y.unit_id = f.unit_id AND y.k_stage = f.k_related
          WHERE ${andAll([
            kindCondition,
            restriction,
            sql`COALESCE(f.b_inherited, FALSE) = FALSE AND f.k_gate_kind IN ('review', 'clarify')`,
          ])})`
      }
      return null
    }
    case 'cause':
      return sql`(SELECT f.*, ${causeGroupOf(sql`f.k_cause`)} AS grp, u.status AS u_status
        FROM ${source} ${unitJoin} WHERE ${andAll([kindCondition, restriction])})`
    case 'system':
      return sql`(SELECT f.*, ${systemWorkOf(sql`f.k_system`)} AS grp, u.status AS u_status
        FROM ${source} ${unitJoin}
        WHERE ${andAll([kindCondition, restriction, sql`f.k_cause = 'system'`])})`
  }
}

/** The slices usage is read from: by model when the spec says so. */
const usageAtom = (spec: MeasureSpec): AtomKind =>
  spec.usage === 'models' ? 'model-slice' : 'call-slice'

/** Group keys as strings, whatever the engine returned. */
const keyOf = (row: Record<string, unknown>): string => text(row.grp ?? row.g)

interface Draft {
  units: number
  statuses: Record<string, number>
  tokens: { input: number; cacheRead: number; cacheWrite: number; output: number }
  costNano: number
  calls: number
  endedCalls: number
  failedCalls: number
  incompleteCalls: number
  unpricedCalls: number
  perUnit: { sample: number; tokens: number; costNano: number }
  lead: QuantileAggregate
  time: {
    sample: number
    leadMs: number
    autoMs: number
    waitMs: number
    otherMs: number
    waits: Map<ProcessGateKind, number>
  }
  firstPass: { sample: number; passed: number }
  interventions: { sample: number; gates: number; manualRetries: number; operations: number }
  causes: Map<ProcessCauseGroup, { tokens: number; costNano: number; runs: number; activeMs: number }>
  system: Map<string, { tokens: number; costNano: number; calls: number }>
  runs: { count: number; ended: number; failed: number; retries: number; interrupted: number }
  runMs: QuantileAggregate
  runMsTotal: number
  failureCodes: Map<string, number>
  gates: Map<ProcessGateKind, { waits: QuantileAggregate; judged: number; rejected: number }>
  gateWaits: QuantileAggregate
  review: { firstRounds: number; firstPassed: number }
  clarify: { units: number; rounds: number }
  stability: { recoveries: number; manualRetries: number; limitCancellations: number; repairs: number }
}

function emptyDraft(): Draft {
  return {
    units: 0,
    statuses: Object.fromEntries(SAMPLE_STATUSES.map((status) => [status, 0])),
    tokens: { input: 0, cacheRead: 0, cacheWrite: 0, output: 0 },
    costNano: 0,
    calls: 0,
    endedCalls: 0,
    failedCalls: 0,
    incompleteCalls: 0,
    unpricedCalls: 0,
    perUnit: { sample: 0, tokens: 0, costNano: 0 },
    lead: EMPTY_QUANTILE,
    time: { sample: 0, leadMs: 0, autoMs: 0, waitMs: 0, otherMs: 0, waits: new Map() },
    firstPass: { sample: 0, passed: 0 },
    interventions: { sample: 0, gates: 0, manualRetries: 0, operations: 0 },
    causes: new Map(),
    system: new Map(),
    runs: { count: 0, ended: 0, failed: 0, retries: 0, interrupted: 0 },
    runMs: EMPTY_QUANTILE,
    runMsTotal: 0,
    failureCodes: new Map(),
    gates: new Map(),
    gateWaits: EMPTY_QUANTILE,
    review: { firstRounds: 0, firstPassed: 0 },
    clarify: { units: 0, rounds: 0 },
    stability: { recoveries: 0, manualRetries: 0, limitCancellations: 0, repairs: 0 },
  }
}

const quantileOfRow = (row: Record<string, unknown>): QuantileAggregate => {
  const n = num(row.n)
  if (n === 0) return EMPTY_QUANTILE
  return { n, p50: numOrNull(row.p50), p90: numOrNull(row.p90), sum: num(row.total) }
}

const succeeded = sql`u.status = 'succeeded'`
const endedStatus = sql`u.status IN ('succeeded', 'failed', 'canceled')`

/**
 * The samples of whole runs (no part filter): read from the unit rows, with the running calls
 * added to the usage (design §8.1). `addUnitSamples` with `UNIT_MEASURES`.
 */
async function unitGrainParts(plan: Plan, draftOf: (key: string) => Draft): Promise<void> {
  const t = tablesOf(plan.db)
  const live = liveUnitUsageSql(plan.db, plan.query.asOf, plan.window)
  const unitRows = await rowsOf(
    plan,
    sql`SELECT u.g AS g, COUNT(*) AS units,
      ${joinSql(
        SAMPLE_STATUSES.map((status) => sql`SUM(CASE WHEN u.status = ${status} THEN 1 ELSE 0 END) AS ${sql.raw(`s_${status}`)}`),
        ', ',
      )},
      SUM(o.calls + COALESCE(l.calls, 0)) AS calls,
      SUM(o.calls_ended + COALESCE(l.calls_ended, 0)) AS calls_ended,
      SUM(o.calls_failed + COALESCE(l.calls_failed, 0)) AS calls_failed,
      SUM(o.calls_incomplete + COALESCE(l.calls_incomplete, 0)) AS calls_incomplete,
      SUM(o.calls_unpriced + COALESCE(l.calls_unpriced, 0)) AS calls_unpriced,
      SUM(o.tok_input + COALESCE(l.tok_input, 0)) AS tok_input,
      SUM(o.tok_cache_read + COALESCE(l.tok_cache_read, 0)) AS tok_cache_read,
      SUM(o.tok_cache_write + COALESCE(l.tok_cache_write, 0)) AS tok_cache_write,
      SUM(o.tok_output + COALESCE(l.tok_output, 0)) AS tok_output,
      SUM(o.cost_nano + COALESCE(l.cost_nano, 0)) AS cost_nano,
      SUM(CASE WHEN o.token_sample THEN 1 ELSE 0 END) AS per_unit_sample,
      SUM(CASE WHEN o.token_sample THEN o.tok_input + o.tok_cache_read + o.tok_cache_write + o.tok_output
        + COALESCE(l.tok_input, 0) + COALESCE(l.tok_cache_read, 0) + COALESCE(l.tok_cache_write, 0)
        + COALESCE(l.tok_output, 0) ELSE 0 END) AS per_unit_tokens,
      SUM(CASE WHEN o.token_sample THEN o.cost_nano + COALESCE(l.cost_nano, 0) ELSE 0 END) AS per_unit_cost,
      SUM(CASE WHEN ${succeeded} AND o.auto_ms IS NOT NULL THEN 1 ELSE 0 END) AS time_sample,
      SUM(CASE WHEN ${succeeded} AND o.auto_ms IS NOT NULL THEN o.lead_ms ELSE 0 END) AS time_lead,
      SUM(CASE WHEN ${succeeded} AND o.auto_ms IS NOT NULL THEN o.auto_ms ELSE 0 END) AS time_auto,
      SUM(CASE WHEN ${succeeded} AND o.auto_ms IS NOT NULL THEN o.wait_ms ELSE 0 END) AS time_wait,
      SUM(CASE WHEN ${succeeded} AND o.auto_ms IS NOT NULL THEN COALESCE(o.other_ms, 0) ELSE 0 END) AS time_other,
      SUM(CASE WHEN ${succeeded} AND o.first_pass IS NOT NULL THEN 1 ELSE 0 END) AS first_pass_sample,
      SUM(CASE WHEN ${succeeded} AND o.first_pass THEN 1 ELSE 0 END) AS first_pass_passed,
      SUM(CASE WHEN ${endedStatus} THEN 1 ELSE 0 END) AS interventions_sample,
      SUM(CASE WHEN ${endedStatus} THEN o.own_gate_rounds ELSE 0 END) AS interventions_gates,
      SUM(CASE WHEN ${endedStatus} THEN o.manual_retries ELSE 0 END) AS interventions_manual,
      SUM(CASE WHEN ${endedStatus} THEN o.intervention_ops ELSE 0 END) AS interventions_ops,
      SUM(o.recoveries) AS recoveries, SUM(o.manual_retries) AS manual_retries,
      SUM(CASE WHEN o.limit_canceled THEN 1 ELSE 0 END) AS limit_cancellations,
      SUM(o.repair_ops) AS repairs,
      SUM(o.runs) AS runs, SUM(o.ended_runs) AS ended_runs, SUM(o.failed_runs) AS failed_runs,
      SUM(o.retry_runs) AS retry_runs, SUM(o.interrupted_runs) AS interrupted_runs,
      SUM(o.active_ms) AS active_ms
    FROM u JOIN ${t.observationUnits} o ON o.unit_id = u.unit_id
      LEFT JOIN (${live}) l ON l.unit_id = u.unit_id
    GROUP BY u.g`,
  )
  for (const row of unitRows) {
    const draft = draftOf(keyOf(row))
    draft.units = num(row.units)
    for (const status of SAMPLE_STATUSES) draft.statuses[status] = num(row[`s_${status}`])
    draft.calls = num(row.calls)
    draft.endedCalls = num(row.calls_ended)
    draft.failedCalls = num(row.calls_failed)
    draft.incompleteCalls = num(row.calls_incomplete)
    draft.unpricedCalls = num(row.calls_unpriced)
    draft.tokens = {
      input: num(row.tok_input),
      cacheRead: num(row.tok_cache_read),
      cacheWrite: num(row.tok_cache_write),
      output: num(row.tok_output),
    }
    draft.costNano = num(row.cost_nano)
    draft.perUnit = {
      sample: num(row.per_unit_sample),
      tokens: num(row.per_unit_tokens),
      costNano: num(row.per_unit_cost),
    }
    draft.time.sample = num(row.time_sample)
    draft.time.leadMs = num(row.time_lead)
    draft.time.autoMs = num(row.time_auto)
    draft.time.waitMs = num(row.time_wait)
    draft.time.otherMs = num(row.time_other)
    draft.firstPass = { sample: num(row.first_pass_sample), passed: num(row.first_pass_passed) }
    draft.interventions = {
      sample: num(row.interventions_sample),
      gates: num(row.interventions_gates),
      manualRetries: num(row.interventions_manual),
      operations: num(row.interventions_ops),
    }
    draft.stability = {
      recoveries: num(row.recoveries),
      manualRetries: num(row.manual_retries),
      limitCancellations: num(row.limit_cancellations),
      repairs: num(row.repairs),
    }
    draft.runs = {
      count: num(row.runs),
      ended: num(row.ended_runs),
      failed: num(row.failed_runs),
      retries: num(row.retry_runs),
      interrupted: num(row.interrupted_runs),
    }
    draft.runMsTotal = num(row.active_ms)
  }

  const [lead, runMs, waits] = await Promise.all([
    rowsOf(
      plan,
      quantilesSql(
        sql`SELECT u.g AS g, o.lead_ms AS v FROM u JOIN ${t.observationUnits} o ON o.unit_id = u.unit_id WHERE ${succeeded}`,
      ),
    ),
    rowsOf(
      plan,
      quantilesSql(
        sql`SELECT u.g AS g, o.active_ms AS v FROM u JOIN ${t.observationUnits} o ON o.unit_id = u.unit_id WHERE ${succeeded} AND o.runs > 0`,
      ),
    ),
    rowsOf(
      plan,
      sql`SELECT u.g AS g, w.k_gate_kind AS kind, SUM(w.n_wait_ms) AS ms
        FROM u JOIN ${t.observationUnits} o ON o.unit_id = u.unit_id
          JOIN ${t.observationUnitFacts} w ON w.unit_id = u.unit_id AND w.kind = 'unit-wait'
        WHERE ${succeeded} AND o.auto_ms IS NOT NULL AND ${variantCondition('w', plan.window)}
        GROUP BY u.g, w.k_gate_kind`,
    ),
  ])
  for (const row of lead) draftOf(keyOf(row)).lead = quantileOfRow(row)
  for (const row of runMs) {
    const draft = draftOf(keyOf(row))
    draft.runMs = quantileOfRow(row)
  }
  for (const row of waits) {
    const kind = text(row.kind) as ProcessGateKind
    draftOf(keyOf(row)).time.waits.set(kind, num(row.ms))
  }
}

/**
 * The samples of a part of each run: what the parts keep of every unit, grouped. The count of
 * units is of those that have something in the part (`partPresent`).
 */
async function partGrainParts(plan: Plan, draftOf: (key: string) => Draft): Promise<void> {
  const { spec } = plan.query
  const slices = kept(plan, usageAtom(spec))
  const executions = kept(plan, 'execution')
  const runs = kept(plan, 'run')
  const gates = kept(plan, 'gate-round')
  const wrappers = kept(plan, 'wrapper')
  const invoked = kept(plan, 'invoked')

  const present = [executions, runs, slices, gates, wrappers, invoked]
    .filter((set): set is SQL => set !== null)
    .map((set) => sql`SELECT x.unit_id AS unit_id, x.grp AS grp FROM ${set} x`)
  if (present.length > 0) {
    const rows = await rowsOf(
      plan,
      sql`SELECT p.grp AS grp, COUNT(*) AS units FROM (
        SELECT DISTINCT y.unit_id, y.grp FROM (${joinSql(present, ' UNION ALL ')}) y
      ) p GROUP BY p.grp`,
    )
    for (const row of rows) draftOf(keyOf(row)).units = num(row.units)
  }

  if (slices !== null) {
    const rows = await rowsOf(
      plan,
      sql`SELECT x.grp AS grp, SUM(x.n_calls) AS calls, SUM(x.n_ended) AS ended,
        SUM(x.n_failed) AS failed, SUM(x.n_incomplete) AS incomplete, SUM(x.n_unpriced) AS unpriced,
        SUM(x.n_tok_input) AS tok_input, SUM(x.n_tok_cache_read) AS tok_cache_read,
        SUM(x.n_tok_cache_write) AS tok_cache_write, SUM(x.n_tok_output) AS tok_output,
        SUM(x.n_cost_nano) AS cost_nano
      FROM ${slices} x GROUP BY x.grp`,
    )
    for (const row of rows) {
      const draft = draftOf(keyOf(row))
      draft.calls = num(row.calls)
      draft.endedCalls = num(row.ended)
      draft.failedCalls = num(row.failed)
      // Only call slices know which calls are incomplete; a model's part does not.
      draft.incompleteCalls = spec.usage === 'models' ? 0 : num(row.incomplete)
      draft.unpricedCalls = num(row.unpriced)
      draft.tokens = {
        input: num(row.tok_input),
        cacheRead: num(row.tok_cache_read),
        cacheWrite: num(row.tok_cache_write),
        output: num(row.tok_output),
      }
      draft.costNano = num(row.cost_nano)
    }
  }

  // Runs: calls, or executions — a wrapper's own invocations where the wrapper is the one part:
  // an "only" filter on it (`spec.wrapperKey`), or its row of a breakdown by stage with no other
  // filter (`partSpecOf` for that row).
  const wrapperGroups =
    plan.query.grouping.kind === 'stage' && plan.query.parts.length === 0
      ? new Set(plan.query.grouping.rows.filter((row) => row.wrapper).map((row) => row.key))
      : new Set<string>()
  const wrapperKey = spec.wrapperKey
  if (spec.runsAre === 'calls') {
    if (slices !== null) {
      const rows = await rowsOf(
        plan,
        sql`SELECT x.grp AS grp, SUM(x.n_calls) AS runs, SUM(x.n_ended) AS ended, SUM(x.n_failed) AS failed,
          SUM(CASE WHEN x.k_cause = 'auto-retry' THEN x.n_calls ELSE 0 END) AS retries
        FROM ${slices} x GROUP BY x.grp`,
      )
      for (const row of rows) {
        const draft = draftOf(keyOf(row))
        draft.runs = {
          count: num(row.runs),
          ended: num(row.ended),
          failed: num(row.failed),
          retries: num(row.retries),
          interrupted: 0,
        }
      }
      await perUnitRunMs(
        plan,
        sql`SELECT x.unit_id AS unit_id, x.grp AS grp, x.u_status AS u_status,
          SUM(x.n_calls) AS unit_runs, SUM(x.n_duration_ms) AS unit_ms
        FROM ${slices} x GROUP BY x.unit_id, x.grp, x.u_status`,
        draftOf,
      )
    }
  } else if (executions !== null) {
    const rows = await rowsOf(
      plan,
      sql`SELECT x.grp AS grp, SUM(x.n_runs) AS runs, SUM(x.n_ended_runs) AS ended,
        SUM(x.n_failed_runs) AS failed, SUM(x.n_interrupted_runs) AS interrupted,
        SUM(CASE WHEN x.k_cause = 'auto-retry' THEN x.n_runs ELSE 0 END) AS retries
      FROM ${executions} x GROUP BY x.grp`,
    )
    for (const row of rows) {
      const key = keyOf(row)
      const draft = draftOf(key)
      draft.runs = {
        count: wrapperKey === null && !wrapperGroups.has(key) ? num(row.runs) : 0,
        ended: num(row.ended),
        failed: num(row.failed),
        retries: num(row.retries),
        interrupted: num(row.interrupted),
      }
    }
    if (wrapperKey === null) {
      await perUnitRunMs(
        plan,
        sql`SELECT x.unit_id AS unit_id, x.grp AS grp, x.u_status AS u_status,
          SUM(x.n_runs) AS unit_runs, SUM(x.n_active_ms) AS unit_ms
        FROM ${executions} x GROUP BY x.unit_id, x.grp, x.u_status`,
        draftOf,
        wrapperGroups,
      )
    }
  }
  if (spec.runsAre === 'executions' && wrappers !== null && (wrapperKey !== null || wrapperGroups.size > 0)) {
    // The wrapper's own invocations: those of its stage exactly, not of the stages it holds.
    const ownWrappers =
      wrapperKey !== null
        ? sql`(SELECT * FROM ${wrappers} w0 WHERE w0.k_stage = ${wrapperKey})`
        : sql`(SELECT * FROM ${wrappers} w0 WHERE w0.k_stage = w0.grp)`
    const rows = await rowsOf(
      plan,
      sql`SELECT x.grp AS grp, COUNT(*) AS runs FROM ${ownWrappers} x GROUP BY x.grp`,
    )
    for (const row of rows) {
      const key = keyOf(row)
      if (wrapperKey === null && !wrapperGroups.has(key)) continue
      draftOf(key).runs.count = num(row.runs)
    }
    await perUnitRunMs(
      plan,
      sql`SELECT x.unit_id AS unit_id, x.grp AS grp, x.u_status AS u_status,
        COUNT(*) AS unit_runs, SUM(COALESCE(x.n_duration_ms, 0)) AS unit_ms
      FROM ${ownWrappers} x GROUP BY x.unit_id, x.grp, x.u_status`,
      draftOf,
      undefined,
      wrapperKey === null ? wrapperGroups : null,
    )
  }
}

/**
 * The median and P90 of the per-unit run time (succeeded units that ran), and its total.
 * `skip` leaves groups out (they are measured another way); `only` keeps just these groups.
 */
async function perUnitRunMs(
  plan: Plan,
  perUnit: SQL,
  draftOf: (key: string) => Draft,
  skip?: ReadonlySet<string>,
  only?: ReadonlySet<string> | null,
): Promise<void> {
  const [quantiles, totals] = await Promise.all([
    rowsOf(
      plan,
      quantilesSql(
        sql`SELECT pu.grp AS g, pu.unit_ms AS v FROM (${perUnit}) pu WHERE pu.u_status = 'succeeded' AND pu.unit_runs > 0`,
      ),
    ),
    rowsOf(plan, sql`SELECT pu.grp AS grp, SUM(pu.unit_ms) AS total FROM (${perUnit}) pu GROUP BY pu.grp`),
  ])
  const wanted = (key: string) =>
    !(skip?.has(key) ?? false) && (only === undefined || only === null || only.has(key))
  for (const row of quantiles) {
    const key = keyOf(row)
    if (wanted(key)) draftOf(key).runMs = quantileOfRow(row)
  }
  for (const row of totals) {
    const key = keyOf(row)
    if (wanted(key)) draftOf(key).runMsTotal = num(row.total)
  }
}

/** Causes (tokens from the slices, runs from the slices or the executions) and system work. */
async function causeAndSystemParts(plan: Plan, draftOf: (key: string) => Draft): Promise<void> {
  const { spec } = plan.query
  const slices = kept(plan, usageAtom(spec))
  const executions = kept(plan, 'execution')
  const causeOf = (draft: Draft, group: ProcessCauseGroup) => {
    let entry = draft.causes.get(group)
    if (entry === undefined) {
      entry = { tokens: 0, costNano: 0, runs: 0, activeMs: 0 }
      draft.causes.set(group, entry)
    }
    return entry
  }
  if (slices !== null) {
    const [causes, system] = await Promise.all([
      rowsOf(
        plan,
        sql`SELECT x.grp AS grp, ${causeGroupOf(sql`x.k_cause`)} AS cause, SUM(x.n_tokens) AS tokens,
          SUM(x.n_cost_nano) AS cost_nano, SUM(x.n_calls) AS calls, SUM(x.n_duration_ms) AS duration
        FROM ${slices} x GROUP BY x.grp, ${causeGroupOf(sql`x.k_cause`)}`,
      ),
      rowsOf(
        plan,
        sql`SELECT x.grp AS grp, ${systemWorkOf(sql`x.k_system`)} AS kind, SUM(x.n_tokens) AS tokens,
          SUM(x.n_cost_nano) AS cost_nano, SUM(x.n_calls) AS calls
        FROM ${slices} x WHERE x.k_cause = 'system' GROUP BY x.grp, ${systemWorkOf(sql`x.k_system`)}`,
      ),
    ])
    for (const row of causes) {
      const entry = causeOf(draftOf(keyOf(row)), text(row.cause) as ProcessCauseGroup)
      entry.tokens += num(row.tokens)
      entry.costNano += num(row.cost_nano)
      if (spec.runsAre === 'calls') {
        entry.runs += num(row.calls)
        entry.activeMs += num(row.duration)
      }
    }
    for (const row of system) {
      draftOf(keyOf(row)).system.set(text(row.kind), {
        tokens: num(row.tokens),
        costNano: num(row.cost_nano),
        calls: num(row.calls),
      })
    }
  }
  if (spec.runsAre === 'executions' && executions !== null) {
    const rows = await rowsOf(
      plan,
      sql`SELECT x.grp AS grp, ${causeGroupOf(sql`x.k_cause`)} AS cause, SUM(x.n_runs) AS runs,
        SUM(x.n_active_ms) AS active_ms
      FROM ${executions} x GROUP BY x.grp, ${causeGroupOf(sql`x.k_cause`)}`,
    )
    for (const row of rows) {
      const entry = causeOf(draftOf(keyOf(row)), text(row.cause) as ProcessCauseGroup)
      entry.runs += num(row.runs)
      entry.activeMs += num(row.active_ms)
    }
  }
}

/** Failure codes: the failure-code rows, or the failed runs the parts keep (`failureCodesOfRuns`). */
async function failureParts(plan: Plan, draftOf: (key: string) => Draft): Promise<void> {
  const source = failureSourceOf(plan.kinds)
  if (source === 'none') return
  let rows: Record<string, unknown>[]
  if (source === 'rows') {
    const codes = kept(plan, 'failure-code')
    if (codes === null) return
    rows = await rowsOf(
      plan,
      sql`SELECT x.grp AS grp, x.k_code AS code, SUM(x.n_runs) AS runs FROM ${codes} x GROUP BY x.grp, x.k_code`,
    )
  } else {
    const runs = kept(plan, 'run')
    if (runs === null) return
    rows = await rowsOf(
      plan,
      sql`SELECT x.grp AS grp, x.k_code AS code, COUNT(*) AS runs FROM ${runs} x
        WHERE x.b_failed = TRUE AND x.k_code IS NOT NULL GROUP BY x.grp, x.k_code`,
    )
  }
  for (const row of rows) {
    const draft = draftOf(keyOf(row))
    const code = text(row.code)
    draft.failureCodes.set(code, (draft.failureCodes.get(code) ?? 0) + num(row.runs))
  }
}

/** Human gates: the units' own closed, non-void rounds the parts keep. */
async function gateParts(plan: Plan, draftOf: (key: string) => Draft): Promise<void> {
  if (!plan.query.spec.gates) return
  const gates = kept(plan, 'gate-round')
  if (gates === null) return
  const own = sql`COALESCE(x.b_inherited, FALSE) = FALSE`
  const counted = sql`${own} AND COALESCE(x.b_void, FALSE) = FALSE AND x.b_closed = TRUE`
  const [byKind, all, review, clarify] = await Promise.all([
    rowsOf(
      plan,
      sql`SELECT q.g AS grp, q.kind AS kind, q.n AS n, q.p50 AS p50, q.p90 AS p90, q.total AS total,
          j.judged AS judged, j.rejected AS rejected
        FROM (${quantilesSqlKeyed(
          sql`SELECT x.grp AS g, x.k_gate_kind AS k, x.n_wait_ms AS v FROM ${gates} x WHERE ${counted}`,
        )}) q
        JOIN (SELECT x.grp AS grp, x.k_gate_kind AS kind,
            SUM(CASE WHEN x.b_decided THEN 1 ELSE 0 END) AS judged,
            SUM(CASE WHEN x.b_rejected THEN 1 ELSE 0 END) AS rejected
          FROM ${gates} x WHERE ${counted} GROUP BY x.grp, x.k_gate_kind) j
          ON j.grp = q.g AND j.kind = q.kind`,
    ),
    rowsOf(
      plan,
      quantilesSql(sql`SELECT x.grp AS g, x.n_wait_ms AS v FROM ${gates} x WHERE ${counted}`),
    ),
    rowsOf(
      plan,
      sql`SELECT x.grp AS grp, SUM(CASE WHEN x.b_first_review THEN 1 ELSE 0 END) AS first_rounds,
          SUM(CASE WHEN x.b_first_approved THEN 1 ELSE 0 END) AS first_passed
        FROM ${gates} x GROUP BY x.grp`,
    ),
    rowsOf(
      plan,
      sql`SELECT x.grp AS grp, COUNT(DISTINCT x.unit_id) AS units,
          SUM(CASE WHEN ${counted} THEN 1 ELSE 0 END) AS rounds
        FROM ${gates} x WHERE x.k_gate_kind = 'clarify' AND ${own} GROUP BY x.grp`,
    ),
  ])
  for (const row of byKind) {
    const kind = text(row.kind) as ProcessGateKind
    if (!(PROCESS_GATE_KINDS as readonly string[]).includes(kind)) continue
    draftOf(keyOf(row)).gates.set(kind, {
      waits: quantileOfRow(row),
      judged: num(row.judged),
      rejected: num(row.rejected),
    })
  }
  for (const row of all) draftOf(keyOf(row)).gateWaits = quantileOfRow(row)
  for (const row of review) {
    draftOf(keyOf(row)).review = {
      firstRounds: num(row.first_rounds),
      firstPassed: num(row.first_passed),
    }
  }
  for (const row of clarify) {
    draftOf(keyOf(row)).clarify = { units: num(row.units), rounds: num(row.rounds) }
  }
}

/** `quantilesSql` over a second key `k` as well: columns g, kind, n, total, p50, p90. */
function quantilesSqlKeyed(values: SQL): SQL {
  return sql`SELECT q.g AS g, q.k AS kind, MAX(q.n) AS n, SUM(q.v) AS total,
      MAX(CASE WHEN q.rn = (q.n + 1) / 2 THEN q.v END) AS p50,
      MAX(CASE WHEN q.rn = (9 * q.n + 9) / 10 THEN q.v END) AS p90
    FROM (
      SELECT r.g AS g, r.k AS k, r.v AS v,
        ROW_NUMBER() OVER (PARTITION BY r.g, r.k ORDER BY r.v) AS rn,
        COUNT(*) OVER (PARTITION BY r.g, r.k) AS n
      FROM (${values}) r WHERE r.v IS NOT NULL
    ) q GROUP BY q.g, q.k`
}

/** Names of the rows of a breakdown by agent or by model: the first slice seen (units newest first). */
async function groupMeta(plan: Plan): Promise<Map<string, SampleGroupMeta>> {
  const meta = new Map<string, SampleGroupMeta>()
  if (plan.dimension === 'agent') {
    const calls = kept(plan, 'call-slice')
    if (calls === null) return meta
    const rows = await rowsOf(
      plan,
      sql`SELECT x.grp AS grp, x.k_agent_name AS name FROM ${calls} x
        ORDER BY x.started_at DESC, x.unit_id DESC, x.seq ASC`,
    )
    for (const row of rows) {
      const key = keyOf(row)
      if (!meta.has(key))
        meta.set(key, { agentName: row.name === null || row.name === '' ? null : text(row.name) })
    }
  } else if (plan.dimension === 'model') {
    const models = kept(plan, 'model-slice')
    if (models === null) return meta
    const rows = await rowsOf(
      plan,
      sql`SELECT x.grp AS grp, x.k_runtime AS runtime, x.k_runtime_name AS runtime_name,
          x.k_protocol AS protocol, x.k_model AS model FROM ${models} x
        ORDER BY x.started_at DESC, x.unit_id DESC, x.seq ASC`,
    )
    for (const row of rows) {
      const key = keyOf(row)
      if (meta.has(key)) continue
      meta.set(key, {
        model: {
          runtimeKey: text(row.runtime),
          runtimeName: row.runtime_name === null ? null : text(row.runtime_name),
          protocol: text(row.protocol),
          model: text(row.model),
        },
      })
    }
  }
  return meta
}

function aggregatesOfDraft(draft: Draft): MeasureAggregates {
  const causes = new Map<ProcessCauseGroup, CauseAggregate>(draft.causes)
  const gates = new Map<ProcessGateKind, GateAggregate>(draft.gates)
  return {
    units: draft.units,
    statuses: draft.statuses as MeasureAggregates['statuses'],
    tokens: draft.tokens,
    costNano: draft.costNano,
    calls: draft.calls,
    endedCalls: draft.endedCalls,
    failedCalls: draft.failedCalls,
    incompleteCalls: draft.incompleteCalls,
    unpricedCalls: draft.unpricedCalls,
    perUnit: draft.perUnit,
    lead: draft.lead,
    time: draft.time,
    firstPass: draft.firstPass,
    interventions: draft.interventions,
    causes,
    system: draft.system,
    runs: draft.runs,
    runMs: draft.runMs,
    runMsTotal: draft.runMsTotal,
    failureCodes: draft.failureCodes,
    gates,
    gateWaits: draft.gateWaits,
    review: draft.review,
    clarify: draft.clarify,
    stability: draft.stability,
  }
}

/** The samples of a scope under its parts, grouped. */
export async function querySamples(db: PersistenceDb, query: SampleQuery): Promise<SampleResult> {
  const plan = planOf(db, query)
  const drafts = new Map<string, Draft>()
  const draftOf = (key: string) => {
    let draft = drafts.get(key)
    if (draft === undefined) {
      draft = emptyDraft()
      drafts.set(key, draft)
    }
    return draft
  }
  const unitGrain = query.spec.grain === 'unit' && query.parts.length === 0 && plan.dimension === null
  if (unitGrain) await unitGrainParts(plan, draftOf)
  else await partGrainParts(plan, draftOf)
  await Promise.all([
    causeAndSystemParts(plan, draftOf),
    failureParts(plan, draftOf),
    gateParts(plan, draftOf),
  ])
  const meta = await groupMeta(plan)
  const groups = new Map<string, MeasureAggregates>()
  for (const [key, draft] of drafts) groups.set(key, aggregatesOfDraft(draft))
  return { groups, meta }
}

/** Exposed for tests and for the stage queries: which rows a restriction keeps. */
export const sampleSqlInternals = { planOf, kept }

export type { PartRestriction }
