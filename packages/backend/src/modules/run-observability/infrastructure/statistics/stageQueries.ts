// RFC-633 §8.3 — the per-stage totals of a capability's units in SQL: what
// `domain/process/stageSummary.ts` `stageTotalsOf` adds up unit by unit, and the wrappers' own
// invocations (`stageWrapperAggregatesOf`). `stageRowsOfAggregates` finishes both engines' totals.
//
// Also the stage keys the units refer to, in the order the in-memory engine meets them (units
// newest first; executions, call slices, gate rounds, wrappers, invoked tasks; each in assembly
// order), so a catalogue completed with them keeps the same order (`completeStages`).

import { sql, type SQL } from 'drizzle-orm'
import { rawRows } from '@/platform/persistence/queryHelpers'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import { tablesOf } from '@/platform/persistence/sessionTables'
import { EMPTY_QUANTILE, type QuantileAggregate } from '../../domain/process/measureAggregates'
import type {
  StageAggregates,
  StageWrapperAggregates,
} from '../../domain/process/stageSummary'
import type { StatisticsScope } from '../../application/statistics/ports'
import {
  int,
  quantilesSql,
  scopeConditions,
  sliceSourceSql,
  sliceWindowOf,
  valuesTable,
  variantCondition,
  windowConditions,
  type SliceWindow,
} from './sqlParts'

const num = (value: unknown): number =>
  value === null || value === undefined ? 0 : Number(value)
const numOrNull = (value: unknown): number | null =>
  value === null || value === undefined ? null : Number(value)
const text = (value: unknown): string => (value === null || value === undefined ? '' : String(value))

export interface StageQuery {
  readonly scope: StatisticsScope
  readonly asOf: number
  readonly loops: ReadonlyMap<
    string,
    { readonly maxIterations: number | null; readonly continuesAtCap: boolean }
  >
}

export interface StageResult {
  readonly totals: ReadonlyMap<string, StageAggregates>
  readonly allTokens: number
  readonly wrappers: ReadonlyMap<string, StageWrapperAggregates>
}

const windowOf = (scope: StatisticsScope): SliceWindow => sliceWindowOf(scope)

function emptyAggregates(): {
  -readonly [K in keyof StageAggregates]: StageAggregates[K] extends ReadonlyMap<infer A, infer B>
    ? Map<A, B>
    : StageAggregates[K]
} {
  return {
    unitsRun: 0,
    runs: 0,
    endedRuns: 0,
    failedRuns: 0,
    autoRetryRuns: 0,
    durations: EMPTY_QUANTILE,
    tokenUnits: 0,
    tokens: 0,
    costNano: 0,
    reworkTokens: 0,
    failureCodes: new Map(),
    reviewDecided: 0,
    reviewSentBack: 0,
    unitsAsking: 0,
    gateUnits: 0,
    gateRounds: 0,
    gateWaitUnits: 0,
    gateWaitMs: 0,
    firstRoundDecided: 0,
    firstRoundApproved: 0,
    units: 0,
  }
}

export async function queryStageTotals(db: PersistenceDb, query: StageQuery): Promise<StageResult> {
  const t = tablesOf(db)
  const window = windowOf(query.scope)
  const ctes = sql`WITH u AS (
      SELECT o.unit_id AS unit_id, o.status AS status, o.token_sample AS token_sample
      FROM ${t.observationUnits} o WHERE ${scopeConditions(db, query.scope)}
    ),
    cs AS (${sliceSourceSql(db, 'call', query.asOf, window)})`
  const rows = async (body: SQL) =>
    (await Promise.resolve(rawRows(db, sql`${ctes} ${body}`))) as Record<string, unknown>[]
  const facts = (kind: string) =>
    sql`(SELECT f.* FROM ${t.observationUnitFacts} f JOIN u ON u.unit_id = f.unit_id
      WHERE f.kind = ${kind} AND ${windowConditions('f', window)})`

  const totals = new Map<string, ReturnType<typeof emptyAggregates>>()
  const of = (key: string) => {
    let entry = totals.get(key)
    if (entry === undefined) {
      entry = emptyAggregates()
      totals.set(key, entry)
    }
    return entry
  }

  // Numbers as integer literals: PostgreSQL would type bound parameters (and NULL) as text here.
  const loopSettings = valuesTable(
    ['stage_key', 'max_iterations', 'continues'],
    [...query.loops].map(([key, settings]) => [
      sql`${key}`,
      settings.maxIterations === null
        ? sql`CAST(NULL AS INTEGER)`
        : int(Math.trunc(settings.maxIterations)),
      int(settings.continuesAtCap ? 1 : 0),
    ]),
    { max_iterations: 'INTEGER', continues: 'INTEGER' },
  )

  const [
    executions,
    unitsRun,
    durations,
    failures,
    tokens,
    tokenUnits,
    allTokens,
    waits,
    asking,
    reviews,
    firstRounds,
    touched,
    loops,
    fanouts,
  ] = await Promise.all([
    rows(sql`SELECT e.k_stage AS stage, SUM(e.n_runs) AS runs, SUM(e.n_ended_runs) AS ended,
        SUM(e.n_failed_runs) AS failed,
        SUM(CASE WHEN e.k_cause = 'auto-retry' THEN e.n_runs ELSE 0 END) AS retries
      FROM ${facts('execution')} e GROUP BY e.k_stage`),
    rows(sql`SELECT p.stage AS stage, COUNT(*) AS units FROM (
        SELECT e.unit_id AS unit_id, e.k_stage AS stage, SUM(e.n_runs) AS runs
        FROM ${facts('execution')} e GROUP BY e.unit_id, e.k_stage
      ) p WHERE p.runs > 0 GROUP BY p.stage`),
    // A wrapper's duration is its own invocations' span; any other stage's its executions'.
    rows(
      quantilesSql(sql`SELECT d.stage AS g, d.ms AS v FROM (
          SELECT w.unit_id AS unit_id, w.k_stage AS stage, SUM(w.n_duration_ms) AS ms
          FROM ${facts('wrapper')} w JOIN u ON u.unit_id = w.unit_id
          WHERE u.status = 'succeeded' AND w.n_duration_ms IS NOT NULL
          GROUP BY w.unit_id, w.k_stage
          UNION ALL
          SELECT e.unit_id, e.k_stage, SUM(e.n_active_ms)
          FROM ${facts('execution')} e JOIN u ON u.unit_id = e.unit_id
          WHERE u.status = 'succeeded' AND NOT EXISTS (
            SELECT 1 FROM ${t.observationUnitFacts} w2
            WHERE w2.unit_id = e.unit_id AND w2.kind = 'wrapper' AND w2.k_stage = e.k_stage
              AND w2.n_duration_ms IS NOT NULL AND ${variantCondition('w2', window)})
          GROUP BY e.unit_id, e.k_stage HAVING SUM(e.n_runs) > 0
        ) d`),
    ),
    rows(sql`SELECT c.k_stage AS stage, c.k_code AS code, SUM(c.n_runs) AS runs
      FROM ${facts('failure-code')} c GROUP BY c.k_stage, c.k_code`),
    rows(sql`SELECT s.k_stage AS stage, SUM(s.n_tokens) AS tokens, SUM(s.n_cost_nano) AS cost,
        SUM(CASE WHEN s.k_cause = 'review-rework' THEN s.n_tokens ELSE 0 END) AS rework
      FROM cs s JOIN u ON u.unit_id = s.unit_id WHERE u.token_sample = TRUE GROUP BY s.k_stage`),
    // A stage that ran without calling a model still belongs to the token sample, with zero.
    rows(sql`SELECT x.stage AS stage, COUNT(*) AS units FROM (
        SELECT s.unit_id AS unit_id, s.k_stage AS stage FROM cs s JOIN u ON u.unit_id = s.unit_id
          WHERE u.token_sample = TRUE
        UNION
        SELECT e.unit_id, e.k_stage FROM ${facts('execution')} e JOIN u ON u.unit_id = e.unit_id
          WHERE u.token_sample = TRUE
      ) x GROUP BY x.stage`),
    rows(sql`SELECT SUM(s.n_tokens) AS tokens FROM cs s JOIN u ON u.unit_id = s.unit_id
      WHERE u.token_sample = TRUE`),
    rows(sql`SELECT w.k_stage AS stage, COUNT(*) AS units, SUM(w.n_rounds) AS rounds,
        SUM(CASE WHEN u.status = 'succeeded' THEN 1 ELSE 0 END) AS wait_units,
        SUM(CASE WHEN u.status = 'succeeded' THEN COALESCE(w.n_wait_ms, 0) ELSE 0 END) AS wait_ms
      FROM ${facts('stage-wait')} w JOIN u ON u.unit_id = w.unit_id GROUP BY w.k_stage`),
    rows(sql`SELECT g.k_related AS stage, COUNT(DISTINCT g.unit_id) AS units
      FROM ${facts('gate-round')} g WHERE g.k_gate_kind = 'clarify' AND g.k_related IS NOT NULL
      GROUP BY g.k_related`),
    rows(sql`SELECT g.k_related AS stage, COUNT(*) AS decided,
        SUM(CASE WHEN g.k_outcome IN ('iterated', 'rejected') THEN 1 ELSE 0 END) AS sent_back
      FROM ${facts('gate-round')} g
      WHERE g.k_gate_kind = 'review' AND COALESCE(g.b_void, FALSE) = FALSE AND g.b_closed = TRUE
        AND g.k_related IS NOT NULL
      GROUP BY g.k_related`),
    rows(sql`SELECT g.k_stage AS stage, COUNT(*) AS decided,
        SUM(CASE WHEN g.b_first_approved THEN 1 ELSE 0 END) AS approved
      FROM ${facts('gate-round')} g WHERE g.b_first_review = TRUE GROUP BY g.k_stage`),
    rows(sql`SELECT x.stage AS stage, COUNT(*) AS units FROM (
        SELECT e.unit_id AS unit_id, e.k_stage AS stage FROM ${facts('execution')} e
          GROUP BY e.unit_id, e.k_stage HAVING SUM(e.n_runs) > 0
        UNION
        SELECT w.unit_id, w.k_stage FROM ${facts('wrapper')} w WHERE w.n_duration_ms IS NOT NULL
        UNION
        SELECT h.unit_id, h.k_stage FROM ${facts('stage-wait')} h
      ) x GROUP BY x.stage`),
    rows(sql`SELECT w.k_stage AS stage, COUNT(*) AS runs, SUM(w.n_rounds) AS rounds_sum,
        MAX(w.n_rounds) AS rounds_max,
        SUM(CASE WHEN w.k_status = 'exhausted'
              OR (ls.continues = 1 AND ls.max_iterations IS NOT NULL AND w.n_rounds >= ls.max_iterations)
            THEN 1 ELSE 0 END) AS capped
      FROM ${facts('wrapper')} w JOIN u ON u.unit_id = w.unit_id
        LEFT JOIN ${loopSettings} ls ON ls.stage_key = w.k_stage
      WHERE u.status IN ('succeeded', 'failed', 'canceled')
      GROUP BY w.k_stage`),
    rows(sql`SELECT w.k_stage AS stage, COUNT(*) AS runs, SUM(w.n_shards) AS shards_sum,
        SUM(CASE WHEN w.k_status = 'failed' AND w.n_shards > 0 THEN 1 ELSE 0 END) AS failed_with_shards,
        SUM(CASE WHEN w.n_shards > 0 THEN 1 ELSE 0 END) AS with_shards
      FROM ${facts('wrapper')} w GROUP BY w.k_stage`),
  ])

  for (const row of executions) {
    const entry = of(text(row.stage))
    entry.runs = num(row.runs)
    entry.endedRuns = num(row.ended)
    entry.failedRuns = num(row.failed)
    entry.autoRetryRuns = num(row.retries)
  }
  for (const row of unitsRun) of(text(row.stage)).unitsRun = num(row.units)
  for (const row of durations) {
    const n = num(row.n)
    const quantile: QuantileAggregate =
      n === 0
        ? EMPTY_QUANTILE
        : { n, p50: numOrNull(row.p50), p90: numOrNull(row.p90), sum: num(row.total) }
    of(text(row.g)).durations = quantile
  }
  for (const row of failures) {
    const entry = of(text(row.stage))
    const code = text(row.code)
    entry.failureCodes.set(code, (entry.failureCodes.get(code) ?? 0) + num(row.runs))
  }
  for (const row of tokens) {
    const entry = of(text(row.stage))
    entry.tokens = num(row.tokens)
    entry.costNano = num(row.cost)
    entry.reworkTokens = num(row.rework)
  }
  for (const row of tokenUnits) of(text(row.stage)).tokenUnits = num(row.units)
  for (const row of waits) {
    const entry = of(text(row.stage))
    entry.gateUnits = num(row.units)
    entry.gateRounds = num(row.rounds)
    entry.gateWaitUnits = num(row.wait_units)
    entry.gateWaitMs = num(row.wait_ms)
  }
  for (const row of asking) of(text(row.stage)).unitsAsking = num(row.units)
  for (const row of reviews) {
    const entry = of(text(row.stage))
    entry.reviewDecided = num(row.decided)
    entry.reviewSentBack = num(row.sent_back)
  }
  for (const row of firstRounds) {
    const entry = of(text(row.stage))
    entry.firstRoundDecided = num(row.decided)
    entry.firstRoundApproved = num(row.approved)
  }
  for (const row of touched) of(text(row.stage)).units = num(row.units)

  const wrappers = new Map<string, StageWrapperAggregates>()
  const wrapperOf = (key: string) => {
    let entry = wrappers.get(key)
    if (entry === undefined) {
      entry = {
        loop: { runs: 0, roundsSum: 0, roundsMax: null, capped: 0 },
        fanout: { runs: 0, shardsSum: 0, failedWithShards: 0, withShards: 0 },
      }
      wrappers.set(key, entry)
    }
    return entry as {
      loop: { runs: number; roundsSum: number; roundsMax: number | null; capped: number }
      fanout: { runs: number; shardsSum: number; failedWithShards: number; withShards: number }
    }
  }
  for (const row of loops) {
    const entry = wrapperOf(text(row.stage))
    entry.loop = {
      runs: num(row.runs),
      roundsSum: num(row.rounds_sum),
      roundsMax: numOrNull(row.rounds_max),
      capped: num(row.capped),
    }
  }
  for (const row of fanouts) {
    const entry = wrapperOf(text(row.stage))
    entry.fanout = {
      runs: num(row.runs),
      shardsSum: num(row.shards_sum),
      failedWithShards: num(row.failed_with_shards),
      withShards: num(row.with_shards),
    }
  }

  return {
    totals: totals as ReadonlyMap<string, StageAggregates>,
    allTokens: num(allTokens[0]?.tokens),
    wrappers,
  }
}

/** What the units of scopes refer to, in the order the in-memory engine meets it. */
export interface StageReferences {
  /** Stage keys of executions, call slices, gate rounds, wrappers and invoked tasks. */
  readonly referenced: readonly string[]
  /**
   * Stage keys of what ran (runs, wrappers, own gate rounds and what they relate to, invoked
   * tasks): the executed set the workflow catalogue is built with (`loadWorkflowUnits`).
   */
  readonly executed: readonly string[]
}

const KIND_RANK: Readonly<Record<string, number>> = {
  execution: 0,
  'call-slice': 1,
  'gate-round': 2,
  wrapper: 3,
  invoked: 4,
}

/** `scopes` in order (the current units, then a comparison baseline's). */
export async function queryStageReferences(
  db: PersistenceDb,
  scopes: readonly StatisticsScope[],
): Promise<StageReferences> {
  const t = tablesOf(db)
  const first = new Map<string, number>()
  const executed = new Set<string>()
  let offset = 0
  for (const scope of scopes) {
    const window = windowOf(scope)
    const rows = (await Promise.resolve(
      rawRows(
        db,
        sql`WITH u AS (
            SELECT o.unit_id AS unit_id,
              ROW_NUMBER() OVER (ORDER BY o.started_at DESC, o.unit_id DESC) AS r
            FROM ${t.observationUnits} o WHERE ${scopeConditions(db, scope)}
          )
          SELECT f.k_stage AS stage, f.k_related AS related, f.kind AS kind, f.b_inherited AS inherited,
            MIN(u.r * 100000000 + (CASE f.kind WHEN 'execution' THEN 0 WHEN 'call-slice' THEN 1
              WHEN 'gate-round' THEN 2 WHEN 'wrapper' THEN 3 ELSE 4 END) * 1000000 + f.seq) AS seen
          FROM ${t.observationUnitFacts} f JOIN u ON u.unit_id = f.unit_id
          WHERE f.kind IN ('execution', 'call-slice', 'gate-round', 'wrapper', 'invoked', 'run')
            AND ${windowConditions('f', window)}
          GROUP BY f.k_stage, f.k_related, f.kind, f.b_inherited`,
      ),
    )) as Record<string, unknown>[]
    let maxRank = 0
    for (const row of rows) {
      const stage = text(row.stage)
      const kind = text(row.kind)
      const seen = num(row.seen)
      maxRank = Math.max(maxRank, Math.floor(seen / 100000000))
      if (kind in KIND_RANK) {
        const at = offset * 100000000 + seen
        if (!first.has(stage) || first.get(stage)! > at) first.set(stage, at)
      }
      // What ran: node runs, wrappers, own gates (and their related stages), invoked tasks.
      const inherited = row.inherited === true || row.inherited === 1
      if (kind === 'run' || kind === 'wrapper' || kind === 'invoked') executed.add(stage)
      if (kind === 'gate-round' && !inherited) {
        executed.add(stage)
        if (row.related !== null && row.related !== undefined) executed.add(text(row.related))
      }
    }
    offset += maxRank + 1
  }
  return {
    referenced: [...first].sort((a, b) => a[1] - b[1]).map(([stage]) => stage),
    executed: [...executed],
  }
}
