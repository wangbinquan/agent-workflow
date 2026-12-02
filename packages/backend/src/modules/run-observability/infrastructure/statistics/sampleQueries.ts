// RFC-633 §8.3 — the samples of a set of units in SQL: what `domain/process/measures.ts`
// `addUnitSamples` adds up unit by unit, computed over every projected unit in scope at once.
//
// One sample query is a handful of statements over the same CTEs (the units in scope, the call
// and model slices with the running calls added); each returns one part of `MeasureAggregates`
// per group. The parts are put together here; `measuresOfAggregates` finishes them, the same
// function the in-memory engine finishes its samples with.

import {
  PROCESS_GATE_KINDS,
  type ProcessCauseGroup,
  type ProcessGateKind,
} from '@agent-workflow/shared'
import { sql, type SQL } from 'drizzle-orm'
import { engineOf } from '@/platform/persistence/databaseTransaction'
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
  DAY_MS,
  NO_LIVE_CALLS,
  P50_P90_RANKS,
  andAll,
  causeGroupOf,
  factGroupKey,
  factsSatisfyScope,
  failureSourceOf,
  findUnabsorbedLiveCalls,
  groupDimensionOf,
  inList,
  int,
  joinSql,
  keptKind,
  liveCallsCte,
  liveUnitUsageSql,
  partGroupKey,
  presentFactKinds,
  quantilesSql,
  restrictionOf,
  runLimited,
  scopeConditions,
  sliceSourceSql,
  sliceWindowOf,
  statsRows,
  systemWorkOf,
  unitGroupKey,
  unitsCte,
  valuesTable,
  variantCondition,
  windowConditions,
  type AtomKind,
  type GroupDimension,
  type LiveCallsSpec,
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
const text = (value: unknown): string =>
  value === null || value === undefined ? '' : String(value)

const PROJECTED_ONLY_KINDS = [
  'unit-wait',
  'gate-round',
  'failure-code',
  'run',
  'execution',
  'wrapper',
  'invoked',
  'call-place',
] as const
type ProjectedOnlyKind = (typeof PROJECTED_ONLY_KINDS)[number]

/** Optional materialized CTEs attached only to statements that actually reference them. */
interface MaterializedNeed {
  readonly sg?: boolean
  readonly dr?: boolean
  readonly ds?: boolean
}

/** The SQL text of one statement, with the CTEs every statement of a sample query shares. */
interface Plan {
  readonly db: PersistenceDb
  readonly query: SampleQuery
  readonly window: SliceWindow
  /** The kinds of the parts in order, the grouping dimension last. */
  readonly kinds: readonly GroupDimension[]
  readonly dimension: GroupDimension | null
  readonly context: RestrictionContext
  /** Base CTEs (`u`, optional `lc`, `cs`, `ms`, optional `m`); never forces unused materializations. */
  readonly ctes: SQL
  readonly sgCte: SQL | null
  readonly drCte: SQL | null
  readonly dsCte: SQL | null
  readonly present: ReadonlySet<ProjectedOnlyKind> | null
  readonly liveCalls: LiveCallsSpec
  readonly hasDr: boolean
  readonly hasDs: boolean
}

function planOf(
  db: PersistenceDb,
  query: SampleQuery,
  present: ReadonlySet<ProjectedOnlyKind> | null = null,
  liveCalls?: LiveCallsSpec,
): Plan {
  const window: SliceWindow = sliceWindowOf(query.scope)
  const dimension = groupDimensionOf(query.grouping)
  const partKinds = query.parts.map((part) => part.kind)
  const kinds: GroupDimension[] = [...partKinds, ...(dimension === null ? [] : [dimension])]
  const has = (kind: ProjectedOnlyKind) => present === null || present.has(kind)
  const context: RestrictionContext = {
    db,
    parts: query.parts,
    sliceScope: { asOf: query.asOf, window },
  }
  const t = tablesOf(db)
  const stageMap =
    query.grouping.kind === 'stage'
      ? valuesTable(
          ['atom_stage', 'row_key'],
          query.grouping.rows.flatMap((row) =>
            row.stageKeys.map((stageKey) => [sql`${stageKey}`, sql`${row.key}`]),
          ),
        )
      : null
  // Keep materialized helper CTEs (`sg`, `dr`, `ds`) separate so statements that never reference
  // them (e.g. `slices`, `executions`, `perUnitRunMs`, `groupMeta`) never pay to materialize
  // multi-million-row DISTINCT tables under PostgreSQL's strict `AS MATERIALIZED` semantics.
  const baseExtraCtes: SQL[] = []
  let sgCte: SQL | null = null
  let drCte: SQL | null = null
  let dsCte: SQL | null = null
  if (stageMap !== null) {
    baseExtraCtes.push(sql`m AS MATERIALIZED (SELECT * FROM ${stageMap} sm)`)
    if (has('gate-round')) {
      sgCte = sql`sg AS MATERIALIZED (
        SELECT DISTINCT gf.unit_id AS unit_id, gf.row_key AS fact_key, m.row_key AS grp
          FROM ${t.observationUnitFacts} gf
          JOIN m ON (m.atom_stage = gf.k_stage OR (gf.k_gate_kind = 'review' AND m.atom_stage = gf.k_related))
          WHERE gf.kind = 'gate-round' AND ${windowConditions('gf', window)}
      )`
    }
  }
  let hasDr = false
  let hasDs = false
  if (dimension === 'agent' || dimension === 'model') {
    const needDr = has('run')
    const needDs = dimension === 'agent' && has('gate-round')
    if (needDr || needDs) {
      // Every `model-slice` shares `(unit_id, k_run, k_stage, k_agent)` with its `call-slice`, so
      // `agent` only falls back to `model-slice` when a prior `model` restriction dropped calls.
      const sliceKinds: ('call-slice' | 'model-slice')[] =
        dimension === 'agent' && keptKind(partKinds, 'call-slice')
          ? ['call-slice']
          : ['model-slice']
      const derived = sliceKinds
        .filter((kind) => keptKind(partKinds, kind))
        .map(
          (kind) =>
            sql`SELECT s.unit_id AS unit_id, s.k_run AS k_run, s.k_stage AS k_stage, ${partGroupKey(
              dimension,
              's',
            )} AS grp FROM ${kind === 'call-slice' ? sql`cs` : sql`ms`} s
              WHERE ${restrictionOf(context, kind, 's')}`,
        )
      if (derived.length > 0) {
        if (needDr) {
          hasDr = true
          drCte = sql`dr AS MATERIALIZED (SELECT DISTINCT d.unit_id AS unit_id, d.k_run AS k_run, d.grp AS grp FROM (${joinSql(derived, ' UNION ALL ')}) d WHERE d.k_run IS NOT NULL)`
        }
        if (needDs) {
          hasDs = true
          dsCte = sql`ds AS MATERIALIZED (SELECT DISTINCT d.unit_id AS unit_id, d.k_stage AS k_stage, d.grp AS grp FROM (${joinSql(derived, ' UNION ALL ')}) d)`
        }
      }
    }
  }
  const directFacts = { scope: query.scope, grouping: query.grouping }
  const resolvedLiveCalls: LiveCallsSpec =
    liveCalls ?? (has('call-place') ? { kind: 'full' } : NO_LIVE_CALLS)
  const hasLiveCalls = resolvedLiveCalls.kind !== 'none'
  const ctes = sql`WITH ${unitsCte(db, query.scope, query.grouping)}${
    hasLiveCalls ? sql`, ${liveCallsCte(db, query.asOf, window, resolvedLiveCalls)}` : sql``
  },
    cs AS (${sliceSourceSql(db, 'call', query.asOf, window, ['g', 'status'], directFacts, hasLiveCalls)}),
    ms AS (${sliceSourceSql(db, 'model', query.asOf, window, ['g', 'status'], directFacts, hasLiveCalls)})${
      baseExtraCtes.length === 0 ? sql`` : sql`, ${joinSql(baseExtraCtes, ', ')}`
    }`
  return {
    db,
    query,
    window,
    kinds,
    dimension,
    context,
    ctes,
    sgCte,
    drCte,
    dsCte,
    present,
    liveCalls: resolvedLiveCalls,
    hasDr,
    hasDs,
  }
}

function ctesFor(plan: Plan, need: MaterializedNeed = {}): SQL {
  const extras: SQL[] = []
  if (need.sg && plan.sgCte !== null) extras.push(plan.sgCte)
  if (need.dr && plan.drCte !== null) extras.push(plan.drCte)
  if (need.ds && plan.dsCte !== null) extras.push(plan.dsCte)
  return extras.length === 0 ? plan.ctes : sql`${plan.ctes}, ${joinSql(extras, ', ')}`
}

async function rowsOf(
  plan: Plan,
  body: SQL,
  need: MaterializedNeed = {},
): Promise<Record<string, unknown>[]> {
  return await statsRows(plan.db, sql`${ctesFor(plan, need)} ${body}`)
}

/**
 * The rows of one kind kept by the parts, each with its group key `grp`, as a derived table with
 * every column of the source. Null when the parts keep none of that kind.
 */
function kept(plan: Plan, atom: AtomKind): SQL | null {
  if (!keptKind(plan.kinds, atom)) return null
  const isSlice = atom === 'call-slice' || atom === 'model-slice'
  if (!isSlice && plan.present !== null && !plan.present.has(atom)) return null
  const t = tablesOf(plan.db)
  const source =
    atom === 'call-slice'
      ? sql`cs f`
      : atom === 'model-slice'
        ? sql`ms f`
        : sql`${t.observationUnitFacts} f`
  const kindCondition = isSlice
    ? null
    : andAll([sql`f.kind = ${atom}`, windowConditions('f', plan.window)])
  // When probing `observation_unit_facts` directly from a materialized unit-scoped CTE (`sg`, `dr`,
  // `ds`), drop redundant `started_at` / `type` / `capability` range predicates so SQLite always
  // selects the `(unit_id, kind, ...)` primary key instead of `observation_unit_facts_kind_started_idx`.
  const pkCondition = andAll([sql`f.kind = ${atom}`, variantCondition('f', plan.window)])
  const restriction = restrictionOf(plan.context, atom, 'f')
  const directGroup = factGroupKey(plan.query.grouping, 'f')
  const directNonSlice =
    !isSlice &&
    factsSatisfyScope(plan.query.scope) &&
    (plan.dimension !== null || directGroup !== null)
  const unitJoin = isSlice || directNonSlice ? sql`` : sql`JOIN u ON u.unit_id = f.unit_id`
  const unitGrp = isSlice ? sql`f.u_g` : directNonSlice ? directGroup! : sql`u.g`
  // `cs` / `ms` already carry `u_status` in `f.*`; repeating `, f.u_status AS u_status` causes
  // PostgreSQL error 42702 (`column reference "u_status" is ambiguous`) in outer `GROUP BY`.
  const unitStatusCol = isSlice
    ? sql``
    : directNonSlice
      ? sql`, f.unit_status AS u_status`
      : sql`, u.status AS u_status`
  switch (plan.dimension) {
    case null:
      return sql`(SELECT f.*, ${unitGrp} AS grp${unitStatusCol} FROM ${source} ${unitJoin}
        WHERE ${andAll([kindCondition, restriction])})`
    case 'stage': {
      if (atom === 'gate-round') {
        // Held at a stage of the row, or a review of one of its stages' output: once per row.
        // Keep full `windowConditions` on PostgreSQL so the planner narrows `f` via
        // `observation_unit_facts_capability_idx` instead of hashing every `gate-round` in the DB;
        // on SQLite, keep `pkCondition` so SQLite drives via `(unit_id, kind, row_key)` PK.
        const gateCond =
          engineOf(plan.db).isolation === 'read-committed' ? kindCondition : pkCondition
        return sql`(SELECT f.*, sg.grp AS grp${unitStatusCol} FROM sg CROSS JOIN ${source} ${unitJoin}
          WHERE ${andAll([sql`f.unit_id = sg.unit_id AND f.row_key = sg.fact_key`, gateCond, restriction])})`
      }
      return sql`(SELECT f.*, m.row_key AS grp${unitStatusCol} FROM ${source} ${unitJoin}
        JOIN m ON m.atom_stage = f.k_stage
        WHERE ${andAll([kindCondition, restriction])})`
    }
    case 'agent':
    case 'model': {
      if (isSlice) {
        return sql`(SELECT f.*, ${partGroupKey(plan.dimension, 'f')} AS grp${unitStatusCol}
          FROM ${source} WHERE ${andAll([kindCondition, restriction])})`
      }
      if (atom === 'run' && plan.hasDr) {
        return sql`(SELECT f.*, dr.grp AS grp${unitStatusCol} FROM dr CROSS JOIN ${source} ${unitJoin}
          WHERE ${andAll([sql`f.unit_id = dr.unit_id AND f.k_run = dr.k_run`, pkCondition, restriction])})`
      }
      if (atom === 'gate-round' && plan.dimension === 'agent' && plan.hasDs) {
        return sql`(SELECT f.*, ds.grp AS grp${unitStatusCol} FROM ds CROSS JOIN ${source} ${unitJoin}
          WHERE ${andAll([
            sql`f.unit_id = ds.unit_id AND f.k_related = ds.k_stage`,
            pkCondition,
            restriction,
            sql`COALESCE(f.b_inherited, FALSE) = FALSE AND f.k_gate_kind IN ('review', 'clarify')`,
          ])})`
      }
      return null
    }
    case 'cause':
      return sql`(SELECT f.*, ${causeGroupOf(sql`f.k_cause`)} AS grp${unitStatusCol}
        FROM ${source} ${unitJoin} WHERE ${andAll([kindCondition, restriction])})`
    case 'system':
      return sql`(SELECT f.*, ${systemWorkOf(sql`f.k_system`)} AS grp${unitStatusCol}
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
  causes: Map<
    ProcessCauseGroup,
    { tokens: number; costNano: number; runs: number; activeMs: number }
  >
  system: Map<string, { tokens: number; costNano: number; calls: number }>
  runs: { count: number; ended: number; failed: number; retries: number; interrupted: number }
  runMs: QuantileAggregate
  runMsTotal: number
  failureCodes: Map<string, number>
  gates: Map<ProcessGateKind, { waits: QuantileAggregate; judged: number; rejected: number }>
  gateWaits: QuantileAggregate
  review: { firstRounds: number; firstPassed: number }
  clarify: { units: number; rounds: number }
  stability: {
    recoveries: number
    manualRetries: number
    limitCancellations: number
    repairs: number
  }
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

const succeeded = sql`o.status = 'succeeded'`
const endedStatus = sql`o.status IN ('succeeded', 'failed', 'canceled')`

/**
 * The samples of whole runs (no part filter): read directly from `observation_units` (avoiding
 * a redundant `u JOIN observation_units` self-join), with running calls added to usage (§8.1).
 * `addUnitSamples` with `UNIT_MEASURES`.
 */
async function unitGrainParts(plan: Plan, draftOf: (key: string) => Draft): Promise<void> {
  const t = tablesOf(plan.db)
  const grp = unitGroupKey(plan.query.grouping)
  const isGrouped = plan.query.grouping.kind === 'unit' || plan.query.grouping.kind === 'bucket'
  const unitGroupClause = isGrouped ? sql`GROUP BY ${grp}` : sql`HAVING COUNT(*) > 0`
  const waitsGroupClause = isGrouped
    ? sql`GROUP BY ${grp}, w.k_gate_kind`
    : sql`GROUP BY w.k_gate_kind`
  const where = scopeConditions(plan.db, plan.query.scope)
  const hasLiveCalls = plan.liveCalls.kind !== 'none'
  const live = hasLiveCalls ? liveUnitUsageSql(plan.db, plan.query.asOf, plan.window) : null
  const hasWaits =
    plan.query.trendOnly !== true && (plan.present === null || plan.present.has('unit-wait'))
  const wantQuantiles = plan.query.skipQuantiles !== true
  const addLive = (col: string) =>
    hasLiveCalls ? sql.raw(`o.${col} + COALESCE(l.${col}, 0)`) : sql.raw(`o.${col}`)
  const liveTokensExpr = hasLiveCalls
    ? sql` + COALESCE(l.tok_input, 0) + COALESCE(l.tok_cache_read, 0) + COALESCE(l.tok_cache_write, 0) + COALESCE(l.tok_output, 0)`
    : sql``
  const [unitRows, lead, runMs, waits] = await runLimited([
    () =>
      statsRows(
        plan.db,
        sql`${hasLiveCalls ? sql`WITH ${liveCallsCte(plan.db, plan.query.asOf, plan.window, plan.liveCalls)} ` : sql``}SELECT ${grp} AS g, COUNT(*) AS units,
          ${joinSql(
            SAMPLE_STATUSES.map(
              (status) =>
                sql`SUM(CASE WHEN o.status = ${status} THEN 1 ELSE 0 END) AS ${sql.raw(`s_${status}`)}`,
            ),
            ', ',
          )},
          SUM(${addLive('calls')}) AS calls,
          SUM(${addLive('calls_ended')}) AS calls_ended,
          SUM(${addLive('calls_failed')}) AS calls_failed,
          SUM(${addLive('calls_incomplete')}) AS calls_incomplete,
          SUM(${addLive('calls_unpriced')}) AS calls_unpriced,
          SUM(${addLive('tok_input')}) AS tok_input,
          SUM(${addLive('tok_cache_read')}) AS tok_cache_read,
          SUM(${addLive('tok_cache_write')}) AS tok_cache_write,
          SUM(${addLive('tok_output')}) AS tok_output,
          SUM(${addLive('cost_nano')}) AS cost_nano,
          SUM(CASE WHEN o.token_sample THEN 1 ELSE 0 END) AS per_unit_sample,
          SUM(CASE WHEN o.token_sample THEN o.tok_input + o.tok_cache_read + o.tok_cache_write + o.tok_output${liveTokensExpr} ELSE 0 END) AS per_unit_tokens,
          SUM(CASE WHEN o.token_sample THEN ${addLive('cost_nano')} ELSE 0 END) AS per_unit_cost,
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
        FROM ${t.observationUnits} o${live === null ? sql`` : sql` LEFT JOIN (${live}) l ON l.unit_id = o.unit_id`}
        WHERE ${where}
        ${unitGroupClause}`,
      ),
    () =>
      wantQuantiles
        ? statsRows(
            plan.db,
            quantilesSql(
              plan.db,
              sql`SELECT ${grp} AS g, o.lead_ms AS v FROM ${t.observationUnits} o WHERE ${where} AND ${succeeded}`,
            ),
          )
        : Promise.resolve([]),
    () =>
      wantQuantiles
        ? statsRows(
            plan.db,
            quantilesSql(
              plan.db,
              sql`SELECT ${grp} AS g, o.active_ms AS v FROM ${t.observationUnits} o WHERE ${where} AND ${succeeded} AND o.runs > 0`,
            ),
          )
        : Promise.resolve([]),
    () =>
      hasWaits
        ? statsRows(
            plan.db,
            sql`SELECT ${grp} AS g, w.k_gate_kind AS kind, SUM(w.n_wait_ms) AS ms
          FROM ${t.observationUnitFacts} w
            JOIN ${t.observationUnits} o ON o.unit_id = w.unit_id
          WHERE w.kind = 'unit-wait' AND ${windowConditions('w', plan.window)}
            AND ${where} AND ${succeeded} AND o.auto_ms IS NOT NULL
          ${waitsGroupClause}`,
          )
        : Promise.resolve([]),
  ])
  for (const row of unitRows as Record<string, unknown>[]) {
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
  for (const row of lead as Record<string, unknown>[]) draftOf(keyOf(row)).lead = quantileOfRow(row)
  for (const row of runMs as Record<string, unknown>[]) {
    const draft = draftOf(keyOf(row))
    draft.runMs = quantileOfRow(row)
  }
  for (const row of waits as Record<string, unknown>[]) {
    const kind = text(row.kind) as ProcessGateKind
    draftOf(keyOf(row)).time.waits.set(kind, num(row.ms))
  }
}

/**
 * The samples of a part of each run: what the parts keep of every unit, grouped. The count of
 * units is of those that have something in the part (`partPresent`). Returns true when the
 * caller's `causeAndSystemParts` pass was already folded into this scan (eliminating duplicate
 * full scans of `call-slice` and `execution` on `grouping.kind === 'cause'`).
 */
async function partGrainParts(plan: Plan, draftOf: (key: string) => Draft): Promise<boolean> {
  const { spec } = plan.query
  const slices = kept(plan, usageAtom(spec))
  const executions = kept(plan, 'execution')
  const runs = kept(plan, 'run')
  const gates = kept(plan, 'gate-round')
  const wrappers = kept(plan, 'wrapper')
  const invoked = kept(plan, 'invoked')

  const derivedFromSlices = plan.dimension === 'agent' || plan.dimension === 'model'
  const presentSources = (
    derivedFromSlices ? [slices] : [executions, runs, slices, gates, wrappers, invoked]
  ).filter((set): set is SQL => set !== null)
  const singleSlicePresent = presentSources.length === 1 && presentSources[0] === slices
  const foldCauseAndSystem =
    plan.dimension === 'cause' && !singleSlicePresent && plan.query.trendOnly !== true
  const causeEntryOf = (draft: Draft, group: ProcessCauseGroup) => {
    let entry = draft.causes.get(group)
    if (entry === undefined) {
      entry = { tokens: 0, costNano: 0, runs: 0, activeMs: 0 }
      draft.causes.set(group, entry)
    }
    return entry
  }

  const wrapperGroups =
    plan.query.grouping.kind === 'stage' && plan.query.parts.length === 0
      ? new Set(plan.query.grouping.rows.filter((row) => row.wrapper).map((row) => row.key))
      : new Set<string>()
  const wrapperKey = spec.wrapperKey

  // 4-in-1 fast path for unfiltered `cause` breakdown on windows <= 35d (7d / 30d live views)
  // without unabsorbed live calls or `run` rows: computes `present` unit counts, `call-slice`
  // usage, `execution` runs, and per-unit active-time P50/P90 quantiles in a single scan via one
  // materialized per-(unit, cause) CTE that fits in RAM. Wider windows (> 35d, e.g. 90d / 365d
  // jobs) fall through to the streaming non-materialized path below so 5M-row jobs never spill a
  // multi-hundred-MB CTE to temp disk or exceed PG client idle budgets.
  if (
    foldCauseAndSystem &&
    plan.window.to - plan.window.from <= 35 * DAY_MS &&
    plan.liveCalls.kind === 'none' &&
    plan.query.parts.length === 0 &&
    usageAtom(spec) === 'call-slice' &&
    spec.runsAre === 'executions' &&
    slices !== null &&
    executions !== null &&
    runs === null &&
    gates === null &&
    wrappers === null &&
    invoked === null &&
    wrapperKey === null &&
    wrapperGroups.size === 0
  ) {
    const t = tablesOf(plan.db)
    const direct = factsSatisfyScope(plan.query.scope)
    const prefix = direct
      ? sql`WITH `
      : sql`WITH ${unitsCte(plan.db, plan.query.scope, plan.query.grouping)}, `
    const joinClause = direct ? sql`` : sql` JOIN u ON u.unit_id = f.unit_id`
    const statusCol = direct ? sql`f.unit_status` : sql`u.status`
    const causeExpr = causeGroupOf(sql`f.k_cause`)

    const rows = await statsRows(
      plan.db,
      sql`${prefix}pu AS MATERIALIZED (
        SELECT f.unit_id AS unit_id,
          ${causeExpr} AS grp,
          MAX(CASE WHEN ${statusCol} = 'succeeded' THEN 1 ELSE 0 END) AS ok,
          SUM(CASE WHEN f.kind = 'call-slice' THEN COALESCE(f.n_calls, 0) ELSE 0 END) AS calls,
          SUM(CASE WHEN f.kind = 'call-slice' THEN COALESCE(f.n_ended, 0) ELSE 0 END) AS ended,
          SUM(CASE WHEN f.kind = 'call-slice' THEN COALESCE(f.n_failed, 0) ELSE 0 END) AS failed,
          SUM(CASE WHEN f.kind = 'call-slice' THEN COALESCE(f.n_incomplete, 0) ELSE 0 END) AS incomplete,
          SUM(CASE WHEN f.kind = 'call-slice' THEN COALESCE(f.n_unpriced, 0) ELSE 0 END) AS unpriced,
          SUM(CASE WHEN f.kind = 'call-slice' THEN COALESCE(f.n_tok_input, 0) ELSE 0 END) AS tok_input,
          SUM(CASE WHEN f.kind = 'call-slice' THEN COALESCE(f.n_tok_cache_read, 0) ELSE 0 END) AS tok_cache_read,
          SUM(CASE WHEN f.kind = 'call-slice' THEN COALESCE(f.n_tok_cache_write, 0) ELSE 0 END) AS tok_cache_write,
          SUM(CASE WHEN f.kind = 'call-slice' THEN COALESCE(f.n_tok_output, 0) ELSE 0 END) AS tok_output,
          SUM(CASE WHEN f.kind = 'call-slice' THEN COALESCE(f.n_tokens, 0) ELSE 0 END) AS total_tokens,
          SUM(CASE WHEN f.kind = 'call-slice' THEN COALESCE(f.n_cost_nano, 0) ELSE 0 END) AS cost_nano,
          SUM(CASE WHEN f.kind = 'execution' THEN COALESCE(f.n_runs, 0) ELSE 0 END) AS runs,
          SUM(CASE WHEN f.kind = 'execution' THEN COALESCE(f.n_ended_runs, 0) ELSE 0 END) AS ended_runs,
          SUM(CASE WHEN f.kind = 'execution' THEN COALESCE(f.n_failed_runs, 0) ELSE 0 END) AS failed_runs,
          SUM(CASE WHEN f.kind = 'execution' THEN COALESCE(f.n_interrupted_runs, 0) ELSE 0 END) AS interrupted_runs,
          SUM(CASE WHEN f.kind = 'execution' AND f.k_cause = 'auto-retry' THEN COALESCE(f.n_runs, 0) ELSE 0 END) AS retries,
          SUM(CASE WHEN f.kind = 'execution' THEN COALESCE(f.n_active_ms, 0) ELSE 0 END) AS active_ms
        FROM ${t.observationUnitFacts} f${joinClause}
        WHERE f.kind IN ('call-slice', 'execution') AND ${windowConditions('f', plan.window)}
        GROUP BY f.unit_id, ${causeExpr}
      )
      SELECT a.grp AS grp, a.units AS units,
        a.calls AS calls, a.ended AS ended, a.failed AS failed,
        a.incomplete AS incomplete, a.unpriced AS unpriced,
        a.tok_input AS tok_input, a.tok_cache_read AS tok_cache_read,
        a.tok_cache_write AS tok_cache_write, a.tok_output AS tok_output,
        a.total_tokens AS total_tokens, a.cost_nano AS cost_nano,
        a.runs AS runs, a.ended_runs AS ended_runs, a.failed_runs AS failed_runs,
        a.interrupted_runs AS interrupted_runs, a.retries AS retries,
        a.total_active_ms AS total_active_ms,
        q.n AS q_n, q.total AS q_total, q.p50 AS q_p50, q.p90 AS q_p90
      FROM (
        SELECT pu.grp AS grp, COUNT(*) AS units,
          SUM(pu.calls) AS calls, SUM(pu.ended) AS ended, SUM(pu.failed) AS failed,
          SUM(pu.incomplete) AS incomplete, SUM(pu.unpriced) AS unpriced,
          SUM(pu.tok_input) AS tok_input, SUM(pu.tok_cache_read) AS tok_cache_read,
          SUM(pu.tok_cache_write) AS tok_cache_write, SUM(pu.tok_output) AS tok_output,
          SUM(pu.total_tokens) AS total_tokens, SUM(pu.cost_nano) AS cost_nano,
          SUM(pu.runs) AS runs, SUM(pu.ended_runs) AS ended_runs, SUM(pu.failed_runs) AS failed_runs,
          SUM(pu.interrupted_runs) AS interrupted_runs, SUM(pu.retries) AS retries,
          SUM(pu.active_ms) AS total_active_ms
        FROM pu GROUP BY pu.grp
      ) a
      LEFT JOIN (${quantilesSql(
        plan.db,
        sql`SELECT pu.grp AS g, pu.active_ms AS v FROM pu WHERE pu.ok = 1 AND pu.runs > 0`,
      )}) q ON q.g = a.grp`,
    )
    let hasSystemGroup = false
    for (const row of rows) {
      const group = keyOf(row)
      if (group === 'system') hasSystemGroup = true
      const draft = draftOf(group)
      const rowTokens = num(row.total_tokens)
      const rowCost = num(row.cost_nano)
      const rowRuns = num(row.runs)
      const rowActiveMs = num(row.total_active_ms)
      draft.units = num(row.units)
      draft.calls = num(row.calls)
      draft.endedCalls = num(row.ended)
      draft.failedCalls = num(row.failed)
      draft.incompleteCalls = num(row.incomplete)
      draft.unpricedCalls = num(row.unpriced)
      draft.tokens = {
        input: num(row.tok_input),
        cacheRead: num(row.tok_cache_read),
        cacheWrite: num(row.tok_cache_write),
        output: num(row.tok_output),
      }
      draft.costNano = rowCost
      draft.runs = {
        count: rowRuns,
        ended: num(row.ended_runs),
        failed: num(row.failed_runs),
        retries: num(row.retries),
        interrupted: num(row.interrupted_runs),
      }
      draft.runMsTotal = rowActiveMs
      draft.runMs = quantileOfRow({
        n: row.q_n,
        p50: row.q_p50,
        p90: row.q_p90,
        total: row.q_total,
      })
      const causeEntry = causeEntryOf(draft, group as ProcessCauseGroup)
      causeEntry.tokens += rowTokens
      causeEntry.costNano += rowCost
      causeEntry.runs += rowRuns
      causeEntry.activeMs += rowActiveMs
    }
    if (hasSystemGroup) {
      const sysPrefix = direct
        ? sql``
        : sql`WITH ${unitsCte(plan.db, plan.query.scope, plan.query.grouping)} `
      const sysRows = await statsRows(
        plan.db,
        sql`${sysPrefix}SELECT ${systemWorkOf(sql`f.k_system`)} AS sys_kind,
          SUM(f.n_tokens) AS total_tokens, SUM(f.n_cost_nano) AS cost_nano, SUM(f.n_calls) AS calls
        FROM ${t.observationUnitFacts} f${joinClause}
        WHERE f.kind = 'call-slice' AND f.k_cause = 'system' AND ${windowConditions('f', plan.window)}
        GROUP BY ${systemWorkOf(sql`f.k_system`)}`,
      )
      const draft = draftOf('system')
      for (const row of sysRows) {
        const kind = text(row.sys_kind)
        const prev = draft.system.get(kind)
        draft.system.set(kind, {
          tokens: (prev?.tokens ?? 0) + num(row.total_tokens),
          costNano: (prev?.costNano ?? 0) + num(row.cost_nano),
          calls: (prev?.calls ?? 0) + num(row.calls),
        })
      }
    }
    return true
  }

  // Zero-spill fast path for slice-only breakdowns (`agent` / `model` when `spec.runsAre === 'calls'`):
  // folds `slices` + `causeAndSystemParts` into one query (skipping the 3rd full scan in
  // `causeAndSystemParts` without materializing any per-unit CTE). When a group has multiple
  // `(cause, sys_kind)` rows, one scoped `COUNT(DISTINCT unit_id)` query computes its exact units.
  if (
    singleSlicePresent &&
    slices !== null &&
    spec.runsAre === 'calls' &&
    plan.query.trendOnly !== true
  ) {
    const causeExpr = causeGroupOf(sql`x.k_cause`)
    const sysExpr = sql`(CASE WHEN x.k_cause = 'system' THEN ${systemWorkOf(sql`x.k_system`)} ELSE NULL END)`
    await runLimited([
      async () => {
        const rows = await rowsOf(
          plan,
          sql`SELECT x.grp AS grp, ${causeExpr} AS cause, ${sysExpr} AS sys_kind,
            COUNT(DISTINCT x.unit_id) AS units,
            SUM(x.n_calls) AS calls, SUM(x.n_ended) AS ended,
            SUM(x.n_failed) AS failed, SUM(x.n_incomplete) AS incomplete, SUM(x.n_unpriced) AS unpriced,
            SUM(x.n_tok_input) AS tok_input, SUM(x.n_tok_cache_read) AS tok_cache_read,
            SUM(x.n_tok_cache_write) AS tok_cache_write, SUM(x.n_tok_output) AS tok_output,
            SUM(x.n_tokens) AS total_tokens, SUM(x.n_cost_nano) AS cost_nano,
            SUM(CASE WHEN x.k_cause = 'auto-retry' THEN x.n_calls ELSE 0 END) AS retries,
            SUM(x.n_duration_ms) AS total_duration_ms
          FROM ${slices} x GROUP BY x.grp, ${causeExpr}, ${sysExpr}`,
        )
        const rowCountByGroup = new Map<string, number>()
        for (const row of rows) {
          const group = keyOf(row)
          const seen = (rowCountByGroup.get(group) ?? 0) + 1
          rowCountByGroup.set(group, seen)
          const draft = draftOf(group)
          if (seen === 1) draft.units = num(row.units)
          const rowCalls = num(row.calls)
          const rowEnded = num(row.ended)
          const rowFailed = num(row.failed)
          const rowIncomplete = spec.usage === 'models' ? 0 : num(row.incomplete)
          const rowUnpriced = num(row.unpriced)
          const rowTokens = num(row.total_tokens)
          const rowCost = num(row.cost_nano)
          const rowDuration = num(row.total_duration_ms)
          draft.calls += rowCalls
          draft.endedCalls += rowEnded
          draft.failedCalls += rowFailed
          draft.incompleteCalls += rowIncomplete
          draft.unpricedCalls += rowUnpriced
          draft.tokens = {
            input: draft.tokens.input + num(row.tok_input),
            cacheRead: draft.tokens.cacheRead + num(row.tok_cache_read),
            cacheWrite: draft.tokens.cacheWrite + num(row.tok_cache_write),
            output: draft.tokens.output + num(row.tok_output),
          }
          draft.costNano += rowCost
          draft.runs = {
            count: draft.runs.count + rowCalls,
            ended: draft.runs.ended + rowEnded,
            failed: draft.runs.failed + rowFailed,
            retries: draft.runs.retries + num(row.retries),
            interrupted: 0,
          }
          draft.runMsTotal += rowDuration
          const causeEntry = causeEntryOf(draft, text(row.cause) as ProcessCauseGroup)
          causeEntry.tokens += rowTokens
          causeEntry.costNano += rowCost
          causeEntry.runs += rowCalls
          causeEntry.activeMs += rowDuration
          if (row.sys_kind !== null && row.sys_kind !== undefined) {
            const kind = text(row.sys_kind)
            const prev = draft.system.get(kind)
            draft.system.set(kind, {
              tokens: (prev?.tokens ?? 0) + rowTokens,
              costNano: (prev?.costNano ?? 0) + rowCost,
              calls: (prev?.calls ?? 0) + rowCalls,
            })
          }
        }
        const multiRowGroups = [...rowCountByGroup]
          .filter(([, count]) => count > 1)
          .map(([group]) => group)
        for (let i = 0; i < multiRowGroups.length; i += 500) {
          const chunk = multiRowGroups.slice(i, i + 500)
          const exactUnits = await rowsOf(
            plan,
            sql`SELECT x.grp AS grp, COUNT(DISTINCT x.unit_id) AS units
              FROM ${slices} x WHERE ${inList(sql`x.grp`, chunk)} GROUP BY x.grp`,
          )
          for (const row of exactUnits) draftOf(keyOf(row)).units = num(row.units)
        }
      },
      () =>
        perUnitRunMs(
          plan,
          sql`SELECT x.unit_id AS unit_id, x.grp AS grp,
            SUM(x.n_calls) AS unit_runs, SUM(x.n_duration_ms) AS unit_ms
          FROM ${slices} x WHERE x.u_status = 'succeeded' GROUP BY x.unit_id, x.grp`,
          draftOf,
        ),
    ])
    return true
  }

  const tasks: (() => Promise<void>)[] = []

  if (presentSources.length > 0 && !singleSlicePresent) {
    const directStageGates =
      plan.dimension === 'stage' &&
      plan.query.parts.length === 0 &&
      factsSatisfyScope(plan.query.scope)
    const present = presentSources.map((set) =>
      directStageGates && set === gates
        ? sql`SELECT sg.unit_id AS unit_id, sg.grp AS grp FROM sg`
        : sql`SELECT x.unit_id AS unit_id, x.grp AS grp FROM ${set} x`,
    )
    const presentNeed: MaterializedNeed = {
      sg: gates !== null && plan.dimension === 'stage',
      dr: runs !== null && plan.hasDr && !derivedFromSlices,
      ds: gates !== null && plan.hasDs && !derivedFromSlices,
    }
    tasks.push(async () => {
      const rows = await rowsOf(
        plan,
        sql`SELECT p.grp AS grp, COUNT(*) AS units FROM (
          SELECT DISTINCT y.unit_id, y.grp FROM (${joinSql(present, ' UNION ALL ')}) y
        ) p GROUP BY p.grp`,
        presentNeed,
      )
      for (const row of rows) draftOf(keyOf(row)).units = num(row.units)
    })
  }

  if (slices !== null) {
    tasks.push(async () => {
      const unitsCol = singleSlicePresent ? sql`, COUNT(DISTINCT x.unit_id) AS units` : sql``
      const callRunCols =
        spec.runsAre === 'calls'
          ? sql`, SUM(CASE WHEN x.k_cause = 'auto-retry' THEN x.n_calls ELSE 0 END) AS retries,
              SUM(x.n_duration_ms) AS total_duration_ms`
          : sql``
      if (foldCauseAndSystem) {
        const sysExpr = sql`(CASE WHEN x.k_cause = 'system' THEN ${systemWorkOf(sql`x.k_system`)} ELSE NULL END)`
        const rows = await rowsOf(
          plan,
          sql`SELECT x.grp AS grp, ${sysExpr} AS sys_kind,
            SUM(x.n_calls) AS calls, SUM(x.n_ended) AS ended,
            SUM(x.n_failed) AS failed, SUM(x.n_incomplete) AS incomplete, SUM(x.n_unpriced) AS unpriced,
            SUM(x.n_tok_input) AS tok_input, SUM(x.n_tok_cache_read) AS tok_cache_read,
            SUM(x.n_tok_cache_write) AS tok_cache_write, SUM(x.n_tok_output) AS tok_output,
            SUM(x.n_tokens) AS total_tokens, SUM(x.n_cost_nano) AS cost_nano${callRunCols}
          FROM ${slices} x GROUP BY x.grp, ${sysExpr}`,
        )
        for (const row of rows) {
          const group = keyOf(row)
          const draft = draftOf(group)
          const rowCalls = num(row.calls)
          const rowEnded = num(row.ended)
          const rowFailed = num(row.failed)
          const rowIncomplete = spec.usage === 'models' ? 0 : num(row.incomplete)
          const rowUnpriced = num(row.unpriced)
          const rowCost = num(row.cost_nano)
          const rowTokens = num(row.total_tokens)
          draft.calls += rowCalls
          draft.endedCalls += rowEnded
          draft.failedCalls += rowFailed
          draft.incompleteCalls += rowIncomplete
          draft.unpricedCalls += rowUnpriced
          draft.tokens = {
            input: draft.tokens.input + num(row.tok_input),
            cacheRead: draft.tokens.cacheRead + num(row.tok_cache_read),
            cacheWrite: draft.tokens.cacheWrite + num(row.tok_cache_write),
            output: draft.tokens.output + num(row.tok_output),
          }
          draft.costNano += rowCost
          const causeEntry = causeEntryOf(draft, group as ProcessCauseGroup)
          causeEntry.tokens += rowTokens
          causeEntry.costNano += rowCost
          if (spec.runsAre === 'calls') {
            const rowDuration = num(row.total_duration_ms)
            draft.runs = {
              count: draft.runs.count + rowCalls,
              ended: draft.runs.ended + rowEnded,
              failed: draft.runs.failed + rowFailed,
              retries: draft.runs.retries + num(row.retries),
              interrupted: 0,
            }
            draft.runMsTotal += rowDuration
            causeEntry.runs += rowCalls
            causeEntry.activeMs += rowDuration
          }
          if (row.sys_kind !== null && row.sys_kind !== undefined) {
            const kind = text(row.sys_kind)
            const prev = draft.system.get(kind)
            draft.system.set(kind, {
              tokens: (prev?.tokens ?? 0) + rowTokens,
              costNano: (prev?.costNano ?? 0) + rowCost,
              calls: (prev?.calls ?? 0) + rowCalls,
            })
          }
        }
        return
      }
      const rows = await rowsOf(
        plan,
        sql`SELECT x.grp AS grp, SUM(x.n_calls) AS calls, SUM(x.n_ended) AS ended,
          SUM(x.n_failed) AS failed, SUM(x.n_incomplete) AS incomplete, SUM(x.n_unpriced) AS unpriced,
          SUM(x.n_tok_input) AS tok_input, SUM(x.n_tok_cache_read) AS tok_cache_read,
          SUM(x.n_tok_cache_write) AS tok_cache_write, SUM(x.n_tok_output) AS tok_output,
          SUM(x.n_cost_nano) AS cost_nano${unitsCol}${callRunCols}
        FROM ${slices} x GROUP BY x.grp`,
      )
      for (const row of rows) {
        const draft = draftOf(keyOf(row))
        if (singleSlicePresent) draft.units = num(row.units)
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
        if (spec.runsAre === 'calls') {
          draft.runs = {
            count: num(row.calls),
            ended: num(row.ended),
            failed: num(row.failed),
            retries: num(row.retries),
            interrupted: 0,
          }
          draft.runMsTotal = num(row.total_duration_ms)
        }
      }
    })
  }

  // Runs: calls, or executions — a wrapper's own invocations where the wrapper is the one part:
  // an "only" filter on it (`spec.wrapperKey`), or its row of a breakdown by stage with no other
  // filter (`partSpecOf` for that row).
  if (spec.runsAre === 'calls') {
    if (slices !== null) {
      tasks.push(() =>
        perUnitRunMs(
          plan,
          sql`SELECT x.unit_id AS unit_id, x.grp AS grp,
            SUM(x.n_calls) AS unit_runs, SUM(x.n_duration_ms) AS unit_ms
          FROM ${slices} x WHERE x.u_status = 'succeeded' GROUP BY x.unit_id, x.grp`,
          draftOf,
        ),
      )
    }
  } else if (executions !== null) {
    tasks.push(async () => {
      const rows = await rowsOf(
        plan,
        sql`SELECT x.grp AS grp, SUM(x.n_runs) AS runs, SUM(x.n_ended_runs) AS ended,
          SUM(x.n_failed_runs) AS failed, SUM(x.n_interrupted_runs) AS interrupted,
          SUM(CASE WHEN x.k_cause = 'auto-retry' THEN x.n_runs ELSE 0 END) AS retries,
          SUM(x.n_active_ms) AS total_active_ms
        FROM ${executions} x GROUP BY x.grp`,
      )
      for (const row of rows) {
        const key = keyOf(row)
        const draft = draftOf(key)
        const rowRuns = num(row.runs)
        const rowActiveMs = num(row.total_active_ms)
        draft.runs = {
          count: wrapperKey === null && !wrapperGroups.has(key) ? rowRuns : 0,
          ended: num(row.ended),
          failed: num(row.failed),
          retries: num(row.retries),
          interrupted: num(row.interrupted),
        }
        if (wrapperKey === null && !wrapperGroups.has(key)) {
          draft.runMsTotal = rowActiveMs
        }
        if (foldCauseAndSystem) {
          const causeEntry = causeEntryOf(draft, key as ProcessCauseGroup)
          causeEntry.runs += rowRuns
          causeEntry.activeMs += rowActiveMs
        }
      }
    })
    if (wrapperKey === null) {
      tasks.push(() =>
        perUnitRunMs(
          plan,
          sql`SELECT x.unit_id AS unit_id, x.grp AS grp,
            SUM(x.n_runs) AS unit_runs, SUM(x.n_active_ms) AS unit_ms
          FROM ${executions} x WHERE x.u_status = 'succeeded' GROUP BY x.unit_id, x.grp`,
          draftOf,
          wrapperGroups,
        ),
      )
    }
  }
  await runLimited(tasks)
  if (
    spec.runsAre === 'executions' &&
    wrappers !== null &&
    (wrapperKey !== null || wrapperGroups.size > 0)
  ) {
    // The wrapper's own invocations: those of its stage exactly, not of the stages it holds.
    const ownWrappers =
      wrapperKey !== null
        ? sql`(SELECT * FROM ${wrappers} w0 WHERE w0.k_stage = ${wrapperKey})`
        : sql`(SELECT * FROM ${wrappers} w0 WHERE w0.k_stage = w0.grp)`
    const rows = await rowsOf(
      plan,
      sql`SELECT x.grp AS grp, COUNT(*) AS runs, SUM(COALESCE(x.n_duration_ms, 0)) AS total_duration_ms
        FROM ${ownWrappers} x GROUP BY x.grp`,
    )
    for (const row of rows) {
      const key = keyOf(row)
      if (wrapperKey === null && !wrapperGroups.has(key)) continue
      const draft = draftOf(key)
      draft.runs.count = num(row.runs)
      draft.runMsTotal = num(row.total_duration_ms)
    }
    await perUnitRunMs(
      plan,
      sql`SELECT x.unit_id AS unit_id, x.grp AS grp,
        COUNT(*) AS unit_runs, SUM(COALESCE(x.n_duration_ms, 0)) AS unit_ms
      FROM ${ownWrappers} x WHERE x.u_status = 'succeeded' GROUP BY x.unit_id, x.grp`,
      draftOf,
      undefined,
      wrapperKey === null ? wrapperGroups : null,
    )
  }
  return foldCauseAndSystem
}

/**
 * The median and P90 of the per-unit run time (succeeded units that ran). Totals are summed in the
 * caller's primary group scan to avoid a second full per-unit aggregation.
 * `skip` leaves groups out (they are measured another way); `only` keeps just these groups.
 */
async function perUnitRunMs(
  plan: Plan,
  perUnit: SQL,
  draftOf: (key: string) => Draft,
  skip?: ReadonlySet<string>,
  only?: ReadonlySet<string> | null,
): Promise<void> {
  const quantiles = await rowsOf(
    plan,
    quantilesSql(
      plan.db,
      sql`SELECT pu.grp AS g, pu.unit_ms AS v FROM (${perUnit}) pu WHERE pu.unit_runs > 0`,
    ),
  )
  const wanted = (key: string) =>
    !(skip?.has(key) ?? false) && (only === undefined || only === null || only.has(key))
  for (const row of quantiles) {
    const key = keyOf(row)
    if (wanted(key)) draftOf(key).runMs = quantileOfRow(row)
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
  const trendOnly = plan.query.trendOnly === true
  const hasLiveCalls = plan.liveCalls.kind !== 'none'
  // Fast path: when there are no unabsorbed live calls and no part restrictions at unit grain, scan
  // `call-slice` and `execution` in one pass (halving the `observation_units` hash join on
  // `origin` / `owner` / `version` breakdowns).
  if (
    !trendOnly &&
    !hasLiveCalls &&
    spec.runsAre === 'executions' &&
    usageAtom(spec) === 'call-slice' &&
    slices !== null &&
    executions !== null &&
    plan.dimension === null &&
    plan.query.parts.length === 0
  ) {
    const t = tablesOf(plan.db)
    const directGroup = factGroupKey(plan.query.grouping, 'f')
    const direct = factsSatisfyScope(plan.query.scope) && directGroup !== null
    const isGrouped = plan.query.grouping.kind === 'unit' || plan.query.grouping.kind === 'bucket'
    const grpExpr = !isGrouped ? sql`''` : direct ? directGroup! : sql`u.g`
    const prefix = direct
      ? sql``
      : sql`WITH ${unitsCte(plan.db, plan.query.scope, plan.query.grouping)} `
    const joinClause = direct ? sql`` : sql` JOIN u ON u.unit_id = f.unit_id`
    const sysExpr = sql`(CASE WHEN f.kind = 'call-slice' AND f.k_cause = 'system' THEN ${systemWorkOf(sql`f.k_system`)} ELSE NULL END)`
    const groupByClause = isGrouped ? sql`1, 2, 3` : sql`2, 3`
    const merged = await statsRows(
      plan.db,
      sql`${prefix}SELECT ${grpExpr} AS grp, ${causeGroupOf(sql`f.k_cause`)} AS cause, ${sysExpr} AS sys_kind,
          SUM(CASE WHEN f.kind = 'call-slice' THEN f.n_tokens ELSE 0 END) AS tokens,
          SUM(CASE WHEN f.kind = 'call-slice' THEN f.n_cost_nano ELSE 0 END) AS cost_nano,
          SUM(CASE WHEN f.kind = 'call-slice' THEN f.n_calls ELSE 0 END) AS calls,
          SUM(CASE WHEN f.kind = 'execution' THEN f.n_runs ELSE 0 END) AS runs,
          SUM(CASE WHEN f.kind = 'execution' THEN f.n_active_ms ELSE 0 END) AS active_ms
        FROM ${t.observationUnitFacts} f${joinClause}
        WHERE f.kind IN ('call-slice', 'execution') AND ${windowConditions('f', plan.window)}
        GROUP BY ${groupByClause}`,
    )
    for (const row of merged) {
      const draft = draftOf(keyOf(row))
      const entry = causeOf(draft, text(row.cause) as ProcessCauseGroup)
      entry.tokens += num(row.tokens)
      entry.costNano += num(row.cost_nano)
      entry.runs += num(row.runs)
      entry.activeMs += num(row.active_ms)
      if (row.sys_kind !== null && row.sys_kind !== undefined) {
        const kind = text(row.sys_kind)
        const prev = draft.system.get(kind)
        draft.system.set(kind, {
          tokens: (prev?.tokens ?? 0) + num(row.tokens),
          costNano: (prev?.costNano ?? 0) + num(row.cost_nano),
          calls: (prev?.calls ?? 0) + num(row.calls),
        })
      }
    }
    return
  }
  if (slices !== null && !(trendOnly && spec.runsAre === 'executions')) {
    if (trendOnly) {
      const combined = await rowsOf(
        plan,
        sql`SELECT x.grp AS grp, ${causeGroupOf(sql`x.k_cause`)} AS cause,
            SUM(x.n_calls) AS calls, SUM(x.n_duration_ms) AS duration
          FROM ${slices} x GROUP BY x.grp, ${causeGroupOf(sql`x.k_cause`)}`,
      )
      for (const row of combined) {
        const entry = causeOf(draftOf(keyOf(row)), text(row.cause) as ProcessCauseGroup)
        entry.runs += num(row.calls)
        entry.activeMs += num(row.duration)
      }
    } else {
      const sysExpr = sql`(CASE WHEN x.k_cause = 'system' THEN ${systemWorkOf(sql`x.k_system`)} ELSE NULL END)`
      const combined = await rowsOf(
        plan,
        sql`SELECT x.grp AS grp, ${causeGroupOf(sql`x.k_cause`)} AS cause, ${sysExpr} AS sys_kind,
            SUM(x.n_tokens) AS tokens, SUM(x.n_cost_nano) AS cost_nano,
            SUM(x.n_calls) AS calls, SUM(x.n_duration_ms) AS duration
          FROM ${slices} x GROUP BY x.grp, ${causeGroupOf(sql`x.k_cause`)}, ${sysExpr}`,
      )
      for (const row of combined) {
        const draft = draftOf(keyOf(row))
        const entry = causeOf(draft, text(row.cause) as ProcessCauseGroup)
        entry.tokens += num(row.tokens)
        entry.costNano += num(row.cost_nano)
        if (spec.runsAre === 'calls') {
          entry.runs += num(row.calls)
          entry.activeMs += num(row.duration)
        }
        if (row.sys_kind !== null && row.sys_kind !== undefined) {
          const kind = text(row.sys_kind)
          const prev = draft.system.get(kind)
          draft.system.set(kind, {
            tokens: (prev?.tokens ?? 0) + num(row.tokens),
            costNano: (prev?.costNano ?? 0) + num(row.cost_nano),
            calls: (prev?.calls ?? 0) + num(row.calls),
          })
        }
      }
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
  if (plan.query.skipFailures === true || plan.query.trendOnly === true) return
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
      { dr: plan.hasDr },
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
  const gateNeed: MaterializedNeed = {
    sg: plan.dimension === 'stage',
    ds: plan.dimension === 'agent' && plan.hasDs,
  }
  if (plan.query.trendOnly === true) {
    // Trend only reads `gateRounds` (= sum of `gate.rounds` across kinds), avoiding quantile sorts.
    const counts = await rowsOf(
      plan,
      sql`SELECT x.grp AS grp, x.k_gate_kind AS kind, COUNT(*) AS rounds
        FROM ${gates} x WHERE ${counted} GROUP BY x.grp, x.k_gate_kind`,
      gateNeed,
    )
    for (const row of counts) {
      const kind = text(row.kind) as ProcessGateKind
      if (!(PROCESS_GATE_KINDS as readonly string[]).includes(kind)) continue
      draftOf(keyOf(row)).gates.set(kind, {
        waits: { n: num(row.rounds), p50: null, p90: null, sum: 0 },
        judged: 0,
        rejected: 0,
      })
    }
    return
  }
  const [byKindWaits, counts] = await runLimited([
    () =>
      rowsOf(
        plan,
        quantilesSqlKeyed(
          plan.db,
          sql`SELECT x.grp AS g, x.k_gate_kind AS k, x.n_wait_ms AS v FROM ${gates} x WHERE ${counted}`,
        ),
        gateNeed,
      ),
    () =>
      rowsOf(
        plan,
        sql`SELECT x.grp AS grp, x.k_gate_kind AS kind,
            SUM(CASE WHEN ${counted} AND x.b_decided THEN 1 ELSE 0 END) AS judged,
            SUM(CASE WHEN ${counted} AND x.b_rejected THEN 1 ELSE 0 END) AS rejected,
            SUM(CASE WHEN x.b_first_review THEN 1 ELSE 0 END) AS first_rounds,
            SUM(CASE WHEN x.b_first_approved THEN 1 ELSE 0 END) AS first_passed,
            COUNT(DISTINCT CASE WHEN x.k_gate_kind = 'clarify' AND ${own} THEN x.unit_id END) AS clarify_units,
            SUM(CASE WHEN x.k_gate_kind = 'clarify' AND ${counted} THEN 1 ELSE 0 END) AS clarify_rounds
          FROM ${gates} x GROUP BY x.grp, x.k_gate_kind`,
        gateNeed,
      ),
  ])
  const judgedByKey = new Map<string, { judged: number; rejected: number }>()
  for (const row of counts) {
    const grp = keyOf(row)
    const kind = text(row.kind)
    judgedByKey.set(`${grp}\u001f${kind}`, {
      judged: num(row.judged),
      rejected: num(row.rejected),
    })
    const draft = draftOf(grp)
    draft.review = {
      firstRounds: draft.review.firstRounds + num(row.first_rounds),
      firstPassed: draft.review.firstPassed + num(row.first_passed),
    }
    draft.clarify = {
      units: draft.clarify.units + num(row.clarify_units),
      rounds: draft.clarify.rounds + num(row.clarify_rounds),
    }
  }
  const activeKindsPerGroup = new Map<string, number>()
  const singleKindQuantile = new Map<string, QuantileAggregate>()
  let needsCombinedAll = false
  for (const row of byKindWaits) {
    const grp = keyOf(row)
    const q = quantileOfRow(row)
    if (q.n > 0) {
      const seen = (activeKindsPerGroup.get(grp) ?? 0) + 1
      activeKindsPerGroup.set(grp, seen)
      if (seen === 1) singleKindQuantile.set(grp, q)
      else needsCombinedAll = true
    }
    const kind = text(row.kind) as ProcessGateKind
    if (!(PROCESS_GATE_KINDS as readonly string[]).includes(kind)) continue
    const judged = judgedByKey.get(`${grp}\u001f${kind}`)
    draftOf(grp).gates.set(kind, {
      waits: q,
      judged: judged?.judged ?? 0,
      rejected: judged?.rejected ?? 0,
    })
  }
  if (needsCombinedAll) {
    const all = await rowsOf(
      plan,
      quantilesSql(
        plan.db,
        sql`SELECT x.grp AS g, x.n_wait_ms AS v FROM ${gates} x WHERE ${counted}`,
      ),
      gateNeed,
    )
    for (const row of all) draftOf(keyOf(row)).gateWaits = quantileOfRow(row)
  } else {
    for (const [grp, q] of singleKindQuantile) draftOf(grp).gateWaits = q
  }
}

/** `quantilesSql` over a second key `k` as well: columns g, kind, n, total, p50, p90. */
function quantilesSqlKeyed(db: PersistenceDb, values: SQL): SQL {
  const ranked = engineOf(db).orderedRank({
    values,
    groupColumns: ['g', 'k'],
    ranks: P50_P90_RANKS,
  })
  return sql`SELECT q.g AS g, q.k AS kind, q.n AS n, q.total AS total, q.p50 AS p50, q.p90 AS p90 FROM (${ranked}) q`
}

/**
 * Picks the single newest slice row per `grp` (ordered by `started_at DESC, unit_id DESC, seq ASC`)
 * and returns those winners in newest-first order across groups, using a streaming `GROUP BY` +
 * indexed timestamp probe instead of sorting millions of rows.
 */
async function newestSlicePerGroup(plan: Plan, source: SQL): Promise<Record<string, unknown>[]> {
  const maxRows = await rowsOf(
    plan,
    sql`SELECT x.grp AS grp, MAX(x.started_at) AS max_started FROM ${source} x GROUP BY x.grp`,
  )
  if (maxRows.length === 0) return []
  const maxByGroup = new Map<string, number>()
  const timestamps = new Set<number>()
  for (const row of maxRows) {
    const ts = num(row.max_started)
    maxByGroup.set(keyOf(row), ts)
    timestamps.add(ts)
  }
  if (timestamps.size <= 200) {
    const tsList = [...timestamps].map((ts) => int(ts))
    const candidates = await rowsOf(
      plan,
      sql`SELECT x.grp AS grp, x.started_at AS started_at, x.unit_id AS unit_id, x.seq AS seq,
          x.k_agent_name AS agent_name, x.k_runtime AS runtime, x.k_runtime_name AS runtime_name,
          x.k_protocol AS protocol, x.k_model AS model
        FROM ${source} x
        WHERE x.started_at IN (${joinSql(tsList, ', ')})`,
    )
    const filtered = candidates
      .filter((row) => maxByGroup.get(keyOf(row)) === num(row.started_at))
      .sort(
        (a, b) =>
          num(b.started_at) - num(a.started_at) ||
          (text(b.unit_id) < text(a.unit_id) ? -1 : text(b.unit_id) > text(a.unit_id) ? 1 : 0) ||
          num(a.seq) - num(b.seq),
      )
    const seen = new Set<string>()
    const out: Record<string, unknown>[] = []
    for (const row of filtered) {
      const grp = keyOf(row)
      if (seen.has(grp)) continue
      seen.add(grp)
      out.push(row)
    }
    return out
  }
  return await rowsOf(
    plan,
    sql`SELECT r.grp AS grp, r.started_at AS started_at, r.unit_id AS unit_id, r.seq AS seq,
        r.agent_name AS agent_name, r.runtime AS runtime, r.runtime_name AS runtime_name,
        r.protocol AS protocol, r.model AS model
      FROM (
        SELECT x.grp AS grp, x.started_at AS started_at, x.unit_id AS unit_id, x.seq AS seq,
          x.k_agent_name AS agent_name, x.k_runtime AS runtime, x.k_runtime_name AS runtime_name,
          x.k_protocol AS protocol, x.k_model AS model,
          ROW_NUMBER() OVER (PARTITION BY x.grp ORDER BY x.started_at DESC, x.unit_id DESC, x.seq ASC) AS rn
        FROM ${source} x
      ) r WHERE r.rn = 1
      ORDER BY r.started_at DESC, r.unit_id DESC, r.seq ASC`,
  )
}

/** Names of the rows of a breakdown by agent or by model: the first slice seen (units newest first). */
async function groupMeta(plan: Plan): Promise<Map<string, SampleGroupMeta>> {
  const meta = new Map<string, SampleGroupMeta>()
  if (plan.dimension === 'agent') {
    const calls = kept(plan, 'call-slice')
    if (calls === null) return meta
    const rows = await newestSlicePerGroup(plan, calls)
    for (const row of rows) {
      meta.set(keyOf(row), {
        agentName: row.agent_name === null || row.agent_name === '' ? null : text(row.agent_name),
      })
    }
  } else if (plan.dimension === 'model') {
    const models = kept(plan, 'model-slice')
    if (models === null) return meta
    const rows = await newestSlicePerGroup(plan, models)
    for (const row of rows) {
      meta.set(keyOf(row), {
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
  const window = sliceWindowOf(query.scope)
  const present = await presentFactKinds(db, window, PROJECTED_ONLY_KINDS)
  const liveCalls = present.has('call-place')
    ? await findUnabsorbedLiveCalls(db, query.asOf, window)
    : NO_LIVE_CALLS
  const plan = planOf(db, query, present, liveCalls)
  const drafts = new Map<string, Draft>()
  const draftOf = (key: string) => {
    let draft = drafts.get(key)
    if (draft === undefined) {
      draft = emptyDraft()
      drafts.set(key, draft)
    }
    return draft
  }
  const unitGrain =
    query.spec.grain === 'unit' && query.parts.length === 0 && plan.dimension === null
  let foldedCauseAndSystem = false
  if (unitGrain) await unitGrainParts(plan, draftOf)
  else foldedCauseAndSystem = await partGrainParts(plan, draftOf)
  const [, , meta] = await runLimited([
    () =>
      foldedCauseAndSystem || query.skipCauses === true
        ? Promise.resolve()
        : causeAndSystemParts(plan, draftOf),
    () => failureParts(plan, draftOf),
    () => groupMeta(plan),
  ])
  await gateParts(plan, draftOf)
  const groups = new Map<string, MeasureAggregates>()
  for (const [key, draft] of drafts) groups.set(key, aggregatesOfDraft(draft))
  return { groups, meta }
}

/** Exposed for tests and for the stage/misc queries: which rows a restriction keeps. */
export const sampleSqlInternals = { planOf, kept, newestSlicePerGroup }

export type { PartRestriction }
